"""Browser tests for OpenFlash Studio (web/): real Chrome, real mouse clicks.

They drive the page the way a person does, through tools/studio_server.py, and
use tests/fake_chip.py where a board is needed. Locally they are skipped when
Playwright or Chrome is missing; in CI that is an error, not a skip.
"""
import json
import os
import pathlib
import re
import struct
import threading

import pytest

if not os.environ.get("CI"):
    pytest.importorskip("playwright", reason="pip install playwright to run the browser tests")
from playwright.sync_api import Error as PlaywrightError, expect, sync_playwright  # noqa: E402

from tests.fake_chip import STATE_UNKNOWN, FakeChip  # noqa: E402
from tools import studio_server  # noqa: E402

REPO = pathlib.Path(__file__).resolve().parent.parent
TABS = ["identify", "dump", "hex", "verify", "triage", "uart"]
PAGE, MAIN, PPB = 2176, 2048, 64


@pytest.fixture(scope="module")
def studio_url():
    srv = studio_server.StudioBridgeServer(("127.0.0.1", 0), REPO / "web")
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.bind_port}/"
    srv.shutdown()
    srv.server_close()


@pytest.fixture(scope="module")
def browser():
    with sync_playwright() as pw:
        found = None
        for options in ({"channel": "chrome"}, {}):
            try:
                found = pw.chromium.launch(**options)
                break
            except PlaywrightError as err:
                reason = str(err).splitlines()[0]
        if found is None:
            if os.environ.get("CI"):
                pytest.fail(f"CI needs Chrome for the browser tests: {reason}")
            pytest.skip(f"Chrome not available: {reason}")
        yield found
        found.close()


@pytest.fixture
def page(browser, studio_url):
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    context.set_default_timeout(5000)
    pg = context.new_page()
    crashes = []
    pg.on("pageerror", lambda err: crashes.append(str(err)))
    # Playwright only intercepts file pickers while someone listens, and does not wait
    # for that to take effect: without this, a quick key press can beat it.
    pg.on("filechooser", lambda _: None)
    pg.goto(studio_url)
    expect(pg.locator("#status")).to_contain_text("Companion Bridge")
    expect(pg.locator("#db-tbody tr").first).to_be_visible()
    yield pg
    context.close()
    assert crashes == []


def upload(name, content):
    if not isinstance(content, bytes):
        content = json.dumps(content).encode()
    return {"name": name, "mimeType": "application/octet-stream", "buffer": content}


def choose_files(page, button, *files):
    """Click a button that opens the file picker, and pick `files` in it."""
    with page.expect_file_chooser() as chooser:
        page.click(button)
    chooser.value.set_files(list(files))


# ---- The controls respond at all ----

def test_mouse_clicks_reach_the_controls_of_every_tab(page):
    blocked = {}
    for tab in TABS:
        page.click(f"#tab-{tab}")
        blocked[tab] = page.evaluate(
            """(tab) => {
              const panel = document.getElementById('panel-' + tab);
              const missed = [];
              for (const el of panel.querySelectorAll('button, input, select, canvas')) {
                if (!el.getClientRects().length || el.closest('tbody')) continue;
                el.scrollIntoView({ block: 'center' });
                const b = el.getBoundingClientRect();
                const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
                if (!panel.contains(hit)) missed.push(el.id || el.textContent.trim());
              }
              return missed;
            }""", tab)
    assert blocked == {tab: [] for tab in TABS}


@pytest.mark.parametrize("button", ["#btn-connect", ".seg-btn[aria-pressed=true]"])
def test_blue_buttons_stay_readable_under_the_mouse(page, button):
    background = "el => getComputedStyle(el).backgroundColor"
    target = page.locator(button)
    page.mouse.move(0, 0)
    resting = target.evaluate(background)
    target.hover()
    page.wait_for_timeout(300)  # let any colour transition finish
    assert target.evaluate(background) == resting


def test_load_bin_button_opens_the_chosen_file(page):
    choose_files(page, "#btn-load-file", upload("mine.bin", b"\x41" * 4096))
    expect(page.locator("#active-file-badge")).to_have_text("mine.bin (4 KiB)")


def test_add_dumps_button_fills_the_repair_slots(page):
    # Reached by keyboard so this test does not depend on the mouse-click one.
    page.focus("#tab-identify")
    for _ in range(3):
        page.keyboard.press("ArrowRight")
    page.focus("#btn-add-repair")
    with page.expect_file_chooser() as chooser:
        page.keyboard.press("Enter")
    chooser.value.set_files([upload("a.bin", b"\x41" * 64), upload("b.bin", b"\x42" * 64)])
    expect(page.locator("#repair-list li")).to_have_count(2)


# ---- Helpers for the data tests ----

@pytest.fixture
def chip():
    fake = FakeChip()  # MT29F2G01ABAGD cut down to 4 blocks = 256 pages
    yield fake
    fake.close()


def connect(page, chip):
    page.click("#btn-bridge")
    page.fill("#bridge-tcp-host", "127.0.0.1")
    page.fill("#bridge-tcp-port", str(chip.port))
    page.click("#btn-bridge-tcp")
    expect(page.locator("#conn-pill")).to_contain_text("WiFi TCP")
    expect(page.locator("#btn-dump")).to_be_enabled()
    expect(page.locator("#bridge-dialog")).to_be_hidden()


def saved(page, button):
    """Click a download button and return the bytes the user would get."""
    with page.expect_download() as download:
        page.click(button)
    return pathlib.Path(download.value.path()).read_bytes()


def geometry(pages, blocks=4, **extra):
    return {"page_size": PAGE, "spare_size": PAGE - MAIN, "pages_per_block": PPB,
            "total_blocks": blocks, "total_pages": pages, "mfr_id": 0x2C, "dev_id": 0x24, **extra}


def dump_files(name, data, meta=None, bad_pages=None):
    files = [upload(name, data)]
    if meta is not None:
        files.append(upload(f"{name}.meta.json", meta))
    if bad_pages is not None:
        files.append(upload(f"{name}.badpages.json", {"bad_pages": bad_pages}))
    return files


def range_dump(chip, start, count, broken):
    """Chip pages start..start+count, with page `broken` (counted in the file) ruined."""
    data = bytearray(b"".join(chip.page(p) for p in range(start, start + count)))
    data[broken * PAGE:broken * PAGE + 4] = b"\xde\xad\xbe\xef"
    return bytes(data)


def page_number_at(data, index):
    return struct.unpack_from("<I", data, index * PAGE)[0]


# ---- Carving firmware out of a raw NAND dump ----

def nand_with_squashfs(size=10_000):
    image = bytearray(i * 7 % 251 for i in range(size))
    image[:4] = b"hsqs"
    struct.pack_into("<Q", image, 40, size)
    spare = b"\xff" + b"\xee" * (PAGE - MAIN - 1)
    padded = bytes(image).ljust(PPB * MAIN, b"\xff")
    raw = b"".join(padded[i:i + MAIN] + spare for i in range(0, len(padded), MAIN))
    return bytes(image), raw


def open_nand_with_squashfs(page):
    image, raw = nand_with_squashfs()
    choose_files(page, "#btn-load-file", *dump_files("n.bin", raw, {"geometry": geometry(PPB, 1)}))
    expect(page.locator("#status")).to_contain_text("Loaded n.bin")
    page.click("#tab-triage")
    return image, raw


def test_carve_full_leaves_spare_bytes_out(page):
    image, _ = open_nand_with_squashfs(page)
    assert saved(page, "#sigs-tbody button:has-text('Carve full')") == image


def test_carve_dialog_opened_from_a_signature_leaves_spare_bytes_out(page):
    image, _ = open_nand_with_squashfs(page)
    page.click("#sigs-tbody button:has-text('Carve…')")
    assert saved(page, "#btn-carve-dl") == image


def test_custom_carve_can_still_cut_raw_bytes(page):
    _, raw = open_nand_with_squashfs(page)
    page.click("#btn-custom-carve")
    page.fill("#carve-length", str(PAGE))
    assert saved(page, "#btn-carve-dl") == raw[:PAGE]


# ---- Heal ----

def heal_loaded_dump(page, chip, data, meta, bad_pages):
    connect(page, chip)
    choose_files(page, "#btn-load-file", *dump_files("r.bin", data, meta, bad_pages))
    expect(page.locator("#status")).to_contain_text("Loaded r.bin")
    page.click("#tab-dump")
    page.click("#btn-heal")
    expect(page.locator("#status")).to_contain_text(re.compile("^(Heal complete|Heal interrupted|Cannot heal)"))
    return saved(page, "#btn-dl-bin")


def test_heal_fetches_the_right_page_of_a_range_dump(page, chip):
    data = range_dump(chip, 64, 64, broken=3)
    healed = heal_loaded_dump(page, chip, data, {"geometry": geometry(64), "start_page": 64}, [3])
    assert page_number_at(healed, 3) == 67


def test_heal_refuses_a_partial_dump_that_does_not_say_where_it_starts(page, chip):
    data = range_dump(chip, 64, 64, broken=3)
    after = heal_loaded_dump(page, chip, data, {"geometry": geometry(64)}, [3])
    assert after == data
    expect(page.locator("#status")).to_contain_text("start_page")


def test_saving_metadata_does_not_invent_a_start_page(page, chip):
    data = range_dump(chip, 64, 64, broken=3)
    choose_files(page, "#btn-load-file", *dump_files("r.bin", data, {"geometry": geometry(64)}, [3]))
    expect(page.locator("#status")).to_contain_text("Loaded r.bin")
    page.click("#tab-dump")
    assert "start_page" not in json.loads(saved(page, "#btn-dl-meta"))


def test_heal_refuses_a_dump_of_a_different_chip(page, chip):
    data = range_dump(chip, 0, 256, broken=3)
    after = heal_loaded_dump(page, chip, data, {"geometry": geometry(256, mfr_id=0xEF, dev_id=0xAA)}, [3])
    assert after == data
    expect(page.locator("#status")).to_contain_text("different chip")


# ---- Health of repaired and reopened dumps ----

def compare(page, *files):
    page.click("#tab-verify")
    choose_files(page, "#btn-add-repair", *files)
    page.click("#btn-run-repair")
    page.click("#btn-load-repaired")
    expect(page.locator("#active-file-badge")).to_contain_text("repaired.bin")


def flip(data, *offsets):
    out = bytearray(data)
    for off in offsets:
        out[off] ^= 0xFF
    return bytes(out)


BLANK = b"\xff" * (PAGE * PPB)
BLANK_META = {"geometry": geometry(PPB, 1)}


def test_repaired_dump_lists_the_pages_it_could_not_resolve(page):
    compare(page, *dump_files("a.bin", flip(BLANK, 10, 2 * PAGE + 5), BLANK_META), upload("b.bin", BLANK))
    expect(page.locator("#ver-bad")).to_have_text("2 unresolved after repair (0, 2)")
    expect(page.locator("#heatmap-caption")).to_contain_text("(repaired, not CRC-verified)")


def test_dump_merged_by_vote_is_not_called_crc_ok_even_after_saving_and_reopening(page):
    compare(page, *dump_files("a.bin", flip(BLANK, 10), BLANK_META),
            upload("b.bin", BLANK), upload("c.bin", BLANK))
    expect(page.locator("#ver-bad")).to_have_text("0 unresolved (merged by vote, not CRC-verified)")
    page.click("#tab-dump")
    data, meta = saved(page, "#btn-dl-bin"), json.loads(saved(page, "#btn-dl-meta"))
    choose_files(page, "#btn-load-file", *dump_files("again.bin", data, meta))
    expect(page.locator("#active-file-badge")).to_contain_text("again.bin")
    expect(page.locator("#ver-bad")).not_to_contain_text("CRC OK")


def test_repair_from_crc_good_pages_is_called_crc_ok(page):
    compare(page, *dump_files("a.bin", flip(BLANK, 10), BLANK_META, [0]),
            *dump_files("b.bin", flip(BLANK, 2 * PAGE), None, [2]))
    expect(page.locator("#ver-bad")).to_have_text("0 (all pages CRC OK)")


def test_page_that_failed_crc_in_every_copy_stays_bad_after_a_vote(page):
    copies = [flip(BLANK, 5 * PAGE + i) for i in range(3)]  # each byte has a 2:1 majority
    compare(page, *dump_files("a.bin", copies[0], BLANK_META, [5]),
            *dump_files("b.bin", copies[1], None, [5]), *dump_files("c.bin", copies[2], None, [5]))
    expect(page.locator("#ver-bad")).to_have_text("1 unresolved after repair (5)")
    expect(page.locator("#btn-dl-bad")).to_be_enabled()


def test_healing_a_repaired_range_dump_fetches_the_right_page(page, chip):
    connect(page, chip)
    meta = {"geometry": geometry(64), "start_page": 64}
    good = range_dump(chip, 64, 64, broken=9)
    compare(page, *dump_files("a.bin", flip(good, 3 * PAGE), meta), *dump_files("b.bin", good, meta))
    page.click("#tab-dump")
    page.click("#btn-heal")
    expect(page.locator("#status")).to_contain_text("Heal complete: 1/1")
    assert page_number_at(saved(page, "#btn-dl-bin"), 3) == 67


def test_clean_dump_from_the_cli_is_shown_as_crc_ok(page):
    meta = {**BLANK_META, "page_crc": True, "bad_page_count": 0, "truncated": False}
    choose_files(page, "#btn-load-file", *dump_files("cli.bin", BLANK, meta))
    expect(page.locator("#ver-bad")).to_have_text("0 (all pages CRC OK)")


# ---- The chip on screen is the chip on the board ----

def arm(page, name):
    page.click("#tab-identify")
    page.fill("#db-search", name)
    page.click("#db-tbody button")
    page.click("#btn-dlg-stage-arm")
    expect(page.locator("#status")).to_contain_text("Armed")


def range_peek(page):
    page.click("#tab-dump")
    page.click("#btn-range")
    expect(page.locator("#status")).to_contain_text("Capture complete")


def test_armed_profile_is_forgotten_when_another_chip_connects(page, chip):
    chip.swap("DS35Q1GA", STATE_UNKNOWN)
    connect(page, chip)
    arm(page, "DS35Q1GA")
    expect(page.locator("#chip-name")).to_have_text("DS35Q1GA")
    page.click("#btn-connect")  # disconnect
    chip.swap("MT29F2G01ABAGD")
    connect(page, chip)
    expect(page.locator("#chip-name")).to_have_text("MT29F2G01ABAGD")
    range_peek(page)
    assert json.loads(saved(page, "#btn-dl-meta"))["profile"] == {"name": "MT29F2G01ABAGD"}


def test_a_dump_keeps_its_own_chip_name_after_the_board_gets_another_chip(page, chip):
    connect(page, chip)
    range_peek(page)
    chip.swap("DS35Q1GA")
    page.click("#tab-identify")
    page.click("#btn-ident-refresh")
    expect(page.locator("#chip-name")).to_have_text("DS35Q1GA")
    page.click("#tab-dump")
    assert json.loads(saved(page, "#btn-dl-meta"))["profile"] == {"name": "MT29F2G01ABAGD"}


def test_unknown_chip_does_not_borrow_the_geometry_of_the_loaded_dump(page, chip):
    connect(page, chip)
    range_peek(page)
    chip.swap("DS35Q1GA", STATE_UNKNOWN)
    page.click("#tab-identify")
    page.click("#btn-ident-refresh")
    expect(page.locator("#chip-state")).to_have_text("unknown")
    expect(page.locator("#chip-geom")).to_have_text("—")


# ---- Losing the link in the middle of a dump ----

def start_dump(page, passes="1"):
    page.click("#tab-dump")
    page.select_option("#dump-copies", passes)
    page.click("#btn-dump")


def test_pages_received_before_the_link_dropped_are_kept(page, chip):
    chip.die_at = 200
    chip.bad_pages = {17}
    connect(page, chip)
    start_dump(page)
    expect(page.locator("#status")).to_contain_text("kept 200 of 256 pages")
    assert saved(page, "#btn-dl-bin") == b"".join(chip.page(p) for p in range(200))
    meta = json.loads(saved(page, "#btn-dl-meta"))
    assert (meta["truncated"], meta["bad_page_count"]) == (True, 1)


def test_incomplete_dump_is_never_called_all_ok(page, chip):
    chip.die_at = 200
    connect(page, chip)
    start_dump(page)
    expect(page.locator("#status")).to_contain_text("kept 200 of 256 pages")
    expect(page.locator("#ver-bad")).to_have_text("0 in the pages received (incomplete dump)")
    expect(page.locator("#heatmap-caption")).to_contain_text("incomplete dump")
    data, meta = saved(page, "#btn-dl-bin"), json.loads(saved(page, "#btn-dl-meta"))
    choose_files(page, "#btn-load-file", *dump_files("again.bin", data, meta))
    expect(page.locator("#active-file-badge")).to_contain_text("again.bin")
    expect(page.locator("#ver-bad")).to_have_text("0 in the pages received (incomplete dump)")


def test_a_finished_pass_is_preferred_over_the_pass_that_broke(page, chip):
    chip.die_at, chip.healthy_dumps = 200, 1
    connect(page, chip)
    start_dump(page, passes="2")
    expect(page.locator("#status")).to_contain_text("Dump failed")
    assert len(saved(page, "#btn-dl-bin")) == 256 * PAGE


def test_a_broken_dump_does_not_replace_a_longer_one(page, chip):
    chip.die_at, chip.healthy_dumps = 10, 1
    connect(page, chip)
    start_dump(page)
    expect(page.locator("#status")).to_contain_text("Capture complete")
    page.click("#btn-dump")
    expect(page.locator("#status")).to_contain_text("Dump failed")
    assert len(saved(page, "#btn-dl-bin")) == 256 * PAGE


def test_a_broken_dump_of_another_chip_is_kept_even_if_shorter(page, chip):
    chip.die_at, chip.healthy_dumps = 200, 1
    connect(page, chip)
    start_dump(page)
    expect(page.locator("#status")).to_contain_text("Capture complete")
    chip.swap("DS35Q1GA")
    page.click("#tab-identify")
    page.click("#btn-ident-refresh")
    expect(page.locator("#chip-name")).to_have_text("DS35Q1GA")
    start_dump(page)
    expect(page.locator("#status")).to_contain_text("kept 200 of 256 pages")
    assert len(saved(page, "#btn-dl-bin")) == 200 * 2112


# ---- The settings on screen are the settings used ----

def test_changed_clock_is_flagged_and_used_by_the_next_dump(page, chip):
    connect(page, chip)
    page.click("#tab-dump")
    expect(page.locator("#cfg-dirty")).to_be_hidden()
    page.select_option("#cfg-clock", "10000000")
    expect(page.locator("#cfg-dirty")).to_be_visible()
    start_dump(page)
    expect(page.locator("#status")).to_contain_text("Capture complete")
    expect(page.locator("#cfg-dirty")).to_be_hidden()
    assert chip.dumps[-1]["clock_hz"] == 10_000_000


def test_preset_is_used_by_the_next_dump(page, chip):
    connect(page, chip)
    page.click("#tab-dump")
    page.click("text=Fast 10 MHz Raw")
    start_dump(page)
    expect(page.locator("#status")).to_contain_text("Capture complete")
    assert chip.dumps[-1]["clock_hz"] == 10_000_000


def test_changed_clock_is_used_by_heal(page, chip):
    chip.bad_pages = {17}
    connect(page, chip)
    start_dump(page)
    expect(page.locator("#status")).to_contain_text("Capture complete")
    page.select_option("#cfg-clock", "2000000")
    page.click("#btn-heal")
    expect(page.locator("#status")).to_contain_text("Heal complete: 1/1")
    assert chip.dumps[-1] == {"cmd": "X", "pages": [17], "clock_hz": 2_000_000, "ecc": False}


# ---- Chips that came from other projects ----

def find_chip(page, query):
    page.click("#tab-identify")
    page.fill("#db-search", query)
    return page.locator("#db-tbody tr")


def test_unknown_imported_chip_is_matched_and_armed(page, chip):
    chip.swap("MX35LF1GE4AB", STATE_UNKNOWN)
    connect(page, chip)
    page.click("#tab-identify")
    page.click("#btn-auto-match")
    expect(page.locator("#chip-dlg-title")).to_have_text("MX35LF1GE4AB")
    page.click("#btn-dlg-stage-arm")
    expect(page.locator("#status")).to_contain_text("Armed MX35LF1GE4AB")
    expect(page.locator("#chip-name")).to_have_text("MX35LF1GE4AB")
    range_peek(page)


@pytest.mark.parametrize("name, evidence", [
    ("MT29F2G01ABAGD", "Confirmed by a dump"),
    ("MX35LF1GE4AB", "Listed by 3 projects"),
    ("W25Q64JV-.M", "Listed by 1 project"),
    ("DS35Q1GA", "From its datasheet"),
])
def test_catalog_says_how_well_each_chip_is_known(page, name, evidence):
    expect(find_chip(page, name).first).to_contain_text(evidence)


def test_dialog_names_the_projects_and_says_nobody_dumped_the_chip_yet(page):
    find_chip(page, "MX35LF1GE4AB").get_by_role("button").click()
    expect(page.locator("#chip-dlg-dl")).to_contain_text("Listed by 3 projects: Linux, ufprog, xfel")
    expect(page.locator("#chip-dlg-dl")).to_contain_text("not confirmed by a real dump")


@pytest.mark.parametrize("query", ["W25N01GV", "EF AA 21"])
def test_held_back_chip_is_found_with_its_reason_but_cannot_be_armed(page, chip, query):
    connect(page, chip)
    row = find_chip(page, query).filter(has_text="W25N01GV")
    expect(row).to_contain_text("Held back")
    expect(row).to_contain_text("start-up step")
    row.get_by_role("button").click()
    expect(page.locator("#chip-dialog")).to_be_visible()
    expect(page.locator("#btn-dlg-stage-arm")).to_be_hidden()
    expect(page.locator("#btn-dlg-use-offline")).to_be_hidden()
    page.keyboard.press("Escape")
    # The buttons come back for the next, usable chip.
    find_chip(page, "DS35Q1GA").get_by_role("button").click()
    expect(page.locator("#btn-dlg-stage-arm")).to_be_enabled()


def test_matching_a_held_back_chip_says_why_it_cannot_be_used(page, chip):
    chip.fit_unlisted([0xEF, 0xAA, 0x21])
    connect(page, chip)
    page.click("#tab-identify")
    page.click("#btn-auto-match")
    expect(page.locator("#status")).to_contain_text("held back")
    expect(page.locator("#db-tbody")).to_contain_text("W25N01GV")


def test_low_voltage_chip_is_armed_only_after_a_second_confirmation(page, chip):
    chip.swap("MX35UF1G14AC", STATE_UNKNOWN)
    connect(page, chip)
    find_chip(page, "MX35UF1G14AC").get_by_role("button").click()
    expect(page.locator("#chip-dlg-volt")).to_contain_text("1.8 V")
    expect(page.locator("#chip-dlg-volt")).to_contain_text("disconnect it now")
    expect(page.locator("#btn-dlg-stage-arm")).to_be_disabled()
    page.check("#chip-dlg-volt-ok")
    page.click("#btn-dlg-stage-arm")
    expect(page.locator("#status")).to_contain_text("Armed MX35UF1G14AC")


def test_low_voltage_confirmation_is_asked_again_for_the_next_chip(page, chip):
    connect(page, chip)
    find_chip(page, "MX35UF1G14AC").get_by_role("button").click()
    page.check("#chip-dlg-volt-ok")
    page.keyboard.press("Escape")
    find_chip(page, "DS35Q1GA").get_by_role("button").click()
    expect(page.locator("#chip-dlg-volt")).to_be_hidden()
    expect(page.locator("#btn-dlg-stage-arm")).to_be_enabled()
    page.keyboard.press("Escape")
    find_chip(page, "MX35UF1G14AC").get_by_role("button").click()
    expect(page.locator("#chip-dlg-volt-ok")).not_to_be_checked()
    expect(page.locator("#btn-dlg-stage-arm")).to_be_disabled()


def test_raw_only_chip_is_dumped_with_ecc_off_even_if_the_board_had_it_on(page, chip):
    chip.ecc = True
    chip.swap("GD5F1GQ4UExxH", STATE_UNKNOWN)
    connect(page, chip)
    page.click("#tab-dump")
    expect(page.locator("#cfg-ecc")).to_be_checked()
    arm(page, "GD5F1GQ4UExxH")
    page.click("#tab-dump")
    expect(page.locator("#cfg-ecc")).to_be_disabled()
    expect(page.locator("#cfg-ecc")).not_to_be_checked()
    expect(page.locator("#cfg-raw-only")).to_be_visible()
    range_peek(page)
    assert chip.dumps[-1]["ecc"] is False


def test_ecc_can_be_chosen_again_after_a_raw_only_chip(page, chip):
    chip.swap("GD5F1GQ4UExxH", STATE_UNKNOWN)
    connect(page, chip)
    arm(page, "GD5F1GQ4UExxH")
    page.click("#btn-connect")  # disconnect
    chip.swap("MT29F2G01ABAGD")
    connect(page, chip)
    page.click("#tab-dump")
    expect(page.locator("#cfg-raw-only")).to_be_hidden()
    page.check("#cfg-ecc")
    range_peek(page)
    assert chip.dumps[-1]["ecc"] is True
