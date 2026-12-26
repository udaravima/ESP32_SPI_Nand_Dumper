# v3.0 "OpenLab Pro" — Architecture & TODO Spec

> **Status:** Planned (not started)  
> **Entry Gate:** Complete first-article silicon bring-up on **ESP32-S3 Super Mini Carrier v2.1** (`v4.0.0-rc.3+`), publish real throughput benchmarks, and cut **`v4.0.0` stable** before ordering v3.0 hardware.  
> **Target BOM:** `~$25–40` baseboard + `~$2–5` per snap-on Personality Pod.

This document captures the full **v3.0 OpenLab Pro** design so nothing is lost while we finish releasing v4.0 / Carrier v2.1.

---

## 1. Scope & Positioning vs. XGecu T48 / T56

v3.0 does **not** try to clone T56's FPGA + 56 programmable high-voltage pin drivers. Instead, it targets the modern embedded storage, router/IoT/automotive repair, and firmware-forensics workflows where closed-source Windows programmers fall short.

### Where OpenLab Pro Beats T48 / T56
- **100% open-source, cross-platform stack:** Linux, macOS, Windows Python CLI, zero-install Chrome WebSerial UI, and `flashrom serprog` — no closed `Xgpro` Windows dependency.
- **Programmable `1.2 V – 3.6 V` rail + `INA226` current radar:** True `1.2 V` support, real-time `mA` monitoring to detect shorts/back-powering, and fast OCP cut-off.
- **Voltage-margining NAND recovery:** Automatically re-reads degraded/failing pages across `V_TGT` (`-10%`, `-5%`, `+5%`, `+10%`) and majority-votes to recover marginal cells.
- **In-circuit safety & live debug:** `nRST` hold pin to park a target SoC during clip dumps, ESD-protected Target UART console, and SWD/JTAG (`CMSIS-DAP`).
- **Backup-first guarded writes:** Physical `RO/RW` hardware switch **plus** enforced CRC-verified backup before any erase/write.
- **Standalone field mode:** Local microSD dumps + display + buttons with zero laptop required.

### Explicit Non-Goals
- Legacy `12–25 V` UV EPROMs, GAL/PAL/CPLDs, or 20,000 obscure vintage MCUs.
- Closed-source proprietary algorithms or unverified "black-box" chip definitions.

---

## 2. MCU Decision Matrix (Decide in Phase 0)

| Criterion | **Option A: `ESP32-P4`** (Preferred for Speed) | **Option B: `ESP32-S3-WROOM-1` (`N16R8`)** (Simpler / Cheaper) |
| :--- | :--- | :--- |
| **USB Host Link** | **Native USB 2.0 High-Speed (`480 Mbps` → `30+ MB/s`)** | USB 2.0 Full-Speed (`12 Mbps` → `~0.9 MB/s`) |
| **CPU / RAM** | Dual-core RISC-V (`400 MHz`), rich DMA | Dual-core Xtensa (`240 MHz`), `16 MB` Flash / `8 MB` PSRAM |
| **Storage Buses** | `SDMMC`, `Octal-SPI`, parallel bus, `I2C`/`UART` | `SDMMC` (4-bit), `FSPI` (Quad), `LCD_CAM` (8-bit parallel DMA) |
| **WiFi / BLE** | None built-in (needs companion chip if wanted) | **Built-in WiFi + BLE** |
| **Standalone microSD** | Yes (`20+ MB/s`) | Yes (`15–20 MB/s` — bypasses USB-FS ceiling) |
| **Tooling Maturity** | Newer (check ESP-IDF / Arduino / PlatformIO support) | Rock-solid (reuses existing repo toolchain directly) |

---

## 3. Baseboard Hardware Architecture (4-Layer `SIG-GND-PWR-SIG`)

1. **Power OR-ing (fixes v2.1 Schottky dropout):**
   - Replace `D3`/`D4` `B5819W` diodes with an ideal-diode / power-mux IC (`LM66100` or `TPS2116`, `< 20 mV` drop) so `3.3 V` targets stay regulated across the full `1S` LiPo discharge range.
   - Keep mechanical shelf switch (`0 µA` OFF drain) + `USB-C` LiPo charging.
2. **Programmable Target Supply & Telemetry:**
   - I2C-controlled buck/LDO rail: **`1.2 V – 3.6 V`** in `25 mV` steps (default **OFF** at boot/reset).
   - **`INA226`** high-side current/voltage/power sensor (`0.1 mA` resolution) + fast load switch / electronic fuse.
   - Dedicated `100 nF` + `10 µF` bulk decoupling right at the translator and pod power pin.
3. **Directional `1.2 V`-Capable Level Shifting:**
   - Replace `TXS0104E` auto-direction one-shots with directional transceivers (`SN74AXC8T245` / `SN74AXC4T774`) supporting **`1.2 V – 3.6 V`** cleanly up to **`40–80 MHz`**.
   - Gate `OE` directly to `V_TGT` (auto Hi-Z when unpowered, zero back-powering).
   - `22–33 Ω` series damping + `V_TGT`-clamped low-capacitance ESD arrays.
4. **Standardized `2×16` Personality Pod Header:**
   - `V_TGT`, `3V3_AUX`, `GND` (interleaved ground return pins alongside fast signals).
   - 8-bit configurable data bus (`D0–D7`), `CLK`, `CS#`, `ALE`, `CLE`, `WE#`, `RE#`, `R/B#`, `CMD`/`WP#`.
   - In-circuit **`nRST` hold** open-drain output (parks target SoC cleanly during clip dumps).
   - Dedicated **`POD_SDA`/`POD_SCL`** (`I2C`) reading a tiny `24C02` ID EEPROM on each pod for automatic firmware mode detection and safe voltage caps!
5. **Standalone Field UX:**
   - 4-bit `SDMMC` microSD slot, `I2C`/`SPI` OLED or IPS screen, 3-button navigation (`Up/Down/OK` + dedicated power-cycle), piezo buzzer, RGB status LED, ESD-protected `3.3 V` Target UART + SWD/JTAG header.

---

## 4. Snap-On Personality Pods (`~$2–5` each)

- **Pod A — Serial / Octal Flash & EEPROM:** `SOIC-8`, `WSON-8`, `SOIC-16` sockets/clip header (`SPI NAND`, `SPI NOR`, `Octal-SPI`, `24xx` I2C, `25xx` SPI/FRAM, `93Cxx` Microwire) + `nRST` hold clip lead.
- **Pod B — Native `eMMC`:** `BGA153/169` adapter header + soldered ISP test-point pads (4-bit/8-bit `SDMMC` for `USER`, `BOOT1`, `BOOT2`, `RPMB` metadata, and `EXT_CSD` wear/health parsing).
- **Pod C — Parallel `TSOP-48` Raw NAND:** 8-bit ONFI raw NAND via hardware parallel DMA (`D0–D7`, `ALE`, `CLE`, `WE#`, `RE#`, `CE#`, `R/B#`).
- **Pod D — Live Bench / Debug:** ESD-protected `3.3 V` Target UART bridge, **`CMSIS-DAP` SWD/JTAG** (OpenOCD compatible), and basic **`SUMP`/PulseView** logic-analyzer / SPI sniffer mode.

---

## 5. Firmware & Host Software Milestones

- **Pod Auto-Detection & Safety Locks:** Read pod ID EEPROM before energizing `V_TGT`; enforce per-pod max voltage (refuse `3.3 V` on a `1.8 V`-only ISP pod without explicit override).
- **Voltage-Margining Recovery Engine:** When a NAND page fails CRC/ECC after standard retries, step `V_TGT` across `-10% / -5% / +5% / +10%` (clamped inside chip datasheet abs-max), capture reads, and majority-vote to rescue degraded pages. Log margin results in `.meta.json`.
- **Backup-First Guarded Write / Clone Mode:**
  - Physically gated on `SW2 = RW` **and** host confirmation.
  - Refuse erase/write until a CRC-verified full backup of the original chip exists (and verify every written block/page after programming).
  - Bad-block-aware SPI NAND / TSOP-48 NAND flashing.
- **Standalone microSD Engine:** One-button dump + per-page CRC32 sidecar + quick entropy/signature triage summary on the OLED.
- **WebSerial v2 UI:** Live `V_TGT` / `mA` sparkline graph, pod status badge, eMMC `EXT_CSD` viewer, and margin-recovery progress.

---

## 6. PCB SI, DFM & Review Standards (Lessons Carried from v2.1)

- **4-layer stackup (`SIG / GND / PWR / SIG`):** Uninterrupted solid GND plane on Layer 2 directly under all high-speed buses (**zero slot cuts**).
- **Clock & signal integrity:** `3W` spacing on clocks outside pad fanouts, `22–33 Ω` source damping, matched bus lengths where needed, and interleaved GND pins on the `2×16` pod connector.
- **Decoupling discipline:** Dedicated `100 nF` ceramic cap `< 3 mm` from **every** translator power pin and IC supply pin, with immediate GND stitching vias.
- **RF keep-out:** `ANTENNA_KEEPOUT` on **all** copper layers (if using WiFi-enabled MCU).
- **BOM & fab hygiene:** Zero placeholder LCSC SKUs (`VERIFY-*` forbidden on merge), explicit `Power` netclasses in `.kicad_pro`, 100% BOM↔CPL parity, ERC/DRC `0` errors / `0` non-library warnings, visual top/bottom renders, and an **independent SI/EMC + schematic subagent review** before ordering.

---

## 7. Phased TODO Checklist

### Phase 0 — Entry Gate & Decisions
- [ ] Finish v2.1 silicon bring-up, scope/multimeter checks, and real-chip benchmarks.
- [ ] Cut **`v4.0.0` stable** release.
- [ ] Verify `ESP32-P4` PlatformIO / ESP-IDF / USB-HS maturity; lock MCU choice (`ESP32-P4` vs. `ESP32-S3-WROOM-1`).
- [ ] Select final LCSC-stocked programmable regulator IC, `INA226`, ideal-diode controller (`LM66100` / `TPS2116`), and `SN74AXC8T245` / `SN74AXC4T774` part numbers.

### Phase 1 — Baseboard Schematic & Bench Prototype
- [ ] Prototype `1.2–3.6 V` programmable rail + `INA226` current sense + OCP cut-off on a dev kit.
- [ ] Prototype voltage-margining read-retry in firmware + native simulator unit tests.
- [ ] Design 4-layer OpenLab Pro baseboard schematic in KiCad 10 (`hardware/openlab-pro-v3/`), ERC-clean.
- [ ] Complete `2×16` pod pinout spec + Pod-ID EEPROM JSON/binary schema (`docs/pod-spec.md`).

### Phase 2 — Baseboard PCB, SI Review & Fab
- [ ] Layout 4-layer PCB with unbroken Layer-2 GND plane, `3W` clocks, `< 3 mm` decoupling, and real LCSC SKUs.
- [ ] Run automated SI/clearance audit, DRC (`--schematic-parity`), BOM↔CPL parity, and top/bottom renders.
- [ ] Pass independent schematic + SI/EMC subagent review; order rev A prototype.

### Phase 3 — Pod A (Serial / Octal + `nRST`) & Core Firmware
- [ ] Build Pod A (`SOIC-8` / `WSON-8` / `SOIC-16` + `nRST` hold).
- [ ] Port existing SPI NAND / NOR / `24xx` / `25xx` / `93Cxx` drivers with `INA226` live telemetry & OCP.
- [ ] Validate `1.2 V`, `1.8 V`, `3.3 V`, and `40–80 MHz` QSPI eye/overshoot on real chips.
- [ ] Validate guarded `SW2 = RW` write/verify with mandatory pre-write backup.

### Phase 4 — Pod B (Native `eMMC`) & Standalone microSD
- [ ] Build Pod B (`BGA153/169` + ISP header).
- [ ] Implement 4-bit/8-bit `SDMMC` `eMMC` dumper (`USER`, `BOOT1`, `BOOT2`, `EXT_CSD` wear/health parser).
- [ ] Implement standalone microSD dump + OLED progress + SHA-256 verification.

### Phase 5 — Pod C (Parallel `TSOP-48` Raw NAND) & Pod D (Live Bench)
- [ ] Build Pod C (`TSOP-48` 8-bit ONFI via parallel DMA) and validate against ONFI parameter page + raw bad-block reads.
- [ ] Build Pod D (`3.3 V` UART + `CMSIS-DAP` SWD/JTAG + basic `SUMP` logic sniffer).

### Phase 6 — Host UI, Coursework & Release
- [ ] Upgrade WebSerial UI (`web/`) with live `V_TGT`/`mA` chart, pod badge, `EXT_CSD` viewer, and margin-recovery log.
- [ ] Update `Eng_Course_Works` with 4-layer PCB SI, voltage-margining recovery, `eMMC` `SDMMC`, and parallel NAND DMA modules/labs.
- [ ] Publish real-silicon benchmark table vs. CH341A & T48/T56; release **OpenLab Pro v3.0 / Firmware v5.0**.
