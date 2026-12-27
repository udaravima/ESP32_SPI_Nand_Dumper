# Developer Guide

How the codebase is organized, how the Session v5 wire protocol and chip
database work, how OpenFlash Studio (`web/`) is structured, and how to build,
test, and extend the project. For operating the tool, see the
[User Guide](USER_GUIDE.md). For current project status and open milestones,
see [HANDOVER.md](../HANDOVER.md).

## Contents

- [Architecture](#architecture)
- [OpenFlash Studio (`web/`)](#openflash-studio-web)
- [The chip database and code generation](#the-chip-database-and-code-generation)
- [Adding a chip](#adding-a-chip)
- [Adding a board](#adding-a-board)
- [The wire protocol (Session v5)](#the-wire-protocol-session-v5)
- [Build system](#build-system)
- [Testing & CI](#testing--ci)
- [Hardware designs](#hardware-designs)
- [SPI / NAND reference](#spi--nand-reference)
- [Design docs](#design-docs)

## Architecture

The firmware isolates **pure C logic** (zero Arduino/ESP-IDF dependencies,
unit-tested on the host) from **hardware-coupled** drivers and transport glue.

### Firmware (`src/`)

| File | Responsibility | Pure? |
|---|---|---|
| [`nand_profile.h`](../src/nand_profile.h) / [`.cpp`](../src/nand_profile.cpp) | `active_profile_t` (schema v2, 128 B); ECC decode; tier 2/3 checks; `PRF` blob unpack; ID resolution; BBM metadata | ✅ host-testable |
| `nand_profiles_generated.h` | Generated `NAND_RESIDENT[]` table (217 resident chips from `db/`, do not edit) | ✅ data |
| [`nand_addr.h`](../src/nand_addr.h) | `nand_row_addr()` — 32-bit row from block/page | ✅ host-testable |
| [`dump_header.h`](../src/dump_header.h) / [`.cpp`](../src/dump_header.cpp) | 32-byte `NANDMP` v2 geometry header pack + CRC32 | ✅ host-testable |
| [`config_store.h`](../src/config_store.h) / [`.cpp`](../src/config_store.cpp) | `nand_app_config_t`; `config_defaults()` / `config_validate()` clamp | ✅ host-testable |
| [`sys_info.h`](../src/sys_info.h) / [`.cpp`](../src/sys_info.cpp) | `sys_recommend_batch_pages()` — memory-aware batch sizing | ✅ host-testable |
| [`nand_seq.h`](../src/nand_seq.h) / [`.cpp`](../src/nand_seq.cpp) | SPI NAND read sequencer over bus callback; plane-select column; verified read + quad → single fallback | ✅ host-testable |
| [`nor_seq.h`](../src/nor_seq.h) / [`.cpp`](../src/nor_seq.cpp) | SPI NOR read sequencer (`03h`/`6Bh`, 4-byte modes, QE check, SFDP read) | ✅ host-testable |
| [`sfdp.h`](../src/sfdp.h) / [`.cpp`](../src/sfdp.cpp) | JESD216 SFDP/BFPT parser and profile builder | ✅ host-testable |
| [`onfi.h`](../src/onfi.h) / [`.cpp`](../src/onfi.cpp) | ONFI 1.0 parameter page parser and CRC-16 validator | ✅ host-testable |
| [`eeprom_seq.h`](../src/eeprom_seq.h) / [`.cpp`](../src/eeprom_seq.cpp) | I2C `24xx` and SPI `25xx`/FRAM read-only sequencer | ✅ host-testable |
| [`mw_seq.h`](../src/mw_seq.h) / [`.cpp`](../src/mw_seq.cpp) | Microwire `93Cxx` (8-bit/16-bit, active-HIGH `CS`) read-only sequencer | ✅ host-testable |
| [`chip_detect.h`](../src/chip_detect.h) / [`.cpp`](../src/chip_detect.cpp) | Resolves NAND/NOR views against resident table, including cross-family ambiguity | ✅ host-testable |
| [`nand_session.h`](../src/nand_session.h) / [`.cpp`](../src/nand_session.cpp) | Session v5 command state machine (`I`/`P`/`A`/`G`/`R`/`X`/`C`) and `NRSP` framing | ✅ host-testable |
| [`clock_cal.h`](../src/clock_cal.h) / [`.cpp`](../src/clock_cal.cpp) | SPI clock calibration ladder (`1..40 MHz`, dual-read match vs baseline) | ✅ host-testable |
| [`dump_pipe.h`](../src/dump_pipe.h) / [`.cpp`](../src/dump_pipe.cpp) | 2-slot ping-pong ring state for overlapping SPI reads and transport writes | ✅ host-testable |
| [`serprog.h`](../src/serprog.h) / [`.cpp`](../src/serprog.cpp) | Read-only `flashrom` `serprog` engine (`S_NAK` on write/erase/status mutations) | ✅ host-testable |
| [`hat_ctrl.h`](../src/hat_ctrl.h) / [`.cpp`](../src/hat_ctrl.cpp) | Carrier v2.1 `V_TGT`/`VBAT` divider scaling, rail classification, and LiPo `%` helpers | ✅ host-testable |
| [`pin_diag.h`](../src/pin_diag.h) / [`.cpp`](../src/pin_diag.cpp) | Weak-pull-only (zero `OUTPUT`) pin-continuity & short self-test (`CS#`/`CLK`/`D0..D3`, Carrier v2.1 aware) | ✅ host-testable |
| [`link_transport.h`](../src/link_transport.h) | Transport-agnostic byte-stream vtable shared by WiFi TCP and USB/Serial | — interface |
| [`board_pins.h`](../src/board_pins.h) | Per-target pinout macros (`esp32dev`, `esp32-s3-devkitc-1`, `BOARD_S3_SUPERMINI`) | — macros |
| [`config_nvs.cpp`](../src/config_nvs.cpp) | NVS config persistence via `Preferences` | ❌ hardware |
| [`sys_info_esp.cpp`](../src/sys_info_esp.cpp) | Runtime chip/heap/PSRAM capability reporting | ❌ hardware |
| [`nand_driver.h`](../src/nand_driver.h) / [`.cpp`](../src/nand_driver.cpp) | ESP32 SPI master binding, feature regs, ONFI probe, shared `nand_spi_xfer` | ❌ hardware |
| [`nor_driver.h`](../src/nor_driver.h) / [`.cpp`](../src/nor_driver.cpp) | Binds `nor_seq` to ESP32 SPI master | ❌ hardware |
| [`eeprom_driver.h`](../src/eeprom_driver.h) / [`.cpp`](../src/eeprom_driver.cpp) | Shared-pin SPI↔I2C bus hand-over and `eeprom_seq` binding | ❌ hardware |
| [`dump_pipe_esp.h`](../src/dump_pipe_esp.h) / [`.cpp`](../src/dump_pipe_esp.cpp) | FreeRTOS dual-core wrapper over `dump_pipe_ring_t` | ❌ hardware |
| [`wifi_transport.h`](../src/wifi_transport.h) / [`.cpp`](../src/wifi_transport.cpp) | WiFi connect, mDNS (`esp-dumper.local`), TCP server with bounded full-write loop | ❌ hardware |
| [`serial_transport.h`](../src/serial_transport.h) / [`.cpp`](../src/serial_transport.cpp) | Binary `Serial` transport (`NBIN`/`SERP`) | ❌ hardware |
| [`hat_ctrl_esp.h`](../src/hat_ctrl_esp.h) / [`.cpp`](../src/hat_ctrl_esp.cpp) | Carrier v2.1 power switch, ADC reads, WS2812 RGB, piezo PWM, `GPIO0` button | ❌ hardware |
| [`hat_oled.h`](../src/hat_oled.h) / [`.cpp`](../src/hat_oled.cpp) | Zero-dependency `SSD1306` driver on `Wire1` (`I2C1`, isolated from `Wire` `24xx`) | ❌ hardware |
| [`main.cpp`](../src/main.cpp) | Boot flow, `config_menu()`, `serve_session()`, `NBIN`/`SERP`/`M` loop | ❌ hardware |

**Boot flow** (`src/main.cpp` → `setup()`): init Carrier v2.1 control/OLED (if
`BOARD_S3_SUPERMINI`) → bring SPI up at `1 MHz` → read `9Fh` (NAND & NOR views)
→ `chip_detect_resident()` (falling back to SFDP for unknown NOR, ONFI probe
for NAND, or EEPROM scan when silent) → run `config_menu()` (`Select> `,
exiting on **`[S]`**) → apply profile/ECC/mode → quad self-test → connect WiFi
+ mDNS → enter `loop()` listening for `'M'` (reopen menu), `"NBIN"` (Session v5
over USB/Serial), `"SERP"` (`flashrom serprog`), or TCP clients.

### Host tools

| File | Responsibility |
|---|---|
| [`dump.py`](../dump.py) | TCP & USB-CDC (`--serial`, `NBIN`) Session v5 receiver; `--chip` push, `--start-page`/`--pages` (`R`), `--fix-badpages` (`X`), runtime config flags (`C`) |
| [`ecc_stripper.py`](../ecc_stripper.py) | Strips spare/OOB using sidecar or `--profile` BBM metadata |
| [`verify_dump.py`](../verify_dump.py) | CRC-verdict health report, `--triage`, and CRC-aware cross-dump repair |
| [`tools/binary_compare_fix.py`](../tools/binary_compare_fix.py) | Byte-level majority-vote repair across multiple dumps |
| [`tools/check_planes.py`](../tools/check_planes.py) | Detects odd-block plane-aliasing signature on 2-plane NAND dumps |
| [`tools/triage_dump.py`](../tools/triage_dump.py) | Fast stdlib triage: SHA-256, Shannon entropy, erased/zero `%`, plane check, 11 firmware signatures |
| [`tools/chipdb.py`](../tools/chipdb.py) | Load, validate, resolve, flatten `db/`, and pack 138-byte `PRF` blobs |
| [`tools/gen_profiles.py`](../tools/gen_profiles.py) | Emit `src/nand_profiles_generated.h` (and `--golden` test blobs) from `db/` |
| [`tools/gen_web_catalog.py`](../tools/gen_web_catalog.py) | Emit `web/chips_catalog.json` (all 453 chips + `PRF` hex blobs, plus the held-back list) from `db/` |
| [`tools/import_flashrom.py`](../tools/import_flashrom.py) | Import SPI NOR chip definitions from flashrom into `db/chips/spi-nor/flashrom-*.yml` |
| [`tools/import_spinand.py`](../tools/import_spinand.py) | Import SPI NAND chips that several open projects agree on into `db/chips/spi-nand/imported-*.yml`; the rest go to `db/review/spi-nand.yml` with a reason |
| [`tools/chips_yml_to_db.py`](../tools/chips_yml_to_db.py) | One-shot converter from legacy v3 `chips.yml` |
| [`tools/export_jlcpcb_cpl.py`](../tools/export_jlcpcb_cpl.py) | Convert KiCad `*-pos.csv` into exact JLCPCB CPL + SMD Economic PCBA BOM/CPL pairs |
| [`tools/studio_server.py`](../tools/studio_server.py) | Stdlib HTTP + RFC 6455 WebSocket companion bridge (`/ws/tcp`, `/ws/serial`, `/api/*`, loopback-locked) for OpenFlash Studio |

## OpenFlash Studio (`web/`)

Zero-install, zero-CDN ES-module web app serving both live WebSerial (`NBIN`
Session v5) and 100% offline `.bin` analysis:

| File | Responsibility |
|---|---|
| [`web/index.html`](../web/index.html) / [`styles.css`](../web/styles.css) | 6-tab responsive workbench, theme toggle, accessible `<dialog>` carver, `@container` tables |
| [`web/app.js`](../web/app.js) | UI state, tab orchestration, O(1) hover page-health heatmap, rAF-coalesced UART console |
| [`web/protocol.js`](../web/protocol.js) | `NANDMP` v2, `NRSP` Session v5 packers/parsers, `PEXIT00` close, Carrier v2.1 telemetry parser, 11 firmware signatures |
| [`web/analysis.js`](../web/analysis.js) | Pure DOM-free JS ports of `ecc_stripper`, `verify_dump`, `binary_compare_fix`, `check_planes`, `triage_dump`, `carveSlice`, `findPattern` |
| [`web/hexview.js`](../web/hexview.js) | Virtualized Hex + ASCII + Main/OOB/BBM viewer capping virtual scroll height at `8,000,000 px` for 256 MiB files |
| [`web/serial_client.js`](../web/serial_client.js) | Persistent WebSerial `NBIN` client (`I`/`C`/`P`/`A`/`G`/`R`/`X` w/ per-64-page re-knock, `E_BAD_RANGE` teardown) + Carrier v2.1 menu actions |
| [`web/pinout.js`](../web/pinout.js) | Accessible inline SVGs matching Carrier v2.1 (`J2` 2×4, `J5` 1×3 UART, SOIC-8 clip, 24xx I2C) |
| [`web/chips_catalog.json`](../web/chips_catalog.json) | Generated catalog of all 453 chips + exact 138-byte `PRF` schema v2 hex blobs. Each chip also has `listed_by`, `confirmed`, `raw_only` and `low_voltage`; `held_back` lists parts that have no blob and cannot be armed; `nand_templates` and `blob_fields` let the Add chip form build a profile without repeating the vendor logic |
| [`web/custom_chip.js`](../web/custom_chip.js) | A person's own SPI NAND chips, without DOM: `checkChip` (same rules as `chipdb.check_flat`), `buildBlob` (fills a Python-made template), the `db/chips/` YAML reader and writer, and the share link (`shareUrl`, in step with `.github/ISSUE_TEMPLATE/share-chip.yml`) |
| [`web/chip_form.js`](../web/chip_form.js) | The Add chip dialog: fields, messages, live size. Storage (`localStorage`, key `my-chips`) and arming are in `app.js` |
| [`web/saved_work.js`](../web/saved_work.js) | Keeps the open dump, repair slots, bookmarks and UART log in IndexedDB. Bytes are written once per dump (`savedId`) and in the same transaction as their page list. Code that changes `dump.data` must set `dump.savedId = null`; code that changes the work must call `saveOpenWork()` in `app.js`. Small choices are in `localStorage` (`on-screen`, an allowlist) |
| [`web/protocol.test.mjs`](../web/protocol.test.mjs) / [`analysis.test.mjs`](../web/analysis.test.mjs) | Node test runner suites verifying byte-for-byte C/Python/JS parity |

## The chip database and code generation

[`db/`](../db/README.md) is the single human-editable source of truth:
**453 validated chips** (**217 resident**): `spi-nand` (2/58), `spi-nor`
(186/366), `i2c-eeprom` (13/13), `spi-eeprom` (16/16), flattened into the
128-byte `active_profile_t` (schema v2) and 138-byte `PRF` push blob.

Three committed artifacts are generated from `db/` (CI fails if any drift):

1. `src/nand_profiles_generated.h` — `python3 tools/gen_profiles.py` (also runs
   automatically as a PlatformIO `pre:` script via `platformio.ini`).
2. `test/test_profile/golden_blobs.h` — `python3 tools/gen_profiles.py --golden`.
3. `web/chips_catalog.json` — `python3 tools/gen_web_catalog.py`.

## Adding a chip

See [CONTRIBUTING.md](../CONTRIBUTING.md). In short: add `db/chips/<part>.yml`,
run `python3 tools/chipdb.py`, regenerate all three derived files, run tests,
and open a PR.

## Adding a board

1. Add a target branch in [`src/board_pins.h`](../src/board_pins.h) (avoid
   internal flash/PSRAM, strapping, USB, and UART0 pins; use `SPI2_HOST` or
   `SPI3_HOST`).
2. Add an `[env:...]` block in [`platformio.ini`](../platformio.ini) and to the
   CI matrix in [`.github/workflows/ci.yml`](../.github/workflows/ci.yml).

## The wire protocol (Session v5)

Both WiFi TCP and USB/Serial (`NBIN` knock → `NOK!` reply) feed the same
`nand_session` state machine ([`src/nand_session.h`](../src/nand_session.h)).

| Command | Payload | Reply / Behavior |
|---|---|---|
| `'I'` | none | `NRSP` **40 B** info: session ver (`5`), schema ver (`2`), max page u32, NAND ID[3], chip state u8 (`0` resident .. `5` picked), profile name[24], NOR ID[3], family u8, I2C ACK mask u8, SPI EEPROM status u8 |
| `'P'` | 138 B `PRF` blob | `NRSP` **53 B** echo (staged only; fail-closed on any check or ID/presence mismatch) |
| `'A'` | staged CRC32 u32 LE | `NRSP` empty (arms staged profile live) |
| `'C'` | 12 B cfg + bitmask | `NRSP` **12 B** active runtime cfg (`spi_clock_hz`, `flags`, `max_retries`, `batch_pages`) |
| `'G'` | none | 32 B `NANDMP` v2 header + CRC32-framed page stream (returns to `loop()`) |
| `'R'` | `start u32` + `count u32` | `NANDMP` v2 header + CRC32-framed slice of pages (returns to `loop()`) |
| `'X'` | `count u16` (`≤ 64`) + `page u32`... | `NANDMP` v2 header + sparse CRC32-framed pages (returns to `loop()`; re-knock `NBIN` per 64-page batch) |

**Session invariants:**

- Every `NRSP` frame is `"NRSP" | cmd u8 | status u8 | len u16 LE | payload | CRC32 LE`.
- `'I'`/`'P'`/`'A'`/`'C'` keep `serve_session()` open (`NAND_SESS_MORE`, 30 s idle timeout).
- `'G'`/`'R'`/`'X'` stream and return to `loop()` — except when `'R'` or `'X'` returns `E_BAD_RANGE`, which leaves `serve_session()` open (`NAND_SESS_MORE`). Clients send **`PEXIT00`** (`0x50 "EXIT00"`) to trigger `E_BAD_MAGIC` and cleanly exit back to `loop()`.
- On USB/Serial, `"SERP"` switches into the read-only `flashrom` `serprog` loop (`src/serprog.cpp`).

### `NANDMP` v2 dump header (32 bytes, little-endian)

| Offset | Size | Field |
|---|---|---|
| 0 | 6 | magic `"NANDMP"` |
| 6 | 1 | proto version (`2`) |
| 7 | 1 | flags: bit0 ECC on, bit1 quad, bit2 verify, bit3 per-page CRC, bit4 SPI NOR |
| 8 / 10 / 12 / 14 | 2 ea | `page_size`, `spare_size`, `pages_per_block`, `total_blocks` |
| 16 | 4 | `total_pages` |
| 20 / 21 / 22 / 23 | 1 ea | `mfr_id`, `dev_id`, `page_addr_bits`, `reserved` |
| 24 | 4 | `total_bytes` |
| 28 | 4 | reflected CRC32 (`0xEDB88320`) of bytes `0..27` |

Each proto-v2 page frame is `[page_size data bytes][4-byte LE CRC32]`. Byte-for-byte
parity across C (`dump_header_pack`), Python (`dump.py:parse_header`), and JS
(`web/protocol.js:parseHeader`) is pinned against golden vectors in
[`tests/test_dump_header.py`](../tests/test_dump_header.py) and
[`web/protocol.test.mjs`](../web/protocol.test.mjs).

## Build system

[`platformio.ini`](../platformio.ini) defines **four** environments:

| Env | Purpose |
|---|---|
| `esp32dev` | ESP32-classic (`VSPI` / `SPI3_HOST`) |
| `esp32-s3-devkitc-1` | ESP32-S3 DevKitC (`FSPI` / `SPI2_HOST`) |
| `esp32-s3-supermini` | ESP32-S3 Super Mini `FH4R2` + Carrier v2.1 (4 MB flash, 2 MB PSRAM, native USB-CDC) |
| `native` | Host Unity test runner (`test_build_src = yes`, pure modules filtered in `build_src_filter`) |

## Testing & CI

```bash
pip install -r requirements-dev.txt
python3 tools/chipdb.py            # validate db/
python3 -m pytest -q               # host tools, chip DB, CPL exporter, Python/JS parity
node --test web/*.test.mjs         # OpenFlash Studio protocol & analysis tests
pio test -e native                 # 9 Unity suites (pure, profile, sim, nor, eeprom, mw, session, serprog, tools)
pio run -e esp32dev -e esp32-s3-devkitc-1 -e esp32-s3-supermini
```

GitHub Actions ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)) runs
`host` (`pytest` + drift check on `src/nand_profiles_generated.h`,
`test/test_profile/golden_blobs.h`, and `web/chips_catalog.json`), `web` (Node
22), `native` (PlatformIO Unity), and a 3-target `firmware` matrix on every PR.

For PCB changes, verify KiCad ERC, DRC with `--schematic-parity`, and
`tools/export_jlcpcb_cpl.py` BOM↔CPL parity (documented in each hardware README).

## Hardware designs

- **[ESP32-S3 Super Mini Carrier v2.1](../hardware/esp32-s3-supermini-carrier/README.md)** — active 2-layer `82 × 48 mm` design (`fab/` SI-polished in `v4.0.0-rc.3`, 56/56 BOM↔CPL parity).
- **[ESP32-S3 Chip Hat v1.0](../hardware/esp32-chip-hat/README.md)** — reference `56 × 38 mm` DevKitC carrier.
- **[v3.0 OpenLab Pro Roadmap](ROADMAP_V3_OPENLAB_PRO.md)** — planned 4-layer modular successor after `v4.0.0` stable.

## SPI / NAND reference

- **Row address:** `row = (block << page_addr_bits) | (page & (pages_per_block - 1))` as `uint32_t` ([`src/nand_addr.h`](../src/nand_addr.h)).
- **MT29F2G01 commands:** `FFh` reset, `13h` page read, `0Bh` single cache read, `6Bh` quad 1-1-4 cache read, `0Fh`/`1Fh` get/set feature (`A0h` lock, `B0h` config/`ECC_EN`, `C0h` status/3-bit `ECCS`), `9Fh` read ID.

## Design docs

- [`superpowers/specs/2026-08-15-nand-dumper-generalization-design.md`](superpowers/specs/2026-08-15-nand-dumper-generalization-design.md)
- [`superpowers/specs/2026-08-23-vendor-profile-architecture-design.md`](superpowers/specs/2026-08-23-vendor-profile-architecture-design.md)
- [`superpowers/specs/2026-10-05-spi-nor-design.md`](superpowers/specs/2026-10-05-spi-nor-design.md)
- [`superpowers/specs/2026-10-05-eeprom-design.md`](superpowers/specs/2026-10-05-eeprom-design.md)
- [`superpowers/plans/2026-08-15-nand-dumper-generalization.md`](superpowers/plans/2026-08-15-nand-dumper-generalization.md)
