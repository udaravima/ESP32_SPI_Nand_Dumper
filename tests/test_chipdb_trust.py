"""How far a chip entry can be trusted: evidence fields and the raw-only rule."""
import copy
import re

import pytest

from tools import chipdb

OK, CORR, REFRESH, UNCOR = chipdb.OK, chipdb.CORR, chipdb.CORR_REFRESH, chipdb.UNCOR


@pytest.fixture
def db():
    return copy.deepcopy(chipdb.load_db())


def add_chip(db, **over):
    db["chips"]["TESTCHIP"] = dict({
        "id": {"mfr": 0xC8, "dev": 0x99}, "family": "spi-nand", "profile": "nand-raw",
        "geometry": {"page_size": 2112, "spare_size": 64, "pages_per_block": 64,
                     "total_blocks": 1024, "planes": 1},
        "vcc_mv": 3300, "source": "https://example.com/chip"}, **over)
    return chipdb.flatten(db, "TESTCHIP")


@pytest.mark.parametrize("scheme, first_four", [
    ("generic2", [OK, CORR, UNCOR, UNCOR]),
    ("generic2_max", [OK, CORR, UNCOR, REFRESH]),   # 3 = fixed, but at the limit
    ("raw", [UNCOR] * 4),                           # rule unknown: never call a read clean
])
def test_what_each_two_bit_ecc_scheme_means(scheme, first_four):
    shift, mask, ecc_map = chipdb.expand_scheme({"scheme": scheme})
    assert (shift, mask, ecc_map) == (4, 0x3, first_four + [UNCOR] * 12)


def test_raw_only_chip_is_flagged_and_accepted_as_a_profile(db):
    flat = add_chip(db)
    assert flat["raw_only"] is True
    assert chipdb.check_flat(flat) == []
    assert chipdb.unpack_blob(chipdb.pack_blob(flat))["name"] == "TESTCHIP"


def test_evidence_defaults_to_nothing_known(db):
    flat = add_chip(db, profile="nand-generic2")
    assert (flat["listed_by"], flat["confirmed"], flat["raw_only"]) == ([], "", False)


def test_evidence_is_carried_from_the_chip_file(db):
    flat = add_chip(db, listed_by=["Linux", "xfel"], confirmed="full dump, two reads equal")
    assert flat["listed_by"] == ["Linux", "xfel"]
    assert flat["confirmed"] == "full dump, two reads equal"


def test_only_the_chip_we_really_dumped_is_confirmed(db):
    confirmed = [n for n in db["chips"] if chipdb.flatten(db, n)["confirmed"]]
    assert confirmed == ["MT29F2G01ABAGD"]


@pytest.mark.parametrize("vcc_mv, low", [(1800, True), (2500, True), (3000, False), (3300, False)])
def test_low_voltage_parts_are_recognised(db, vcc_mv, low):
    assert chipdb.is_low_voltage(add_chip(db, vcc_mv=vcc_mv)) is low


def test_evidence_does_not_change_what_the_device_receives(db):
    header = open(chipdb.REPO + "/test/test_profile/golden_blobs.h").read()
    body = re.search(r"GOLDEN_MT29F2G01ABAGD\[[^{]*\{([^}]*)\}", header).group(1)
    golden = bytes(int(x, 16) for x in re.findall(r"0x[0-9A-Fa-f]{2}", body))
    assert chipdb.pack_blob(chipdb.flatten(db, "MT29F2G01ABAGD")) == golden


def test_a_name_used_twice_in_one_file_is_an_error(tmp_path):
    # Plain YAML keeps the last one and drops the other without a word.
    (tmp_path / "twins.yml").write_text("SAME: {vcc_mv: 3300}\nSAME: {vcc_mv: 1800}\n")
    with pytest.raises(chipdb.ChipDBError, match="SAME: defined twice"):
        chipdb._load_dir(str(tmp_path))
