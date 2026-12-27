# Project Handover

Current engineering state, verification matrix, active hardware/software
milestones, and critical gotchas for **ESP32 SPI NAND / NOR / EEPROM Dumper**.
For installation and daily usage, see [README.md](README.md) and
[docs/QUICKSTART.md](docs/QUICKSTART.md).

## 1. Current Baseline

- **Latest pre-release tag:** `v4.0.0-rc.3` (10 release assets, SI-polished Carrier v2.1 Gerbers + all 3 firmware builds).
- **Merged on `master` after `v4.0.0-rc.3`:**
  - `docs/ROADMAP_V3_OPENLAB_PRO.md` (PR #21) — v3.0 modular baseboard & pods spec (entry gate: `v4.0.0` stable).
  - `tools/export_jlcpcb_cpl.py` + `tests/test_jlcpcb_cpl.py` (PR #22) — exact JLCPCB CPL and Economic SMD PCBA BOM/CPL exports.
  - **OpenFlash Studio (`web/`)** (PR #23) — zero-install, zero-CDN 6-tab static workbench supporting Chrome/Edge WebSerial (`NBIN` Session v5) and 100% offline `.bin` analysis, fed by `web/chips_catalog.json` (all 397 chips + 138-byte `PRF` blobs).
- **Chip database (`db/`):** **397 validated chips** (**217 resident**): `spi-nand` 2/2, `spi-nor` 186/366, `i2c-eeprom` 13/13, `spi-eeprom` 16/16 (schema v2, 128-byte profile / 138-byte `PRF` push blob).
- **Wire protocol:** **Session v5** (`I`/`P`/`A`/`G`/`R`/`X`/`C` + `NANDMP` v2 CRC32-framed pages) over both WiFi TCP and USB-CDC (`NBIN`/`NOK!`), plus read-only `flashrom` `serprog` (`SERP`).

## 2. Verification Matrix

| Layer | Status | Evidence / Scope |
|---|---|---|
| **Host Python suite** | ✅ Passing | `python3 -m pytest -q` (182 tests: chip DB, tools, CPL exporter, Python↔JS parity, golden vectors) |
| **OpenFlash Studio (`web/`)** | ✅ Passing | `node --test web/*.test.mjs` (16/16: protocol, analysis, strings, demo dump, virtual hex window, catalog blobs, telemetry parser, `SerialClient` self-healing knock) |
| **Native C Unity suite** | ✅ Passing | `pio test -e native` (9 suites: pure, profile, sim, nor, eeprom, mw, session, serprog, tools) |
| **Firmware builds (3 targets)** | ✅ Passing | `esp32dev`, `esp32-s3-devkitc-1`, `esp32-s3-supermini` |
| **ESP32-S3 Super Mini live USB-CDC** | ✅ Verified on silicon | Flashed `esp32-s3-supermini`; instant `NBIN` knock from `config_menu()` (`4 ms`), empty bus `0xFF`/`spi_sr=0xFF` (no phantom `RDSR 0x00`), Session v5 `'I'`/`'C'` (`6 ms`), `M→Q→V→S` (`824 ms`), repeat `NBIN` (`7 ms`) |
| **Carrier v2.1 KiCad 10 PCB** | ✅ DRC/ERC clean | `0` ERC/DRC errors, `0` non-library warnings, `56/56` BOM↔CPL parity, SI-polished `0.45 mm` `5V` trunk & `3W` clock spacing; audited safe to fabricate bare PCB |
| **Physical flash-chip & Carrier v2.1 bring-up** | ⏳ Pending | Attach Carrier v2.1 PCB + real NAND/NOR/EEPROM chips and run `docs/hardware-test-plan.md` stages 1–6 before tagging `v4.0.0` stable |

## 3. Hardware Summary

- **Active carrier:** [ESP32-S3 Super Mini Carrier v2.1 ("Pocket Lab Bench")](hardware/esp32-s3-supermini-carrier/README.md) — `82 × 48 mm` 2-layer PCB for `ESP32-S3 Super Mini (FH4R2)`. Bare PCB ready for fabrication/hand-assembly (`fab/bom-jlcpcb-smd.csv` + `fab/cpl-jlcpcb-smd.csv` for Economic SMD PCBA, or source loose parts separately).
  - *Before ordering PCBA:* replace `VERIFY-2X4P` on `J2`, deduplicate `C124377`, and confirm live LCSC stock/pin-1 rotations in JLCPCB preview.
- **Reference carrier:** [ESP32-S3 Chip Hat v1.0](hardware/esp32-chip-hat/README.md) — `56 × 38 mm` fixed-direction `SN74AXC4T774` carrier for `esp32-s3-devkitc-1`.
- **Planned successor:** [v3.0 OpenLab Pro](docs/ROADMAP_V3_OPENLAB_PRO.md) — 4-layer baseboard, `1.2–3.6 V` programmable rail + `INA226`, voltage-margining recovery, snap-on pods (gated on `v4.0.0` stable).

## 4. Ordered Next Milestones

1. **Carrier v2.1 silicon bring-up & real-chip benchmarks** — assemble Carrier v2.1 and run [docs/hardware-test-plan.md](docs/hardware-test-plan.md) stages 0–6 (bare `ESP32-S3 Super Mini` USB-CDC Session v5 is already verified on silicon!).
2. **Option 2 — `tools/studio_server.py` companion bridge** — lightweight local Python server serving `web/` and bridging browser WebSocket/HTTP requests to WiFi TCP (`esp-dumper.local` / IP) and local serial ports (with unit tests and CI).
3. **Cut `v4.0.0` stable release** — once physical silicon testing passes on real chips and Carrier v2.1.
4. **Begin v3.0 OpenLab Pro** — follow [docs/ROADMAP_V3_OPENLAB_PRO.md](docs/ROADMAP_V3_OPENLAB_PRO.md).

## 5. Critical Gotchas & Invariants

- **Linux missing `/dev/ttyACM0` on ESP32-S3 (`303a:1001`):** Some Linux setups include `blacklist cdc_acm` in `/etc/modprobe.d/*.conf`. Check with `grep -rn cdc_acm /etc/modprobe.d/` and load with `sudo modprobe cdc_acm`. Also verify `dialout` (Debian/Ubuntu) or `uucp` (Arch) group membership.
- **First-boot `config_menu()` gate:** `setup()` blocks in `config_menu()` (`Select> `) until **`S`** is sent once over serial. Afterward `loop()` listens for `NBIN`, `SERP`, and `M`. Always close `pio device monitor` before opening `--serial` or WebSerial.
- **Session v5 `'X'` and `E_BAD_RANGE`:** Multi-batch `'X'` rereads (> 64 pages) must re-knock `NBIN` per batch because `'G'`/`'R'`/`'X'` return to `loop()`. On `E_BAD_RANGE`, `serve_session()` stays in `NAND_SESS_MORE`, so the client must send `PEXIT00` (`packSessionClose()`) to return cleanly to `loop()`.
- **Super Mini pinout difference:** `WP#/SIO2` is **`GPIO 8`** on `esp32-s3-supermini` (vs `GPIO 14` on `esp32-s3-devkitc-1`).
- **Carrier v2.1 `3.3 V` battery dropout:** `D4` (`B5819W`) + `U1` (`AP2112K-3.3`) require `VBAT ≳ 3.8 V` for regulated `3.3 V` target output on battery alone; use USB-C when running a low cell.
- **CI drift gate on `db/`:** Any edit to `db/` must regenerate and commit `src/nand_profiles_generated.h`, `test/test_profile/golden_blobs.h`, and `web/chips_catalog.json`.
- **Historical forensics docs:** Earlier target-specific reports remain archived under `docs/handover/` for reference only; do not overwrite them with general project handover notes.
