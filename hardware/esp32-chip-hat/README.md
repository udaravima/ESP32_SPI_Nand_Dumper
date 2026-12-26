# ESP32-S3 Chip Hat (Carrier Board v1 — Schematic)

A low-cost, 2-layer KiCad carrier hat designed for JLCPCB fabrication that eliminates long jumper wires, protects **1.8 V** flash chips from accidental 3.3 V damage, adds software-controlled target power cycling, and provides a physical **RO / RW** interlock switch.

> **Status:** Schematic complete and ERC-clean (`kicad-cli sch erc`). **Verify LCSC part numbers, pinouts, and stock against current manufacturer datasheets and `jlcpcb.com` before ordering** (consistency-only BOM — datasheets are not bundled in this repo). PCB layout routing (`.kicad_pcb` + Gerbers) is the next hardware milestone.

---

## Files

- `esp32-chip-hat.kicad_pro` — KiCad project with JLCPCB 2-layer design rules.
- `esp32-chip-hat.kicad_dru` — Explicit JLCPCB 2-layer DRU constraints (0.127 mm min track/space, 0.45 mm via / 0.2 mm drill).
- `esp32-chip-hat.kicad_sch` — ERC-clean schematic (`gen_schematic.py` regenerates it reproducibly).
- `bom-jlcpcb.csv` — JLCPCB-formatted BOM (`Comment,Designator,Footprint,LCSC Part #`).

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

## Verify Schematic ERC Locally

```bash
HOME=/tmp kicad-cli sch erc --severity-all --exit-code-violations \
  --output /tmp/erc.rpt hardware/esp32-chip-hat/esp32-chip-hat.kicad_sch
```
