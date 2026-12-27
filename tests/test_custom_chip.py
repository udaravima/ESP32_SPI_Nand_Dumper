"""A chip added in the Studio must mean the same thing to the Python tools."""
import json
import shutil
import subprocess
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
import yaml

from tools import chipdb

pytestmark = pytest.mark.skipif(not shutil.which("node"), reason="needs node")

GOOD = {"name": "MY-CHIP", "id": [0xC8, 0x99], "page_size": 2112, "spare_size": 64,
        "pages_per_block": 64, "total_blocks": 1024, "planes": 1, "vcc_mv": 3300,
        "profile": "nand-raw", "datasheet": "https://example.com/my-chip.pdf"}


def studio(chips):
    """What the Studio makes of these chips: problems, blob and file text."""
    script = """
import { readFileSync } from "node:fs";
import { buildBlob, checkChip, shareUrl, toYaml } from "./web/custom_chip.js";
import { toHex } from "./web/protocol.js";
const { nand_templates: t, blob_fields: f } = JSON.parse(readFileSync("web/chips_catalog.json", "utf8"));
const chips = JSON.parse(readFileSync(0, "utf8"));
console.log(JSON.stringify(chips.map((c) => {
  const problems = checkChip(c, t);
  const usable = !problems.length && c.vcc_mv !== null;
  return { problems, blob: usable ? toHex(buildBlob(c, t, f)) : null, yaml: toYaml([c]),
    share: shareUrl(c) };
})));"""
    done = subprocess.run(["node", "--input-type=module", "-e", script], input=json.dumps(chips),
                          text=True, capture_output=True, check=True, cwd=chipdb.REPO)
    return json.loads(done.stdout)


def python_flat(text, tmp_path, name="MY-CHIP"):
    """The chip as the Python tools see it once its file is copied into db/chips/."""
    root = tmp_path / "db"
    shutil.copytree(chipdb.DB_DIR, root)
    (root / "chips" / "mine.yml").write_text(text, encoding="utf-8")
    flat = chipdb.flatten(chipdb.load_db(str(root)), name)
    chipdb.check_flat(flat)
    return flat


@pytest.mark.parametrize("change", [
    {}, {"id": [0xC8, 0x99, 0x7F]}, {"vcc_mv": 1800}, {"name": 'odd "name" # 1'},
    {"profile": "micron", "page_size": 2176, "spare_size": 128, "planes": 2, "total_blocks": 2048},
])
def test_a_downloaded_chip_gives_python_the_profile_the_studio_armed(change, tmp_path):
    chip = {**GOOD, **change}
    (out,) = studio([chip])
    assert out["problems"] == []
    flat = python_flat(out["yaml"], tmp_path, chip["name"])
    assert chipdb.pack_blob(flat).hex() == out["blob"]


def test_unknown_voltage_is_refused_by_python_instead_of_becoming_3v3(tmp_path):
    (out,) = studio([{**GOOD, "vcc_mv": None}])
    with pytest.raises(chipdb.ChipDBError, match="supply voltage is not known"):
        python_flat(out["yaml"], tmp_path)


def test_the_studio_refuses_every_layout_the_python_tools_refuse():
    values = {"page_size": [2112, 2048, 64, 4352, 8448], "spare_size": [0, 64, 256, 4096],
              "pages_per_block": [0, 60, 64, 128], "total_blocks": [0, 1023, 1024, 65536],
              "planes": [0, 1, 2, 3], "profile": ["nand-raw", "micron", "dosilicon"]}
    chips = [{**GOOD, "page_size": p, "spare_size": s, "pages_per_block": b, "total_blocks": n,
              "planes": pl, "profile": pr}
             for p in values["page_size"] for s in values["spare_size"]
             for b in values["pages_per_block"] for n in values["total_blocks"]
             for pl in values["planes"] for pr in values["profile"]]
    db = chipdb.load_db()
    accepted = 0
    for chip, out in zip(chips, studio(chips)):
        entry = {"id": {"mfr": 0xC8, "dev": 0x99}, "family": "spi-nand", "profile": chip["profile"],
                 "datasheet": "x", "geometry": {k: chip[k] for k in (
                     "page_size", "spare_size", "pages_per_block", "total_blocks", "planes")}}
        try:
            chipdb.check_flat(chipdb.flatten({**db, "chips": {"MY-CHIP": entry}}, "MY-CHIP"))
        except chipdb.ChipDBError as err:
            assert out["problems"], f"the Studio accepts {chip}, Python says: {err}"
        else:
            accepted += not out["problems"]
    assert accepted > 5


def test_a_shared_chip_reaches_the_maintainer_intact(tmp_path):
    """The link fills in our issue form, and the text in it works in db/chips/ as it is."""
    chip = {**GOOD, "name": 'odd "name" & 100% #1+', "vcc_mv": 1800}
    (out,) = studio([chip])
    link = urlsplit(out["share"])
    assert link.netloc == "github.com" and link.path.endswith("/ESP32_SPI_Nand_Dumper/issues/new")
    query = {key: value for key, (value,) in parse_qs(link.query, strict_parsing=True).items()}
    template = Path(chipdb.REPO, ".github", "ISSUE_TEMPLATE", query.pop("template"))
    form = yaml.safe_load(template.read_text("utf-8"))
    assert chip["name"] in query.pop("title")
    fields = {f["id"]: f for f in form["body"] if "id" in f}
    assert set(query) <= set(fields)  # GitHub ignores a value whose field does not exist
    flat = python_flat(query["chip"], tmp_path, chip["name"])
    assert chipdb.pack_blob(flat).hex() == out["blob"]
