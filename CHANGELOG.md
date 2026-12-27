# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to
follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
- **OpenFlash Studio: mouse clicks did nothing on five of the six tabs in Chrome.**
  The hidden UART panel lay on top of the others and swallowed every click.
- **OpenFlash Studio: "Load .bin" and "Add dump(s)" silently ignored the chosen files.**
- **Carving from a raw NAND dump** mixed spare/OOB bytes into the firmware and cut its
  end off. Carving a detected signature now leaves the spare bytes out; "Carve custom
  range" still cuts raw bytes unless "Firmware only" is ticked.
- **Healing a range dump** could fetch the wrong chip pages and report them as
  recovered (Studio and `dump.py --fix-badpages`). `dump.py` now records `start_page`
  in `.meta.json`. A range dump without it, or a dump from a different chip, is
  refused instead of being patched with wrong data.
- **Repaired dumps** were always labelled "all pages CRC OK". Pages that are unresolved, or
  that failed their CRC in every copy, are now listed (and can be healed), and a dump merged by vote is no longer called verified.
- **The chip name on screen, and in exported metadata,** could be a profile armed for an
  earlier chip. It now comes from the connected board.
- **A link that drops mid-dump** no longer loses the pages already received.
  The result is marked as an incomplete dump, also after saving and reopening it.
- **Changed settings** (clock, ECC, presets...) are now used by the next dump, range peek
  or heal even if "Apply config" was not clicked, with a note while they are pending.
- Blue buttons no longer turn white-on-white under the mouse.
- Clean `dump.py` dumps are shown as CRC-verified instead of "unverified".

### Added
- **OpenFlash Studio keeps your work after a reload or restart:** the dump, bookmarks, repair
  slots, picked chip, UART log, open tab, filters, and a new chip you did not save yet. It is
  stored in your browser only. **Clear saved work** removes it. The Studio says so when a dump
  does not fit, and asks before you leave during a capture.
- **"Share on GitHub"** opens a filled-in issue for a chip you added. Nothing is sent until
  you submit it there.
- **"Add chip" form in OpenFlash Studio** for SPI NAND chips that are not in the list. It
  starts from the ID the board read, from a held-back chip, or empty. It explains mistakes
  next to the field, shows the capacity while you type, and can read the layout from a chip
  that describes itself (ONFI). Your chips can be edited, deleted, downloaded as a
  `db/chips/` file and loaded again. They are stored in the browser. After an armed chip is
  changed, the Studio refuses to read until it is armed again.
- `vcc_mv: null` in a chip file means "not known"; `tools/chipdb.py` refuses it.
- **56 more SPI NAND chips, imported from other open projects** (`tools/import_spinand.py`).
  A chip is only taken when at least two of Linux, ufprog and xfel describe it the same way
  and nothing about it needs a step the firmware lacks. None is confirmed by a real dump
  yet. 24 of them run at 1.8 V and 8 can only be dumped raw. No reflash needed.
- **OpenFlash Studio shows how well each chip is known**: confirmed by a dump, listed by N
  projects, or from its datasheet. 193 more SPI NAND chips can be found but are held back,
  each with its reason, including the common Winbond W25N parts (they need a firmware change).
- **1.8 V chips need a confirmation before they are armed**, in the Studio and in `dump.py`.
  Scripts must now pass `--allow-low-voltage` for them. This also applies to the 100 SPI NOR
  chips below 3 V that were already in the database, but only when a profile is sent: a NOR
  chip that the board recognises by itself (SFDP) is still used without a question.
- **Raw-only chips are always dumped with ECC off**, even if the board had it switched on.
- Searching the chip list by an alias now also works for SPI NOR parts.
- Browser tests for OpenFlash Studio (`tests/test_web_ui.py`): real Chrome driven
  against a fake chip (`tests/fake_chip.py`). They run with `pytest`, and are skipped
  locally when Playwright or Chrome is not installed.

## [4.0.0-rc.4] - 2026-12-27

Pre-release shipping **OpenFlash Studio v2.0 (`web/`)**, the pure-stdlib
**Companion Bridge (`tools/studio_server.py`)** for WiFi TCP (`esp-dumper.local`)
and Bridge Serial across any browser, **live-silicon ESP32-S3 Super Mini USB-CDC
fixes** (`4 ms` instant `NBIN` out of `config_menu()`, empty-SSID WiFi skip,
`MISO` pulldown fix), the non-destructive **`[D]` Pin-Continuity Self-Test**,
JLCPCB CPL & Economic SMD PCBA exports (`tools/export_jlcpcb_cpl.py`), and a
full documentation/installation refresh. Verified on bare `ESP32-S3 Super Mini`
silicon (`4 ms` `NBIN`, `6 ms` Session v5 `'I'`/`'C'`), across `186` pytest +
`21/21` Node + `10/10` native Unity + 3-target firmware builds, and by an
independent final code/security/UI review (**PASS**). Full Carrier v2.1 + real
flash-chip silicon bring-up remains the gate for **`v4.0.0` stable**.

### Added
- **Option 2 — OpenFlash Studio Companion Bridge (`tools/studio_server.py`).**
  Pure Python 3 standard-library HTTP + RFC 6455 binary WebSocket bridge
  (`/ws/tcp` for WiFi `esp-dumper.local:3333`, `/ws/serial` for local USB-CDC
  in any browser including Firefox/Safari, `/api/status`, `/api/ports`,
  `/api/probe`). Strictly bound to `127.0.0.1` by default with Host/Origin/
  `Sec-Fetch-Site` enforcement and path-traversal protection (`tests/test_studio_server.py`).
- **Pin-continuity & clip-contact self-test (`src/pin_diag.*`, `src/pin_diag_esp.*`, menu `[D]`).**
  Non-destructive weak-pull-only (zero `OUTPUT` drive, zero rising `SCLK` while
  `CS#` LOW) continuity/short probe across `CS#`/`CLK`/`D0..D3`, honoring
  Carrier v2.1 `U3` (`OK_UNIDIR`) and `U4` `TXS0104E` 10 kΩ pull-ups
  (`OK_TXS_PU`/`NO_TXS_PU`), covered by `test/test_pin_diag/` Unity tests and
  wired into OpenFlash Studio Tab 1.
- **OpenFlash Studio v2.0 (`web/`).** Added Companion Bridge connect dialog
  (WiFi TCP + Bridge Serial), Tab 1 Pin Self-Test cards, Tab 2 quick dump
  presets & live `V_TGT`/`VBAT` rail sparkline, Tab 3 interactive per-page
  OOB/ECC layout visualizer, and Tab 5 partition/archive header inspector
  (`U-Boot uImage`, `SquashFS`, `FDT/DTB`, `UBI#`, `ELF`) with 1-click exact
  **"Carve full"** downloads.

### Fixed
- **OpenFlash Studio (`web/`) exhaustive audit & fixes (22 bugs resolved).**
  Fixed `'X'` range-dump healing offset & null-`geom` crash, Canvas2D
  `light-dark(...)` color resolution, 3-byte JEDEC auto-matching (`id_flags & 1`),
  offline profile geometry override, `repairDumps` CRC-guided majority voting,
  `info.maxPageSize` display, light-mode SVG pin contrast & viewBox clipping,
  `SerialClient` `disconnect` event / state reset / `bridge-serial` UART
  deadlock / cumulative `readUntilSentinel` discard / 35 s menu wait, HiDPI
  canvases, entropy midpoint alignment, deferred `extractStrings`, UART
  timestamps & `Ctrl+]`, inline `<dialog>` error alerts, and WCAG AA dark-mode
  contrast.
- **Live ESP32-S3 Super Mini USB-Serial connection bugs (`src/main.cpp`,
  `src/wifi_transport.cpp`, `src/nand_driver.cpp`, `web/serial_client.js`).**
  - Intercept `"NBIN"` and `"SERP"` binary knocks directly inside `config_menu()`
    (prefix-buffered with zero echo) so OpenFlash Studio and `dump.py --serial`
    connect in **`~4 ms`** on a fresh boot instead of stalling on `Select> `.
  - Skip the 30-second `WiFi.begin()` timeout immediately when WiFi SSID is
    empty (menu exit `M → Q → V → S` dropped from `30+ s` to **`~0.8 s`**).
  - Switch `MISO` pull configuration from `gpio_pullup_en()` to
    `gpio_set_pull_mode(..., GPIO_PULLUP_ONLY)` in `nand_init()` and
    `nand_bus_restore()` so the internal pulldown left by `eeprom_use_i2c()` is
    cleared, eliminating phantom `SPI EEPROM` / `RDSR 0x00` detection on an
    empty bus (now cleanly reports `0xFF 0xFF 0xFF` / `spi_sr=0xFF`).
  - Made `web/serial_client.js` `knockNbin()` self-healing across instant
    `NOK!`, wedged open `NRSP` sessions (`PEXIT00` recovery), and older
    `v4.0.0-rc.3` firmware parked at `Select> `.

### Added
- **OpenFlash Studio v1.1 bench enhancements (`web/`).**
  - **Bus & hardware diagnostics** card (live I2C `0x50..0x57` ACK grid, SPI
    `RDSR`, max page buffer, and automatic wiring/bare-board rail sanity notes).
  - **Live Device Console & Activity Log** drawer (`<details>` disclosure with
    Copy/Clear/Refresh Menu; auto-opens on connection errors).
  - **WiFi Setup dialog (`#wifi-dialog`)** to provision ESP32 SSID, password,
    and TCP port to NVS directly over USB-Serial.
  - **Embedded Strings Extractor** (printable ASCII scan with min-length,
    filter, and one-click Hex jumps), **Offset Bookmarks** (with JSON export),
    **1-click synthetic 2-plane NAND Demo Dump**, **global drag-and-drop**
    overlay, **inline SVG favicon** (eliminates `/favicon.ico` 404), and
    keyboard shortcuts (`Alt+1..6`, `/`).
  - Expanded Node test suite (`16/16` passing) covering `extractStrings()`,
    `generateDemoDump()`, and all 3 `SerialClient.knockNbin()` recovery paths.
- **OpenFlash Studio (`web/`).** Upgraded `web/` into a zero-install, zero-CDN
  6-tab static hardware workbench for Chrome/Edge (`NBIN` Session v5 over
  `navigator.serial`) and 100% offline `.bin` inspection, with
  `tools/gen_web_catalog.py` exporting all 397 validated chips + 138-byte `PRF`
  schema v2 push blobs to `web/chips_catalog.json`, virtualized 256 MiB
  Hex/OOB/BBM viewer, O(1) hover page-health heatmap, 2-plane gauge, Shannon
  entropy map, 11 firmware signatures + `<dialog>` carver, rAF-coalesced Target
  UART console, Node 22 test suite (`node --test web/*.test.mjs`), and CI drift
  checks.
- **JLCPCB CPL & Economic SMD PCBA exporter (`tools/export_jlcpcb_cpl.py`).**
  Converts KiCad `*-pos.csv` exports into exact JLCPCB CPL format
  (`Designator,Mid X,Mid Y,Layer,Rotation`) plus top-side SMD Economic PCBA
  BOM/CPL pairs, covered by `tests/test_jlcpcb_cpl.py`.
- **v3.0 OpenLab Pro roadmap (`docs/ROADMAP_V3_OPENLAB_PRO.md`).** Captures the
  planned 4-layer modular baseboard and snap-on pod specification gated on
  `v4.0.0` stable.
- **Root `HANDOVER.md`.** Concise project status, verification matrix, ordered
  next milestones, and key engineering invariants.

### Changed
- **Comprehensive documentation & installation refresh.** Updated `README.md`,
  `docs/QUICKSTART.md`, `docs/USER_GUIDE.md`, `docs/DEVELOPER_GUIDE.md`,
  `docs/hardware-test-plan.md`, `CONTRIBUTING.md`, `db/README.md`, and
  `hardware/esp32-chip-hat/README.md` with step-by-step installation (Python
  venv, `pyserial`, PlatformIO, Linux `dialout`/`uucp` & `cdc_acm` check), all
  3 firmware targets (`esp32dev`, `esp32-s3-devkitc-1`, `esp32-s3-supermini`
  incl. `WP#/SIO2 = GPIO 8`), Carrier v2.1, Session v5 (`I`/`P`/`A`/`G`/`R`/`X`/`C`),
  OpenFlash Studio, and USB-CDC/`serprog` usage. Replaced example LAN IPs with
  `esp-dumper.local` / RFC 5737 `192.0.2.42`.

## [4.0.0-rc.3] - 2026-12-26

Pre-release shipping the **SI / IPC-2221/2152 routing polish** for the ESP32-S3
Super Mini Carrier v2.1 JLCPCB manufacturing package (`fab/`): isolated
`0.45 mm` `F.Cu` `5V` trunk, `3W` clock spacing, `F.Cu`-preferred SPI bus, and
rotated/pre-stitched `C10`. Verified by an independent PCB SI & EMC Layout
Reviewer and Final Gate Reviewer (**safe to fabricate bare PCB**, 1–20 MHz QSPI;
physical silicon bench testing still pending).

### Changed
- **ESP32-S3 Super Mini Carrier v2.1 SI / IPC routing polish (`hardware/esp32-s3-supermini-carrier/`).**
  Replaced the `J1L`-hugging `5V` trace with an explicit `0.45 mm` `F.Cu` trunk
  (`0` vias, `≥ 1.185 mm` from `J1R` and `≥ 1.465 mm` from `J1L.2–9`, `0.0 mm`
  parallel run `< 0.60 mm` with SPI), added `3W` (`0.66 mm`) clock spacing
  (eliminating the `12.5 mm` `TGT_CLK` ↔ `TGT_D1` parallel run), strongly
  preferred `F.Cu` for the SPI bus (`SPI_D0` `B.Cu` length `42.2 → 16.2 mm`,
  `TGT_D0` `15.0 → 4.0 mm`, total vias `138 → 135`), rotated `C10` `180°` and
  pre-stitched its GND via. Re-verified DRC (`0` errors, `0` non-library
  warnings, `56/56` BOM ↔ CPL parity) and exported updated `fab/` Gerbers.

## [4.0.0-rc.2] - 2026-12-26

Pre-release adding the **ESP32-S3 Super Mini Carrier v2.0 & v2.1 ("Pocket Lab Bench")** KiCad 10 hardware + JLCPCB fab package and the matching `esp32-s3-supermini` firmware target (4 MB flash, 2 MB PSRAM, battery OR-ing & telemetry, optional `SSD1306` `I2C1` OLED, piezo buzzer, ESD-protected Target UART bridge, and runtime `GPIO0` power-cycle). Verified across host pytest, WebSerial tests, native Unity simulators, 3-target ESP32 builds, and KiCad ERC/DRC; **physical bench testing on silicon is still pending.**

### Added
- **ESP32-S3 Super Mini Carrier v2.1 — "Pocket Lab Bench" (`hardware/esp32-s3-supermini-carrier/`).**
  Expanded to `82 × 48 mm` with `JST-PH` 2P battery connector (`J7`), SPDT shelf
  power switch (`SW3`, 0 µA OFF drain), `B+`/`B-` jumper link (`J6`, placed clear
  of the USB-C plug lane), dual `B5819W` Schottky OR-ing (`D3`/`D4`), `100 kΩ`
  `VBAT` ADC divider (`GPIO7`), optional `SSD1306` `I2C1` OLED header (`J4`,
  `GPIO1`/`2`), passive piezo buzzer (`BZ1` + `Q3` + `R22` discharge, `GPIO3`),
  and ESD-protected `3.3 V` Target UART console bridge (`J5` + `USBLC6-2SC6`,
  `GPIO43`/`44`). Fixed absolute pad rotation on rotated SMD parts in
  `gen_pcb.py`. Re-verified ERC/DRC (0 errors, 0 non-library warnings,
  56/56 BOM ↔ CPL parity).
- **`esp32-s3-supermini` v2.1 firmware features (`src/hat_oled*`, `src/hat_ctrl*`, `src/main.cpp`).**
  Zero-dependency `SSD1306` driver on `Wire1` (`I2C1`, isolated from `Wire`
  `24xx` EEPROMs, fail-fast on I2C disconnect), `VBAT` percentage helpers +
  boundary tests, buzzer chimes & `[Q]` mute, debounced onboard `GPIO0` `BOOT`
  button runtime `700 ms` power-cycle (with safe OFF & fault chime on rail
  faults), and `[U]` Target UART console bridge (`115200` baud, bounded RX pump,
  `Ctrl+]` exit restoring LED/OLED).
- **ESP32-S3 Super Mini Carrier v2.0 (`hardware/esp32-s3-supermini-carrier/`).**
  74 × 42 mm KiCad 10 2-layer carrier board mounting the `ESP32-S3 FH4R2`
  Super Mini directly on 2×9 castellated edges (15.24 mm row spacing, zero
  bottom-pad bodge wires) with `ANTENNA_KEEPOUT` on `F.Cu`/`B.Cu`, isolated
  `5V → 3.3V/1.8V` `AP2112K` LDOs, boot-safe `BSS138 + AO3401A` power switch
  (`GPIO5`), `250 mA` PTC fuse, true bidirectional Quad-SPI & I2C level shifting
  (`SN74LVC2T45DCUR` + `TXS0104EPWR` with `OE` Hi-Z when unpowered), `33 Ω`
  damping resistors, dual `SRV05-4` ESD arrays, `V_TGT` ADC voltage divider
  (`GPIO4`), physical `RO/RW` interlock (`GPIO6`), `2×4` header + DNP 208-mil
  `SOIC-8` pad, 4× `M2.5` mounting holes, and JLCPCB `fab/` exports (38/38 BOM
  ↔ CPL parity).
- **`esp32-s3-supermini` firmware target (`platformio.ini`, `src/board_pins.h`,
  `src/hat_ctrl*`).** Configured for 4 MB flash / 2 MB QSPI PSRAM with native
  USB-CDC, Super Mini edge pin mapping, `V_TGT` rail telemetry & fault cut-off,
  `[V]` 700 ms power-cycle menu action, `GPIO48` WS2812 status LED, CI matrix
  entry, and native Unity tests.

## [4.0.0-rc.1] - 2026-12-26

Pre-release milestone spanning the v4 chip database, multi-family read-only
support (SPI NAND, SPI NOR/SFDP, I2C/SPI EEPROMs, Microwire `93Cxx`), Session
v4/v5 surgical commands, USB/Serial binary mode, dual-core ping-pong pipe,
read-only `flashrom` `serprog` bridge, zero-install WebSerial UI, and the
KiCad 10 ESP32-S3 Chip Hat v1.0 PCB + JLCPCB fab package. Verified in host
pytest, native Unity simulators, WebSerial unit tests, dual-target ESP32 builds,
and KiCad ERC/DRC; **physical bench testing on silicon is still pending.**

### Added
- **ESP32-S3 Chip Hat KiCad 10 PCB & JLCPCB fab package (`hardware/esp32-chip-hat/`).**
  Upgraded project/schematic to KiCad 10 (`SW_Slide_SPDT_Straight_CK_OS102011MS2Q`),
  added reproducible netlist-driven 2-layer router (`gen_pcb.py`) producing a
  routed `56 × 38 mm` PCB (`esp32-chip-hat.kicad_pcb`, solid `B.Cu` GND pour,
  `0.40 mm` power / `0.25 mm` signal traces, 17 footprints / 219 segments / 29 vias,
  0 ERC/DRC errors, 0 unconnected pads, 0 schematic parity issues), and exported
  JLCPCB Gerbers, Excellon drill, and front CPL (`fab/`).
- **ESP32-S3 Chip Hat KiCad schematic (`hardware/esp32-chip-hat/`).** ERC-clean
  2-layer carrier design with 3.3 V / 1.8 V selector (`AP2112K-1.8TRG1`),
  high-side P-FET power switch (`AO3401A` on `GPIO15`) + 250 mA PTC fuse, dual
  directional `SN74AXC4T774` level shifters, physical `RO/RW` slide switch
  (`GPIO16`), JLCPCB DRU rules, and BOM (`HAT_PIN_VCC_EN`/`HAT_PIN_RW_SENSE` in
  `src/board_pins.h`).
- **Zero-install WebSerial browser UI (`web/`).** Static HTML/CSS/ES-module
  client talking `NBIN` + Session v5 (`I`/`C`/`G`/`R`/`X`) directly over
  `navigator.serial` with in-browser SHA-256, entropy, plane-aliasing check,
  firmware signature scan, and `.bin`/`.meta.json`/`.badpages.json` downloads.
- **Microwire (`93Cxx`) read-only sequencer (`src/mw_seq.*`).** Supports
  `93C46..93C86` in 8-bit and 16-bit modes with active-HIGH `CS`, dummy-bit
  presence check, and verified reads (`test/test_mw/` read-only oracle).
- **Session v4/v5 surgical commands & headless config.** Added `'R'` (range
  read: `--start-page` / `--pages`), `'X'` (selective page re-read and in-place
  healing: `--fix-badpages`), and `'C'` (runtime config query/update: `--clock`,
  `--ecc`, `--quad`/`--single`, `--no-verify`, `--retries`, `--batch`).
- **USB/Serial binary mode (`--serial`).** `link_transport_t` unifies WiFi TCP
  and Serial/USB-CDC (`NBIN`/`NOK!` knock with silenced ASCII logs while active).
- **Dual-core ping-pong TX pipeline.** `dump_pipe_esp` overlaps SPI reads with
  transport writes across both ESP32 cores via FreeRTOS semaphores (falls back
  cleanly to single-buffer send when heap is tight).
- **Read-only `flashrom` `serprog` bridge.** Pure C `serprog` engine (`SERP`
  serial knock) blocking write/erase/status-mutation opcodes with `S_NAK`.
- **ONFI 1.0 parameter page auto-discovery.** SPI NAND counterpart to SFDP
  (`src/onfi.*` + read-only `nand_probe_onfi()` restoring `B0h`).
- **Auto-clock calibration ladder (`[K]` in serial menu).** Steps through
  `1/2/4/10/20/40 MHz` verifying two reads per speed against the 1 MHz baseline.
- **mDNS & bounded TCP full-write loop.** Advertises `esp-dumper.local`
  (`_nanddumper._tcp`) and loops on partial lwIP writes up to a 5 s stall.
- **Post-dump triage (`tools/triage_dump.py` & `verify_dump.py --triage`).**
  Computes SHA-256, Shannon entropy, erased/zero %, automatic plane check, and
  scans for `UBI#`, SquashFS, uImage, FDT/DTB, JFFS2, gzip, XZ, cpio, and ELF.
  `dump.py` also runs `check_planes` automatically after full multi-plane dumps.
- **Serial EEPROMs.** The dumper reads I2C 24xx EEPROMs (24C01 .. 24CM02) and
  SPI 25xx EEPROMs and FRAMs, 29 parts seeded from the Linux at24/at25 data
  and vendor datasheets, all compiled in. A 24xx is read in the same SOIC-8
  clip as SPI flash: the firmware lends the SPI pins to I2C (SDA on MOSI, SCL
  on CLK) and weakly holds the part's WP pin high. EEPROMs have no ID, so the
  part is picked in the menu (**[P]**, saved) or with `dump.py --chip`, which
  now also takes aliases such as `AT24C256`; the device checks the part is
  present (I2C address scan, SPI status) before using a pick or a push. The
  command session goes to v3 (`I` reports the I2C scan and the SPI status).
- **SPI NOR flash.** The dumper now reads SPI NOR chips as well as SPI NAND,
  with the same wiring and tools. The family is detected from how the chip
  answers read-ID (a match in both families is refused, not guessed). 366
  chips are imported from flashrom's chip tables (186 compiled in), a chip in
  neither list is read from its own SFDP table, and parts above 16 MiB use
  4-byte addressing. The firmware stays read-only: it never writes a NOR
  status register, so quad reads are used only when the chip's QE bit is
  already set. The profile grows to 128 bytes (schema v2) and the command
  session to v2 (`I` also reports the NOR ID view and the family); `dump.py`
  still talks to v1 firmware.
- **Standalone pick for shared chip IDs.** When several resident chips share a
  JEDEC ID, the serial menu offers **[C] Choose chip**; the choice is saved in
  NVS and reused on boot, but only for the same ID and only while that chip is
  still in the firmware's table.
- **`ecc_stripper.py` uses the chip's bad-block marker.** The marker's offset,
  width, good value and pages come from the profile (`--profile`, or the one
  `dump.py` recorded in the sidecar) instead of a fixed spare[0] byte; a marker
  on a block's last page now pads the whole block. `--profile` also supplies
  the geometry when there is no sidecar.
- **Vendor-profile stage 3: push a profile for chips the firmware doesn't
  carry.** A client connection is now a small command session: `I` (what did
  the device detect), `P` (push a `PRF` profile blob), `A` (arm it) and `G`
  (dump). The device runs every blob check plus the ID cross-check before
  staging a profile, echoes it back, and only makes it live on an `A` that
  names the staged blob's CRC; any failure discards the profile whole.
  `dump.py` resolves unknown or ambiguous IDs in `db/`, pushes and verifies the
  echo before arming, remembers ambiguous-ID choices and `--chip` in
  `dump.config.json`, and records the profile in `*.meta.json`. A bare `G`
  still dumps exactly as before, and `dump.py` falls back to it on older
  firmware.

### Fixed
- **Odd blocks on 2-plane chips were read from the wrong plane.** The READ FROM
  CACHE column address never carried the plane-select bit (bit 12 for a 2048-byte
  page; block bit RA6 selects the plane per the Micron M79A datasheet). On the
  2-plane MT29F2G01, every page of each odd block is expected to read back as the last page of
  the preceding even block. The dump was consistent across runs, so CRC and
  verify could not catch it. `chips.yml` gains an optional `planes` field
  (MT29F2G01 = 2), and the driver now sets the plane bit on every cache read.

### Changed
- **Breaking: the firmware now builds from the v4 chip database (vendor-profile
  stage 2).** `chips.yml`, `tools/gen_chips.py` and `nand_chips.*` are gone. The
  build flattens every `resident: true` chip in `db/` into the C
  `active_profile_t` table (`tools/gen_profiles.py`), and the read path runs
  against one active profile: opcodes, feature addresses, the ECC-enable bit,
  the ECC status decode, the quad-enable bit and the bad-block marker all come
  from it. `tools/chips_yml_to_db.py` converts a custom v3 `chips.yml`.
- ID detection reads three bytes and resolves them in the resident table,
  using `dev2` when chips share an ID and refusing to guess otherwise.

### Fixed
- **DS35: ECC status decoded with Micron's field.** The Dosilicon profile
  decodes the 2-bit `SR[5:4]` field, so a status such as `0x50` is "corrected",
  not Micron's "7-8 bits corrected, refresh".
- **DS35: quad-enable bit never set.** Quad mode now sets `B0h` bit 0 from the
  profile before the self-test.
- Factory bad-block markers are counted during raw dumps, using the profile's
  marker offset, width and page (the DS35's marker is 2 bytes).

### Added
- **On-device quad → single fallback.** With verify on, a page whose quad reads
  never agree is re-read single from the same cache load. After three such
  pages the rest of the dump runs single; the next dump tries quad again.
- Native golden-blob test: the C side unpacks the `PRF` blobs `chipdb.py`
  packs and checks every field, and the resident table equals the pushed bytes.
- Simulated multi-plane NAND for native tests (`test/test_sim`). The read-path
  command sequencing moved into the hardware-free `nand_seq` module so the same
  code runs on the device and against the simulator.
- **v4 chip database, stage 1 (host only).** `db/` holds the family → profile →
  chip model, and `tools/chipdb.py` validates it, resolves each chip to the flat
  device profile, expands ECC schemes to a 16-entry map, disambiguates shared
  JEDEC IDs without guessing, and packs the fail-closed `PRF` push blob. The
  firmware still builds from `chips.yml`, and a test keeps the two in agreement.
- GitHub Actions CI: pytest, native Unity tests, firmware builds for both
  targets, and a generated-chip-table drift check on every PR.
- `tools/check_planes.py` finds that signature in existing dumps so affected
  ones can be re-taken.

## [3.1.1] - 2026-08-17

### Fixed
- **Boot-loop crash when WiFi fails to connect.** `loop()` dereferenced a null TCP
  server after a failed `wifi_transport_init` (much more reachable since v3.1.0
  made WiFi credentials empty by default). Guarded the null server, and `setup()`
  no longer dead-ends: press `'M'` to enter credentials and it retries live.
- **ECC-on dumps now flag uncorrectable pages.** The firmware reads the on-die ECC
  status (ECCS) after each page when ECC is enabled and reports uncorrectable /
  refresh-recommended counts (and the first 20 uncorrectable page indices). A CRC
  over corrected-or-not data cannot reveal an uncorrectable page, so without this a
  damaged page passed silently. Decoding is per datasheet Table 9.

## [3.1.0] - 2026-08-17

Integrity, persistence, and portability. Verified on real MT29F2G01 silicon plus
the automated suites (host pytest + native Unity, dual-target compilation).

### Added
- **Per-page CRC32 integrity (wire proto v2).** Each page is now sealed with a
  CRC32 the PC re-checks; failures are pinned to a page index in a
  `<dump>.badpages.json` sidecar (data still written, so majority vote keeps every
  byte). Turns a silently-corrupt dump — the `dump2` failure mode — into a loud,
  localized one. `dump.py` still accepts v1 dumps.
- **Persistent settings.** The ESP32 saves its config (WiFi creds, port, SPI
  clock, read mode, verify, ECC, retries, batch size) to NVS on every menu exit and
  reloads it on boot — geometry stays auto-detected. `dump.py` gains `--ip`/`--port`/
  `--out-dir`, remembered in a local (gitignored) `dump.config.json` so flags are
  needed only once. A `config_validate()` clamp guards against corrupt NVS records.
- **Runtime capability report + self-sizing.** At boot the firmware prints the
  chip model, cores, clock, free heap/PSRAM, and flash — all queried live, so the
  same binary runs on any ESP32 variant without board edits. The send buffer is
  sized from the detected free heap.
- **Throughput knob (`[B]` batch pages/write).** Coalesces N page-frames into one
  TCP write to cut per-write overhead; runtime-selectable so you can benchmark and
  pick the best for your link, auto-clamped to available memory.
- **`verify_dump.py`.** CRC-verdict health report for a dump, plus CRC-aware
  cross-dump repair: each page is taken from a copy that passed its CRC, with
  majority voting only where every dump flagged the page bad.
- **Re-dumpable serve loop** — the dumper serves each new client without an ESP
  reset between dumps; `'M'` in the serial console re-opens the config menu live.
- **`dump.py` progress** now shows elapsed time and ETA, and the summary reports
  average throughput.

### Documentation
- Hardware **write-protection** guidance (CS# pull-up, WP# tie for single mode)
  added to the User Guide.

### Security
- **WiFi credentials no longer ship in source** — compiled defaults are empty;
  creds are entered once via the serial menu and persisted to NVS. (Prior
  hardcoded credentials remain in git history; rotate that WiFi password to fully
  retire them.)

### Changed
- Wire protocol version bumped `1` → `2`; header flag bit3 signals per-page CRC.

### Fixed
- **SPI clock is now actually applied.** The menu-selected clock was set but never
  pushed to the SPI device, pinning every dump to 1 MHz (~0.05 MB/s). Added
  `nand_set_clock()`; a 10 MHz dump is now bit-identical across runs and ~20–40×
  faster.
- **Graceful mid-dump disconnect.** `cmd_dump` now checks each send and aborts
  cleanly back to the wait state instead of streaming into a dead socket.

## [3.0.0] - 2026-08-16

Chip-agnostic release. Auto-detects the SPI NAND chip, adds ESP32-S3 support, and
fixes the bugs that corrupted 2 Gbit dumps.

> Verified via the automated test suites (host pytest + native Unity) and
> dual-target compilation. Hardware bench verification on real silicon is still
> pending (Task 14 of the implementation plan).

### Added
- JEDEC-ID **chip auto-detection** from a community-editable `chips.yml` registry,
  compiled to a C table by a build-time hook (`tools/gen_chips.py`) with schema
  validation.
- **ECC on/off toggle** in the config menu (default OFF/raw), recorded in the dump
  metadata.
- **32-byte geometry handshake header** — `dump.py` and `ecc_stripper.py`
  self-configure from it, so page-size mismatches can no longer occur.
- **Quad (x4) self-test** at boot with automatic fallback to single x1.
- **ESP32-S3** build target alongside ESP32-classic; per-target pins in
  `board_pins.h`.
- `.meta.json` sidecar written next to each dump.
- Documentation: Quick Start, User, and Developer guides, plus CONTRIBUTING.
- Native (host) unit tests and a Python test suite.

### Changed
- Serial menu (v3.0) shows the detected chip and pre-fills geometry; geometry,
  ECC, and read mode are runtime-configurable.
- `ecc_stripper.py` is parameterized by geometry (from the sidecar or flags)
  instead of hard-coded 2112-byte pages / 1024 blocks.
- `dump.py` derives the total size from the header; its network flow moved under
  `main()` so the module is importable/testable.
- Feature-register handling corrected to Micron semantics (B0h is the
  Configuration register, `ECC_EN` = bit 4; no QE bit).

### Fixed
- **Row-address overflow** — row addresses widened from `uint16_t` to `uint32_t`,
  so 2 Gbit chips read every block instead of aliasing the upper half into the
  lower.
- **Quad init abort** — removed the bogus QE-bit write that made selecting quad
  fail initialization on Micron parts.
- **Verify-buffer overflow** when the page size exceeded 2176 with verify on.
- **ECC status** now read as the full 3-bit field (was masking only 2 bits).
- **Verify with 0 retries** no longer falsely fails good pages.
- **CRC32 polynomial** in the wire header corrected (`0xEDB88420` → `0xEDB88320`)
  so it matches Python `zlib.crc32`.

### Removed
- `src/config.yml` (superseded by `chips.yml`) and the obsolete `src/quad.cpp.bk`.

### Hardware
- Datasheet-verified ESP32-S3 SPI pins (GPIO9–14, FSPI IOMUX) chosen to avoid the
  SoC's own flash/PSRAM pins and all strapping/USB/UART pins.
