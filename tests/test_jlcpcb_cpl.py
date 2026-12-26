"""Tests for JLCPCB CPL conversion and BOM/CPL parity on both carrier boards."""
from __future__ import annotations

import csv
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))

import export_jlcpcb_cpl as jlc  # noqa: E402


EXPECTED_HEADER = ["Designator", "Mid X", "Mid Y", "Layer", "Rotation"]


def _assert_valid_cpl(path: pathlib.Path, expected_count: int) -> list[str]:
    with path.open(newline="", encoding="utf-8") as f:
        rows = list(csv.reader(f))
    assert rows[0] == EXPECTED_HEADER, f"{path}: bad header {rows[0]}"
    data = rows[1:]
    assert len(data) == expected_count, f"{path}: expected {expected_count}, got {len(data)}"
    refs = []
    for ref, mx, my, layer, rot in data:
        assert ref
        assert mx.endswith("mm")
        assert my.endswith("mm")
        float(mx[:-2])
        float(my[:-2])
        assert layer in ("Top", "Bottom")
        r = float(rot)
        assert 0.0 <= r < 360.0
        refs.append(ref)
    assert len(refs) == len(set(refs))
    return refs


def _bom_refs(path: pathlib.Path) -> tuple[list[str], list[dict[str, str]]]:
    with path.open(newline="", encoding="utf-8") as f:
        rows = list(csv.DictReader(f))
    refs = [t.strip() for row in rows for t in row["Designator"].split(",") if t.strip()]
    return refs, rows


def test_norm_helpers() -> None:
    assert jlc.norm_rotation("-90.000000") == "270"
    assert jlc.norm_rotation("0.000000") == "0"
    assert jlc.norm_rotation("360.0") == "0"
    assert jlc.norm_rotation("180.0") == "180"
    assert jlc.norm_rotation("45.5") == "45.50"
    assert jlc.norm_layer("top") == "Top"
    assert jlc.norm_layer("bottom") == "Bottom"
    assert jlc.fmt_mm("-7.2") == "-7.2000mm"
    assert jlc.is_tht_footprint("Connector_PinHeader_2.54mm:PinHeader_2x04_P2.54mm_Vertical")
    assert jlc.is_tht_footprint("Connector_JST:JST_PH_B2B-PH-K_1x02_P2.00mm_Vertical")
    assert jlc.is_tht_footprint("Button_Switch_THT:SW_Slide_SPDT_Straight_CK_OS102011MS2Q")
    assert not jlc.is_tht_footprint("Package_SO:TSSOP-14_4.4x5mm_P0.65mm")


def test_supermini_carrier_jlcpcb_exports() -> None:
    base = ROOT / "hardware" / "esp32-s3-supermini-carrier"
    full_cpl = _assert_valid_cpl(base / "fab" / "cpl-jlcpcb.csv", 56)
    full_bom_refs, _ = _bom_refs(base / "bom-jlcpcb.csv")
    assert set(full_cpl) == set(full_bom_refs)

    smd_cpl = _assert_valid_cpl(base / "fab" / "cpl-jlcpcb-smd.csv", 46)
    smd_bom_refs, smd_rows = _bom_refs(base / "fab" / "bom-jlcpcb-smd.csv")
    assert set(smd_cpl) == set(smd_bom_refs)
    for row in smd_rows:
        assert not jlc.is_tht_footprint(row["Footprint"])
        assert not row["LCSC Part #"].startswith("VERIFY")


def test_chip_hat_jlcpcb_exports() -> None:
    base = ROOT / "hardware" / "esp32-chip-hat"
    full_cpl = _assert_valid_cpl(base / "fab" / "cpl-jlcpcb.csv", 17)
    full_bom_refs, _ = _bom_refs(base / "bom-jlcpcb.csv")
    assert set(full_cpl) == set(full_bom_refs)

    smd_cpl = _assert_valid_cpl(base / "fab" / "cpl-jlcpcb-smd.csv", 13)
    smd_bom_refs, smd_rows = _bom_refs(base / "fab" / "bom-jlcpcb-smd.csv")
    assert set(smd_cpl) == set(smd_bom_refs)
    for row in smd_rows:
        assert not jlc.is_tht_footprint(row["Footprint"])
        assert not row["LCSC Part #"].startswith("VERIFY")
