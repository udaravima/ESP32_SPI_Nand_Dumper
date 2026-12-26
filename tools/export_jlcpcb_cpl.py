#!/usr/bin/env python3
"""Convert KiCad *-pos.csv exports into exact JLCPCB CPL format (+ SMD Economic PCBA pair).

Matches JLCPCB's sample CPL schema:
    Designator,Mid X,Mid Y,Layer,Rotation
    C1,34.2000mm,-7.2000mm,Top,270
"""
from __future__ import annotations

import argparse
import csv
import pathlib
import sys

THT_PREFIXES = (
    "Connector_PinHeader_",
    "Connector_JST:",
    "Button_Switch_THT:",
)
THT_SUBSTRINGS = ("_THT", "PinHeader", "JST_PH")


def is_tht_footprint(footprint: str) -> bool:
    fp = footprint.strip()
    return fp.startswith(THT_PREFIXES) or any(tok in fp for tok in THT_SUBSTRINGS)


def norm_rotation(raw: str) -> str:
    rot = float(raw) % 360.0
    nearest = int(round(rot)) % 360
    if abs(rot - round(rot)) < 1e-4:
        return str(nearest)
    return f"{rot:.2f}"


def fmt_mm(raw: str) -> str:
    return f"{float(raw):.4f}mm"


def norm_layer(side: str) -> str:
    s = side.strip().lower()
    if s in ("top", "front", "f.cu"):
        return "Top"
    if s in ("bottom", "back", "b.cu"):
        return "Bottom"
    raise ValueError(f"Unsupported layer/side value: {side!r}")


def load_bom_rows(path: pathlib.Path) -> list[dict[str, str]]:
    with path.open(newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def load_pos_rows(path: pathlib.Path) -> list[dict[str, str]]:
    with path.open(newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))


def bom_designators(rows: list[dict[str, str]]) -> list[str]:
    refs: list[str] = []
    for row in rows:
        for tok in row["Designator"].split(","):
            r = tok.strip()
            if r:
                refs.append(r)
    return refs


def verify_parity(bom_refs: list[str], cpl_refs: list[str], label: str) -> None:
    if len(bom_refs) != len(set(bom_refs)):
        raise ValueError(f"{label}: duplicate designators in BOM")
    if len(cpl_refs) != len(set(cpl_refs)):
        raise ValueError(f"{label}: duplicate designators in CPL")
    bs, cs = set(bom_refs), set(cpl_refs)
    if bs != cs:
        only_bom = sorted(bs - cs)
        only_cpl = sorted(cs - bs)
        raise ValueError(
            f"{label}: BOM/CPL mismatch (only in BOM: {only_bom}, only in CPL: {only_cpl})"
        )


def write_jlcpcb_cpl(pos_rows: list[dict[str, str]], out_path: pathlib.Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", newline="\n", encoding="utf-8") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(["Designator", "Mid X", "Mid Y", "Layer", "Rotation"])
        for row in pos_rows:
            w.writerow([
                row["Ref"].strip(),
                fmt_mm(row["PosX"]),
                fmt_mm(row["PosY"]),
                norm_layer(row["Side"]),
                norm_rotation(row["Rot"]),
            ])


def write_jlcpcb_bom(bom_rows: list[dict[str, str]], out_path: pathlib.Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("w", newline="\n", encoding="utf-8") as f:
        w = csv.writer(f, lineterminator="\n")
        w.writerow(["Comment", "Designator", "Footprint", "LCSC Part #"])
        for row in bom_rows:
            w.writerow([
                row["Comment"].strip(),
                row["Designator"].strip(),
                row["Footprint"].strip(),
                row["LCSC Part #"].strip(),
            ])


def convert(
    bom_path: pathlib.Path,
    pos_path: pathlib.Path,
    out_cpl: pathlib.Path,
    out_smd_bom: pathlib.Path | None = None,
    out_smd_cpl: pathlib.Path | None = None,
) -> tuple[int, int]:
    bom_rows = load_bom_rows(bom_path)
    pos_rows = load_pos_rows(pos_path)

    full_bom_refs = bom_designators(bom_rows)
    full_cpl_refs = [r["Ref"].strip() for r in pos_rows]
    verify_parity(full_bom_refs, full_cpl_refs, "Full BOM/CPL")
    write_jlcpcb_cpl(pos_rows, out_cpl)

    smd_count = 0
    if out_smd_bom or out_smd_cpl:
        if not (out_smd_bom and out_smd_cpl):
            raise ValueError("--out-smd-bom and --out-smd-cpl must be specified together")
        smd_bom_rows = [r for r in bom_rows if not is_tht_footprint(r["Footprint"])]
        smd_refs = set(bom_designators(smd_bom_rows))
        smd_pos_rows = [r for r in pos_rows if r["Ref"].strip() in smd_refs]
        verify_parity(
            bom_designators(smd_bom_rows),
            [r["Ref"].strip() for r in smd_pos_rows],
            "SMD BOM/CPL",
        )
        write_jlcpcb_bom(smd_bom_rows, out_smd_bom)
        write_jlcpcb_cpl(smd_pos_rows, out_smd_cpl)
        smd_count = len(smd_pos_rows)

    return len(pos_rows), smd_count


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--bom", required=True, type=pathlib.Path)
    ap.add_argument("--pos", required=True, type=pathlib.Path)
    ap.add_argument("--out-cpl", required=True, type=pathlib.Path)
    ap.add_argument("--out-smd-bom", type=pathlib.Path, default=None)
    ap.add_argument("--out-smd-cpl", type=pathlib.Path, default=None)
    args = ap.parse_args()
    full_n, smd_n = convert(args.bom, args.pos, args.out_cpl, args.out_smd_bom, args.out_smd_cpl)
    print(f"Wrote {args.out_cpl} ({full_n} parts)")
    if args.out_smd_cpl:
        print(f"Wrote {args.out_smd_bom} + {args.out_smd_cpl} ({smd_n} SMD parts)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
