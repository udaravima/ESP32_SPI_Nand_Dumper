"""Tests for tools/studio_server.py (RFC 6455 bridge, security checks, TCP proxy)."""
import base64
import json
import os
import pathlib
import socket
import struct
import threading
import urllib.error
import urllib.request
import zlib

import pytest

from tools import studio_server as ss

REPO = pathlib.Path(__file__).resolve().parent.parent


def _ws_connect(host: str, port: int, path: str, origin: str | None = None, host_hdr: str | None = None):
    sock = socket.create_connection((host, port), timeout=3.0)
    sock.settimeout(3.0)
    key = base64.b64encode(os.urandom(16)).decode("ascii")
    lines = [
        f"GET {path} HTTP/1.1",
        f"Host: {host_hdr or f'{host}:{port}'}",
        "Upgrade: websocket",
        "Connection: Upgrade",
        f"Sec-WebSocket-Key: {key}",
        "Sec-WebSocket-Version: 13",
    ]
    if origin is not None:
        lines.append(f"Origin: {origin}")
    req = ("\r\n".join(lines) + "\r\n\r\n").encode("ascii")
    sock.sendall(req)
    raw = b""
    while b"\r\n\r\n" not in raw:
        chunk = sock.recv(4096)
        if not chunk:
            break
        raw += chunk
    status_line = raw.split(b"\r\n", 1)[0].decode("ascii", "replace")
    return sock, status_line, key, raw


def test_ws_frame_encode_decode_roundtrip_and_masking():
    mask = b"\x12\x34\x56\x78"
    for size in (0, 5, 125, 126, 300, 70000):
        payload = bytes((i * 31) & 0xFF for i in range(size))
        frame = ss.ws_encode_frame(0x2, payload, fin=True, mask=mask)
        a, b = socket.socketpair()
        try:
            t = threading.Thread(target=a.sendall, args=(frame,), daemon=True)
            t.start()
            fin, op, decoded = ss.ws_read_frame(b, require_masked=True)
            t.join(timeout=2.0)
            assert fin is True
            assert op == 0x2
            assert decoded == payload
        finally:
            a.close()
            b.close()

    # Unmasked client frame must be rejected
    unmasked = ss.ws_encode_frame(0x2, b"hi", fin=True, mask=None)
    a, b = socket.socketpair()
    try:
        a.sendall(unmasked)
        with pytest.raises(ValueError, match="unmasked"):
            ss.ws_read_frame(b, require_masked=True)
    finally:
        a.close()
        b.close()


def test_security_helpers_host_origin_and_traversal():
    assert ss.host_header_allowed("127.0.0.1:8765", "127.0.0.1", 8765)
    assert ss.host_header_allowed("localhost:8765", "127.0.0.1", 8765)
    assert ss.host_header_allowed("[::1]:8765", "127.0.0.1", 8765)
    assert not ss.host_header_allowed("evil.example.com:8765", "127.0.0.1", 8765)
    assert not ss.host_header_allowed("127.0.0.1:9999", "127.0.0.1", 8765)

    assert ss.origin_header_allowed("http://127.0.0.1:8765", "127.0.0.1", 8765)
    assert ss.origin_header_allowed("http://localhost:8765", "127.0.0.1", 8765)
    assert not ss.origin_header_allowed("http://127.0.0.1", "127.0.0.1", 8765)  # default port 80 != 8765
    assert not ss.origin_header_allowed("http://127.0.0.1:bad", "127.0.0.1", 8765)
    assert not ss.origin_header_allowed("https://evil.example.com", "127.0.0.1", 8765)
    assert not ss.origin_header_allowed("http://127.0.0.1:9999", "127.0.0.1", 8765)
    assert ss.fetch_site_allowed("same-origin", "127.0.0.1")
    assert not ss.fetch_site_allowed("cross-site", "127.0.0.1")

    # RFC 6455 §5.5: oversized (>125 B) control frame must be rejected
    bad_ping = ss.ws_encode_frame(0x9, b"x" * 126, fin=True, mask=b"\x01\x02\x03\x04")
    a, b = socket.socketpair()
    try:
        a.sendall(bad_ping)
        with pytest.raises(ValueError, match="control frame"):
            ss.ws_read_frame(b, require_masked=True)
    finally:
        a.close()
        b.close()

    web_root = REPO / "web"
    assert ss.resolve_static_path(web_root, "/") == (web_root / "index.html").resolve()
    assert ss.resolve_static_path(web_root, "/../README.md") is None
    assert ss.resolve_static_path(web_root, "/%2e%2e/README.md") is None


def test_http_api_security_and_live_tcp_bridge():
    # Start a mock ESP32 TCP Session v5 server on loopback
    mock_srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    mock_srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    mock_srv.bind(("127.0.0.1", 0))
    mock_port = mock_srv.getsockname()[1]
    mock_srv.listen(2)

    def mock_esp():
        conn, _ = mock_srv.accept()
        with conn:
            cmd = conn.recv(1)
            if cmd == b"I":
                payload = bytearray(40)
                payload[0] = 5  # session v5
                payload[1] = 2  # schema v2
                struct.pack_into("<I", payload, 2, 4096)
                payload[10:18] = b"MOCKCHIP"
                hdr = b"NRSP" + struct.pack("<BBH", ord("I"), 0, len(payload))
                body = hdr + bytes(payload)
                crc = zlib.crc32(body) & 0xFFFFFFFF
                conn.sendall(body + struct.pack("<I", crc))

    esp_thread = threading.Thread(target=mock_esp, daemon=True)
    esp_thread.start()

    srv = ss.StudioBridgeServer(("127.0.0.1", 0), REPO / "web")
    port = srv.bind_port
    srv_thread = threading.Thread(target=srv.serve_forever, daemon=True)
    srv_thread.start()
    try:
        # 1) /api/status + /api/ports + static /
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/status", timeout=3) as r:
            status = json.loads(r.read())
            assert status["ok"] is True
            assert status["server"] == ss.SERVER_NAME
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/ports", timeout=3) as r:
            ports = json.loads(r.read())
            assert "ports" in ports
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=3) as r:
            html = r.read().decode("utf-8")
            assert "OpenFlash Studio" in html

        # 2) Evil Origin & path traversal must return 403
        bad_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/status",
            headers={"Origin": "https://evil.example.com"},
        )
        with pytest.raises(urllib.error.HTTPError) as exc:
            urllib.request.urlopen(bad_req, timeout=3)
        assert exc.value.code == 403

        s_bad, st_bad, _, _ = _ws_connect(
            "127.0.0.1", port, f"/ws/tcp?host=127.0.0.1&port={mock_port}",
            origin="https://evil.example.com",
        )
        s_bad.close()
        assert "403" in st_bad

        # 3) Valid /ws/tcp round-trip: Ping -> Pong, 'I' -> NRSP frame -> EOF Close
        ws, st_line, _key, _raw = _ws_connect(
            "127.0.0.1", port, f"/ws/tcp?host=127.0.0.1&port={mock_port}",
            origin=f"http://127.0.0.1:{port}",
        )
        try:
            assert "101" in st_line
            mask = b"\xaa\xbb\xcc\xdd"
            ws.sendall(ss.ws_encode_frame(0x9, b"ping", mask=mask))
            fin, op, pong = ss.ws_read_frame(ws, require_masked=False)
            assert fin and op == 0xA and pong == b"ping"

            ws.sendall(ss.ws_encode_frame(0x2, b"I", mask=mask))
            fin, op, reply = ss.ws_read_frame(ws, require_masked=False)
            assert op == 0x2
            assert reply.startswith(b"NRSPI\x00(\x00")
            assert b"MOCKCHIP" in reply
        finally:
            ws.close()
    finally:
        srv.shutdown()
        srv.server_close()
        mock_srv.close()
        esp_thread.join(timeout=2.0)


def test_refuses_non_loopback_without_allow_remote():
    assert ss.main(["--host", "0.0.0.0", "--no-open"]) == 2
