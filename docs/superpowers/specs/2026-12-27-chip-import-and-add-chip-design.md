# Bigger chip database and an "Add chip" form

Date: 2026-12-27. Status: **approved. Nothing here is built yet; step 1 is next.**

Builds on `2026-08-23-vendor-profile-architecture-design.md` and follows the import
pattern of `2026-10-05-spi-nor-design.md`.

## 1. Why

The project exists because closed programmers decide which chips you may use. Ours
should be easy to extend. Today it is not:

- The database has 397 chips, but only **2 are SPI NAND**.
- OpenFlash Studio can search the catalog but cannot add a chip. Adding one means
  writing YAML, running three Python tools and opening a pull request.

## 2. What someone will be able to do

1. Connect a board with a known NAND chip that the firmware does not know. **Match in
   catalog** finds it, and **Stage & arm** sends its profile. Both buttons exist today;
   the import gives them something to find.
2. Search for a part by name or ID, and see its voltage and how well it is backed up.
3. If the chip is not ready to use, or not listed, press **Add chip**, fill in one form,
   and use the chip straight away. No Python, git or reflashing.
4. Press **Share** to offer the chip to everyone. It reaches other people after a
   maintainer has reviewed it and it has been merged.

## 3. Goals, non-goals, anti-goals

**Goals:** import SPI NAND chips from open projects; make trust visible; add and share a
chip from the browser; build and test it all without flash hardware.

**Non-goals (this project):** SPI NOR and EEPROM in the form or the import (most modern
NOR chips describe themselves over SFDP); stacked chips with more than one die, which
the firmware cannot select; quad reads for imported chips; fetching a newer catalog
online; automatic pull requests; WiFi and LED features (section 11).

**This would be a failure even if it works:** a wrong layout or voltage shown as if it
were certain; calling an imported chip "verified" before a real dump; a longer chip list
that hides which entries can be trusted.

## 4. Approaches considered

| Approach | Trade-off |
|---|---|
| **A. Import into `db/`, plus a form (chosen)** | Works offline, is checked by CI, and reuses the current search. Needs an importer and an occasional re-run. |
| B. The Studio searches other projects live | Always current, but needs internet, breaks when a project changes its format, and passes on its mistakes. |
| C. Form only | Least work, but every user types in every chip. |

## 5. Where the data comes from

Measured on 2026-12-27 from source checkouts. The numbers are entries, not distinct chips.

| Source | Licence | Used for |
|---|---|---|
| Linux `drivers/mtd/nand/spi` (145 entries) | GPL-2.0 | layout, planes, dies, ECC status rule |
| ufprog (217) | LGPL-2.1 | layout, planes, dies |
| xfel (97) | MIT | layout, planes, dies |
| minipro `infoic.xml`, IMSProg | GPL-3.0 | cross-check of layout (minipro) and supply voltage (both) |

- We copy **facts** (ID, sizes, voltage), never code, and link each entry to its source
  file and commit. This is what the flashrom import already does.
- minipro's list is generated from the programmer vendor's own software. It never counts
  as one of the projects that list a chip, and its table is not copied. It can veto a
  layout, and it answers one question per chip: 3.3 V or 1.8 V. For 28 of the 57
  importable chips it is the only voltage source (IMSProg confirms 28 and is alone for 1).
- These projects may have copied from each other. Agreement therefore means "listed the
  same way by N projects". It is **not** proof, and the wording on screen must say so.

## 6. Import rules

A chip is imported only if all of these hold:

1. Linux or ufprog lists it, and at least two of Linux, ufprog and xfel do.
2. Those projects agree on page, spare, pages per block, blocks and planes, and no minipro
   entry with the same ID says otherwise.
3. It has one die and one plane.
4. Its ID is read the way the board reads it (`9Fh` plus one zero byte).
5. ECC can be switched off, so a raw dump is possible.
6. It needs no start-up step that our firmware lacks.
7. Its voltage is known, and the voltage sources agree.
8. No other chip with a different layout shares its ID.

Two parts can carry the same name in one source (Linux calls both the 3.3 V and the 1.8 V
Micron 1 Gb part `MT29F1G01ABAFD`). The importer then uses another known name for the
second one, or adds its device ID, and `tools/chipdb.py` refuses a file that defines a
name twice, because YAML would silently keep only the last one.

Commits used: Linux `a79543c10b20`, ufprog `17adf9f43c16`, xfel `96788a00167f`, minipro
`3e2f4911fa86`, IMSProg `83d142ede60b`.

Result on today's data, out of 251 distinct chips (each counted once, first reason wins):

| Count | Outcome |
|---:|---|
| **57** | pass: 33 at 3.3 V, 24 at 1.8 V, 11 manufacturer IDs |
| 84 | listed by only one open project |
| 44 | voltage unknown |
| 20 | stacked chip (more than one die) |
| 15 | open projects disagree on layout |
| 8 | minipro contradicts the layout |
| 8 | Winbond: needs a start-up step (below) |
| 6 | ID read a different way |
| 4 | two planes (below) |
| 2 | Micron: needs a start-up step (below) |
| 1 | ECC cannot be switched off |
| 2 | voltage sources disagree, or describe another part with the same ID |

One of the 57 (DS35Q1GA) is already in the database. With MT29F2G01ABAGD, which stays as
a hand-written entry, the database goes from **2 to 58 SPI NAND chips**. The rest are not
dropped: see "held back" in section 7.

### Two traps that would give a wrong dump without an error

- **Start-up mode.** Winbond parts, and some Micron ones, can power up in a continuous-read
  mode that leaves the spare bytes out. Linux switches it off by setting (Winbond) or
  clearing (Micron) a bit in register `B0h`. Our firmware only changes the ECC bit there.
  These 10 chips wait for step 4 in section 10.
- **Two planes.** On some two-plane chips the read address must carry the plane number. Get
  it wrong and every odd block holds another block's data. Linux does not set its flag for
  this on MT29F2G01ABAGD, while our tested entry needs it, so the sources cannot settle
  it. Each of these chips needs its datasheet.

### ECC status

A dump with ECC off (the default) never looks at the ECC status, so all 57 can be
dumped raw. With ECC on, the board must know what the chip's status bits mean, and this
is a trap: with bits `SR[5:4]`, the value `3` means "errors fixed" on GigaDevice,
Toshiba and newer Winbond parts, but "data lost" on Winbond `JW` parts.

- The importer holds a hand-written table from each Linux status function to one of our
  schemes. A function that is not in the table is never guessed.
- One new scheme is needed, `generic2_max` (0 clean, 1 fixed, 2 lost, 3 fixed at the
  limit). Schemes are data inside the profile, so this needs no firmware change.
- 49 of the 57 get a real rule this way. The other 8 are **raw only**: their profile
  marks every status as uncorrectable, so ECC-on can never report a false clean read.
  The Studio disables the ECC switch for them and says why, and `dump.py --ecc on`
  refuses with the same reason.

### Other profile fields

- Bad-block marker: byte 0 of the spare area, first page of the block, good = `FF`.
  Linux checks that same place for the chips it supports.
- Free and ECC regions of the spare area: left empty, because the sources express them
  as code. Raw dumps and "firmware only" carving do not need them.
- Single-line reads, `resident: false`. The firmware image stays the same size and
  nobody has to reflash for these 57 chips.

## 7. Files and tools

- `tools/import_spinand.py`: takes local checkouts, like `import_flashrom.py`. Has
  `--dry-run`. Writes `db/chips/spi-nand/imported-<vendor>.yml` with source links and
  pinned commits. A hand-written chip with the same ID always wins.
- `db/profiles/nand-*.yml`: one shared profile per ECC scheme, plus `nand-raw`.
- `db/review/spi-nand.yml`: the held-back chips, with the reason and every claimed value.
  It lives outside `db/chips/`, so nothing can load a held-back chip as a real one.
- Two optional chip fields: `listed_by` (project names) and `confirmed` (a short note
  about a real dump). Missing means not confirmed. MT29F2G01ABAGD is confirmed.
- `web/chips_catalog.json` gains `listed_by`, `confirmed` and `raw_only` per chip, a
  `held_back` list, and `nand_templates`: one ready-made profile per NAND vendor rule.

## 8. Studio

```
Chip database                          [ MX35LF           ] [+ Add chip]
Part          ID      Size    VCC     Evidence
MX35LF1GE4AB  C2 12   128 MB  3.3 V   Listed by 3 projects      [Inspect]
MX35LF2GE4AB  C2 22   -       -       Held back: layout differs [Complete]
MY-CHIP       C8 99   256 MB  3.3 V   My chip                   [Inspect]
```
(Example rows.)

**Evidence** is one of: `Confirmed by a dump`, `Listed by N projects`, `My chip`,
`Held back: <reason>`. A chip below 3 V shows a level-shifter warning, and
**Stage & arm** asks for confirmation first. The text says to disconnect the chip now if it
is wired straight to 3.3 V, because reading its ID has already powered it. `dump.py`, which
arms a match by itself, prints the same warning and asks too; without a terminal it stops
unless `--allow-low-voltage` is given.

**Add chip form** (SPI NAND). It opens from the button, from an unknown detected chip
with the ID filled in, or from a held-back chip with the undisputed values filled in.

| Field | Behaviour |
|---|---|
| Part name | required, up to 23 bytes |
| ID | two or three bytes; from the board when connected |
| Page, spare, pages per block, blocks, planes | the total size is shown live, so a wrong number is easy to notice |
| Supply voltage | 3.3 V, 1.8 V or "not sure". **No default.** "Not sure" can be saved but not armed |
| Vendor rules | an existing profile, or "Not sure (raw dumps only)", which is the default |
| Datasheet link | optional for your own use, required to share |

- **Read layout from chip** appears when the board reports the chip as unknown but under a
  name other than `MANUAL`, which means it read the chip's own ONFI layout. The Studio then
  reads one page and takes the sizes from the dump header. The header has no plane count,
  so the person fills that in. Otherwise the button is hidden, because the header would
  only repeat the board's manual settings.
- A chip with a Winbond ID, or with two planes, shows the matching warning from section 6.
- **Save** keeps the chip in this browser. **Save and arm** also sends it to the board.
  **Download** and **Load** move your chips as a `.yml` file in the `db/chips/` format,
  so clearing the browser's data need not lose them.
- **Share** opens a new GitHub issue in a new tab with the YAML filled in. Nothing is
  sent until the person presses GitHub's own submit button. It needs a GitHub account.
  A maintainer copies the YAML into `db/chips/` and runs the existing tools.

Decided while building step 2:

- The form asks for data and spare bytes separately, as datasheets print them. The database
  stores their sum, and typing that sum as the page size would shift every page.
- Planes have no default either: a wrong number gives a bad dump without an error.
- A held-back chip that needs new firmware (start-up step, more than one die, another ID
  method, ECC that stays on) cannot be completed by hand. If a cross-check contradicted the
  layout, the sizes stay empty.
- "Not sure" about the voltage is saved as `vcc_mv: null`, which the Python tools refuse.
- If the catalog later gets a chip with the same name, your own chip cannot be armed until
  you rename it.

**How the browser builds a profile:** it takes the Python-made template for the chosen
vendor rules, fills in name, ID, sizes, planes and voltage, and recalculates the CRC. It
does not repeat the vendor logic in JavaScript. The board still runs all its own checks
and refuses a profile whose ID does not match the chip.

## 9. How we know it works

- Importer: small made-up source files, one per rule in section 6, including each reason
  for holding a chip back. No downloads in tests.
- Import counts are printed on each run. A re-run on the same commits changes nothing.
- For **every** SPI NAND chip in `db/`, the browser-built profile equals the Python-built
  one byte for byte.
- Browser tests against the simulated chip: import match and arm; add an unknown chip, arm
  it, dump it, reload the page and find it again; raw-only blocks ECC; 1.8 V asks first;
  "not sure" voltage cannot be armed; the share link holds the right YAML.
- CI's existing check that generated files match `db/`.

**Cannot be proven yet:** that an imported chip reads correctly. That needs the carrier
board and real chips. Until then those entries stay "Listed by N projects".

**Known risk:** a chip that Linux does not list may have a start-up step nobody recorded.
GigaDevice `GM9` parts also have a continuous-read bit; Linux does not touch it at start-up,
so we assume they power up in normal mode. Both need a real chip to settle.

## 10. Order of work

1. **Import (built, 2026-12-27):** tool, profiles, held-back list, catalog, evidence labels, ECC and voltage
   guards. Useful alone, in both the Studio and `dump.py`.
2. **Add chip (built, 2026-12-27):** form, saving, arming, download and load.
3. **Share (built, 2026-12-27):** issue link and a `.github` issue template. Sharing also
   requires a known voltage, because `chipdb.py` refuses a chip without one.
4. **Start-up step (firmware):** two unused bytes in the profile become "bits to set" and
   "bits to clear" in register `B0h`. Current firmware requires those bytes to be zero, so
   an old board refuses such a profile instead of making a bad dump. Releases the 8 Winbond
   and 2 Micron chips. It can be built and simulated now; proof needs a real chip.

Until step 4 ships, the common Winbond W25N parts can be found in the list but not used.

## 11. Separate project: use the ESP32 on its own

It gets its own design, after step 1 here at the earliest. All of it can be tested on a bare board.

1. **Connect to WiFi at power-up.** Settings are already saved, but the board waits at its
   serial menu on every start, so WiFi never starts until someone presses `S` over USB.
2. **WiFi setup without a cable:** with no saved network, the board opens its own hotspot
   with a small setup page.
3. **Status LED:** connecting, ready, dumping, finished, error.
4. **Studio served by the board:** open it from a phone or PC with nothing installed. The
   web files are about 83 KB compressed. The board would need a WebSocket server.

## 12. Calls made here that are easy to change

- This project goes before the ESP32 one in section 11.
- NAND only for now.
- Two open projects must list a chip. Accepting one would release up to 84 more chips with
  less backing; some of them would still fail another rule.
- One source is enough for a chip's voltage (usually minipro). Requiring two would hold back
  29 of the 57.
- 1.8 V chips are included, with a warning, rather than hidden.
- Shared chips wait for review rather than being published straight away.
- Your own chips are stored per browser, not on the board.
