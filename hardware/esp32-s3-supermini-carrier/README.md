# ESP32-S3 Super Mini Carrier (v2.1 — Pocket Lab Bench)

An **82 × 48 mm**, 2-layer KiCad 10 carrier PCB tailored for the **ESP32-S3 Super Mini (`FH4R2`: 4 MB Flash, 2 MB PSRAM, native USB-C, onboard `LTH7R` LiPo charger, `GPIO48` WS2812 RGB LED)**. Every signal uses the Super Mini's **2×9 castellated edges** (15.24 mm spacing), adding **battery OR-ing with zero-drain shelf switch, live `VBAT` telemetry, optional `SSD1306` OLED header (`I2C1`), passive piezo buzzer, ESD-protected Target UART console bridge, and runtime `GPIO0` power-cycle button** on top of the isolated dual-LDO, bidirectional Quad-SPI & I2C chip interface.

> **Status:** Schematic (`kicad-cli sch erc`), routed 2-layer PCB (`kicad-cli pcb drc --schematic-parity`), and JLCPCB manufacturing package (`fab/`) are complete — **0 ERC errors, 0 electrical ERC warnings, 0 DRC errors, 0 silkscreen/clearance warnings, 0 unconnected pads, 0 schematic parity issues**, and **56/56 BOM ↔ CPL parity**. **Verify LCSC part numbers, pinouts, rotation offsets, and stock against current manufacturer datasheets and `jlcpcb.com` before ordering** (consistency-only BOM — datasheets are not bundled in this repo).

---

## Hardware Architecture (v2.1)

| Block | Parts | Why This Choice |
| :--- | :--- | :--- |
| **Direct Module Mount** | `J1L`, `J1R` (2× `PinHeader_1x09`, **15.24 mm** spacing) | Drop-in for 1×9 female headers or flat castellated SMD soldering. Official `ANTENNA_KEEPOUT` rule area clears both `F.Cu` and `B.Cu` under the Super Mini's `C3` ceramic antenna. |
| **Battery Power & OR-ing** | `J7` (`JST-PH` 2P), `SW3` (SPDT main power switch), `J6` (2-pin link to Super Mini `B+`/`B-`), `D3`, `D4` (`B5819W` 40 V 1 A Schottky), `R18`/`R19` (`100 kΩ / 100 kΩ`), `C10` (`100 nF`) → `GPIO7` | `SW3` disconnects `J7.1` from `VBAT` completely when OFF (**0 µA shelf drain** through `R18/R19` and Super Mini charger). `D3` (`5V → V_SYS`) and `D4` (`VBAT → V_SYS`) OR-gate USB and LiPo smoothly with no back-feed. `R18/R19` measures `VBAT / 2` on `GPIO7` (`1S` LiPo `0–100%` readout). |
| **Isolated Dual-LDO Target Power** | `U1` (`AP2112K-3.3TRG1`), `U2` (`AP2112K-1.8TRG1`) fed from `V_SYS` | A shorted clip on `V_TGT` cannot brown out the ESP32-S3's own 3.3 V rail or drop USB. |
| **Zero-Leakage Power Switch** | `Q2` (`BSS138` NMOS) + `Q1` (`AO3401A` P-FET) + `R1..R3` + `F1` (`250 mA` PTC) | Controlled by **`GPIO5`** (active-HIGH). `R3` (`100 kΩ`) guarantees target power stays **safely OFF during boot/flashing**. |
| **Bidirectional Quad-SPI & I2C Stage** | `U3` (`SN74LVC2T45DCUR`) + `U4` (`TXS0104EPWR`) | `U3` drives `CLK` and `CS#` unidirectionally (`VCCA=3V3 → VCCB=V_TGT`). `U4` translates **`D0–D3` auto-bidirectionally** (`VCCA=V_TGT ≤ VCCB=3V3`) with `OE` pulled up to `V_TGT` (`R6`, 10 kΩ) so `U4` automatically enters **Hi-Z when target power is OFF** (zero back-powering). |
| **Signal Integrity & ESD** | `R8..R12` (`33 Ω`) + `D1`, `D2` (`SRV05-4`) | Series damping tames ringing on clip leads; `SRV05-4` arrays clamp target signals strictly to `V_TGT`/`GND` (never 3.3 V onto a 1.8 V chip). |
| **Live Rail Telemetry & Status** | `R13`/`R14` (`10 kΩ / 10 kΩ`) + `C8` (`100 nF`) → `GPIO4`; `LED1` (`KT-0603R` red) + `R15` (`1 kΩ`); Super Mini `GPIO48` RGB LED + `GPIO0` `BOOT` button | Firmware (`-e esp32-s3-supermini`) measures `V_TGT` and `VBAT` in mV, classifies `OFF / 1.8V / 3.3V / FAULT`, disables `V_TGT` on fault, drives `GPIO48` RGB status, and polls the onboard `GPIO0` `BOOT` button for a **700 ms runtime power-cycle**. *Note: `LED1` (`Vf ≈ 1.8–2.4 V`) is bright at `3.3 V` (~1.4 mA) and dim/off at `1.8 V` depending on LED bin.* |
| **Optional SSD1306 OLED (`I2C1`)** | `J4` (`1×4` 2.54 mm header: `GND`, `3V3`, `SCL`, `SDA`) | Runs on **`Wire1` (`I2C1`, `GPIO1/2`, 400 kHz)**, completely isolated from `Wire` (`I2C0`) used by `24xx` EEPROMs. Auto-probes `0x3C` / `0x3D` at boot. |
| **Passive Piezo Buzzer** | `BZ1` (`PKMCS0909E4000-R1`), `Q3` (`BSS138`), `R16` (`100 kΩ`), `R17` (`1 kΩ`), `R22` (`1 kΩ` discharge) → `GPIO3` | Chimes on boot, dump start/finish, and rail faults; mute with `[Q]`. `R16` keeps the piezo silent during boot/reset; `R22` discharges piezo capacitance on turn-off. |
| **Target UART Console Bridge** | `J5` (`1×3` 2.54 mm header: `TX`, `RX`, `GND`), `R20`/`R21` (`1 kΩ`), `D6` (`USBLC6-2SC6`) → `GPIO43`/`GPIO44` | `3.3 V` ESD-protected serial console bridge (`[U]` in menu, `115200` baud default, exit with **`Ctrl+]`**). |
| **Dual Target Interface & Mounting** | `J2` (2×4 2.54 mm header) + `J3` (DNP 208-mil `SOIC-8` landing pad) + `H1..H4` (`M2.5`) | Standard SOIC-8 test clips, pogo probes, or direct 208-mil SOIC-8 soldering. Corner holes fit a 3D-printed enclosure. |

---

## ESP32-S3 Super Mini Edge Pin Mapping (`BOARD_S3_SUPERMINI`)

Matches [src/board_pins.h](../../src/board_pins.h) (component-side up, **USB-C at bottom**, **`C3` ceramic antenna at top**):

| Left Edge (`J1L`, pin 1 bottom → 9 top) | Net | Function | Right Edge (`J1R`, pin 1 bottom → 9 top) | Net | Function |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `5V` | USB VBUS → `D3` → `V_SYS` | 1 (`GPIO43`) | `UART_TX` | Target UART TX (`J5.1`, via `R20`/`D6`) |
| 2 | `GND` | Common ground | 2 (`GPIO44`) | `UART_RX` | Target UART RX (`J5.2`, via `R21`/`D6`) |
| 3 | `3V3` | Host logic supply | 3 (`GPIO1`) | `OLED_SDA` | `Wire1` (`I2C1`) OLED SDA (`J4.4`) |
| 4 (`GPIO13`) | `SPI_D1` | `FSPIQ` (MISO / IO1) | 4 (`GPIO2`) | `OLED_SCL` | `Wire1` (`I2C1`) OLED SCL (`J4.3`) |
| 5 (`GPIO12`) | `SPI_CLK` | `FSPICLK` | 5 (`GPIO3`) | `BUZZ_EN` | Piezo buzzer PWM (`Q3` gate) |
| 6 (`GPIO11`) | `SPI_D0` | `FSPID` (MOSI / IO0) | 6 (`GPIO4`) | `VTGT_ADC` | `V_TGT / 2` ADC sense |
| 7 (`GPIO10`) | `SPI_CS` | `FSPICS0` | 7 (`GPIO5`) | `TGT_VCC_EN` | Active-HIGH power enable |
| 8 (`GPIO9`) | `SPI_D3` | `FSPIHD` (IO3) | 8 (`GPIO6`) | `RW_SENSE` | `SW2` interlock (`LOW=RO`, `HIGH=RW`) |
| 9 (`GPIO8`) | `SPI_D2` | IO2 (GPIO matrix) | 9 (`GPIO7`) | `VBAT_ADC` | `VBAT / 2` ADC sense |

---

## PCB Layout Specs (v2.1)

- **Dimensions:** `82.0 × 48.0 mm`, `2.0 mm` rounded corners, 2-layer `1.6 mm` FR-4, 1 oz Cu, 4× `M2.5` corner mounting holes.
- **Traces & Vias:** `0.45 mm` isolated `5V` `F.Cu` trunk (0 vias, `≥ 1.18 mm` from `J1R` and `≥ 1.46 mm` from `J1L.2–9`), `0.36 mm` other power / `0.22 mm` signal (`0.18 mm` fine exit on 0.50 mm pitch `VSSOP-8` `U3`, `0.25 mm` neck-down on `U3.1`/`U3.8`), `3W` (`0.66 mm`) clock spacing on `SPI_CLK`/`TGT_CLK` outside `2.2 mm` pad fanouts, `F.Cu`-preferred SPI bus, `0.55 mm` via / `0.25 mm` drill.
- **Ground Plane:** Solid `B.Cu` GND pour with official `ANTENNA_KEEPOUT` rule area on both `F.Cu` and `B.Cu` under the `C3` antenna (`x=9.3..21.9 mm`, `y=0..7.2 mm`).
- **Build Stats:** 61 footprints (`56` BOM/CPL populated, `J3` DNP, `H1..H4` mechanical), 642 segments, 135 vias, 26 SMD GND pads stitched directly to `B.Cu`.

---

## Regenerate, ERC, DRC & Build Firmware

```bash
# 1. Regenerate schematic and verify ERC
python3 hardware/esp32-s3-supermini-carrier/gen_schematic.py
HOME=/tmp kicad-cli sch erc --severity-error --exit-code-violations \
  --output /tmp/s3-v21-erc.rpt hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_sch

# 2. Export netlist, regenerate routed PCB, upgrade, and run DRC + parity
HOME=/tmp kicad-cli sch export netlist --format kicadsexpr \
  -o /tmp/s3-v21.net hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_sch
python3 hardware/esp32-s3-supermini-carrier/gen_pcb.py /tmp/s3-v21.net
HOME=/tmp kicad-cli pcb upgrade hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_pcb
HOME=/tmp kicad-cli pcb drc --schematic-parity --refill-zones --save-board \
  --severity-error --exit-code-violations --output /tmp/s3-v21-drc.rpt \
  hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_pcb

# 3. Flash ESP32-S3 Super Mini firmware (4 MB flash, 2 MB PSRAM)
pio run -e esp32-s3-supermini -t upload
```

---

## Ordering on JLCPCB

1. Zip all Gerber/drill files inside `hardware/esp32-s3-supermini-carrier/fab/` (excluding `*.csv`) and upload at `https://cart.jlcpcb.com/quote` (2-layer, `1.6 mm` FR-4, `1 oz` copper).
2. For **PCBA**, upload the exact JLCPCB-formatted files (`Designator,Mid X,Mid Y,Layer,Rotation`, generated by `tools/export_jlcpcb_cpl.py`):
   - **Economic Assembly (top-side SMD only — recommended):**
     - **BOM:** `hardware/esp32-s3-supermini-carrier/fab/bom-jlcpcb-smd.csv` (46 SMD parts; THT and `VERIFY-2X4P` excluded)
     - **CPL:** `hardware/esp32-s3-supermini-carrier/fab/cpl-jlcpcb-smd.csv` (46/46 exact parity)
     - Hand-solder through-hole parts (`J1L`, `J1R`, `J2`, `J4`, `J5`, `J6`, `J7`, `SW1`, `SW2`, `SW3`) afterward.
   - **Standard Assembly (SMD + THT):**
     - **BOM:** `hardware/esp32-s3-supermini-carrier/bom-jlcpcb.csv` (56 parts — replace `VERIFY-2X4P` and deduplicate `C124377` rows first)
     - **CPL:** `hardware/esp32-s3-supermini-carrier/fab/cpl-jlcpcb.csv` (56/56 exact parity; `J3` DNP and `H1..H4` excluded)
3. **Always verify the JLCPCB placement preview** for pin-1 orientation/rotation offsets on **`SOT-23` (`Q1`, `Q2`, `Q3`)**, **`SOT-23-5` (`U1`, `U2`)**, **`SOT-23-6` (`D1`, `D2`, `D6`)**, **`SOD-123` (`D3`, `D4`)**, **`VSSOP-8` (`U3`)**, **`TSSOP-14` (`U4`)**, **`BZ1`**, and **`LED1` (cathode pad 1)**.
4. Re-confirm every LCSC part number (`Cxxxxx`), datasheet pinout (especially `AP2112K-1.8TRG1` = `C176944` vs `AP2112K-3.3TRG1` = `C51118`, `B5819W` = `C8598`, `USBLC6-2SC6` = `C7519`, `PKMCS0909E4000-R1` = `C910763`, `JST-PH` `B2B-PH-K` = `C131337`, and select an exact `2×4` vertical header for `J2` marked `VERIFY-2X4P`), and live stock on `jlcpcb.com` before ordering.

---

## Important Hardware & Usage Notes

- **Battery polarity, charging & `3.3 V` dropout margin (`J7` + `J6` + `D4`):** Wire a short 2-pin jumper from **`J6` (`1=B+/VBAT`, `2=-/GND`)** — located clear of the USB-C plug lane — to the Super Mini's bottom **`B+` / `B-`** pads so the onboard `LTH7R` charger charges the cell over USB-C. **Verify your LiPo pack's JST-PH plug polarity before plugging into `J7` (`1=+` left square pad, `2=-` right round pad)** — cheap third-party packs are sometimes reverse-wired! Leave `SW3` (`ON` left / `OFF` right) **ON** while charging over USB so `VBAT` reaches the charger. **Important dropout note:** `D4` (`B5819W`, ~0.35–0.45 V drop) plus `U1` (`AP2112K-3.3`) means regulated **`3.3 V` target power (`3V3_TGT`) requires `VBAT ≳ 3.8 V`** on battery-only operation (`1.8 V` mode stays regulated down to ~2.3 V). Use USB-C when running a depleted cell on 3.3 V targets.
- **Do not flip `SW1` (`3V3 / 1V8`) live:** `U1` and `U2` are both enabled directly from `V_SYS`. Unplug USB and turn **`SW3` OFF** before switching between `3.3 V` and `1.8 V`.
- **Optional `SSD1306` OLED (`J4`):** Pin order from left to right is **`1=GND, 2=3V3, 3=SCL, 4=SDA`** (silkscreen `OLED G3CD`). Double-check before plugging in — some third-party `0.96"` modules swap `GND` and `VCC`! `J4` relies on the OLED breakout's onboard I2C pull-up resistors (`4.7–10 kΩ`) at `400 kHz`.
- **Piezo buzzer (`GPIO3`) clone note:** Verify your ESP32-S3 Super Mini revision does not tie `GPIO3` to an onboard `VBAT`/`VBUS` divider before soldering `BZ1`/`Q3`.
- **Target UART console bridge (`[U]`):** `J5` pin order top to bottom is **`1=TX, 2=RX, 3=GND`** — **`3.3 V` logic only** (do not attach 5 V RS-232/TTL). Connect `J5.1 (TX) → Target RX`, `J5.2 (RX) → Target TX`, `J5.3 (GND) → Target GND`, select `[U]` in the serial menu (`115200` baud), and press **`Ctrl+]`** (`0x1D`) to exit back to the menu. Note that ESP32-S3 ROM emits `115200` bps boot chatter on `GPIO43` (`U0TXD`) on reset, which can interrupt U-Boot autoboot on an attached target console.
- **`J2` pin ordering:** `J2` is a standard row-by-row `2×4` header (`1,2 / 3,4 / 5,6 / 7,8`), **not** physical SOIC-8 U-order (`1–4` down one side, `8–5` up the other). Verify pin 1 (`CS#`) and pin 8 (`V_TGT`) when attaching individual clip jumpers.
- **`TXS0104E` notes (`24xx` I2C & fast Quad-SPI):**
  - `TXS0104E` includes internal `10 kΩ` pull-ups on both ports; in I2C mode this overrides `eeprom_driver.cpp`'s weak `INPUT_PULLDOWN` on `D1` (`A1`) if left floating (use `eeprom_scan()` / auto-detected address), and `SCL` is driven push-pull via `U3` (100 kHz recommended; no target clock-stretching).
  - In `3.3 V` mode, two independent regulators (`U1` and the Super Mini's onboard LDO) can differ by ~0.05–0.12 V; keep clip leads short at >12–20 MHz Quad-SPI to prevent one-shot edge accelerator ringing.
