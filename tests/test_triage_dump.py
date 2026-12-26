import hashlib
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
from tools import triage_dump as td  # noqa: E402
import verify_dump as vd  # noqa: E402


def test_shannon_entropy_uniform_vs_varied():
    assert td.shannon_entropy(b"") == 0.0
    assert td.shannon_entropy(b"\xFF" * 1024) == 0.0
    assert td.shannon_entropy(bytes(range(256)) * 4) == 8.0


def test_scan_signatures_finds_common_headers():
    buf = bytearray(b"\xFF" * 16384)
    buf[0:4] = b"UBI#"
    buf[4096:4100] = b"hsqs"
    buf[8192:8196] = b"\x27\x05\x19\x56"
    buf[12288:12292] = b"\xD0\x0D\xFE\xED"
    hits = {h["name"]: h["offset"] for h in td.scan_signatures(bytes(buf))}
    assert hits["UBI#"] == 0
    assert hits["SquashFS (LE)"] == 4096
    assert hits["U-Boot uImage"] == 8192
    assert hits["FDT / DTB"] == 12288


def test_triage_file_and_verify_cli(tmp_path, capsys):
    raw = bytearray(b"\xFF" * 8192)
    raw[0:4] = b"UBI#"
    raw[4096:4100] = b"\x7FELF"
    p = tmp_path / "sample.bin"
    p.write_bytes(bytes(raw))

    rep = td.triage_file(str(p))
    assert rep["size"] == 8192
    assert rep["sha256"] == hashlib.sha256(bytes(raw)).hexdigest()
    assert rep["erased_pct"] > 99.0
    assert {s["name"] for s in rep["signatures"]} == {"UBI#", "ELF"}

    vd.main([str(p), "--triage"])
    out = capsys.readouterr().out
    assert "SHA-256:" in out
    assert "UBI#" in out
    assert "ELF" in out
