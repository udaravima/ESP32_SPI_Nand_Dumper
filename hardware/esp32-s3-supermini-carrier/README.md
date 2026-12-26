# ESP32-S3 Super Mini Carrier (v2.0 — All-in-One Pocket Chip Tool)

A **74 × 42 mm**, 2-layer KiCad 10 carrier PCB tailored for the **ESP32-S3 Super Mini (`FH4R2`: 4 MB Flash, 2 MB PSRAM, native USB-C, onboard WS2812 RGB LED on `GPIO48`)**. Unlike v1 (`hardware/esp32-chip-hat/`), **every signal sits on the Super Mini's 2×9 castellated edges** (zero bottom-pad bodge wires) and the level-shifting stage is **true bidirectional for Quad-SPI AND I2C `24xx` EEPROMs**.

> **Status:** Schematic (`kicad-cli sch erc`), routed 2-layer PCB (`kicad-cli pcb drc --schematic-parity`), and JLCPCB manufacturing package (`fab/`) are complete — **0 ERC errors, 0 electrical ERC warnings, 0 DRC errors, 0 unconnected pads, 0 schematic parity issues**, and **38/38 BOM ↔ CPL parity**. **Verify LCSC part numbers, pinouts, rotation offsets, and stock against current manufacturer datasheets and `jlcpcb.com` before ordering** (consistency-only BOM — datasheets are not bundled in this repo).

---

## Key Upgrades Over v1.0

| Block | Parts | Why This Choice |
| :--- | :--- | :--- |
| **Direct Module Mount** | `J1L`, `J1R` (2× `PinHeader_1x09`, **15.24 mm** spacing) | Drop-in for 1×9 female headers or flat castellated SMD soldering. Dedicated `ANTENNA_KEEPOUT` rule area clears both `F.Cu` and `B.Cu` under the Super Mini's `C3` ceramic antenna. |
| **Isolated Dual-LDO Target Power** | `U1` (`AP2112K-3.3TRG1`), `U2` (`AP2112K-1.8TRG1`) fed from `5V` USB VBUS | A shorted clip on `V_TGT` cannot brown out the ESP32-S3's own 3.3 V rail or drop USB. |
| **Zero-Leakage Power Switch** | `Q2` (`BSS138` NMOS) + `Q1` (`AO3401A` P-FET) + `R1..R3` + `F1` (`250 mA` PTC) | Controlled by **`GPIO5`** (active-HIGH). `R3` (`100 kΩ`) guarantees target power stays **safely OFF during boot/flashing**. |
| **Bidirectional Quad-SPI & I2C Stage** | `U3` (`SN74LVC2T45DCUR`) + `U4` (`TXS0104EPW`) | `U3` drives `CLK` and `CS#` unidirectionally (`VCCA=3V3 → VCCB=V_TGT`). `U4` translates **`D0–D3` auto-bidirectionally** (`VCCA=V_TGT ≤ VCCB=3V3`) with `OE` pulled up to `V_TGT` (`R6`, 10 kΩ) so `U4` automatically enters **Hi-Z when target power is OFF** (zero back-powering). |
| **Signal Integrity & ESD** | `R8..R12` (`33 Ω`) + `D1`, `D2` (`SRV05-4`) | Series damping tames ringing on clip leads; `SRV05-4` arrays clamp target signals strictly to `V_TGT`/`GND` (never 3.3 V onto a 1.8 V chip). |
| **Live Rail Telemetry & Status** | `R13`/`R14` (`10 kΩ / 10 kΩ`) + `C8` (`100 nF`) → `GPIO4`; `LED1` (`KT-0603R` red, `Vf ≈ 1.8–2.4 V`) + `R15` (`1 kΩ`); Super Mini `GPIO48` RGB LED | Firmware (`-e esp32-s3-supermini`) measures actual `V_TGT` in mV on boot and via `[V]` power-cycle (`700 ms` off-time for `10.2 µF` discharge), classifies `OFF / 1.8V / 3.3V / FAULT`, disables `V_TGT` on fault, and drives `GPIO48` RGB status (green/cyan/amber/red). *Note: `LED1` is bright at `3.3 V` (~1.4 mA) and dim/off at `1.8 V` depending on LED bin.* |
| **Dual Target Interface & Mounting** | `J2` (2×4 2.54 mm header) + `J3` (DNP 208-mil `SOIC-8` landing pad) + `H1..H4` (`M2.5`) | Use standard SOIC-8 test clips, pogo probes, or solder a spare 208-mil SOIC-8 directly. Corner holes fit a 3D-printed enclosure. |

---

## ESP32-S3 Super Mini Edge Pin Mapping (`BOARD_S3_SUPERMINI`)

Matches [src/board_pins.h](../../src/board_pins.h) (component-side up, **USB-C at bottom**, **`C3` ceramic antenna at top**):

| Left Edge (`J1L`, pin 1 bottom → 9 top) | Net | Function | Right Edge (`J1R`, pin 1 bottom → 9 top) | Net | Function |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `5V` | USB VBUS → `U1`/`U2` LDOs | 1–5 | `NC` | `TX`, `RX`, `GPIO1–3` (free) |
| 2 | `GND` | Common ground | 6 (`GPIO4`) | `VTGT_ADC` | `V_TGT / 2` ADC sense |
| 3 | `3V3` | Host logic supply | 7 (`GPIO5`) | `TGT_VCC_EN` | Active-HIGH power enable |
| 4 (`GPIO13`) | `SPI_D1` | `FSPIQ` (MISO / IO1) | 8 (`GPIO6`) | `RW_SENSE` | `SW2` interlock (`LOW=RO`, `HIGH=RW`) |
| 5 (`GPIO12`) | `SPI_CLK` | `FSPICLK` | 9 (`GPIO7`) | `NC` | Free |
| 6 (`GPIO11`) | `SPI_D0` | `FSPID` (MOSI / IO0) | | | |
| 7 (`GPIO10`) | `SPI_CS` | `FSPICS0` | | | |
| 8 (`GPIO9`) | `SPI_D3` | `FSPIHD` (IO3) | | | |
| 9 (`GPIO8`) | `SPI_D2` | IO2 (GPIO matrix) | | | |

---

## PCB Layout Specs (v2.0)

- **Dimensions:** `74.0 × 42.0 mm`, `2.0 mm` rounded corners, 2-layer `1.6 mm` FR-4, 1 oz Cu, 4× `M2.5` corner mounting holes.
- **Traces & Vias:** `0.38 mm` power / `0.22 mm` signal (`0.18 mm` fine exit on 0.50 mm pitch `VSSOP-8` `U3`, `0.25 mm` neck-down on `U3.1`/`U3.8`), `0.55 mm` via / `0.25 mm` drill.
- **Ground Plane:** Solid `B.Cu` GND pour with official `ANTENNA_KEEPOUT` rule area on both `F.Cu` and `B.Cu` under the `C3` antenna (`x=9.3..21.9 mm`, `y=0..7.2 mm`).
- **Build Stats:** 43 footprints (`38` BOM/CPL populated, `J3` DNP, `H1..H4` mechanical), 443 segments, 97 vias, 21 SMD GND pads stitched directly to `B.Cu`.

---

## Regenerate, ERC, DRC & Build Firmware

```bash
# 1. Regenerate schematic and verify ERC
python3 hardware/esp32-s3-supermini-carrier/gen_schematic.py
HOME=/tmp kicad-cli sch erc --severity-error --exit-code-violations \
  --output /tmp/s3-erc.rpt hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_sch

# 2. Export netlist, regenerate routed PCB, upgrade, and run DRC + parity
HOME=/tmp kicad-cli sch export netlist --format kicadsexpr \
  -o /tmp/s3-carrier.net hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_sch
python3 hardware/esp32-s3-supermini-carrier/gen_pcb.py /tmp/s3-carrier.net
HOME=/tmp kicad-cli pcb upgrade hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_pcb
HOME=/tmp kicad-cli pcb drc --schematic-parity --refill-zones --save-board \
  --severity-error --exit-code-violations --output /tmp/s3-drc.rpt \
  hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_pcb

# 3. Flash ESP32-S3 Super Mini firmware
pio run -e esp32-s3-supermini -t upload
```

---

## Ordering on JLCPCB

1. Zip all Gerber/drill files inside `hardware/esp32-s3-supermini-carrier/fab/` (excluding `esp32-s3-supermini-carrier-pos.csv`) and upload at `https://cart.jlcpcb.com/quote` (2-layer, `1.6 mm` FR-4, `1 oz` copper).
2. For **PCBA (Economic Assembly — top-side SMD)**, upload:
   - **BOM:** `hardware/esp32-s3-supermini-carrier/bom-jlcpcb.csv`
   - **CPL:** `hardware/esp32-s3-supermini-carrier/fab/esp32-s3-supermini-carrier-pos.csv` (38/38 parity; `J3` DNP and `H1..H4` excluded automatically)
   - Hand-solder through-hole parts (`J1L`, `J1R`, `J2`, `SW1`, `SW2`) after Economic Assembly, or choose Standard Assembly.
3. **Always verify the JLCPCB placement preview** for pin-1 orientation/rotation offsets on **`SOT-23` (`Q1`, `Q2`)**, **`SOT-23-5` (`U1`, `U2`)**, **`SOT-23-6` (`D1`, `D2`)**, **`VSSOP-8` (`U3`)**, **`TSSOP-14` (`U4`)**, and **`LED1` (cathode pad 1)**.
4. Re-confirm every LCSC part number (`Cxxxxx`), datasheet pinout (especially `AP2112K-1.8TRG1` = `C176944` vs `AP2112K-3.3TRG1` = `C51118`, and select an exact 2×4 vertical header for `J2` marked `VERIFY-2X4P`), and live stock on `jlcpcb.com` before ordering.

---

## Important Hardware & Usage Notes

- **Do not flip `SW1` (`3V3 / 1V8`) live:** `U1` and `U2` are both enabled directly from `5V`. Unplug USB (or power down target rails) before switching between `3.3 V` and `1.8 V` to avoid rail-switch glitches into a connected chip.
- **`J2` pin ordering:** `J2` is a standard row-by-row `2×4` header (`1,2 / 3,4 / 5,6 / 7,8`), **not** physical SOIC-8 U-order (`1–4` down one side, `8–5` up the other). Verify pin 1 (`CS#`) and pin 8 (`V_TGT`) when attaching individual clip jumpers.
- **`TXS0104E` notes (`24xx` I2C & fast Quad-SPI):**
  - `TXS0104E` includes internal `10 kΩ` pull-ups on both ports; in I2C mode this overrides `eeprom_driver.cpp`'s weak `INPUT_PULLDOWN` on `D1` (`A1`) if left floating (use `eeprom_scan()` / auto-detected address), and `SCL` is driven push-pull via `U3` (100 kHz recommended; no target clock-stretching).
  - In `3.3 V` mode, two independent regulators (`U1` and the Super Mini's onboard LDO) can differ by ~0.05–0.12 V; keep clip leads short at >12–20 MHz Quad-SPI to prevent one-shot edge accelerator ringing.
