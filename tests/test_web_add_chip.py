"""Adding your own chip in OpenFlash Studio, in real Chrome against a simulated board."""
import json
import re
from urllib.parse import parse_qs, urlsplit

import pytest

from tests.test_web_ui import (  # noqa: F401  (browser, chip, page, studio_url are fixtures)
    browser, chip, choose_files, connect, expect, find_chip, page, range_peek, saved, studio_url,
    upload)
from tests.fake_chip import STATE_UNKNOWN

UNLISTED = [0xC8, 0x99, 0x7F]
FORM = {"name": "MY-CHIP", "id": "C8 99", "main_size": "2048", "spare_size": "64",
        "pages_per_block": "64", "total_blocks": "1024"}
PICK = {"planes": "1", "vcc_mv": "3300"}


def fill(page, **change):
    for field, value in {**FORM, **{k: v for k, v in change.items() if k not in PICK}}.items():
        page.fill(f"#cf-{field}", value)
    for field, value in {**PICK, **{k: v for k, v in change.items() if k in PICK}}.items():
        page.select_option(f"#cf-{field}", value)


def add(page, **change):
    page.click("#tab-identify")
    page.click("#btn-add-chip")
    fill(page, **change)
    page.click("#btn-chip-save")
    expect(page.locator("#add-chip-dialog")).to_be_hidden()


def error(page, field):
    return page.locator(f'[data-field="{field}"] .field-error')


def inspect(page, name):
    find_chip(page, name).get_by_role("button").click()


def test_whole_journey_from_unknown_chip_to_dump_and_back_after_a_reload(page, chip):
    chip.fit_unlisted(UNLISTED)
    connect(page, chip)
    page.click("#tab-identify")
    page.click("#btn-add-detected")
    expect(page.locator("#cf-id")).to_have_value("C8 99")
    expect(page.locator("#cf-note")).to_contain_text("C8 99 7F")
    fill(page)
    page.click("#btn-chip-save-arm")
    expect(page.locator("#status")).to_contain_text("Armed MY-CHIP")
    expect(page.locator("#add-chip-dialog")).to_be_hidden()
    expect(page.locator("#chip-name")).to_have_text("MY-CHIP")
    expect(page.locator("#chip-geom")).to_contain_text("page 2112 B, spare 64 B")
    page.click("#tab-dump")
    expect(page.locator("#cfg-ecc")).to_be_disabled()  # "Not sure" about the vendor rules
    range_peek(page)
    assert json.loads(saved(page, "#btn-dl-meta"))["profile"] == {"name": "MY-CHIP"}
    page.reload()
    expect(find_chip(page, "MY-CHIP")).to_contain_text("My chip")
    connect(page, chip)
    expect(page.locator("#chip-geom")).to_contain_text("page 2112 B, spare 64 B")


def test_size_is_shown_the_way_the_datasheet_prints_it(page):
    page.click("#btn-add-chip")
    fill(page)
    expect(page.locator("#cf-size")).to_contain_text("1 Gbit")
    expect(page.locator("#cf-size")).to_contain_text("132 MiB")


def test_mistakes_are_shown_on_their_field_and_nothing_is_saved(page):
    page.click("#btn-add-chip")
    page.click("#btn-chip-save")
    for field in ("name", "id", "planes", "vcc_mv"):
        expect(error(page, field)).to_be_visible()
    expect(page.locator("#cf-name")).to_be_focused()
    fill(page, main_size="2112")
    expect(error(page, "name")).to_be_hidden()  # typing clears the message
    page.click("#btn-chip-save")
    expect(error(page, "main_size")).to_contain_text("without the spare")
    expect(page.locator("#add-chip-dialog")).to_be_visible()
    assert page.evaluate("localStorage.getItem('my-chips')") is None


@pytest.mark.parametrize("name", ["DS35Q1GA", "mx35lf1ge4ab", "W25Q64FV"])
def test_a_name_the_catalog_already_uses_is_refused(page, name):
    page.click("#btn-add-chip")
    fill(page, name=name)
    page.click("#btn-chip-save")
    expect(error(page, "name")).to_contain_text("already")


def test_unknown_voltage_can_be_saved_but_not_armed(page, chip):
    chip.fit_unlisted(UNLISTED)
    connect(page, chip)
    page.click("#btn-add-chip")
    fill(page, vcc_mv="unknown")
    expect(page.locator("#btn-chip-save-arm")).to_be_disabled()
    page.click("#btn-chip-save")
    row = find_chip(page, "MY-CHIP")
    expect(row).to_contain_text("not known")
    row.get_by_role("button").click()
    expect(page.locator("#chip-dlg-blocked")).to_contain_text("voltage")
    expect(page.locator("#btn-dlg-stage-arm")).to_be_disabled()


def test_low_voltage_chip_still_needs_the_wiring_confirmed(page, chip):
    chip.fit_unlisted(UNLISTED)
    connect(page, chip)
    page.click("#btn-add-chip")
    fill(page, vcc_mv="1800")
    page.click("#btn-chip-save-arm")
    expect(page.locator("#chip-dlg-volt")).to_be_visible()
    assert chip.state == STATE_UNKNOWN
    expect(page.locator("#btn-dlg-stage-arm")).to_be_disabled()
    page.check("#chip-dlg-volt-ok")
    page.click("#btn-dlg-stage-arm")
    expect(page.locator("#status")).to_contain_text("Armed MY-CHIP")


def test_a_wrong_id_is_explained_and_the_chip_stays_saved(page, chip):
    chip.fit_unlisted(UNLISTED)
    connect(page, chip)
    page.click("#btn-add-chip")
    fill(page, id="C8 98")
    page.click("#btn-chip-save-arm")
    expect(page.locator("#cf-error")).to_contain_text("0xC8 0x99 0x7F")
    page.fill("#cf-id", "C8 99")
    page.click("#btn-chip-save-arm")  # corrects the saved chip, not a second one
    expect(page.locator("#status")).to_contain_text("Armed MY-CHIP")
    expect(find_chip(page, "MY-CHIP")).to_have_count(1)


def test_layout_can_be_read_from_a_chip_that_describes_itself(page, chip):
    chip.blocks = 1024
    chip.fit_unlisted(UNLISTED, onfi={"name": "ONFI-PART", "page_size": 4352, "spare_size": 256,
                                      "pages_per_block": 64})
    connect(page, chip)
    page.click("#tab-identify")
    page.click("#btn-add-detected")
    expect(page.locator("#cf-name")).to_have_value("ONFI-PART")
    page.click("#btn-read-layout")
    for field, value in {"main_size": "4096", "spare_size": "256", "pages_per_block": "64",
                         "total_blocks": "1024", "planes": ""}.items():
        expect(page.locator(f"#cf-{field}")).to_have_value(value)
    assert [d["pages"] for d in chip.dumps] == [[0]]
    expect(page.locator("#active-file-badge")).to_have_text("No dump loaded")


def test_read_layout_is_not_offered_when_the_board_would_only_repeat_its_menu(page, chip):
    chip.fit_unlisted(UNLISTED)
    connect(page, chip)
    page.click("#tab-identify")
    page.click("#btn-add-detected")
    expect(page.locator("#cf-name")).to_have_value("")
    expect(page.locator("#btn-read-layout")).to_be_hidden()


def test_a_known_chip_or_an_empty_socket_is_not_offered_for_adding(page, chip):
    connect(page, chip)
    expect(page.locator("#chip-state")).to_contain_text("resident")
    expect(page.locator("#btn-add-detected")).to_be_hidden()
    page.click("#btn-connect")
    chip.fit_unlisted([0xFF, 0xFF, 0xFF])
    connect(page, chip)
    expect(page.locator("#chip-state")).to_contain_text("unknown")
    expect(page.locator("#btn-add-detected")).to_be_hidden()


def test_held_back_chip_can_be_completed_from_what_the_projects_agree_on(page):
    inspect(page, "W25N01KV")
    page.click("#btn-dlg-complete")
    expect(page.locator("#cf-note")).to_contain_text("disagree on its layout")
    expect(page.locator("#cf-name")).to_have_value("W25N01KV")
    expect(page.locator("#cf-id")).to_have_value("EF AE 21")
    expect(page.locator("#cf-warnings")).to_contain_text("Winbond")
    held = {c["name"]: c for c in page.evaluate(
        "fetch('./chips_catalog.json').then((r) => r.json()).then((c) => c.held_back)")}
    agreed = held["W25N01KV"]["agreed"]
    for field in ("spare_size", "pages_per_block", "total_blocks"):
        expect(page.locator(f"#cf-{field}")).to_have_value(str(agreed.get(field, "")))
    expect(page.locator("#cf-vcc_mv")).to_have_value("")


def test_held_back_chip_that_needs_new_firmware_cannot_be_completed(page):
    inspect(page, "W25N01GV")
    expect(page.locator("#chip-dialog")).to_be_visible()
    expect(page.locator("#btn-dlg-complete")).to_be_hidden()


def test_typing_the_id_of_a_held_back_chip_shows_why_it_was_held_back(page):
    page.click("#btn-add-chip")
    page.fill("#cf-id", "ef aa 21")
    expect(page.locator("#cf-warnings")).to_contain_text("W25N01GV")
    expect(page.locator("#cf-warnings")).to_contain_text("start-up step")


def test_own_chip_can_be_edited_and_deleted(page):
    add(page)
    inspect(page, "MY-CHIP")
    page.click("#btn-dlg-edit")
    expect(page.locator("#cf-main_size")).to_have_value("2048")
    page.fill("#cf-name", "RENAMED")
    page.fill("#cf-total_blocks", "2048")
    page.click("#btn-chip-save")
    expect(find_chip(page, "RENAMED")).to_contain_text("264 MiB")
    expect(find_chip(page, "MY-CHIP")).to_contain_text("No matching")
    inspect(page, "RENAMED")
    page.click("#btn-dlg-delete")
    expect(page.locator("#btn-dlg-delete")).to_have_text("Click again to delete")
    expect(page.locator("#db-tbody")).to_contain_text("RENAMED")  # one click is not enough
    page.click("#btn-dlg-delete")
    expect(page.locator("#chip-dialog")).to_be_hidden()
    expect(find_chip(page, "RENAMED")).to_contain_text("No matching")
    page.reload()
    expect(find_chip(page, "RENAMED")).to_contain_text("No matching")


def edit_in_place(page, **change):
    inspect(page, "MY-CHIP")
    page.click("#btn-dlg-edit")
    fill(page, **change)
    page.click("#btn-chip-save")


def edit_in_a_second_tab(page, **change):
    other = page.context.new_page()
    other.goto(page.url)
    edit_in_place(other, **change)
    other.close()


@pytest.mark.parametrize("edit", [edit_in_place, edit_in_a_second_tab])
@pytest.mark.parametrize("change", [{"main_size": "4096"}, {"main_size": "4096", "name": "RENAMED"}])
def test_an_edited_chip_must_be_armed_again_before_reading(page, chip, edit, change):
    """The board keeps the copy it was given, so reading now would use the old sizes."""
    chip.fit_unlisted(UNLISTED)
    connect(page, chip)
    page.click("#btn-add-chip")
    fill(page)
    page.click("#btn-chip-save-arm")
    expect(page.locator("#chip-geom")).to_contain_text("page 2112 B")
    edit(page, **change)
    for again in ("", "#btn-ident-refresh", "reload"):
        if again == "reload":
            page.reload()
            connect(page, chip)
            page.click("#tab-identify")
        elif again:
            page.click(again)
        expect(page.locator("#chip-state")).to_contain_text("arm it again")
    page.click("#tab-dump")
    page.click("#btn-range")
    expect(page.locator("#status")).to_contain_text("arm it again")
    expect(page.locator("#btn-dl-meta")).to_be_disabled()  # nothing was read
    page.click("#tab-identify")
    inspect(page, change.get("name", "MY-CHIP"))
    page.click("#btn-dlg-stage-arm")
    expect(page.locator("#chip-geom")).to_contain_text("page 4160 B")
    expect(page.locator("#chip-state")).not_to_contain_text("arm it again")
    range_peek(page)
    assert json.loads(saved(page, "#btn-dl-meta"))["geometry"]["page_size"] == 4160


def test_official_chips_have_no_edit_or_delete(page):
    inspect(page, "DS35Q1GA")
    expect(page.locator("#btn-dlg-edit")).to_be_hidden()
    expect(page.locator("#btn-dlg-delete")).to_be_hidden()


def test_downloaded_chips_can_be_loaded_in_another_browser(page):
    add(page)
    add(page, name="SECOND", id="C8 98 7F", vcc_mv="unknown")
    text = saved(page, "#btn-chips-download").decode()
    assert '"MY-CHIP":' in text and "vcc_mv: null" in text
    page.evaluate("localStorage.clear()")
    page.reload()
    expect(find_chip(page, "SECOND")).to_contain_text("No matching")
    choose_files(page, "#btn-chips-load", upload("my-chips.yml", text.encode()))
    expect(page.locator("#status")).to_contain_text("Loaded 2 chips")
    expect(find_chip(page, "SECOND")).to_contain_text("not known")
    # Loading it again must not make copies, or replace what is there.
    changed = text.replace("total_blocks: 1024", "total_blocks: 2048", 1)  # only MY-CHIP
    choose_files(page, "#btn-chips-load", upload("my-chips.yml", changed.encode()))
    expect(page.locator("#status")).to_contain_text("already have")
    expect(page.locator("#status")).not_to_contain_text("SECOND")  # identical: nothing to report
    expect(find_chip(page, "MY-CHIP")).to_contain_text("132 MiB")


@pytest.mark.parametrize("content, message", [
    (b"hello", "Line 1"), (b"", "no chips"),
    (b'"X":\n  family: spi-nand\n  id: {mfr: 1, dev: 2}\n  geometry: {}\n', "X"),
])
def test_a_bad_file_is_refused_with_a_reason(page, content, message):
    choose_files(page, "#btn-chips-load", upload("bad.yml", content))
    expect(page.locator("#status")).to_contain_text(message)
    assert page.evaluate("localStorage.getItem('my-chips')") is None


def test_download_is_only_offered_when_there_is_something_to_download(page):
    expect(page.locator("#btn-chips-download")).to_be_disabled()
    add(page)
    expect(page.locator("#btn-chips-download")).to_be_enabled()


def test_a_damaged_entry_does_not_take_the_other_chips_with_it(page):
    add(page)
    page.evaluate("""() => {
        const list = JSON.parse(localStorage.getItem("my-chips"));
        localStorage.setItem("my-chips", JSON.stringify([{ name: "BROKEN" }, null, ...list]));
    }""")
    page.reload()
    expect(find_chip(page, "MY-CHIP")).to_contain_text("My chip")
    page.evaluate("localStorage.setItem('my-chips', 'not json')")
    page.reload()
    expect(find_chip(page, "DS35Q1GA")).to_contain_text("From its datasheet")


def test_a_browser_that_refuses_to_store_says_so_and_still_works(page):
    page.evaluate("""() => { Storage.prototype.setItem = () => { throw new Error("full"); }; }""")
    add(page)
    expect(page.locator("#status")).to_contain_text("Download")
    expect(find_chip(page, "MY-CHIP")).to_contain_text("My chip")


def test_arming_works_when_the_browser_stops_storing(page, chip):
    chip.fit_unlisted(UNLISTED)
    connect(page, chip)
    page.click("#btn-add-chip")
    fill(page)
    page.click("#btn-chip-save-arm")
    expect(page.locator("#chip-geom")).to_contain_text("page 2112 B")
    page.evaluate("""() => { Storage.prototype.setItem = () => { throw new Error("full"); }; }""")
    edit_in_place(page, main_size="4096")
    expect(page.locator("#chip-state")).to_contain_text("arm it again")
    inspect(page, "MY-CHIP")
    page.click("#btn-dlg-stage-arm")
    expect(page.locator("#chip-geom")).to_contain_text("page 4160 B")
    range_peek(page)


def test_own_chip_steps_aside_when_the_catalog_gets_one_with_its_name(page):
    add(page)
    page.evaluate("""() => {
        const list = JSON.parse(localStorage.getItem("my-chips"));
        list[0].name = "DS35Q1GA";
        localStorage.setItem("my-chips", JSON.stringify(list));
    }""")
    page.reload()
    rows = find_chip(page, "DS35Q1GA")
    expect(rows).to_have_count(2)
    rows.filter(has_text="My chip").get_by_role("button").click()
    expect(page.locator("#chip-dlg-blocked")).to_contain_text(re.compile("name", re.I))


def test_a_chip_can_be_shared_as_a_filled_in_github_issue(page):
    page.context.route("https://github.com/**", lambda route: route.fulfill(body="GitHub"))
    add(page, datasheet="https://example.com/my-chip.pdf")
    inspect(page, "MY-CHIP")
    expect(page.locator("#chip-dlg-share-note")).to_contain_text("public")
    with page.context.expect_page() as opened:
        page.click("#btn-dlg-share")
    query = parse_qs(urlsplit(opened.value.url).query)
    assert query["title"] == ["Add chip: MY-CHIP"] and '"MY-CHIP":' in query["chip"][0]
    assert opened.value.evaluate("window.opener") is None
    page.reload()
    expect(find_chip(page, "MY-CHIP")).to_contain_text("My chip")  # sharing does not take it away


@pytest.mark.parametrize("change, missing", [
    ({}, "datasheet link"),
    ({"datasheet": "see page 3"}, "datasheet link"),
    ({"datasheet": "https://example.com/a.pdf", "vcc_mv": "unknown"}, "supply voltage"),
])
def test_a_chip_nobody_could_check_is_not_offered_for_sharing(page, change, missing):
    add(page, **change)
    inspect(page, "MY-CHIP")
    expect(page.locator("#btn-dlg-share")).to_be_hidden()
    expect(page.locator("#chip-dlg-share-note")).to_contain_text(missing)


def test_official_chips_are_not_offered_for_sharing(page):
    inspect(page, "DS35Q1GA")
    expect(page.locator("#btn-dlg-share")).to_be_hidden()
    expect(page.locator("#chip-dlg-share-note")).to_be_hidden()


@pytest.mark.parametrize("blocks, advice", [("1024", "delete your copy"), ("2048", "another name")])
def test_after_a_shared_chip_is_accepted_the_studio_says_what_to_do(page, blocks, advice):
    add(page, total_blocks=blocks, datasheet="https://example.com/my-chip.pdf")

    def with_my_chip(route):
        body = route.fetch().json()
        like = next(c for c in body["chips"] if c["profile"] == "nand-raw")
        body["chips"].append({**like, "name": "MY-CHIP", "aliases": [], "id": [0xC8, 0x99, 0],
                              "id_flags": 0, "page_size": 2112, "spare_size": 64, "planes": 1,
                              "pages_per_block": 64, "total_blocks": 1024, "vcc_mv": 3300})
        route.fulfill(json=body)
    page.route("**/chips_catalog.json", with_my_chip)
    page.reload()
    page.fill("#db-search", "MY-CHIP")
    page.locator("#db-tbody tr", has_text="My chip").get_by_role("button").click()
    expect(page.locator("#chip-dlg-blocked")).to_contain_text(advice)
    expect(page.locator("#btn-dlg-share")).to_be_hidden()


def test_two_open_tabs_do_not_overwrite_each_other(page):
    other = page.context.new_page()
    other.goto(page.url)
    expect(other.locator("#db-tbody tr").first).to_be_visible()
    add(page)
    expect(find_chip(other, "MY-CHIP")).to_contain_text("My chip")
    add(other, name="SECOND")
    expect(find_chip(page, "SECOND")).to_contain_text("My chip")
    assert len(json.loads(page.evaluate("localStorage.getItem('my-chips')"))) == 2


def test_form_fits_a_phone_screen(page):
    page.set_viewport_size({"width": 390, "height": 800})
    page.click("#btn-add-chip")
    assert page.evaluate("""() => {
        const d = document.getElementById("add-chip-dialog");
        return d.scrollWidth - d.clientWidth;
    }""") <= 0
