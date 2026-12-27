"""Rules of tools/import_spinand.py, on small made-up copies of the source files."""
import struct

import pytest
import yaml

from tools import chipdb, import_spinand as imp

OPCODE = "SPINAND_READID_METHOD_OPCODE"


class Sources:
    """Writes the five source trees with one good chip, then lets a test bend it."""

    def __init__(self, root):
        self.root = root
        self.linux, self.ufprog, self.xfel, self.minipro, self.imsprog = [], [], [], [], []

    def chip(self, name="GOOD1G", mfr=0xC8, ids=(0x51,), main=2048, spare=128, ppb=64, blocks=1024,
             planes=1, dies=1, ecc="NULL", flags="0", method=f"{OPCODE}_DUMMY",
             skip=(), vcc=3300, over=None):
        over = over or {}
        base = dict(name=name, mfr=mfr, ids=ids, main=main, spare=spare, ppb=ppb, blocks=blocks,
                    planes=planes, dies=dies, ecc=ecc, flags=flags, method=method, vcc=vcc)
        for src in ("linux", "ufprog", "xfel", "minipro", "imsprog"):
            if src not in skip:
                getattr(self, src).append({**base, **over.get(src, {})})
        return self

    def write(self):
        # An empty list stops the import, so a source without the chip lists another one.
        filler = Sources(self.root).chip("FILLER", mfr=0x01, ids=(0x02,)) if not all(
            (self.linux, self.ufprog, self.xfel, self.minipro, self.imsprog)) else None
        for src in ("linux", "ufprog", "xfel", "minipro", "imsprog"):
            if not getattr(self, src):
                setattr(self, src, getattr(filler, src))
        hexes = lambda v: ", ".join(f"0x{x:02x}" for x in v)   # noqa: E731
        spi = self.root / "linux" / "drivers" / "mtd" / "nand" / "spi"
        spi.mkdir(parents=True, exist_ok=True)
        for mfr in {c["mfr"] for c in self.linux}:
            rows = "".join(
                f'\tSPINAND_INFO("{c["name"]}", /* note */\n\t\t     SPINAND_ID({c["method"]}, {hexes(c["ids"])}),\n'
                f'\t\t     NAND_MEMORG(1, {c["main"]}, {c["spare"]}, {c["ppb"]}, {c["blocks"]}, 20, '
                f'{c["planes"]}, {c["dies"]}, 1),\n\t\t     NAND_ECCREQ(8, 512),\n'
                f'\t\t     SPINAND_INFO_OP_VARIANTS(&r, &w, &u),\n\t\t     {c["flags"]},\n'
                f'\t\t     SPINAND_ECCINFO(&layout, {c["ecc"]})),\n'
                for c in self.linux if c["mfr"] == mfr)
            (spi / f"vendor{mfr:02x}.c").write_text(
                f"#define SPINAND_MFR_V\t\t0x{mfr:02X}\n"
                f"static const struct spinand_info v_table[] = {{\n{rows}}};\n"
                "const struct spinand_manufacturer v = {\n\t.id = SPINAND_MFR_V,\n\t.chips = v_table,\n};\n")
        uf = self.root / "ufprog" / "flash" / "nand" / "spi-nand"
        uf.mkdir(parents=True, exist_ok=True)
        text = ""
        for i, c in enumerate(self.ufprog):
            how = "SNAND_ID_DUMMY" if "_" in c["method"][len(OPCODE):] else "SNAND_ID_DIRECT"
            text += (f'const struct nand_memorg memorg_{i} = SNAND_MEMORG({c["main"]}, {c["spare"]}, {c["ppb"]}, '
                     f'{c["blocks"]}, {c["dies"]}, {c["planes"]});\n'
                     f'\tSNAND_PART("{c["name"]}", SNAND_ID({how}, {hexes((c["mfr"], *c["ids"]))}), &memorg_{i},\n\t),\n')
        (uf / "vendor-made-up.c").write_text(text)
        (self.root / "xfel").mkdir(exist_ok=True)
        (self.root / "xfel" / "spinand.c").write_text("static const struct spinand_info_t spinand_infos[] = {\n" + "".join(
            f'\t{{ "{c["name"]}", SPINAND_ID({hexes((c["mfr"], *c["ids"]))}), {c["main"]}, {c["spare"]}, '
            f'{c["ppb"]}, {c["blocks"]}, {c["planes"]}, {c["dies"]} }},\n' for c in self.xfel) + "};\n")
        (self.root / "minipro").mkdir(exist_ok=True)
        (self.root / "minipro" / "infoic.xml").write_text(
            '<infoic><database type="INFOIC2PLUS"><manufacturer name="V">' + "".join(
                f'<ic name="{c["name"]}(x4)@WSON8" type="6" protocol_id="0x2d" '
                f'write_buffer_size="{c["main"] + c["spare"]:#x}" page_size="{c["blocks"]:#x}" '
                f'pages_per_block="{0x80000000 + c["ppb"]:#x}" '
                f'chip_id="0x{bytes((c["mfr"], *c["ids"])).hex()}" '
                f'voltages="{ {3300: "0x80008", 1800: "0x80006", None: "0x80001"}[c["vcc"]]}" />'
                for c in self.minipro) + "</manufacturer></database></infoic>")
        ims = self.root / "imsprog" / "IMSProg_programmer" / "database"
        ims.mkdir(parents=True, exist_ok=True)
        data = b""
        for c in self.imsprog:
            ident = bytes((c["mfr"], *c["ids"], c["mfr"]))[:3]
            data += f"SPI_NAND,V,{c['name']}".encode().ljust(48, b"\0") + ident[::-1] + b"\0" + \
                struct.pack("<I", 0) + bytes(11) + bytes([{3300: 0, 1800: 1, None: 9}[c["vcc"]]])
        (ims / "IMSProg.Dat").write_bytes(data)
        return self.root


@pytest.fixture
def src(tmp_path):
    root = tmp_path / "sources"
    root.mkdir()
    return Sources(root)


def outcome(src, hand=()):
    recs, checks = imp.read_sources(src.write())
    accepted, held = imp.sort_chips(recs, checks, set(hand))
    return ({c["name"]: c for c in accepted if c["name"] != "FILLER"},
            {h["name"]: h["reason"] for h in held if h["name"] != "FILLER"})


def test_agreed_chip_is_accepted_with_all_its_facts(src):
    chips, held = outcome(src.chip(ecc="gd5fxgq4uexxg_ecc_get_status",
                                   over={"ufprog": {"name": "GOOD1G-LONG"}}))
    assert held == {}
    chip = chips["GOOD1G"]
    assert (chip["mfr"], chip["dev"], chip["dev2"], chip["vcc_mv"]) == (0xC8, 0x51, None, 3300)
    assert chip["geometry"] == {"page_size": 2176, "spare_size": 128, "pages_per_block": 64,
                                "total_blocks": 1024, "planes": 1}
    assert chip["profile"] == "nand-generic2-max"
    assert chip["listed_by"] == ["Linux", "ufprog", "xfel"]
    assert chip["aliases"] == ["GOOD1G-LONG"]


@pytest.mark.parametrize("reason, bend", [
    ("ONE_PROJECT", dict(skip=("ufprog", "xfel"))),
    ("ONE_PROJECT", dict(skip=("linux", "xfel"))),             # minipro is not a second lister
    ("LAYOUT", dict(over={"xfel": {"spare": 64}})),
    ("LAYOUT", dict(over={"ufprog": {"planes": 2}})),
    ("VETO", dict(over={"minipro": {"spare": 64}})),
    ("STACKED", dict(dies=2)),
    ("TWO_PLANES", dict(planes=2)),
    ("DIRECT_ID", dict(method=OPCODE)),
    ("NO_RAW", dict(flags="SPINAND_HAS_QE_BIT | SPINAND_NO_RAW_ACCESS")),
    ("STARTUP", dict(mfr=0xEF)),
    ("STARTUP", dict(flags="SPINAND_HAS_CR_FEAT_BIT")),
    ("NO_VOLTAGE", dict(vcc=None)),
    ("NO_VOLTAGE", dict(skip=("minipro", "imsprog"))),
    ("VOLTAGE", dict(over={"imsprog": {"vcc": 1800}})),
])
def test_doubtful_chips_are_held_back_with_the_reason(src, reason, bend):
    assert outcome(src.chip(**bend)) == ({}, {"GOOD1G": imp.REASONS[reason]})


def test_one_wrong_minipro_entry_is_enough_to_veto(src):
    src.chip()
    src.minipro.append({**src.minipro[0], "name": "OTHER", "spare": 64})
    assert outcome(src) == ({}, {"GOOD1G": imp.REASONS["VETO"]})


def test_two_byte_id_shared_with_a_different_layout_is_held_back(src):
    # The board would match GOOD1G for either of the others and arm the wrong layout.
    src.chip().chip("BIG", ids=(0x51, 0x22), blocks=2048, skip=("minipro",))
    src.chip("BIGGER", ids=(0x51, 0x23), blocks=4096, skip=("minipro",))
    assert outcome(src)[1]["GOOD1G"] == imp.REASONS["SHARED_ID"]


def test_third_byte_that_repeats_the_maker_is_not_an_id_byte(src):
    chips, _ = outcome(src.chip(over={"ufprog": {"ids": (0x51, 0xC8)}}))
    assert chips["GOOD1G"]["dev2"] is None and len(chips["GOOD1G"]["listed_by"]) == 3


def test_real_third_byte_is_kept(src):
    chips, _ = outcome(src.chip(ids=(0x26, 0x03), over={"xfel": {"ids": (0x26,)}}))
    assert chips["GOOD1G"]["dev2"] == 0x03 and len(chips["GOOD1G"]["listed_by"]) == 3


def test_unknown_ecc_rule_makes_the_chip_raw_only(src):
    assert outcome(src.chip(ecc="brand_new_ecc_get_status"))[0]["GOOD1G"]["profile"] == "nand-raw"


def test_chip_linux_does_not_list_is_raw_only(src):
    assert outcome(src.chip(skip=("linux",)))[0]["GOOD1G"]["profile"] == "nand-raw"


def test_hand_written_chip_wins(src):
    assert outcome(src.chip(), hand={(0xC8, 0x51)}) == ({}, {})


@pytest.mark.parametrize("break_it", [
    lambda root: (root / "xfel" / "spinand.c").unlink(),
    lambda root: (root / "xfel" / "spinand.c").write_text("/* moved to JSON */"),
    lambda root: (root / "minipro" / "infoic.xml").write_text("<infoic></infoic>"),
    lambda root: (root / "imsprog" / "IMSProg_programmer" / "database" / "IMSProg.Dat").write_bytes(b"x" * 70),
    lambda root: next((root / "linux").rglob("*.c")).write_text('SPINAND_INFO("NEW", NEW_MACRO(1)),'),
])
def test_missing_or_changed_source_stops_the_import(src, tmp_path, break_it, capsys):
    root = src.chip().write()
    break_it(root)
    out, held = tmp_path / "out", tmp_path / "held.yml"
    assert imp.main([str(root), "--out", str(out), "--held", str(held)]) == 1
    assert "[!]" in capsys.readouterr().out
    assert not out.exists() and not held.exists()


def test_files_load_into_the_database_and_do_not_change_on_a_rerun(src, tmp_path):
    root = src.chip().chip("LONELY", ids=(0x77,), skip=("ufprog", "xfel")).write()
    out, held = tmp_path / "out", tmp_path / "held.yml"
    run = [str(root), "--out", str(out), "--held", str(held)]
    assert imp.main(run) == 0
    files = {f.name: f.read_text() for f in [*out.iterdir(), held]}
    (out / "imported-gone.yml").write_text("OLD: {}")
    assert imp.main(run) == 0
    assert {f.name: f.read_text() for f in [*out.iterdir(), held]} == files

    db = chipdb.load_db()
    for f in out.iterdir():
        db["chips"].update(yaml.safe_load(f.read_text()))
    flat = chipdb.flatten(db, "GOOD1G")
    assert chipdb.check_flat(flat) == []
    assert flat["resident"] is False and flat["listed_by"] == ["Linux", "ufprog", "xfel"]
    assert "minipro" not in flat["listed_by"]
    (entry,) = yaml.safe_load(held.read_text())
    assert (entry["name"], entry["id"]) == ("LONELY", [0xC8, 0x77])
    assert entry["claims"]["Linux"]["page_size"] == 2176


def test_dry_run_writes_nothing(src, tmp_path):
    out = tmp_path / "out"
    assert imp.main([str(src.chip().write()), "--out", str(out), "--held", str(tmp_path / "h"), "--dry-run"]) == 0
    assert not out.exists() and not (tmp_path / "h").exists()


def test_two_chips_that_linux_gives_one_name_stay_apart(src):
    # Real case: Linux names both the 3.3 V and the 1.8 V Micron part MT29F1G01ABAFD.
    src.chip("TWIN", ids=(0x14,))
    src.chip("TWIN", ids=(0x15,), vcc=1800, over={"ufprog": {"name": "TWIN-LOWV"}})
    src.chip("TWIN", ids=(0x16,))
    chips, _ = outcome(src)
    assert {n: (c["dev"], c["vcc_mv"]) for n, c in chips.items()} == {
        "TWIN": (0x14, 3300), "TWIN-LOWV": (0x15, 1800), "TWIN-16": (0x16, 3300)}
    assert all("TWIN" not in c["aliases"] for c in chips.values())


def test_name_already_in_the_database_is_not_reused(src):
    recs, checks = imp.read_sources(src.chip().write())
    accepted, _ = imp.sort_chips(recs, checks, set(), taken={"GOOD1G"})
    assert [c["name"] for c in accepted] == ["GOOD1G-51"]


def test_a_voltage_taken_from_another_part_with_the_same_id_is_not_trusted():
    """minipro knows C9 51 only as HYF1GQ4I (1.8 V); the projects mean HYF1GQ4U."""
    held = {tuple(c["id"][:2]): c for c in imp.chipdb.load_held_back()}
    assert held[(0xC9, 0x51)]["reason"] == imp.REASONS["VOLTAGE"]
    usable = [c for c in imp.chipdb.load_db()["chips"].values()
              if c["family"] == "spi-nand" and (c["id"]["mfr"], c["id"]["dev"]) == (0xC9, 0x51)]
    assert usable == []
