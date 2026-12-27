#!/usr/bin/env python3
"""OpenFlash Studio Companion Bridge (Option 2).

Pure Python 3 standard-library HTTP + RFC 6455 binary WebSocket server that:
  1. Serves the static OpenFlash Studio workbench (`web/`).
  2. Bridges browser WebSockets to ESP32 WiFi TCP (`esp-dumper.local:3333` or IP)
     via `/ws/tcp?host=<h>&port=<p>`, enabling live dumps from ANY browser.
  3. Bridges browser WebSockets to local USB-Serial ports (`/dev/ttyACM0`, `COM3`)
     via `/ws/serial?port=<dev>&baud=<rate>` (uses optional `pyserial`).

Security:
  - Binds strictly to `127.0.0.1` by default (`--allow-remote` required otherwise).
  - Enforces Host header checks (blocks DNS rebinding) and Origin checks on
    `/api/*` and `/ws/*` (blocks Cross-Site WebSocket Hijacking / browser SSRF).
  - Confines static file serving strictly inside `--web-dir`.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import http.server
import json
import os
import pathlib
import select
import socket
import struct
import sys
import threading
import urllib.parse
import webbrowser

SERVER_NAME = "openflash-studio-bridge"
SERVER_VERSION = "1.0.0"
WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
WS_MAX_FRAME_LEN = 4 * 1024 * 1024  # 4 MiB safety cap
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}

MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
}


# ---- Pure-stdlib RFC 6455 WebSocket primitives ----

def ws_accept_key(sec_key: str) -> str:
    digest = hashlib.sha1((sec_key.strip() + WS_GUID).encode("ascii")).digest()
    return base64.b64encode(digest).decode("ascii")


def ws_encode_frame(opcode: int, payload: bytes = b"", fin: bool = True, mask: bytes | None = None) -> bytes:
    """Encode a single RFC 6455 frame (unmasked server->client by default)."""
    b0 = (0x80 if fin else 0x00) | (opcode & 0x0F)
    n = len(payload)
    mask_bit = 0x80 if mask is not None else 0x00
    if n < 126:
        hdr = struct.pack("!BB", b0, mask_bit | n)
    elif n < 65536:
        hdr = struct.pack("!BBH", b0, mask_bit | 126, n)
    else:
        hdr = struct.pack("!BBQ", b0, mask_bit | 127, n)
    if mask is not None:
        if len(mask) != 4:
            raise ValueError("WebSocket mask must be 4 bytes")
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        return hdr + mask + masked
    return hdr + payload


def ws_encode_close(code: int = 1000, reason: str = "") -> bytes:
    reason_bytes = reason.encode("utf-8", errors="replace")[:123]
    return ws_encode_frame(0x8, struct.pack("!H", code) + reason_bytes)


def _recv_exact(sock: socket.socket, n: int, stop: threading.Event | None = None) -> bytes:
    buf = bytearray()
    while len(buf) < n:
        try:
            chunk = sock.recv(n - len(buf))
        except socket.timeout:
            if stop is not None and stop.is_set():
                raise EOFError("stopped")
            continue
        if not chunk:
            raise EOFError("socket closed")
        buf.extend(chunk)
    return bytes(buf)


def ws_read_frame(
    sock: socket.socket,
    require_masked: bool = True,
    stop: threading.Event | None = None,
) -> tuple[bool, int, bytes]:
    """Read one RFC 6455 frame -> (fin, opcode, payload). Raises ValueError on protocol error."""
    hdr = _recv_exact(sock, 2, stop=stop)
    b0, b1 = hdr[0], hdr[1]
    fin = bool(b0 & 0x80)
    opcode = b0 & 0x0F
    masked = bool(b1 & 0x80)
    length = b1 & 0x7F
    if require_masked and not masked:
        raise ValueError("unmasked client frame (1002)")
    if (opcode & 0x08) and (not fin or length > 125):
        raise ValueError("invalid control frame (1002)")
    if length == 126:
        length = struct.unpack("!H", _recv_exact(sock, 2, stop=stop))[0]
    elif length == 127:
        length = struct.unpack("!Q", _recv_exact(sock, 8, stop=stop))[0]
    if length > WS_MAX_FRAME_LEN:
        raise OverflowError(f"frame too large ({length} > {WS_MAX_FRAME_LEN})")
    mask_key = _recv_exact(sock, 4, stop=stop) if masked else None
    payload = _recv_exact(sock, length, stop=stop) if length else b""
    if mask_key is not None and payload:
        payload = bytes(b ^ mask_key[i & 3] for i, b in enumerate(payload))
    return fin, opcode, payload


# ---- Security helpers ----

def is_loopback_bind(host: str) -> bool:
    return host.strip().lower() in LOOPBACK_HOSTS


def host_header_allowed(host_header: str | None, bind_host: str, bind_port: int) -> bool:
    if not is_loopback_bind(bind_host):
        return True
    if not host_header:
        return False
    raw = host_header.strip().lower()
    if raw.startswith("["):
        # IPv6 literal e.g. [::1]:8765
        if "]" not in raw:
            return False
        h_part, rest = raw.split("]", 1)
        h = h_part + "]"
        port_s = rest[1:] if rest.startswith(":") else ""
    elif ":" in raw:
        h, port_s = raw.rsplit(":", 1)
    else:
        h, port_s = raw, ""
    if h not in LOOPBACK_HOSTS:
        return False
    if port_s and port_s != str(bind_port):
        return False
    return True


def origin_header_allowed(origin: str | None, bind_host: str, bind_port: int) -> bool:
    if not origin:
        return True  # Non-browser CLI / direct curl requests omit Origin
    if not is_loopback_bind(bind_host):
        return True
    try:
        parsed = urllib.parse.urlparse(origin.strip())
        port = parsed.port
    except ValueError:
        return False
    if parsed.scheme not in ("http", "https"):
        return False
    hostname = (parsed.hostname or "").lower()
    if hostname not in {"127.0.0.1", "localhost", "::1"}:
        return False
    effective_port = port if port is not None else (443 if parsed.scheme == "https" else 80)
    if effective_port != bind_port:
        return False
    return True


def fetch_site_allowed(sec_fetch_site: str | None, bind_host: str) -> bool:
    if not sec_fetch_site or not is_loopback_bind(bind_host):
        return True
    return sec_fetch_site.strip().lower() in {"same-origin", "same-site", "none"}


def resolve_static_path(web_root: pathlib.Path, url_path: str) -> pathlib.Path | None:
    """Safely map URL path into web_root; returns None if traversal/outside."""
    clean = urllib.parse.unquote(url_path.split("?", 1)[0])
    if "\x00" in clean:
        return None
    rel = clean.lstrip("/")
    if not rel or rel.endswith("/"):
        rel = rel + "index.html"
    root_res = web_root.resolve()
    try:
        candidate = (root_res / rel).resolve()
    except OSError:
        return None
    if candidate != root_res and root_res not in candidate.parents:
        return None
    return candidate


def _serial_module():
    try:
        import serial  # type: ignore
        from serial.tools import list_ports  # type: ignore
        return serial, list_ports
    except ImportError:
        return None, None


def list_serial_ports() -> tuple[bool, list[dict]]:
    serial_mod, lp = _serial_module()
    if serial_mod is None or lp is None:
        return False, []
    ports = []
    for p in lp.comports():
        ports.append({
            "device": p.device,
            "description": p.description or "",
            "hwid": p.hwid or "",
            "vid": p.vid,
            "pid": p.pid,
        })
    return True, ports


# ---- HTTP + WebSocket Server ----

class StudioBridgeServer(http.server.ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True

    def __init__(self, server_address: tuple[str, int], web_dir: pathlib.Path, allow_remote: bool = False):
        if ":" in server_address[0]:
            self.address_family = socket.AF_INET6
        self.bind_host = server_address[0]
        self.bind_port = server_address[1]
        self.web_dir = web_dir.resolve()
        self.allow_remote = allow_remote
        self._serial_lock = threading.Lock()
        self._active_serial_ports: set[str] = set()
        super().__init__(server_address, StudioBridgeHandler)
        # Update bind_port if ephemeral port 0 was requested.
        self.bind_port = self.server_address[1]

    def acquire_serial_port(self, device: str) -> bool:
        with self._serial_lock:
            if device in self._active_serial_ports:
                return False
            self._active_serial_ports.add(device)
            return True

    def release_serial_port(self, device: str) -> None:
        with self._serial_lock:
            self._active_serial_ports.discard(device)


class StudioBridgeHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    rbufsize = 0  # prevent rfile from pre-buffering bytes ahead of WS upgrade

    def log_message(self, fmt: str, *args) -> None:  # quiet by default in tests
        if os.environ.get("STUDIO_SERVER_VERBOSE"):
            sys.stderr.write(f"[studio_server] {fmt % args}\n")

    def _send_json(self, status: int, obj: dict) -> None:
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_text(self, status: int, msg: str) -> None:
        body = msg.encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _check_security(self, check_origin: bool = False) -> bool:
        srv: StudioBridgeServer = self.server  # type: ignore[assignment]
        if not host_header_allowed(self.headers.get("Host"), srv.bind_host, srv.bind_port):
            self._send_text(403, "Forbidden: invalid Host header")
            return False
        if check_origin and not origin_header_allowed(self.headers.get("Origin"), srv.bind_host, srv.bind_port):
            self._send_text(403, "Forbidden: invalid Origin header")
            return False
        if check_origin and not fetch_site_allowed(self.headers.get("Sec-Fetch-Site"), srv.bind_host):
            self._send_text(403, "Forbidden: cross-site request rejected")
            return False
        return True

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path.startswith("/ws/"):
            if not self._check_security(check_origin=True):
                return
            self._handle_ws(path, qs)
            return

        if path.startswith("/api/"):
            if not self._check_security(check_origin=True):
                return
            self._handle_api(path, qs)
            return

        if not self._check_security(check_origin=False):
            return
        self._serve_static(path)

    def _serve_static(self, url_path: str) -> None:
        srv: StudioBridgeServer = self.server  # type: ignore[assignment]
        target = resolve_static_path(srv.web_dir, url_path)
        if target is None:
            self._send_text(403, "Forbidden")
            return
        if not target.is_file():
            self._send_text(404, "Not Found")
            return
        data = target.read_bytes()
        ctype = MIME_TYPES.get(target.suffix.lower(), "application/octet-stream")
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def _handle_api(self, path: str, qs: dict[str, list[str]]) -> None:
        srv: StudioBridgeServer = self.server  # type: ignore[assignment]
        if path == "/api/status":
            serial_ok, _ = _serial_module()
            self._send_json(200, {
                "ok": True,
                "server": SERVER_NAME,
                "version": SERVER_VERSION,
                "bind": f"{srv.bind_host}:{srv.bind_port}",
                "serial_available": serial_ok is not None,
                "default_tcp_host": "esp-dumper.local",
                "default_tcp_port": 3333,
            })
            return

        if path == "/api/ports":
            avail, ports = list_serial_ports()
            self._send_json(200, {"serial_available": avail, "ports": ports})
            return

        if path == "/api/probe":
            host = (qs.get("host", ["esp-dumper.local"])[0] or "").strip()
            try:
                port = int(qs.get("port", ["3333"])[0])
            except ValueError:
                self._send_json(400, {"ok": False, "error": "invalid port"})
                return
            if not host or port < 1 or port > 65535:
                self._send_json(400, {"ok": False, "error": "invalid host or port"})
                return
            do_tcp = qs.get("tcp", ["0"])[0] == "1"
            try:
                infos = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
                addrs = sorted({info[4][0] for info in infos})
            except OSError as exc:
                self._send_json(200, {"ok": False, "host": host, "port": port, "error": str(exc)})
                return
            tcp_ok = None
            tcp_err = None
            if do_tcp:
                try:
                    with socket.create_connection((addrs[0], port), timeout=2.0):
                        tcp_ok = True
                except OSError as exc:
                    tcp_ok = False
                    tcp_err = str(exc)
            self._send_json(200, {
                "ok": True,
                "host": host,
                "port": port,
                "addresses": addrs,
                "tcp_ok": tcp_ok,
                "tcp_error": tcp_err,
            })
            return

        self._send_json(404, {"ok": False, "error": "unknown endpoint"})

    def _upgrade_ws(self) -> bool:
        upgrade = (self.headers.get("Upgrade") or "").lower()
        version = (self.headers.get("Sec-WebSocket-Version") or "").strip()
        key = (self.headers.get("Sec-WebSocket-Key") or "").strip()
        if upgrade != "websocket" or version != "13" or not key:
            self._send_text(400, "Bad WebSocket Upgrade Request")
            return False
        accept = ws_accept_key(key)
        resp = (
            "HTTP/1.1 101 Switching Protocols\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Accept: {accept}\r\n"
            "\r\n"
        ).encode("ascii")
        self.connection.sendall(resp)
        try:
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        self.close_connection = True
        return True

    def _handle_ws(self, path: str, qs: dict[str, list[str]]) -> None:
        if path not in ("/ws/tcp", "/ws/serial"):
            self._send_text(404, "Not Found")
            return
        if not self._upgrade_ws():
            return

        ws_sock = self.connection
        ws_lock = threading.Lock()

        def ws_send(frame: bytes) -> bool:
            try:
                with ws_lock:
                    ws_sock.sendall(frame)
                return True
            except OSError:
                return False

        if path == "/ws/tcp":
            self._bridge_tcp(qs, ws_sock, ws_send)
        else:
            self._bridge_serial(qs, ws_sock, ws_send)

    def _bridge_tcp(self, qs: dict[str, list[str]], ws_sock: socket.socket, ws_send) -> None:
        host = (qs.get("host", [""])[0] or "").strip()
        try:
            port = int(qs.get("port", ["3333"])[0])
        except ValueError:
            ws_send(ws_encode_close(4002, "Invalid TCP port"))
            return
        if not host or port < 1 or port > 65535:
            ws_send(ws_encode_close(4002, "Missing or invalid TCP host/port"))
            return

        try:
            backend = socket.create_connection((host, port), timeout=5.0)
            backend.settimeout(0.5)
            try:
                backend.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            except OSError:
                pass
        except OSError as exc:
            ws_send(ws_encode_close(4002, f"TCP connect failed: {exc}"))
            return

        stop = threading.Event()

        def tcp_to_ws() -> None:
            try:
                while not stop.is_set():
                    try:
                        chunk = backend.recv(32768)
                    except socket.timeout:
                        continue
                    if not chunk:
                        ws_send(ws_encode_close(1000, "EOF"))
                        break
                    if not ws_send(ws_encode_frame(0x2, chunk)):
                        break
            except OSError:
                pass
            finally:
                stop.set()

        t = threading.Thread(target=tcp_to_ws, daemon=True)
        t.start()
        try:
            self._pump_ws_in(ws_sock, ws_send, lambda data: backend.sendall(data), stop)
        finally:
            stop.set()
            try:
                backend.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                backend.close()
            except OSError:
                pass
            t.join(timeout=1.5)

    def _bridge_serial(self, qs: dict[str, list[str]], ws_sock: socket.socket, ws_send) -> None:
        srv: StudioBridgeServer = self.server  # type: ignore[assignment]
        serial_mod, _ = _serial_module()
        if serial_mod is None:
            ws_send(ws_encode_close(4002, "pyserial not installed (pip install pyserial)"))
            return

        device = (qs.get("port", [""])[0] or "").strip()
        try:
            baud = int(qs.get("baud", ["921600"])[0])
        except ValueError:
            ws_send(ws_encode_close(4002, "Invalid baud rate"))
            return
        if not device or baud <= 0:
            ws_send(ws_encode_close(4002, "Missing serial port"))
            return

        if not srv.acquire_serial_port(device):
            ws_send(ws_encode_close(4009, f"Serial port already open: {device}"))
            return

        ser = None
        stop = threading.Event()
        try:
            try:
                ser = serial_mod.Serial(device, baud, timeout=0.05)
            except Exception as exc:
                ws_send(ws_encode_close(4002, f"Serial open failed: {exc}"))
                return

            def ser_to_ws() -> None:
                try:
                    while not stop.is_set():
                        waiting = getattr(ser, "in_waiting", 0) or 1
                        chunk = ser.read(min(max(waiting, 1), 16384))
                        if chunk:
                            if not ws_send(ws_encode_frame(0x2, chunk)):
                                break
                except Exception as exc:
                    if not stop.is_set():
                        ws_send(ws_encode_close(4002, f"Serial read error: {exc}"))
                finally:
                    stop.set()

            t = threading.Thread(target=ser_to_ws, daemon=True)
            t.start()
            try:
                def write_ser(data: bytes) -> None:
                    ser.write(data)
                    ser.flush()

                self._pump_ws_in(ws_sock, ws_send, write_ser, stop)
            finally:
                stop.set()
                try:
                    ser.close()
                except Exception:
                    pass
                t.join(timeout=1.5)
        finally:
            srv.release_serial_port(device)

    def _pump_ws_in(self, ws_sock: socket.socket, ws_send, write_backend, stop: threading.Event) -> None:
        ws_sock.settimeout(0.5)
        while not stop.is_set():
            try:
                ready, _, _ = select.select([ws_sock], [], [], 0.5)
            except OSError:
                break
            if not ready:
                continue
            try:
                _fin, opcode, payload = ws_read_frame(ws_sock, require_masked=True, stop=stop)
            except EOFError:
                break
            except OverflowError:
                ws_send(ws_encode_close(1009, "Frame too large"))
                break
            except ValueError as exc:
                ws_send(ws_encode_close(1002, str(exc)))
                break
            except OSError:
                break

            if opcode in (0x0, 0x1, 0x2):
                if payload:
                    try:
                        write_backend(payload)
                    except Exception:
                        break
            elif opcode == 0x8:
                ws_send(ws_encode_close(1000, ""))
                break
            elif opcode == 0x9:
                ws_send(ws_encode_frame(0xA, payload))
            elif opcode == 0xA:
                continue


def main(argv: list[str] | None = None) -> int:
    repo_root = pathlib.Path(__file__).resolve().parent.parent
    ap = argparse.ArgumentParser(description="OpenFlash Studio Companion Bridge (HTTP + WiFi TCP / Serial WebSocket)")
    ap.add_argument("--host", default="127.0.0.1", help="Bind host (default 127.0.0.1)")
    ap.add_argument("--port", type=int, default=8765, help="Bind port (default 8765)")
    ap.add_argument("--web-dir", type=pathlib.Path, default=repo_root / "web", help="Static web/ directory")
    ap.add_argument("--allow-remote", action="store_true", help="Permit binding to a non-loopback address")
    ap.add_argument("--no-open", action="store_true", help="Do not auto-open browser")
    args = ap.parse_args(argv)

    if not is_loopback_bind(args.host) and not args.allow_remote:
        sys.stderr.write("Error: refusing non-loopback bind without --allow-remote\n")
        return 2
    if not args.web_dir.is_dir():
        sys.stderr.write(f"Error: web directory not found: {args.web_dir}\n")
        return 2

    srv = StudioBridgeServer((args.host, args.port), args.web_dir, allow_remote=args.allow_remote)
    url = f"http://{args.host}:{srv.bind_port}/"
    print(f"[*] OpenFlash Studio Companion Bridge v{SERVER_VERSION}")
    print(f"[*] Serving {args.web_dir} at {url}")
    print(f"[*] WiFi TCP bridge: /ws/tcp?host=esp-dumper.local&port=3333")
    print(f"[*] Serial bridge:   /ws/serial?port=/dev/ttyACM0&baud=921600")
    if not args.no_open:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n[*] Stopping bridge server.")
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
