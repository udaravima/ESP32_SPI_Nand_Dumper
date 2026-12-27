"""Generate web/chips_catalog.json from the chip database (db/).

Exports every validated chip in db/ as a compact, deterministic JSON catalog
consumed by OpenFlash Studio (web/), including the exact PRF schema v2 push
blob hex produced by tools/chipdb.py so browser-pushed profiles are
byte-identical to CLI-pushed and resident firmware profiles.

Runs standalone:
    python3 tools/gen_web_catalog.py [out.json]
"""
import json
import os
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, _HERE)
import chipdb  # noqa: E402
import import_spinand  # noqa: E402

DEFAULT_OUT = os.path.join(chipdb.REPO, "web", "chips_catalog.json")


def _bbm_pages_list(mask):
    return [name for bit, name in ((0x1, "first"), (0x2, "second"), (0x4, "last"))
            if mask & bit]


def _regions_list(flat_vals, count):
    return [[int(flat_vals[2 * i]), int(flat_vals[2 * i + 1])] for i in range(count)]


def _entry(flat):
    is_eeprom = flat["family"] in chipdb.EEPROM_FAMILIES
    size_bytes = flat.get("size_bytes")
    if size_bytes is None:
        size_bytes = flat["page_size"] * flat["pages_per_block"] * flat["total_blocks"]
    return {
        "name": flat["name"],
        "family": flat["family"],
        "family_code": int(flat["family_code"]),
        "profile": flat["profile"],
        "resident": bool(flat["resident"]),
        "aliases": list(flat.get("aliases") or []),
        "id": None if is_eeprom else [int(flat["id_mfr"]), int(flat["id_dev"]), int(flat["id_dev2"])],
        "id_flags": int(flat["id_flags"]),
        "vcc_mv": int(flat["vcc_mv"]),
        "page_size": int(flat["page_size"]),
        "spare_size": int(flat["spare_size"]),
        "pages_per_block": int(flat["pages_per_block"]),
        "total_blocks": int(flat["total_blocks"]),
        "size_bytes": int(size_bytes),
        "planes": int(flat["planes"]),
        "read_mode": "quad" if flat["read_mode"] == 1 else "single",
        "ecc_scheme": flat["ecc_scheme"],
        "addr_bytes": int(flat["addr_bytes"]),
        "bbm": {
            "offset": int(flat["bbm_off"]),
            "length": int(flat["bbm_len"]),
            "good": int(flat["bbm_good"]),
            "pages": _bbm_pages_list(flat["bbm_pages"]),
        },
        "listed_by": flat["listed_by"],
        "confirmed": flat["confirmed"],
        "raw_only": flat["raw_only"],
        "low_voltage": chipdb.is_low_voltage(flat),
        "oob_free": _regions_list(flat["oob_free"], flat["oob_free_n"]),
        "oob_ecc": _regions_list(flat["oob_ecc"], flat["oob_ecc_n"]),
        "blob_hex": chipdb.pack_blob(flat).hex(),
    }


GEOMETRY = ("page_size", "spare_size", "pages_per_block", "total_blocks", "planes")
# Held back for something only new firmware can change, so typing in a layout won't help.
NOT_COMPLETABLE = {import_spinand.REASONS[k] for k in ("STARTUP", "STACKED", "DIRECT_ID", "NO_RAW")}
# The fields of a push blob that differ from chip to chip; the Studio fills them in.
CHIP_FIELDS = ("name", "id_mfr", "id_dev", "id_dev2", "id_flags", *GEOMETRY, "vcc_mv")
BLOB_HEADER = 6                 # magic, schema version, length: see chipdb.pack_blob
SEVERITY_WORDS = {chipdb.OK: "clean", chipdb.CORR: "fixed",
                  chipdb.CORR_REFRESH: "fixed at the limit", chipdb.UNCOR: "lost"}


def _agreed(chip):
    """The layout values that nobody disputes, to start a person off in the Add chip form."""
    if chip["reason"] == import_spinand.REASONS["VETO"]:
        return {}
    claims = list(chip["claims"].values())
    return {k: claims[0][k] for k in GEOMETRY if len({c[k] for c in claims}) == 1}


def _rule_text(scheme):
    """An ECC status scheme in words, e.g. "status bits 4-6: 0 clean, 1-6 fixed, 7 lost"."""
    shift, mask, values = chipdb.SCHEMES[scheme]
    if not values:
        return "Not sure (raw dumps only)"
    runs = []
    for value, severity in sorted(values.items()):
        if runs and runs[-1][2] == severity and runs[-1][1] == value - 1:
            runs[-1][1] = value
        else:
            runs.append([value, value, severity])
    words = [f"{a if a == b else f'{a}-{b}'} {SEVERITY_WORDS[sev]}" for a, b, sev in runs]
    return f"status bits {shift}-{shift + mask.bit_length() - 1}: {', '.join(words)}"


def _nand_templates(db):
    """One ready-made catalog entry per SPI NAND vendor rule, for the Add chip form.

    The Studio copies one and fills in CHIP_FIELDS, so the vendor logic stays here."""
    templates = {}
    for profile, body in sorted(db["profiles"].items()):
        if "oob_layout" not in body:
            continue
        # Any layout does: every field that depends on it is replaced.
        chip = {"family": "spi-nand", "profile": profile, "id": {"mfr": 0, "dev": 0},
                "geometry": dict(zip(GEOMETRY, (4352, 256, 64, 1024, 1))), "source": "template"}
        flat = chipdb.flatten({**db, "chips": {"template": chip}}, "template")
        chipdb.check_flat(flat)
        templates[profile] = {"rule": _rule_text(flat["ecc_scheme"]), **_entry(flat)}
    return templates


def _held_back_entry(chip):
    """A chip we know about but cannot vouch for: no blob, so nothing can arm it."""
    return {
        "name": chip["name"],
        "id": list(chip["id"]),
        "reason": chip["reason"],
        "aliases": list(chip.get("aliases") or []),
        "claims": chip["claims"],
        "agreed": _agreed(chip),
        "completable": chip["reason"] not in NOT_COMPLETABLE,
    }


def _json_lines(items):
    rows = ["    " + json.dumps(item, separators=(",", ":")) for item in items]
    return [row + "," for row in rows[:-1]] + rows[-1:]


def render_catalog(db):
    flats, _ = chipdb.validate_db(db)
    ordered = sorted(flats.values(), key=lambda f: (f["family_code"], f["name"].upper(), f["name"]))
    chips = [_entry(f) for f in ordered]
    fields = {name: [BLOB_HEADER + off, size] for name, off, size in chipdb.field_offsets()
              if name in CHIP_FIELDS}
    lines = [
        "{",
        f'  "schema_ver": {chipdb.SCHEMA_VER},',
        f'  "profile_size": {chipdb.STRUCT_SIZE},',
        f'  "count": {len(chips)},',
        '  "chips": [',
        *_json_lines(chips),
        "  ],",
        '  "held_back": [',
        *_json_lines(_held_back_entry(c) for c in chipdb.load_held_back()),
        "  ],",
        f'  "blob_fields": {json.dumps(fields)},',
        '  "nand_templates": {',
        ",\n".join(f'    "{name}": {json.dumps(t, separators=(",", ":"))}'
                   for name, t in _nand_templates(db).items()),
        "  }",
        "}",
    ]
    return "\n".join(lines) + "\n"


def generate(out_path=DEFAULT_OUT, db_root=chipdb.DB_DIR):
    text = render_catalog(chipdb.load_db(db_root))
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    with open(out_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(text)
    count = json.loads(text)["count"]
    print(f"[gen_web_catalog] wrote {out_path} ({count} chips, {len(text):,} bytes)")


if __name__ == "__main__":
    generate(sys.argv[1] if len(sys.argv) > 1 else DEFAULT_OUT)
