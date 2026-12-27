"""Import SPI NAND chip facts that several open projects agree on.

A wrong layout gives a bad dump with no error, so a chip is only imported when
independent-looking lists describe it the same way and nothing about it needs a
step our firmware lacks. Everything else goes to db/review/spi-nand.yml with the
reason, where the Studio can show it but nothing can use it.

    SOURCES/linux     torvalds/linux (only drivers/mtd/nand/spi is read)
    SOURCES/ufprog    hackpascal/ufprog
    SOURCES/xfel      xboot/xfel
    SOURCES/minipro   gitlab.com/DavidGriffith/minipro
    SOURCES/imsprog   bigbigmdm/IMSProg

    python3 tools/import_spinand.py SOURCES --dry-run -v   # what would change
    python3 tools/import_spinand.py SOURCES

Only facts are copied (ID, sizes, voltage), never code, each with a link to the
file and commit it came from. minipro's list is generated from the programmer
vendor's own software, so it never counts as a project that lists a chip: it can
veto a layout and says whether a part runs at 3.3 V or 1.8 V, nothing more.

Agreement is not proof: these projects may have copied from each other. An
imported chip stays "listed by N projects" until someone dumps a real one.
Rules and reasons: docs/superpowers/specs/2026-12-27-chip-import-and-add-chip-design.md
"""
import argparse
import collections
import glob
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import chipdb  # noqa: E402

OUT_DIR = os.path.join(chipdb.DB_DIR, "chips", "spi-nand")
GEN_PREFIX = "imported-"
LINUX_DIR = "drivers/mtd/nand/spi"
UFPROG_DIR = "flash/nand/spi-nand"

# Projects that count as listing a chip: key -> (name shown to people, file link)
LISTERS = {
    "linux": ("Linux", f"https://github.com/torvalds/linux/blob/{{rev}}/{LINUX_DIR}/{{file}}"),
    "ufprog": ("ufprog", f"https://github.com/hackpascal/ufprog/blob/{{rev}}/{UFPROG_DIR}/{{file}}"),
    "xfel": ("xfel", "https://github.com/xboot/xfel/blob/{rev}/{file}"),
}
CHECKERS = {"minipro": "minipro", "imsprog": "IMSProg"}

# Linux ECC status function -> our profile, each compared by hand with
# chipdb.SCHEMES. A function missing here makes the chip raw only: the same bits
# mean "fixed" on one part and "data lost" on another, so it is never guessed.
ECC_PROFILES = {
    "NULL": "nand-generic2",                              # the core's default rule
    "macronix_ecc_get_status": "nand-generic2",
    "w25w35nxxjw_ecc_get_status": "nand-generic2",        # 3 = lost in several pages
    "gd5fxgq5xexxg_ecc_get_status": "nand-generic2",
    "f35sqa002g_ecc_get_status": "nand-generic2",
    "gd5fxgq4uexxg_ecc_get_status": "nand-generic2-max",
    "gd5fxgq4xa_ecc_get_status": "nand-generic2-max",
    "gd5fxgm9_ecc_get_status": "nand-generic2-max",
    "tx58cxgxsxraix_ecc_get_status": "nand-generic2-max",
    "w25nxxkv_kw_lv_lw_ecc_get_status": "nand-generic2-max",
    "xt26xxxd_ecc_get_status": "nand-generic2-max",
    "hyf1gq4_ecc_get_status": "nand-generic2-max",
    "pn26g0xa_ecc_get_status": "nand-generic2-max",
    "etron_ecc_get_status": "nand-generic2-max",
    "am_ecc_get_status": "nand-generic2-max",
    "micron_8_ecc_get_status": "nand-micron3",
    "issi_8_ecc_get_status": "nand-micron3",
    "fm25s01bi3_ecc_get_status": "nand-micron3",
    "gd5fxgq4ufxxg_ecc_get_status": "nand-gd-uc",
    "f35sqb002g_ecc_get_status": "nand-gd-uc",
    "fm25g01b_ecc_get_status": "nand-gd-uc",
    "xt26g0xc_ecc_get_status": "nand-xtx4",
    "xt26g0xa_ecc_get_status": "nand-xtx-g0xa",
}

# Why a chip is held back. Shown to people in the Studio.
REASONS = {
    "STACKED": "stacked chip with more than one die, which the board cannot select",
    "DIRECT_ID": "its ID is read in a way the board does not use",
    "LAYOUT": "the projects disagree on its layout",
    "VETO": "a cross-check disagrees on its layout",
    "ONE_PROJECT": "only one open project lists it",
    "SHARED_ID": "another chip with a different layout has the same ID",
    "NO_RAW": "its error correction cannot be switched off",
    "STARTUP": "needs a start-up step the firmware does not have yet",
    "TWO_PLANES": "has two planes, which needs a check against its datasheet",
    "NO_VOLTAGE": "its supply voltage is unknown",
    "VOLTAGE": "the sources disagree on its supply voltage",
}
# The voltage lists are matched by ID, and here they know a different part under it:
# minipro's C9 51 is HYF1GQ4I (1.8 V), while the projects mean HYF1GQ4U, and this
# maker's other U parts run at 3.3 V. Nobody states the voltage of the U part.
OTHER_PARTS_VOLTAGE = {(0xC9, 0x51)}
MFR_WINBOND = 0xEF              # Linux sets the buffer-read bit on every Winbond part

Rec = collections.namedtuple("Rec", "src name mfr dev dev2 page spare ppb blocks planes dies "
                                    "direct_id ecc flags file")
Check = collections.namedtuple("Check", "src mfr dev dev2 layout vcc_mv")


class ImportProblem(ValueError):
    """A source is missing or no longer looks the way this tool expects."""


# ---- Read the sources ---------------------------------------------------------
def _read(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError as e:
        raise ImportProblem(f"cannot read {path}: {e.strerror}") from None


def _strip_comments(text):
    return re.sub(r"/\*.*?\*/", "", text, flags=re.S)


def _hex_list(text):
    return [int(x, 16) for x in re.findall(r"0x[0-9A-Fa-f]+", text)]


def _third_byte(mfr, ids):
    """Parts with a 2-byte ID repeat it, so a third byte equal to the maker says nothing."""
    return ids[1] if len(ids) > 1 and ids[1] != mfr else None


def _all_parsed(what, found, expected):
    if not expected or found != expected:
        raise ImportProblem(f"{what}: understood {found} of {expected} chip entries; "
                            "its format may have changed, so nothing was imported")


def parse_linux(root):
    out, expected = [], 0
    for path in sorted(glob.glob(os.path.join(root, LINUX_DIR, "*.c"))):
        text = _strip_comments(_read(path))
        expected += len(re.findall(r'SPINAND_INFO\("', text))
        defs = {k: int(v, 16) for k, v in
                re.findall(r"#define\s+(\w+)\s+(0x[0-9A-Fa-f]+)\b", text)}
        num = lambda x: defs[x] if x in defs else int(x, 0)   # noqa: E731
        makers = {}
        for m in re.finditer(r"struct spinand_manufacturer \w+ = \{(.*?)\};", text, re.S):
            ident = re.search(r"\.id\s*=\s*(\w+)", m[1])
            table = re.search(r"\.chips\s*=\s*(\w+)", m[1])
            if ident and table:
                makers[table[1]] = num(ident[1])
        for tab in re.finditer(r"struct spinand_info (\w+)\[\]\s*=\s*\{(.*?)\n\};", text, re.S):
            for entry in re.split(r"(?=SPINAND_INFO\()", tab[2])[1:]:
                name = re.search(r'SPINAND_INFO\("([^"]+)"', entry)
                ident = re.search(r"SPINAND_ID\(\s*(\w+)\s*,([^)]*)\)", entry)
                org = re.search(r"NAND_MEMORG\(([^)]*)\)", entry)
                if not (name and ident and org and tab[1] in makers):
                    continue
                mfr = makers[tab[1]]
                ids = [num(x) for x in re.findall(r"\w+", ident[2])]
                g = [int(x) for x in re.findall(r"\d+", org[1])]
                ecc = re.search(r"SPINAND_ECCINFO\(\s*&?\w+,\s*(\w+)\s*\)", entry)
                out.append(Rec("linux", name[1], mfr, ids[0], _third_byte(mfr, ids),
                               g[1] + g[2], g[2], g[3], g[4], g[6], g[7] * g[8],
                               ident[1] == "SPINAND_READID_METHOD_OPCODE",
                               ecc[1] if ecc else None,
                               frozenset(re.findall(r"\bSPINAND_(\w+)", entry)),
                               os.path.basename(path)))
    _all_parsed("Linux", len(out), expected)
    return out


def parse_ufprog(root):
    paths = sorted(glob.glob(os.path.join(root, UFPROG_DIR, "*.c")))
    texts = {p: _strip_comments(_read(p)) for p in paths}
    orgs = {name: [int(x) for x in args.split(",")] for text in texts.values()
            for name, args in re.findall(r"nand_memorg (\w+) = SNAND_MEMORG\(([\d,\s]*)\)", text)}
    out, expected = [], 0
    for path, text in texts.items():
        expected += len(re.findall(r'SNAND_PART\("', text))
        for name, how, ident, org in re.findall(
                r'SNAND_PART\("([^"]+)",\s*SNAND_ID\((\w+),\s*([^)]*)\),\s*&(\w+)', text):
            ids = _hex_list(ident)
            if len(ids) < 2 or org not in orgs:
                continue
            main, spare, ppb, blocks, dies, planes = orgs[org]
            out.append(Rec("ufprog", name, ids[0], ids[1], _third_byte(ids[0], ids[1:]),
                           main + spare, spare, ppb, blocks, planes, dies,
                           how == "SNAND_ID_DIRECT", None, frozenset(), os.path.basename(path)))
    _all_parsed("ufprog", len(out), expected)
    return out


def parse_xfel(root):
    text = _strip_comments(_read(os.path.join(root, "spinand.c")))
    out = []
    for name, ident, org in re.findall(
            r'\{\s*"([^"]+)",\s*SPINAND_ID\(([^)]*)\),\s*([\d,\s]+)\}', text):
        ids = _hex_list(ident)
        main, spare, ppb, blocks, planes, dies = [int(x) for x in org.split(",") if x.strip()]
        out.append(Rec("xfel", name, ids[0], ids[1], _third_byte(ids[0], ids[1:]),
                       main + spare, spare, ppb, blocks, planes, dies, False, None,
                       frozenset(), "spinand.c"))
    _all_parsed("xfel", len(out), len(re.findall(r'\{\s*"[^"]+",\s*SPINAND_ID', text)))
    return out


def parse_minipro(root):
    text = _read(os.path.join(root, "infoic.xml"))
    section = re.search(r'<database\s+type="INFOIC2PLUS"(.*?)</database', text, re.S)
    out = []
    for entry in re.findall(r"<ic\s+(.*?)/>", section[1] if section else "", re.S):
        a = dict(re.findall(r'(\w+)="([^"]*)"', entry))
        ident = int(a["chip_id"], 16)
        # Type 6 is NAND; these packages are parallel parts, not SPI.
        if a["type"] != "6" or not ident or re.search(r"TSOP48|BGA(48|63|67|107)", a["name"]):
            continue
        raw = ident.to_bytes(3 if ident > 0xFFFF else 2, "big")
        out.append(Check("minipro", raw[0], raw[1], _third_byte(raw[0], raw[1:]),
                         (int(a["write_buffer_size"], 16), int(a["pages_per_block"], 16) & 0xFFFF,
                          int(a["page_size"], 16)),
                         {0x8: 3300, 0x6: 1800}.get(int(a["voltages"], 16) & 0xF)))
    if not out:
        raise ImportProblem("minipro: no SPI NAND entries found in infoic.xml")
    return out


def parse_imsprog(root):
    path = os.path.join(root, "IMSProg_programmer", "database", "IMSProg.Dat")
    try:
        with open(path, "rb") as fh:
            data = fh.read()
    except OSError as e:
        raise ImportProblem(f"cannot read {path}: {e.strerror}") from None
    size = 68                                  # 48-byte "type,maker,name" + 20 data bytes
    if not data or len(data) % size:
        raise ImportProblem("IMSProg: the database no longer has 68-byte records")
    out = []
    for at in range(0, len(data), size):
        kind = data[at:at + 48].split(b"\0")[0].split(b",")[0]
        b = data[at + 48:at + size]
        if kind == b"SPI_NAND":                # ID is stored last byte first
            out.append(Check("imsprog", b[2], b[1], _third_byte(b[2], (b[1], b[0])), None,
                             {0: 3300, 1: 1800}.get(b[19])))
    if not out:
        raise ImportProblem("IMSProg: no SPI NAND entries found")
    return out


def read_sources(root):
    at = lambda name: os.path.join(root, name)   # noqa: E731
    recs = parse_linux(at("linux")) + parse_ufprog(at("ufprog")) + parse_xfel(at("xfel"))
    return recs, parse_minipro(at("minipro")) + parse_imsprog(at("imsprog"))


# ---- Decide -------------------------------------------------------------------
def _layout(r):
    return (r.page, r.spare, r.ppb, r.blocks, r.planes)


def _geometry(r):
    return {"page_size": r.page, "spare_size": r.spare, "pages_per_block": r.ppb,
            "total_blocks": r.blocks * r.dies, "planes": r.planes}


def _group(recs):
    """One list of records per chip, keyed by (mfr, dev, dev2 or None)."""
    groups = collections.defaultdict(list)
    for r in recs:
        groups[(r.mfr, r.dev, r.dev2)].append(r)
    for key in [k for k in groups if k[2] is None]:
        twins = [k for k in groups if k[:2] == key[:2] and k[2] is not None]
        if len(twins) == 1:                    # a 2-byte listing of a 3-byte chip
            groups[twins[0]] += groups.pop(key)
    return groups


def _held_reason(key, members, groups, checks):
    """The first rule this chip breaks, or None."""
    r = members[0]
    layouts = {_layout(m) for m in members}
    flags = frozenset().union(*(m.flags for m in members))
    seen = [c.layout for c in checks if c.layout]
    volts = {c.vcc_mv for c in checks if c.vcc_mv}
    others = {_layout(m) for k, v in groups.items() if k != key and k[:2] == key[:2] for m in v}
    rules = (
        ("STACKED", any(m.dies > 1 for m in members)),
        ("DIRECT_ID", any(m.direct_id for m in members)),
        ("LAYOUT", len(layouts) > 1),
        ("VETO", any(x != (r.page, r.ppb, r.blocks) for x in seen)),
        ("ONE_PROJECT", len({m.src for m in members}) < 2),
        ("SHARED_ID", key[2] is None and bool(others - layouts)),
        ("NO_RAW", "NO_RAW_ACCESS" in flags),
        ("STARTUP", key[0] == MFR_WINBOND or "HAS_CR_FEAT_BIT" in flags),
        ("TWO_PLANES", r.planes > 1),
        ("NO_VOLTAGE", not volts),
        ("VOLTAGE", len(volts) > 1 or key[:2] in OTHER_PARTS_VOLTAGE),
    )
    return next((REASONS[name] for name, broken in rules if broken), None)


def _names(members, dev, taken):
    """(name, other names): Linux's name first, then ufprog's, then xfel's.

    Skips names in `taken`: Linux gives some 3.3 V and 1.8 V parts the same one."""
    names = []
    for src in LISTERS:
        for m in members:
            if m.src == src and m.name.upper() not in taken | {n.upper() for n in names}:
                names.append(m.name)
    if not names:
        names = [f"{members[0].name[:chipdb.NAME_MAX - 3]}-{dev:02X}"]
    return names[0], names[1:]


def _ecc_profile(members):
    rules = {ECC_PROFILES.get(m.ecc, "nand-raw") for m in members if m.src == "linux"}
    return rules.pop() if len(rules) == 1 else "nand-raw"


def _vendor(members):
    m = min(members, key=lambda m: list(LISTERS).index(m.src))
    stem = os.path.splitext(m.file)[0]
    stem = stem[len("vendor-"):] if stem.startswith("vendor-") else stem
    return {"fudanmicro": "fmsh", "alliance-memory": "alliancememory"}.get(stem, stem)


def sort_chips(recs, checks, hand_ids, taken=()):
    """-> (chips to import, chips held back), both sorted by ID.

    `hand_ids` are the (mfr, dev) pairs written by hand in db/chips/: those win,
    so they are in neither list. `taken` are names those entries already use."""
    groups, accepted, held = _group(recs), [], []
    taken = {n.upper() for n in taken}
    for key in sorted(groups, key=lambda k: (k[0], k[1], -1 if k[2] is None else k[2])):
        if key[:2] in hand_ids:
            continue
        members = groups[key]
        same = [c for c in checks if (c.mfr, c.dev) == key[:2]
                and (c.dev2 is None or key[2] is None or c.dev2 == key[2])]
        name, aliases = _names(members, key[1], taken)
        taken |= {n.upper() for n in [name, *aliases]}
        listers = [s for s in LISTERS if any(m.src == s for m in members)]
        chip = {"name": name, "aliases": aliases, "mfr": key[0], "dev": key[1], "dev2": key[2],
                "listed_by": [LISTERS[s][0] for s in listers],
                "files": [(s, f) for s in listers
                          for f in sorted({m.file for m in members if m.src == s})]}
        why = _held_reason(key, members, groups, same)
        if why:
            claims = {LISTERS[m.src][0]: _geometry(m) for m in reversed(members)}
            held.append(dict(chip, reason=why, claims={n: claims[n] for n in chip["listed_by"]}))
            continue
        accepted.append(dict(
            chip, vendor=_vendor(members), geometry=_geometry(members[0]),
            profile=_ecc_profile(members), vcc_mv=next(c.vcc_mv for c in same if c.vcc_mv),
            vcc_from=[CHECKERS[s] for s in CHECKERS if any(c.src == s and c.vcc_mv for c in same)]))
    return accepted, held


def hand_written(db_root=chipdb.DB_DIR):
    """-> (spi-nand IDs, all names) of the chips this importer does not write."""
    import yaml
    ids, names = set(), set()
    for path in glob.glob(os.path.join(db_root, "chips", "**", "*.yml"), recursive=True):
        if os.path.basename(path).startswith(GEN_PREFIX):
            continue
        with open(path) as fh:
            for name, body in (yaml.safe_load(fh) or {}).items():
                names |= {name, *(body.get("aliases") or [])}
                if body.get("family") == "spi-nand":
                    ids.add((body["id"]["mfr"], body["id"]["dev"]))
    return ids, names


# ---- Write --------------------------------------------------------------------
def git_rev(path):
    try:
        return subprocess.check_output(["git", "-C", path, "rev-parse", "HEAD"], text=True,
                                       stderr=subprocess.DEVNULL).strip()
    except (OSError, subprocess.CalledProcessError):
        return "unknown"


def _quote(s):
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _inline(geometry):
    return "{" + ", ".join(f"{k}: {v}" for k, v in geometry.items()) + "}"


def _links(chip, revs):
    return _quote(" ".join(LISTERS[s][1].format(rev=revs[s], file=f) for s, f in chip["files"]))


HEADER = """\
# AUTO-GENERATED by tools/import_spinand.py. Do not edit: re-run the importer.
# Facts only (ID, sizes, voltage), each with a link to where it came from.
"""


def render_chips(chips, revs):
    lines = [HEADER + "# To correct a chip, write it in its own db/chips/ file; that one wins."]
    for c in chips:
        dev2 = f", dev2: 0x{c['dev2']:02X}" if c["dev2"] is not None else ""
        lines += [f"{_quote(c['name'])}:",
                  f"  id: {{mfr: 0x{c['mfr']:02X}, dev: 0x{c['dev']:02X}{dev2}}}",
                  "  family: spi-nand",
                  f"  profile: {c['profile']}",
                  f"  geometry: {_inline(c['geometry'])}",
                  f"  vcc_mv: {c['vcc_mv']}",
                  "  resident: false",
                  f"  listed_by: [{', '.join(c['listed_by'])}]"]
        if c["aliases"]:
            lines.append(f"  aliases: [{', '.join(map(_quote, c['aliases']))}]")
        lines += [f"  source: {_links(c, revs)}",
                  f"  notes: \"voltage from {' and '.join(c['vcc_from'])}; not confirmed by a dump\""]
    return "\n".join(lines) + "\n"


def render_held(held, revs):
    lines = [HEADER + "# Chips NOT in the database, and why. Nothing loads these as usable chips."]
    for h in held:
        ident = [h["mfr"], h["dev"]] + ([h["dev2"]] if h["dev2"] is not None else [])
        lines += [f"- name: {_quote(h['name'])}",
                  f"  id: [{', '.join(f'0x{b:02X}' for b in ident)}]",
                  f"  reason: {_quote(h['reason'])}"]
        if h["aliases"]:
            lines.append(f"  aliases: [{', '.join(map(_quote, h['aliases']))}]")
        lines.append("  claims:")
        lines += [f"    {who}: {_inline(g)}" for who, g in h["claims"].items()]
        lines.append(f"  source: {_links(h, revs)}")
    return "\n".join(lines) + "\n"


def main(argv=None):
    ap = argparse.ArgumentParser(description="Import SPI NAND chips that open projects agree on.")
    ap.add_argument("sources", help="folder holding linux, ufprog, xfel, minipro and imsprog")
    ap.add_argument("--out", default=OUT_DIR)
    ap.add_argument("--held", default=chipdb.HELD_BACK_PATH)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--verbose", "-v", action="store_true", help="list the chips held back")
    a = ap.parse_args(argv)
    try:
        recs, checks = read_sources(a.sources)
    except ImportProblem as e:
        print(f"[!] {e}")
        return 1
    accepted, held = sort_chips(recs, checks, *hand_written())

    raw_only = sum(c["profile"] == "nand-raw" for c in accepted)
    low = sum(c["vcc_mv"] < chipdb.LOW_VCC_MV for c in accepted)
    print(f"[+] {len(accepted)} chips to import ({low} at 1.8 V, {raw_only} raw only), "
          f"{len(held)} held back:")
    for why, n in collections.Counter(h["reason"] for h in held).most_common():
        print(f"    {n:4}  {why}")
    if a.verbose:
        for h in held:
            print(f"    hold {h['name']}: {h['reason']}")
    if a.dry_run:
        return 0

    revs = {s: git_rev(os.path.join(a.sources, s)) for s in LISTERS}
    by_vendor = collections.defaultdict(list)
    for c in accepted:
        by_vendor[c["vendor"]].append(c)
    os.makedirs(a.out, exist_ok=True)
    os.makedirs(os.path.dirname(os.path.abspath(a.held)), exist_ok=True)
    for old in glob.glob(os.path.join(a.out, GEN_PREFIX + "*.yml")):
        os.remove(old)
    for vendor, chips in sorted(by_vendor.items()):
        with open(os.path.join(a.out, f"{GEN_PREFIX}{vendor}.yml"), "w") as fh:
            fh.write(render_chips(chips, revs))
    with open(a.held, "w") as fh:
        fh.write(render_held(held, revs))
    print(f"[+] wrote {a.out} and {a.held}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
