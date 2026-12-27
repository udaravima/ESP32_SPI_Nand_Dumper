"""dump.py end to end against the fake chip: range dump, then --fix-badpages."""
import json
import struct

import pytest

import dump
from tests.fake_chip import FakeChip


@pytest.fixture
def chip(monkeypatch, tmp_path):
    # main() remembers its settings; keep the user's real dump.config.json out of it.
    monkeypatch.setattr(dump, "CONFIG_PATH", str(tmp_path / "cfg.json"))
    fake = FakeChip()
    yield fake
    fake.close()


def run_cli(chip, *args):
    dump.main(["--ip", "127.0.0.1", "--port", str(chip.port), *args])


def range_dump_with_a_bad_page(chip, out_dir):
    """Dump chip pages 64..127, page 67 failing its CRC. Returns the .bin path."""
    chip.bad_pages = {67}
    run_cli(chip, "--out-dir", str(out_dir), "--start-page", "64", "--pages", "64")
    (path,) = out_dir.glob("*.bin")
    with open(path, "r+b") as fh:  # ruin it on disk too, so a heal is visible
        fh.seek(3 * chip.page_size)
        fh.write(b"\xde\xad\xbe\xef")
    return path


def page_number_at(path, index, page_size):
    return struct.unpack_from("<I", path.read_bytes(), index * page_size)[0]


def test_range_dump_records_its_start_page(chip, tmp_path):
    path = range_dump_with_a_bad_page(chip, tmp_path)
    assert json.loads(open(f"{path}.meta.json").read())["start_page"] == 64


def test_fix_badpages_heals_a_range_dump_from_the_right_chip_page(chip, tmp_path):
    path = range_dump_with_a_bad_page(chip, tmp_path)
    run_cli(chip, "--fix-badpages", str(path))
    assert chip.dumps[-1]["pages"] == [67]
    assert page_number_at(path, 3, chip.page_size) == 67


def test_fix_badpages_refuses_an_old_range_dump_without_a_start_page(chip, tmp_path):
    path = range_dump_with_a_bad_page(chip, tmp_path)
    meta = json.loads(open(f"{path}.meta.json").read())
    meta.pop("start_page", None)
    open(f"{path}.meta.json", "w").write(json.dumps(meta))
    before = path.read_bytes()
    with pytest.raises(SystemExit):
        run_cli(chip, "--fix-badpages", str(path))
    assert path.read_bytes() == before


def test_fix_badpages_refuses_a_dump_of_a_different_chip(chip, tmp_path, capsys):
    path = range_dump_with_a_bad_page(chip, tmp_path)
    meta = json.loads(open(f"{path}.meta.json").read())
    meta["geometry"].update(mfr_id=0xEF, dev_id=0xAA)  # same page size, other chip
    open(f"{path}.meta.json", "w").write(json.dumps(meta))
    before = path.read_bytes()
    with pytest.raises(SystemExit):
        run_cli(chip, "--fix-badpages", str(path))
    assert path.read_bytes() == before
    assert "different chip" in capsys.readouterr().out
