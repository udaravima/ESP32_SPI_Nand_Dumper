# Adding a chip

Chips live in the chip database under [`db/`](db/README.md): one small YAML file
per part in `db/chips/`, pointing at a vendor profile in `db/profiles/` and a
bus family in `db/families/`. Adding your chip is a few lines of YAML plus a
pull request — no C required.

## Steps

1. **Read the JEDEC id.** Wire your chip per the [README](README.md) and boot
   with the serial monitor open. The log prints the manufacturer, device and
   third ID byte, e.g. `E_UNKNOWN_ID for chip 0x2C 0x24 0x2C`, or your router's
   own probe line (`mfr_id=0x2c, dev_id=0x24`).

2. **Pick the profile.** A profile holds what differs between vendors: how the
   ECC status register is decoded, the quad-enable bit, and the OOB layout with
   the bad-block marker. Use the existing one for your vendor (`micron`,
   `dosilicon`). If there isn't one, add `db/profiles/<vendor>.yml` from the
   vendor's datasheet; the named ECC schemes (`generic2`, `micron3`, `gd_uc`,
   `xtx4`, `xtx_g0xa`) are listed in [`tools/chipdb.py`](tools/chipdb.py).

3. **Add `db/chips/YOUR_PART.yml`** (copy an existing chip):

   ```yaml
   YOUR_PART:
     id: {mfr: 0x2C, dev: 0x24, dev2: null, onfi: null}   # from the serial log
     family: spi-nand
     profile: micron
     geometry: {page_size: 2176, spare_size: 128, pages_per_block: 64,
                total_blocks: 2048, planes: 1}
     read_mode: single
     vcc_mv: 3300          # 1800 parts need a level shifter
     resident: true        # compile into the firmware
     datasheet: "docs/datasheets/... or a URL"   # required
     notes: "where the chip came from"
   ```

   `page_size` is main + spare. For multi-plane chips (the datasheet's block
   address says a bit such as `RA6` "controls the plane selection", e.g. Micron
   MT29F2G01), set `planes: 2`; getting it wrong makes every odd block read back
   the other plane's data. If two chips share `mfr`/`dev`, set each one's `dev2`
   (the third ID byte) so the firmware can tell them apart; otherwise it refuses
   to guess (`E_AMBIGUOUS_ID`).

4. **Check it and regenerate derived files.** `python3 tools/chipdb.py`
   validates the whole database and lists what the device will receive.
   Regenerate the committed artifacts checked by CI:

   ```bash
   python3 tools/gen_profiles.py
   python3 tools/gen_profiles.py --golden
   python3 tools/gen_web_catalog.py
   ```

   `pio run -e esp32dev` also runs `tools/gen_profiles.py` automatically and
   fails the build if an entry is malformed.

5. **Verify a dump**, then open a PR.

Have a v3 `chips.yml` with your own chips? Convert it once:
`python3 tools/chips_yml_to_db.py chips.yml --profile micron`, then fill in each
new file's `datasheet`.

## Adding a SPI NAND chip from the Studio

The **Add chip** form checks the values while you type and builds the entry for you. Add a
datasheet link, choose **Download my chips**, and copy the chip from `my-chips.yml` into
its own file under `db/chips/`. Then continue with step 4 under [Steps](#steps).

No time for a pull request? Choose **Share on GitHub** in the chip's **Inspect** window. It
opens an issue with the same text filled in.

**For maintainers:** compare the values in the issue with its datasheet, copy the YAML into its
own file under `db/chips/`, and continue with step 4. Add `confirmed:` only if the person read
a real chip and checked the dump. Once they update, the Studio tells the person who
shared it that their own copy is no longer needed.

## Refreshing the imported SPI NAND chips

`db/chips/spi-nand/imported-*.yml` and `db/review/spi-nand.yml` are generated: do not edit
them. To correct a chip, write it in its own file under `db/chips/`; that one wins.
`tools/import_spinand.py` reads local checkouts of Linux, ufprog, xfel, minipro and
IMSProg; the top of the file lists them and the folder names it expects.

```bash
python3 tools/import_spinand.py SOURCES --dry-run -v   # what would change, and why
python3 tools/import_spinand.py SOURCES
python3 tools/chipdb.py && python3 tools/gen_profiles.py && python3 tools/gen_profiles.py --golden && python3 tools/gen_web_catalog.py
```

Did you dump one of these chips and get a good result? Copy its entry to its own file and
add `confirmed: "dumped on real hardware, <how you checked>"`. That is the most useful
thing you can send us.

## Adding a SPI NOR chip

Most SPI NOR chips are already in `db/chips/spi-nor/`, imported from
[flashrom](https://github.com/flashrom/flashrom)'s chip tables. Those files are
generated: do not edit them. To refresh them from a newer flashrom:

```bash
git clone https://github.com/flashrom/flashrom /tmp/flashrom
python3 tools/import_flashrom.py /tmp/flashrom --dry-run -v   # what would change
python3 tools/import_flashrom.py /tmp/flashrom
python3 tools/chipdb.py && python3 tools/gen_profiles.py && python3 tools/gen_profiles.py --golden && python3 tools/gen_web_catalog.py
```

Only facts are imported (ID, size, voltage, 4-byte addressing, flashrom's read
test result), each with a link to the flashrom source it came from.

To add or correct a chip by hand, write it in its own file under `db/chips/`
(not in a `flashrom-*.yml` file). A hand-written chip with the same ID wins over
the imported one on the next import:

```yaml
W25Q128JV:
  id: {mfr: 0xEF, dev: 0x40, dev2: 0x18}   # 9Fh: manufacturer, type, capacity
  family: spi-nor
  profile: nor-winbond     # nor-macronix, nor-gigadevice, nor-generic
  geometry: {size_kib: 16384}
  addr4: none              # above 16 MiB: native, enter or enter_wren
  vcc_mv: 3300
  resident: true
  datasheet: "a URL"       # or source:
```

## Running the tests

```bash
pip install -r requirements-dev.txt
python3 -m pytest -q     # host tools, chip DB, wire-format & JS parity checks
node --test web/*.test.mjs # OpenFlash Studio protocol & analysis tests
pio test -e native       # pure C logic, golden profile blobs, simulated chips
```

`pytest` also runs the Studio browser tests (`tests/test_web_ui.py`) when Playwright
and Google Chrome are installed, and skips them otherwise.

GitHub Actions (`.github/workflows/ci.yml`) runs the same checks on every pull
request, plus firmware builds for `esp32dev`, `esp32-s3-devkitc-1`, and
`esp32-s3-supermini`, and verifies that `src/nand_profiles_generated.h`,
`test/test_profile/golden_blobs.h`, and `web/chips_catalog.json` match `db/`.
