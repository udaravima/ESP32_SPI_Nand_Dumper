# ESP32-S3 Chip Hat (Carrier Board v1.0)

> **v2.1 available:** For the **ESP32-S3 Super Mini (`FH4R2`)** with **true bidirectional Quad-SPI & I2C** translation (`SN74LVC2T45` + `TXS0104E`), isolated `5V→3.3V/1.8V` LDOs, battery OR-ing, `V_TGT`/`VBAT` ADC sensing, optional `SSD1306` OLED, buzzer, ESD-protected Target UART bridge, and `33 Ω` series damping, see [../esp32-s3-supermini-carrier/](../esp32-s3-supermini-carrier/). This v1.0 design remains intact for reference (`SN74AXC4T774` fixed-direction SPI/Microwire hat for `esp32-s3-devkitc-1`).

A low-cost, 2-layer **56 × 38 mm** KiCad 10 carrier hat designed for JLCPCB fabrication that eliminates long jumper wires, protects **1.8 V** flash chips from accidental 3.3 V damage, adds software-controlled target power cycling, and provides a physical **RO / RW** interlock switch.

> **Status:** Schematic (`kicad-cli sch erc`), routed 2-layer PCB (`kicad-cli pcb drc --schematic-parity`), and JLCPCB manufacturing package (`fab/`) are complete — **0 ERC errors, 0 DRC errors, 0 unconnected pads, 0 schematic parity issues**. **Verify LCSC part numbers, pinouts, rotation offsets, and stock against current manufacturer datasheets and `jlcpcb.com` before ordering** (consistency-only BOM — datasheets are not bundled in this repo).

---

## Files

- `esp32-chip-hat.kicad_pro` — KiCad 10 project with JLCPCB 2-layer design rules.
- `esp32-chip-hat.kicad_dru` — Explicit JLCPCB 2-layer DRU constraints (0.127 mm min track/space, 0.45 mm via / 0.2 mm drill, 0.3 mm edge clearance, 0.35 mm min Power net width).
- `esp32-chip-hat.kicad_sch` — ERC-clean KiCad 10 schematic (`gen_schematic.py` regenerates the base layout).
- `esp32-chip-hat.kicad_pcb` — Routed 2-layer KiCad 10 PCB (generated reproducibly by `gen_pcb.py`).
- `gen_pcb.py` — Deterministic netlist-driven placement, 2-layer A* router, `B.Cu` GND plane, and silkscreen generator.
- `bom-jlcpcb.csv` — JLCPCB-formatted BOM (`Comment,Designator,Footprint,LCSC Part #`), consistency-only until checked on `jlcpcb.com`.
- `fab/` — Ready-to-upload JLCPCB manufacturing package:
  - Gerbers (`esp32-chip-hat-F_Cu.gtl`, `B_Cu.gbl`, `F_Mask.gts`, `B_Mask.gbs`, `F_Silkscreen.gto`, `B_Silkscreen.gbo`, `F_Paste.gtp`, `Edge_Cuts.gm1`, `esp32-chip-hat-job.gbrjob`).
  - Excellon drill (`esp32-chip-hat.drl`) + drill map (`esp32-chip-hat-drl_map.gbr`).
  - Top-side Pick-and-Place CPL (`esp32-chip-hat-pos.csv`, 17/17 designator parity with `bom-jlcpcb.csv`).

---

## PCB Layout Specs (v1.0)

| Parameter | Value |
| :--- | :--- |
| **Dimensions** | `56.0 × 38.0 mm`, `2.0 mm` rounded corners, 2-layer `1.6 mm` FR-4, 1 oz Cu |
| **Signal / Power Traces** | `0.25 mm` signal / `0.40 mm` power (`3V3`, `1V8`, `V_SEL`, `V_FUSED`, `V_TGT`) |
| **Vias** | `0.60 mm` diameter / `0.30 mm` drill (above JLCPCB `0.45 / 0.20 mm` minimum) |
| **Ground Plane** | Solid `B.Cu` GND pour (`0.25 mm` clearance, `0.4 mm` edge pullback, `0.3 mm` thermal relief) |
| **Routing Summary** | 17 footprints, 219 segments, 29 vias; `SPI_CS` hops cleanly under the planar `F.Cu` SPI bus on `B.Cu`; every SMD GND pad stitches directly into the `B.Cu` ground plane |
| **SPDT Switch Footprint** | `Button_Switch_THT:SW_Slide_SPDT_Straight_CK_OS102011MS2Q` (KiCad 10 library name) |

---

## Key Architecture Decisions

| Block | Parts | Why This Choice |
| :--- | :--- | :--- |
| **1.8 V Rail** | `U1` (`AP2112K-1.8TRG1`) + `C1`/`C2` (1 µF) | Low-dropout 600 mA LDO with clean noise margin for 1.8 V SPI NAND/NOR parts (e.g., `MT29F2G01ABBGD`). |
| **Voltage Select** | `SW1` (SPDT) | Hard switch between **3.3 V** and **1.8 V** before connecting a target chip (`V_SEL`). |
| **Power Switch & Fuse** | `Q1` (`AO3401A` P-FET) + `R1` (10 kΩ) + `R2` (100 Ω) + `F1` (250 mA PTC) | Controlled by **`GPIO15` (`TGT_VCC_EN#`, active LOW)**. Lets firmware power-cycle wedged chips and limits current if a clip is reversed. |
| **Level Shifters** | `U2`, `U3` (Dual `SN74AXC4T774`) | **Directional dual-supply** 4-bit translators (`VCCA=3V3`, `VCCB=V_TGT`). Chosen over auto-direction `TXB0108`, which oscillates on fast SPI edges and pull-ups. |
| **Physical RO/RW Interlock** | `SW2` (SPDT) + `R5` (10 kΩ) | Drives `GPIO16` (`RW_SENSE`: LOW = Read-Only, HIGH = Read/Write) and target `WP#`. Future write firmware refuses writes unless `RW_SENSE` is HIGH. |
| **Target Header & Decoupling** | `J2` (2×4 pin 2.54 mm) + `C3` (100 nF) + `C4` (10 µF) + `R4` (10 kΩ `CS#` pull-up) | Short-trace clip/socket breakout with decoupling directly at `V_TGT`/`GND` and safe `CS#` idle HIGH. |

---

## Host Pin Mapping (matches `src/board_pins.h`)

| `J1` Pin | Net | ESP32-S3 GPIO |
| :--- | :--- | :--- |
| 1 | `3V3` | `3V3` |
| 2 | `GND` | `GND` |
| 3 | `SPI_CLK` | `GPIO12` (`FSPICLK`) |
| 4 | `SPI_D0` | `GPIO11` (`FSPID` / MOSI) |
| 5 | `SPI_D1` | `GPIO13` (`FSPIQ` / MISO) |
| 6 | `SPI_D2` | `GPIO14` (`FSPIWP` / IO2) |
| 7 | `SPI_D3` | `GPIO9` (`FSPIHD` / IO3) |
| 8 | `SPI_CS` | `GPIO10` (`FSPICS0`) |
| 9 | `TGT_VCC_EN#` | `GPIO15` (`HAT_PIN_VCC_EN`) |
| 10 | `RW_SENSE` | `GPIO16` (`HAT_PIN_RW_SENSE`) |

---

## Verify ERC, Regenerate PCB, DRC & Fab Exports

```bash
# 1. Verify schematic ERC
HOME=/tmp kicad-cli sch erc --severity-error --exit-code-violations \
  --output /tmp/erc.rpt hardware/esp32-chip-hat/esp32-chip-hat.kicad_sch

# 2. Export netlist and regenerate routed PCB
HOME=/tmp kicad-cli sch export netlist --format kicadsexpr \
  -o /tmp/chip-hat.net hardware/esp32-chip-hat/esp32-chip-hat.kicad_sch
python3 hardware/esp32-chip-hat/gen_pcb.py /tmp/chip-hat.net
HOME=/tmp kicad-cli pcb upgrade hardware/esp32-chip-hat/esp32-chip-hat.kicad_pcb

# 3. Refill zones and run DRC + schematic parity check
HOME=/tmp kicad-cli pcb drc --schematic-parity --refill-zones --save-board \
  --severity-error --exit-code-violations --output /tmp/drc.rpt \
  hardware/esp32-chip-hat/esp32-chip-hat.kicad_pcb
```

*(Running `kicad-cli` with `HOME=/tmp` emits 17 harmless `lib_footprint_issues` warnings because `/tmp` has no KiCad `fp-lib-table`; there are 0 errors, 0 clearance violations, 0 unconnected pads, and 0 parity issues.)*

---

## Ordering on JLCPCB

1. Zip all Gerber/drill files inside `hardware/esp32-chip-hat/fab/` (excluding `*.csv`) and upload at `https://cart.jlcpcb.com/quote` (2-layer, `1.6 mm` FR-4, `1 oz` copper).
2. For **PCBA**, upload the exact JLCPCB-formatted files (`Designator,Mid X,Mid Y,Layer,Rotation`, generated by `tools/export_jlcpcb_cpl.py`):
   - **Economic Assembly (top-side SMD only — recommended):**
     - **BOM:** `hardware/esp32-chip-hat/fab/bom-jlcpcb-smd.csv` (13 SMD parts)
     - **CPL:** `hardware/esp32-chip-hat/fab/cpl-jlcpcb-smd.csv` (13/13 exact parity)
     - Hand-solder through-hole parts (`J1`, `J2`, `SW1`, `SW2`) afterward.
   - **Standard Assembly (SMD + THT):**
     - **BOM:** `hardware/esp32-chip-hat/bom-jlcpcb.csv` (17 parts)
     - **CPL:** `hardware/esp32-chip-hat/fab/cpl-jlcpcb.csv` (17/17 exact parity)
3. **Always inspect the JLCPCB placement preview** before paying — KiCad and JLCPCB use different zero-rotation conventions for **`SOT-23` (`Q1`)**, **`SOT-23-5` (`U1`)**, and **`TSSOP-16` (`U2`, `U3`)** (commonly +180° for SOT-23 and +90°/+270° for TSSOP-16).
4. Re-confirm every LCSC part number (`Cxxxxx`), datasheet pinout, and live stock on `jlcpcb.com` before submitting the order.
