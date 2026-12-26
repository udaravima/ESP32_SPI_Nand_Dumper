import io, json, os, struct, sys, zlib
sys.path.insert(0, os.path.dirname(os.path.dirname(__file__)))
from tests.test_dump_header import build_header
import dump


class FakeSocket:
    """Serves a fixed byte buffer through recv(), like a socket draining."""
    def __init__(self, data):
        self.buf = data
        self.pos = 0

    def recv(self, n):
        chunk = self.buf[self.pos:self.pos + n]
        self.pos += len(chunk)
        return chunk


def _frame(data):
    """One proto-v2 page record: data followed by its little-endian CRC32."""
    return data + struct.pack("<I", zlib.crc32(data) & 0xFFFFFFFF)


def test_parse_header_reads_geometry():
    buf = build_header(page_size=2176, spare_size=128, pages_per_block=64,
                       total_blocks=2048, total_pages=2048*64,
                       total_bytes=2048*64*2176, mfr_id=0x2C, dev_id=0x24,
                       page_addr_bits=6, flags=0)
    g = dump.parse_header(buf)
    assert g["total_bytes"] == 2048 * 64 * 2176
    assert g["page_size"] == 2176


def test_receive_pages_v2_all_good():
    page_size = 8
    p0 = bytes(range(0, 8))
    p1 = bytes(range(8, 16))
    stream = _frame(p0) + _frame(p1)
    geom = dict(page_size=page_size, total_pages=2, total_bytes=16, flags=dump.FLAG_PAGECRC)
    fout = io.BytesIO()
    got = dump.receive_pages(FakeSocket(stream), geom, fout)
    assert got.bad_pages == []
    assert got.pages_received == 2
    assert got.bytes_received == 16
    assert fout.getvalue() == p0 + p1        # CRC tails stripped, only data written


def test_receive_pages_v2_flags_corrupt_page():
    page_size = 8
    p0 = bytes(range(0, 8))
    p1 = bytes(range(8, 16))
    stream = bytearray(_frame(p0) + _frame(p1))
    stream[page_size + 4] ^= 0xFF            # flip first data byte of page 1 (after its CRC)
    geom = dict(page_size=page_size, total_pages=2, total_bytes=16, flags=dump.FLAG_PAGECRC)
    fout = io.BytesIO()
    got = dump.receive_pages(FakeSocket(bytes(stream)), geom, fout)
    assert got.bad_pages == [1]              # page 1 fails its seal
    assert got.pages_received == 2
    out = fout.getvalue()
    assert out[:8] == p0                      # page 0 intact
    assert out[8] == (8 ^ 0xFF)               # corrupted byte still written for majority-vote


def test_receive_pages_v2_truncated_stream():
    page_size = 8
    p0 = bytes(range(0, 8))
    stream = _frame(p0) + _frame(bytes(range(8, 16)))[:5]   # page 1 cut off mid-record
    geom = dict(page_size=page_size, total_pages=2, total_bytes=16, flags=dump.FLAG_PAGECRC)
    fout = io.BytesIO()
    got = dump.receive_pages(FakeSocket(stream), geom, fout)
    assert got.pages_received == 1            # only the whole page landed
    assert got.truncated is True
    assert fout.getvalue() == p0


def test_write_metadata_roundtrip(tmp_path):
    g = dict(page_size=2176, spare_size=128, pages_per_block=64, total_blocks=2048,
             total_pages=2048*64, total_bytes=2048*64*2176, mfr_id=0x2C, dev_id=0x24,
             page_addr_bits=6, flags=0)
    p = tmp_path / "d.bin"
    dump.write_metadata(str(p), g, byte_count=g["total_bytes"])
    meta = json.load(open(str(p) + ".meta.json"))
    assert meta["geometry"]["page_size"] == 2176
    assert meta["bytes_received"] == g["total_bytes"]


def test_heal_badpages_patches_only_crc_good_pages(tmp_path):
    ps = 8
    orig = b"00000000" + b"BADPAGE1" + b"22222222" + b"BADPAGE3"
    dump_file = tmp_path / "d.bin"
    dump_file.write_bytes(orig)

    good_p1 = b"GOODONE1"
    bad_p3 = bytearray(_frame(b"GOODONE3"))
    bad_p3[2] ^= 0xFF  # fails CRC seal -> must NOT overwrite page 3
    hdr = build_header(page_size=ps, spare_size=0, pages_per_block=4, total_blocks=1,
                       total_pages=2, total_bytes=16, mfr_id=0x2C, dev_id=0x24,
                       page_addr_bits=2, flags=dump.FLAG_PAGECRC)
    sock = FakeSocket(_frame(good_p1) + bytes(bad_p3))

    requested = []
    def fake_req(_sock, batch):
        requested.append(list(batch))
        return dump.parse_header(hdr)

    healed, still_bad = dump.heal_badpages(sock, str(dump_file), [3, 1, 1], ps,
                                           request_fn=fake_req)
    assert requested == [[1, 3]]
    assert healed == [1]
    assert still_bad == [3]
    out = dump_file.read_bytes()
    assert out[0:8] == b"00000000"
    assert out[8:16] == good_p1
    assert out[16:24] == b"22222222"
    assert out[24:32] == b"BADPAGE3"  # untouched because CRC failed
