"""A fake ESP32 + flash chip that speaks Session v5 over TCP.

It lets the browser tests run the real journey (connect, dump, heal) through
tools/studio_server.py with no hardware. Every page starts with its own chip
page number (u32 LE), so a test can tell which chip page it was really given.
"""
from __future__ import annotations

import json
import pathlib
import socket
import struct
import threading
import zlib

import dump
from tools import chipdb

REPO = pathlib.Path(__file__).resolve().parent.parent
CATALOG = {c["name"]: c for c in
           json.loads((REPO / "web" / "chips_catalog.json").read_text())["chips"]}
STATE_RESIDENT, STATE_UNKNOWN, STATE_PUSHED = 0, 1, 3
# What the firmware uses for a chip it cannot identify: the sizes from its menu.
MANUAL = {"name": "MANUAL", "page_size": 2176, "spare_size": 128, "pages_per_block": 64}


def _crc(data: bytes) -> bytes:
    return struct.pack("<I", zlib.crc32(data) & 0xFFFFFFFF)


def _nrsp(cmd: str, payload: bytes = b"", status: int = 0) -> bytes:
    head = b"NRSP" + struct.pack("<BBH", ord(cmd), status, len(payload)) + payload
    return head + _crc(head)


class FakeChip:
    def __init__(self, name: str = "MT29F2G01ABAGD", blocks: int = 4):
        self.blocks = blocks
        self.clock_hz = 1_000_000
        self.ecc = False
        self.bad_pages: set[int] = set()   # CRC is broken in dumps, fine in re-reads
        self.die_at: int | None = None     # drop the link before sending this page...
        self.healthy_dumps = 0             # ...once this many dumps have completed
        self.pause_at: int | None = None   # wait for `go_on` before sending this page
        self.go_on = threading.Event()
        self.dumps: list[dict] = []        # one entry per G/R/X, with the settings it ran at
        self.swap(name)
        self._srv = socket.create_server(("127.0.0.1", 0))
        self.port = self._srv.getsockname()[1]
        threading.Thread(target=self._accept, daemon=True).start()

    def swap(self, name: str, state: int = STATE_RESIDENT) -> None:
        """Fit a different chip and power-cycle the board (forgets any armed profile)."""
        self.fitted = CATALOG[name]
        self.active, self.state = self.fitted if state != STATE_UNKNOWN else MANUAL, state

    def fit_unlisted(self, ident: list[int], onfi: dict | None = None) -> None:
        """Fit a chip nobody knows. With `onfi` (name and sizes) it describes itself:
        the firmware then uses that layout, but still reports the chip as unknown."""
        self.fitted = {"id": ident}
        self.active, self.state = onfi or MANUAL, STATE_UNKNOWN

    def close(self) -> None:
        self._srv.close()

    @property
    def page_size(self) -> int:
        return self.active["page_size"]

    def page(self, index: int) -> bytes:
        return struct.pack("<I", index) + b"\xff" * (self.page_size - 4)

    def _header(self, total_pages: int) -> bytes:
        ident = self.fitted["id"]
        # Like the firmware, total_blocks is the whole chip even for a range read.
        body = struct.pack(dump.HEADER_FMT[:-1], b"NANDMP", 2,
                           dump.FLAG_VERIFY | dump.FLAG_PAGECRC, self.page_size,
                           self.active["spare_size"], self.active["pages_per_block"],
                           self.blocks, total_pages, ident[0], ident[1], 6, 0,
                           total_pages * self.page_size)
        return body + _crc(body)

    def _accept(self) -> None:
        while True:
            try:
                conn, _ = self._srv.accept()
            except OSError:
                return
            threading.Thread(target=self._serve, args=(conn,), daemon=True).start()

    def _serve(self, conn: socket.socket) -> None:
        def rx(n: int) -> bytes:
            buf = b""
            while len(buf) < n:
                part = conn.recv(n - len(buf))
                if not part:
                    raise EOFError
                buf += part
            return buf

        with conn:
            try:
                while self._handle(rx(1).decode("latin1"), rx, conn):
                    pass
            except (EOFError, OSError):
                pass

    def _handle(self, cmd: str, rx, conn: socket.socket) -> bool:
        ident = bytes(self.fitted["id"][:3])
        if cmd == "I":
            conn.sendall(_nrsp("I", struct.pack(
                dump.INFO_V3_FMT, 5, 2, 8192, ident, self.state,
                self.active["name"].encode(), b"\xff" * 3, 0, 0, 0xFF)))
        elif cmd == "C":
            clock, flags, *_rest, mask = struct.unpack(dump.CFG_FMT, rx(12))
            if mask & dump.CFG_MASK_CLOCK:
                self.clock_hz = clock
            if mask & dump.CFG_MASK_ECC:
                self.ecc = bool(flags & dump.CFG_FLAG_ECC)
            conn.sendall(_nrsp("C", struct.pack(
                dump.CFG_FMT, self.clock_hz, dump.CFG_FLAG_VERIFY | self.ecc, 5, 4, 0, 0)))
        elif cmd == "P":
            blob = rx(138)
            p = chipdb.unpack_blob(blob)
            want = [p["id_mfr"], p["id_dev"], p["id_dev2"]]
            n = 3 if p["id_flags"] & chipdb.ID_FLAG_HAS_DEV2 else 2
            matches = want[:n] == list(ident[:n])
            self._pushed = p if matches else None
            conn.sendall(_nrsp("P", struct.pack(
                dump.ECHO_V2_FMT, p["name"].encode(), p["page_size"], p["spare_size"],
                p["pages_per_block"], p["total_blocks"], p["planes"],
                bytes([*want, p["id_flags"]]), ident,
                struct.unpack("<I", blob[-4:])[0], 0),
                0 if matches else dump.PRF_ERRORS.index("E_ID_MISMATCH")))
        elif cmd == "A":
            rx(4)
            self.active, self.state = self._pushed, STATE_PUSHED
            conn.sendall(_nrsp("A"))
        elif cmd in "GRX":
            if cmd == "G":
                pages = range(self.blocks * self.active["pages_per_block"])
            elif cmd == "R":
                start, count = struct.unpack("<II", rx(8))
                pages = range(start, start + count)
            else:
                (count,) = struct.unpack("<H", rx(2))
                pages = struct.unpack(f"<{count}I", rx(4 * count))
            self.dumps.append({"cmd": cmd, "pages": list(pages),
                               "clock_hz": self.clock_hz, "ecc": self.ecc})
            dying = len(self.dumps) > self.healthy_dumps
            conn.sendall(self._header(len(pages)))
            for index in pages:
                if index == self.pause_at:
                    self.go_on.wait(10)
                if dying and index == self.die_at:
                    return False
                data = self.page(index)
                seal = _crc(data)
                if cmd != "X" and index in self.bad_pages:
                    seal = bytes(b ^ 0xFF for b in seal)
                conn.sendall(data + seal)
            return False
        return True
