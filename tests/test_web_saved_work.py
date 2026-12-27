"""Work that must still be there after a reload, in real Chrome against a simulated board."""
import hashlib
import json
import re
import struct

import pytest

import dump
from tests.fake_chip import STATE_UNKNOWN, _nrsp
from tests.test_web_ui import (  # noqa: F401  (browser, chip, page, studio_url are fixtures)
    PAGE, PlaywrightError, browser, chip, choose_files, connect, dump_files, expect, find_chip,
    geometry, page, range_dump, range_peek, saved, studio_url, upload)
from tests.test_web_add_chip import add, fill

BADGE = "#active-file-badge"
NOTE = "#work-note"


def reload(page):
    """Reload once the browser has everything, the way a person comes back later."""
    expect(page.locator(NOTE)).to_contain_text("Saved in this browser")
    page.reload()


def stored(page):
    """Everything the page keeps in this browser, as text."""
    return page.evaluate("""async () => {
        const out = { ...localStorage };
        for (const { name } of await indexedDB.databases()) {
          const db = await new Promise((ok) => {
            const r = indexedDB.open(name);
            r.onsuccess = () => ok(r.result);
          });
          for (const store of db.objectStoreNames) {
            const all = await new Promise((ok) => {
              const r = db.transaction(store).objectStore(store).getAll();
              r.onsuccess = () => ok(r.result);
            });
            out[store] = await Promise.all(all.map((v) => (v instanceof Blob ? v.text() : v)));
          }
          db.close();
        }
        return JSON.stringify(out);
    }""")


def break_storage(page):
    page.evaluate("""() => {
        IDBObjectStore.prototype.put = () => { throw new DOMException("full", "QuotaExceededError"); };
    }""")


def test_a_capture_and_its_bookmarks_are_back_after_a_reload(page, chip):
    chip.bad_pages = {66}
    connect(page, chip)
    page.click("#tab-dump")
    page.fill("#range-start", "64")
    page.fill("#range-count", "8")
    range_peek(page)
    before = saved(page, "#btn-dl-bin")
    meta = json.loads(saved(page, "#btn-dl-meta"))
    page.click("#tab-hex")
    page.fill("#bm-label", "kernel")
    page.click("#btn-bm-add")
    reload(page)
    expect(page.locator(BADGE)).to_contain_text("range_64_8.bin")
    expect(page.locator(NOTE)).to_contain_text("Restored")
    expect(page.locator("#tab-hex")).to_have_attribute("aria-selected", "true")
    expect(page.locator("#bm-list")).to_contain_text("kernel")
    expect(page.locator("#ver-sha")).to_have_text(hashlib.sha256(before).hexdigest())
    expect(page.locator("#conn-pill")).to_contain_text("Offline")
    page.click("#tab-dump")
    assert saved(page, "#btn-dl-bin") == before
    assert json.loads(saved(page, "#btn-dl-meta")) == meta
    assert json.loads(saved(page, "#btn-dl-bad")) == {"bad_pages": [2]}
    expect(page.locator("#range-start")).to_have_value("64")


def test_healed_pages_stay_healed_after_a_reload(page, chip):
    data = range_dump(chip, 64, 16, broken=3)
    choose_files(page, "#btn-load-file", *dump_files(
        "r.bin", data, {"geometry": geometry(16), "start_page": 64, "page_crc": True}, [3]))
    connect(page, chip)
    page.click("#tab-dump")
    page.click("#btn-heal")
    expect(page.locator("#status")).to_contain_text("1/1 recovered")
    reload(page)
    page.click("#tab-dump")
    healed = b"".join(chip.page(p) for p in range(64, 80))
    assert saved(page, "#btn-dl-bin") == healed
    expect(page.locator("#btn-heal")).to_be_disabled()


def test_every_pass_of_a_repeated_dump_is_back(page, chip):
    connect(page, chip)
    page.click("#tab-dump")
    page.select_option("#dump-copies", "3")
    page.click("#btn-dump")
    expect(page.locator("#status")).to_contain_text("Capture complete", timeout=20000)
    reload(page)
    page.click("#tab-verify")
    expect(page.locator("#repair-list li")).to_have_count(3)
    page.locator("#repair-list li").first.get_by_role("button").click()
    reload(page)
    expect(page.locator("#repair-list li")).to_have_count(2)
    page.click("#btn-run-repair")
    expect(page.locator("#repair-summary")).not_to_contain_text("Add at least two")


def test_a_restored_dump_does_not_push_aside_what_is_read_now(page, chip):
    """It may be from another board with the same chip, so it is not "your earlier capture"."""
    connect(page, chip)
    page.click("#tab-dump")
    page.click("#btn-dump")
    expect(page.locator("#status")).to_contain_text("Capture complete")
    reload(page)
    expect(page.locator(BADGE)).to_contain_text("dump_pass1.bin")
    chip.die_at = 100
    connect(page, chip)
    page.click("#btn-dump")
    expect(page.locator("#status")).to_contain_text("kept 100 of 256 pages")
    expect(page.locator(BADGE)).to_contain_text("partial")


@pytest.mark.parametrize("with_dump", [True, False])
def test_the_picked_chip_is_back(page, with_dump):
    if with_dump:
        choose_files(page, "#btn-load-file", upload("raw.bin", b"\xff" * PAGE * 64))
    page.click("#tab-identify")
    find_chip(page, "MT29F2G01ABAGD").get_by_role("button").click()
    page.click("#btn-dlg-use-offline")
    expect(page.locator("#chip-geom")).to_contain_text("page 2176 B")
    reload(page)
    expect(page.locator("#chip-geom")).to_contain_text("page 2176 B")
    expect(page.locator("#chip-name")).to_have_text("MT29F2G01ABAGD")


def test_a_new_dump_replaces_the_kept_one(page):
    choose_files(page, "#btn-load-file", upload("old.bin", b"OLD-FIRMWARE" * 100))
    reload(page)
    expect(page.locator(BADGE)).to_contain_text("old.bin")
    choose_files(page, "#btn-load-file", upload("new.bin", b"NEW-FIRMWARE" * 100))
    expect(page.locator(NOTE)).to_contain_text("Saved in this browser")
    assert "OLD-FIRMWARE" not in stored(page)
    page.reload()
    expect(page.locator(BADGE)).to_contain_text("new.bin")


def test_a_dump_that_does_not_fit_is_reported_and_the_old_one_stays_away(page):
    choose_files(page, "#btn-load-file", upload("old.bin", b"OLD" * 100))
    reload(page)
    expect(page.locator(BADGE)).to_contain_text("old.bin")
    break_storage(page)
    choose_files(page, "#btn-load-file", upload("new.bin", b"NEW" * 100))
    expect(page.locator(NOTE)).to_contain_text("Not saved")
    expect(page.locator(NOTE)).to_have_attribute("role", "alert")
    page.reload()
    expect(page.locator("#db-tbody tr").first).to_be_visible()
    expect(page.locator(BADGE)).to_have_text("No dump loaded")


def test_a_file_opened_while_the_old_work_is_loading_wins(page):
    choose_files(page, "#btn-load-file", upload("old.bin", b"OLD" * 100))
    expect(page.locator(NOTE)).to_contain_text("Saved in this browser")
    waiting = []
    page.route("**/chips_catalog.json", waiting.append)  # the restore needs the catalog
    page.reload()
    choose_files(page, "#btn-load-file", upload("new.bin", b"NEW" * 100))
    expect(page.locator(BADGE)).to_contain_text("new.bin")
    waiting[0].continue_()
    expect(page.locator("#db-tbody tr").first).to_be_visible()
    page.unroute("**/chips_catalog.json")
    reload(page)
    expect(page.locator(BADGE)).to_contain_text("new.bin")


def test_work_is_back_even_when_the_catalog_cannot_be_loaded(page):
    choose_files(page, "#btn-load-file", upload("mine.bin", b"MINE" * 100))
    expect(page.locator(NOTE)).to_contain_text("Saved in this browser")
    page.route("**/chips_catalog.json", lambda route: route.abort())
    page.reload()
    expect(page.locator(BADGE)).to_contain_text("mine.bin")


def test_two_tabs_never_mix_their_dumps(page):
    """The last one to save wins, with its own bytes and its own bookmarks."""
    choose_files(page, "#btn-load-file", upload("first.bin", b"FIRST" * 100))
    expect(page.locator(NOTE)).to_contain_text("Saved in this browser")
    other = page.context.new_page()
    other.on("filechooser", lambda _: None)
    other.goto(page.url)
    expect(other.locator(BADGE)).to_contain_text("first.bin")
    choose_files(other, "#btn-load-file", upload("second.bin", b"SECOND" * 100))
    expect(other.locator(BADGE)).to_contain_text("second.bin")
    expect(other.locator(NOTE)).to_contain_text("Saved in this browser")
    page.click("#tab-hex")
    page.fill("#bm-label", "mine")
    page.click("#btn-bm-add")
    expect(page.locator(NOTE)).to_contain_text("Saved in this browser")
    other.reload()
    expect(other.locator(BADGE)).to_contain_text("first.bin")
    expect(other.locator("#bm-list")).to_contain_text("mine")
    other.click("#tab-dump")
    assert saved(other, "#btn-dl-bin") == b"FIRST" * 100


def test_clear_saved_work_removes_everything_but_your_chips(page, chip):
    add(page)
    choose_files(page, "#btn-load-file", upload("secret.bin", b"SECRET" * 100))
    expect(page.locator(NOTE)).to_contain_text("Saved in this browser")
    page.click("#btn-clear-work")
    expect(page.locator(BADGE)).to_contain_text("secret.bin")  # one click is not enough
    page.click("#btn-clear-work")
    expect(page.locator(BADGE)).to_have_text("No dump loaded")
    expect(page.locator("#btn-clear-work")).to_be_hidden()
    kept = stored(page)
    assert "SECRET" not in kept and "secret.bin" not in kept
    expect(find_chip(page, "MY-CHIP")).to_contain_text("My chip")


def test_the_wifi_password_is_never_stored(page):
    page.evaluate("document.getElementById('wifi-dialog').showModal()")
    page.fill("#wifi-ssid", "my-network")
    page.fill("#wifi-pass", "hunter2hunter2")
    page.keyboard.press("Escape")
    page.click("#tab-dump")
    page.fill("#range-start", "7")
    kept = stored(page)
    assert '"range-start' in kept.replace("\\", "")
    assert "hunter2" not in kept and "my-network" not in kept


def fake_serial_board(page):
    """A board on a serial port: enough of the menu and session to open the UART console."""
    info = struct.pack(dump.INFO_V3_FMT, 5, 2, 8192, b"\xff" * 3, STATE_UNKNOWN, b"MANUAL",
                       b"\xff" * 3, 0, 0, 0xFF)
    answers = {b"NBIN": b"NOK!", b"I": _nrsp("I", info), b"M\n": b"Select> ",
               b"U\n": b"UART bridge\r\nU-Boot 2014.04\r\n", b"S\n": b"Waiting for client"}

    def on_message(ws, message):
        message = message if isinstance(message, bytes) else message.encode()
        for start, answer in answers.items():
            if message.startswith(start):
                ws.send(answer)
                return
        if message.startswith(b"C"):
            ws.send(_nrsp("C", struct.pack(dump.CFG_FMT, 1_000_000, 0, 5, 4, 0, 0)))

    page.route("**/api/ports", lambda route: route.fulfill(json={
        "serial_available": True, "ports": [{"device": "/dev/ttyTEST", "description": "test"}]}))
    page.route_web_socket(re.compile("/ws/serial"),
                          lambda ws: ws.on_message(lambda message: on_message(ws, message)))


def test_uart_log_and_console_choices_are_back(page):
    fake_serial_board(page)
    page.click("#btn-bridge")
    page.click("#btn-bridge-serial")
    expect(page.locator("#conn-pill")).to_contain_text("Bridge Serial", timeout=15000)
    expect(page.locator("#bridge-dialog")).to_be_hidden(timeout=15000)
    page.click("#tab-uart")
    page.uncheck("#uart-scroll")
    page.click("#btn-uart-enter")
    expect(page.locator("#uart-log")).to_contain_text("U-Boot 2014.04")
    reload(page)
    expect(page.locator("#uart-log")).to_contain_text("U-Boot 2014.04")
    expect(page.locator("#uart-scroll")).not_to_be_checked()
    page.click("#btn-uart-clear")
    expect(page.locator(NOTE)).to_be_empty()
    assert "U-Boot" not in stored(page)


def test_the_bridge_address_is_filled_in_but_nothing_connects_by_itself(page, chip):
    connect(page, chip)
    page.reload()
    expect(page.locator("#db-tbody tr").first).to_be_visible()
    expect(page.locator("#conn-pill")).to_contain_text("Offline")
    page.click("#btn-bridge")
    expect(page.locator("#bridge-tcp-port")).to_have_value(str(chip.port))


def test_a_half_filled_chip_form_is_back(page):
    page.click("#btn-add-chip")
    fill(page, name="HALF-DONE", vcc_mv="1800")
    page.reload()
    expect(page.locator("#btn-add-chip")).to_be_enabled()
    page.click("#btn-add-chip")
    expect(page.locator("#cf-name")).to_have_value("HALF-DONE")
    expect(page.locator("#cf-vcc_mv")).to_have_value("1800")
    expect(page.locator("#cf-note")).to_contain_text("did not save it")
    page.click("#btn-chip-reset")
    expect(page.locator("#cf-name")).to_have_value("")
    fill(page)
    page.click("#btn-chip-save")
    page.click("#btn-add-chip")
    expect(page.locator("#cf-name")).to_have_value("")  # saved, so there is nothing to go on with


def test_leaving_during_a_capture_asks_first(page, chip):
    asks = "() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))"
    chip.pause_at = 100
    connect(page, chip)
    assert page.evaluate(asks) is False
    page.click("#tab-dump")
    page.click("#btn-dump")
    expect(page.locator("#btn-dump")).to_be_disabled()
    assert page.evaluate(asks) is True
    chip.go_on.set()
    expect(page.locator("#status")).to_contain_text("Capture complete")
    expect(page.locator(NOTE)).to_contain_text("Saved in this browser")
    assert page.evaluate(asks) is False


def test_a_dump_healed_while_it_is_being_saved_is_stored_healed(page, chip):
    """A bookmark in the middle of healing saves too; the final bytes must still win."""
    chip.pause_at = 70
    data = bytearray(range_dump(chip, 64, 16, broken=3))
    data[6 * PAGE:6 * PAGE + 4] = b"\xde\xad\xbe\xef"
    choose_files(page, "#btn-load-file", *dump_files(
        "r.bin", bytes(data), {"geometry": geometry(16), "start_page": 64, "page_crc": True}, [3, 6]))
    connect(page, chip)
    page.click("#tab-dump")
    page.click("#btn-heal")
    expect(page.locator("#btn-dump")).to_be_disabled()
    page.click("#tab-hex")
    page.fill("#bm-label", "meanwhile")
    page.click("#btn-bm-add")
    expect(page.locator(NOTE)).to_contain_text("Saved in this browser")
    chip.go_on.set()
    expect(page.locator("#status")).to_contain_text("2/2 recovered")
    reload(page)
    page.click("#tab-dump")
    assert saved(page, "#btn-dl-bin") == b"".join(chip.page(p) for p in range(64, 80))
    expect(page.locator("#bm-list")).to_contain_text("meanwhile")


def test_healing_a_restored_dump_asks_whether_it_is_the_same_chip(page, chip):
    """The board only reports the chip model, so another device's pages would fit too."""
    broken = range_dump(chip, 64, 16, broken=3)
    choose_files(page, "#btn-load-file", *dump_files(
        "r.bin", broken, {"geometry": geometry(16), "start_page": 64, "page_crc": True}, [3]))
    reload(page)
    connect(page, chip)
    page.click("#tab-dump")
    page.click("#btn-heal")
    expect(page.locator("#status")).to_contain_text("earlier visit")
    assert saved(page, "#btn-dl-bin") == broken and not chip.dumps
    page.click("#btn-connect")  # another board: the answer no longer counts
    connect(page, chip)
    page.click("#btn-heal")
    expect(page.locator("#status")).to_contain_text("earlier visit")
    page.click("#btn-heal")
    expect(page.locator("#status")).to_contain_text("1/1 recovered")


def test_work_survives_closing_the_browser(browser, studio_url, tmp_path):
    """The other tests use a private window, which may never write to the disk."""
    data = bytes(range(256)) * 4096

    def visit():
        for options in ({"channel": "chrome"}, {}):
            try:
                context = browser.browser_type.launch_persistent_context(tmp_path, **options)
                break
            except PlaywrightError as err:
                reason = err
        else:
            raise reason
        tab = context.pages[0]
        tab.on("filechooser", lambda _: None)
        tab.goto(studio_url)
        expect(tab.locator("#db-tbody tr").first).to_be_visible()
        return context, tab

    context, tab = visit()
    choose_files(tab, "#btn-load-file", upload("kept.bin", data))
    expect(tab.locator(NOTE)).to_contain_text("Saved in this browser")
    add(tab)
    context.close()
    context, tab = visit()
    expect(tab.locator(BADGE)).to_contain_text("kept.bin")
    expect(tab.locator("#ver-sha")).to_have_text(hashlib.sha256(data).hexdigest())
    expect(find_chip(tab, "MY-CHIP")).to_contain_text("My chip")
    context.close()


def test_saved_work_that_cannot_be_read_can_still_be_cleared(page):
    choose_files(page, "#btn-load-file", upload("mine.bin", b"MINE" * 100))
    expect(page.locator(NOTE)).to_contain_text("Saved in this browser")
    page.evaluate("""() => new Promise((ok) => {
        indexedDB.open("saved-work").onsuccess = (e) => {
          const db = e.target.result;
          const store = db.transaction("record", "readwrite").objectStore("record");
          store.get("work").onsuccess = (got) => {
            const work = got.target.result;
            work.dumps[0].size += 1;
            store.put(work, "work").onsuccess = () => { db.close(); ok(); };
          };
        };
    })""")
    page.reload()
    expect(page.locator(NOTE)).to_contain_text("could not be read")
    expect(page.locator(BADGE)).to_have_text("No dump loaded")
    page.click("#btn-clear-work")
    page.click("#btn-clear-work")
    expect(page.locator("#btn-clear-work")).to_be_hidden()
    assert "MINE" not in stored(page)


def test_a_chip_is_saved_once_even_when_storage_is_blocked(page):
    page.click("#btn-add-chip")
    fill(page)
    page.evaluate("""() => {
        for (const name of ["setItem", "getItem", "removeItem"]) {
          Storage.prototype[name] = () => { throw new DOMException("blocked", "SecurityError"); };
        }
    }""")
    page.click("#btn-chip-save")
    expect(page.locator("#add-chip-dialog")).to_be_hidden()
    expect(find_chip(page, "MY-CHIP")).to_contain_text("My chip")
