#!/usr/bin/env python3
"""Generate an ERC-clean KiCad 10 schematic for the ESP32-S3 Chip Hat carrier board.

Run from anywhere:
    python3 hardware/esp32-chip-hat/gen_schematic.py
"""
from __future__ import annotations

import pathlib
import uuid

OUT_PATH = pathlib.Path(__file__).resolve().parent / "esp32-chip-hat.kicad_sch"


def uid(seed: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"esp32-chip-hat:{seed}"))


def pin_def(ptype: str, x: float, y: float, angle: int, length: float, name: str, num: str) -> str:
    return (
        f'        (pin {ptype} line (at {x} {y} {angle}) (length {length})\n'
        f'          (name "{name}" (effects (font (size 1.27 1.27))))\n'
        f'          (number "{num}" (effects (font (size 1.27 1.27))))\n'
        f'        )'
    )


def make_box_symbol(lib_id: str, ref_prefix: str, value: str, left_pins: list[tuple], right_pins: list[tuple],
                    half_w: float = 10.16, step: float = 2.54) -> tuple[str, dict[str, tuple[float, float]]]:
    """Create a rectangular symbol with left and right pin lists: (num, name, ptype)."""
    rows = max(len(left_pins), len(right_pins), 1)
    top = ((rows - 1) * step) / 2.0 + 2.54
    bot = -top
    pins_sexp = []
    offsets: dict[str, tuple[float, float]] = {}

    for i, (num, name, ptype) in enumerate(left_pins):
        py = round(((rows - 1) * step) / 2.0 - i * step, 2)
        px = round(-half_w - 2.54, 2)
        pins_sexp.append(pin_def(ptype, px, py, 0, 2.54, name, num))
        # In KiCad schematic coordinates, Y points downward, so invert symbol Y!
        offsets[num] = (px, -py)

    for i, (num, name, ptype) in enumerate(right_pins):
        py = round(((rows - 1) * step) / 2.0 - i * step, 2)
        px = round(half_w + 2.54, 2)
        pins_sexp.append(pin_def(ptype, px, py, 180, 2.54, name, num))
        offsets[num] = (px, -py)

    sexp = (
        f'    (symbol "{lib_id}" (in_bom yes) (on_board yes)\n'
        f'      (property "Reference" "{ref_prefix}" (at 0 {top + 2.54:.2f} 0) (effects (font (size 1.27 1.27))))\n'
        f'      (property "Value" "{value}" (at 0 {bot - 2.54:.2f} 0) (effects (font (size 1.27 1.27))))\n'
        f'      (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))\n'
        f'      (property "Datasheet" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))\n'
        f'      (symbol "{lib_id.split(":")[-1]}_0_1"\n'
        f'        (rectangle (start {-half_w} {top:.2f}) (end {half_w} {bot:.2f})\n'
        f'          (stroke (width 0.254) (type default)) (fill (type background)))\n'
        f'      )\n'
        f'      (symbol "{lib_id.split(":")[-1]}_1_1"\n'
        + "\n".join(pins_sexp) + "\n"
        f'      )\n'
        f'    )'
    )
    return sexp, offsets


def make_pwr_flag_symbol() -> tuple[str, dict[str, tuple[float, float]]]:
    sexp = (
        '    (symbol "power:PWR_FLAG" (power) (pin_numbers hide) (pin_names (offset 0) hide) (in_bom yes) (on_board yes)\n'
        '      (property "Reference" "#FLG" (at 0 1.905 0) (effects (font (size 1.27 1.27)) hide))\n'
        '      (property "Value" "PWR_FLAG" (at 0 3.81 0) (effects (font (size 1.27 1.27))))\n'
        '      (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))\n'
        '      (property "Datasheet" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))\n'
        '      (symbol "PWR_FLAG_0_1"\n'
        '        (polyline (pts (xy 0 0) (xy 0 1.27) (xy -1.016 1.905) (xy 0 2.54) (xy 1.016 1.905) (xy 0 1.27))\n'
        '          (stroke (width 0) (type default)) (fill (type none)))\n'
        '      )\n'
        '      (symbol "PWR_FLAG_1_1"\n'
        '        (pin power_out line (at 0 0 90) (length 0)\n'
        '          (name "pwr" (effects (font (size 1.27 1.27))))\n'
        '          (number "1" (effects (font (size 1.27 1.27))))\n'
        '        )\n'
        '      )\n'
        '    )'
    )
    return sexp, {"1": (0.0, 0.0)}


def build_schematic() -> str:
    symbols_sexp = []
    pin_offsets: dict[str, dict[str, tuple[float, float]]] = {}

    defs = [
        ("HAT:J_ESP32", "J", "ESP32_S3_FSPI", [], [
            ("1", "3V3", "passive"),
            ("2", "GND", "passive"),
            ("3", "CLK", "passive"),
            ("4", "D0", "passive"),
            ("5", "D1", "passive"),
            ("6", "D2", "passive"),
            ("7", "D3", "passive"),
            ("8", "CS", "passive"),
            ("9", "VCC_EN#", "passive"),
            ("10", "RW_SENSE", "passive"),
        ], 8.89),
        ("HAT:J_TARGET", "J", "SOIC8_WSON8", [
            ("1", "CS#", "passive"),
            ("2", "DO_IO1", "passive"),
            ("3", "WP_IO2", "passive"),
            ("4", "GND", "passive"),
        ], [
            ("5", "DI_IO0", "passive"),
            ("6", "CLK", "passive"),
            ("7", "HOLD_IO3", "passive"),
            ("8", "VCC", "passive"),
        ], 8.89),
        ("HAT:AP2112K", "U", "AP2112K-1.8TRG1", [
            ("1", "VIN", "power_in"),
            ("2", "GND", "power_in"),
            ("3", "EN", "input"),
        ], [
            ("4", "NC", "no_connect"),
            ("5", "VOUT", "power_out"),
        ], 10.16),
        ("HAT:SN74AXC4T774", "U", "SN74AXC4T774", [
            ("1", "VCCA", "power_in"),
            ("2", "GND1", "power_in"),
            ("3", "A1", "passive"),
            ("4", "A2", "passive"),
            ("5", "A3", "passive"),
            ("6", "A4", "passive"),
            ("7", "DIR1", "input"),
            ("8", "DIR2", "input"),
        ], [
            ("16", "VCCB", "power_in"),
            ("15", "GND2", "power_in"),
            ("14", "B1", "passive"),
            ("13", "B2", "passive"),
            ("12", "B3", "passive"),
            ("11", "B4", "passive"),
            ("10", "DIR3", "input"),
            ("9", "DIR4", "input"),
        ], 10.16),
        ("HAT:AO3401A", "Q", "AO3401A", [
            ("1", "G", "input"),
            ("2", "S", "passive"),
        ], [
            ("3", "D", "passive"),
        ], 6.35),
        ("HAT:SW_SPDT", "SW", "SPDT", [
            ("1", "A", "passive"),
            ("3", "B", "passive"),
        ], [
            ("2", "COM", "passive"),
        ], 6.35),
        ("HAT:TWO_PIN", "X", "2PIN", [
            ("1", "1", "passive"),
        ], [
            ("2", "2", "passive"),
        ], 3.81),
    ]

    for lib_id, prefix, val, lp, rp, hw in defs:
        sx, offs = make_box_symbol(lib_id, prefix, val, lp, rp, half_w=hw)
        symbols_sexp.append(sx)
        pin_offsets[lib_id] = offs

    pfs, pf_offs = make_pwr_flag_symbol()
    symbols_sexp.append(pfs)
    pin_offsets["power:PWR_FLAG"] = pf_offs

    instances = []
    wires = []
    labels = []
    noconns = []

    def add_wire(x1: float, y1: float, x2: float, y2: float) -> None:
        wires.append(
            f'  (wire (pts (xy {x1:.2f} {y1:.2f}) (xy {x2:.2f} {y2:.2f}))\n'
            f'    (stroke (width 0) (type default))\n'
            f'    (uuid "{uid(f"w:{x1}:{y1}:{x2}:{y2}:{len(wires)}")}")\n'
            f'  )'
        )

    def add_label(name: str, x: float, y: float, angle: int = 0) -> None:
        just = "right" if angle == 180 else "left"
        labels.append(
            f'  (global_label "{name}" (shape bidirectional) (at {x:.2f} {y:.2f} {angle})\n'
            f'    (effects (font (size 1.016 1.016)) (justify {just}))\n'
            f'    (uuid "{uid(f"lbl:{name}:{x}:{y}:{len(labels)}")}")\n'
            f'  )'
        )

    def add_nc(x: float, y: float) -> None:
        noconns.append(f'  (no_connect (at {x:.2f} {y:.2f}) (uuid "{uid(f"nc:{x}:{y}")}"))')

    def place(ref: str, lib_id: str, value: str, footprint: str, x: float, y: float,
              pin_nets: dict[str, str], lcsc: str = "") -> None:
        offs = pin_offsets[lib_id]
        pin_entries = "\n".join(
            f'    (pin "{num}" (uuid "{uid(f"pin:{ref}:{num}")}"))'
            for num in offs
        )
        lcsc_prop = (
            f'    (property "LCSC" "{lcsc}" (at {x:.2f} {y:.2f} 0) (effects (font (size 1.27 1.27)) hide))\n'
            if lcsc else ""
        )
        instances.append(
            f'  (symbol (lib_id "{lib_id}") (at {x:.2f} {y:.2f} 0) (unit 1)\n'
            f'    (in_bom yes) (on_board yes) (dnp no)\n'
            f'    (uuid "{uid(f"sym:{ref}")}")\n'
            f'    (property "Reference" "{ref}" (at {x:.2f} {y - 12.70:.2f} 0) (effects (font (size 1.27 1.27))))\n'
            f'    (property "Value" "{value}" (at {x:.2f} {y + 15.24:.2f} 0) (effects (font (size 1.27 1.27))))\n'
            f'    (property "Footprint" "{footprint}" (at {x:.2f} {y:.2f} 0) (effects (font (size 1.27 1.27)) hide))\n'
            f'    (property "Datasheet" "" (at {x:.2f} {y:.2f} 0) (effects (font (size 1.27 1.27)) hide))\n'
            + lcsc_prop
            + pin_entries + "\n"
            f'    (instances (project "esp32-chip-hat"\n'
            f'      (path "/{uid("root")}" (reference "{ref}") (unit 1))))\n'
            f'  )'
        )
        for num, (dx, dy) in offs.items():
            px, py = round(x + dx, 2), round(y + dy, 2)
            net = pin_nets.get(num)
            if net == "NC":
                add_nc(px, py)
            elif net:
                if lib_id == "power:PWR_FLAG":
                    add_wire(px, py, px, py + 2.54)
                    add_label(net, px, py + 2.54, 0)
                elif dx < 0:
                    add_wire(px, py, px - 5.08, py)
                    add_label(net, px - 5.08, py, 180)
                else:
                    add_wire(px, py, px + 5.08, py)
                    add_label(net, px + 5.08, py, 0)

    # Power flags so KiCad ERC verifies power rails are driven
    place("#FLG01", "power:PWR_FLAG", "PWR_FLAG", "", 30.48, 30.48, {"1": "3V3"})
    place("#FLG02", "power:PWR_FLAG", "PWR_FLAG", "", 50.80, 30.48, {"1": "GND"})
    place("#FLG03", "power:PWR_FLAG", "PWR_FLAG", "", 71.12, 30.48, {"1": "V_TGT"})

    # J1: ESP32-S3 Host Header
    place("J1", "HAT:J_ESP32", "ESP32_S3_FSPI",
          "Connector_PinHeader_2.54mm:PinHeader_1x10_P2.54mm_Vertical",
          35.56, 76.20, {
              "1": "3V3", "2": "GND", "3": "SPI_CLK", "4": "SPI_D0", "5": "SPI_D1",
              "6": "SPI_D2", "7": "SPI_D3", "8": "SPI_CS", "9": "TGT_VCC_EN#", "10": "RW_SENSE",
          }, "C124378")

    # U1: 1.8 V LDO + C1/C2 decoupling
    place("U1", "HAT:AP2112K", "AP2112K-1.8TRG1",
          "Package_TO_SOT_SMD:SOT-23-5",
          101.60, 55.88, {
              "1": "3V3", "2": "GND", "3": "3V3", "4": "NC", "5": "1V8",
          }, "C51118")
    place("C1", "HAT:TWO_PIN", "1uF", "Capacitor_SMD:C_0603_1608Metric", 96.52, 81.28, {"1": "3V3", "2": "GND"}, "C15849")
    place("C2", "HAT:TWO_PIN", "1uF", "Capacitor_SMD:C_0603_1608Metric", 121.92, 81.28, {"1": "1V8", "2": "GND"}, "C15849")

    # SW1: 3.3 V / 1.8 V rail selector
    place("SW1", "HAT:SW_SPDT", "VOLT_SEL_3V3_1V8",
          "Button_Switch_THT:SW_Slide_SPDT_Straight_CK_OS102011MS2Q",
          152.40, 55.88, {"1": "3V3", "3": "1V8", "2": "V_SEL"}, "C128955")

    # Q1: High-side P-FET target power switch + R1/R2 + F1 PTC
    place("R1", "HAT:TWO_PIN", "10k", "Resistor_SMD:R_0603_1608Metric", 185.42, 40.64, {"1": "V_SEL", "2": "FET_G"}, "C25804")
    place("R2", "HAT:TWO_PIN", "100R", "Resistor_SMD:R_0603_1608Metric", 185.42, 55.88, {"1": "TGT_VCC_EN#", "2": "FET_G"}, "C22775")
    place("Q1", "HAT:AO3401A", "AO3401A", "Package_TO_SOT_SMD:SOT-23", 215.90, 55.88,
          {"1": "FET_G", "2": "V_SEL", "3": "V_FUSED"}, "C15127")
    place("F1", "HAT:TWO_PIN", "250mA_PTC", "Fuse:Fuse_0805_2012Metric", 246.38, 55.88,
          {"1": "V_FUSED", "2": "V_TGT"}, "C2918855")

    # U2: SN74AXC4T774 (CLK, CS#, D0, D1) — directional dual-supply
    place("U2", "HAT:SN74AXC4T774", "SN74AXC4T774",
          "Package_SO:TSSOP-16_4.4x5mm_P0.65mm",
          101.60, 127.00, {
              "1": "3V3", "2": "GND", "3": "SPI_CLK", "4": "SPI_CS", "5": "SPI_D0", "6": "SPI_D1",
              "7": "3V3", "8": "3V3",
              "16": "V_TGT", "15": "GND", "14": "TGT_CLK", "13": "TGT_CS#", "12": "TGT_D0", "11": "TGT_D1",
              "10": "3V3", "9": "GND",
          }, "C2680200")

    # U3: SN74AXC4T774 (D2, D3, unused spare tied GND)
    place("U3", "HAT:SN74AXC4T774", "SN74AXC4T774",
          "Package_SO:TSSOP-16_4.4x5mm_P0.65mm",
          172.72, 127.00, {
              "1": "3V3", "2": "GND", "3": "SPI_D2", "4": "SPI_D3", "5": "GND", "6": "GND",
              "7": "3V3", "8": "3V3",
              "16": "V_TGT", "15": "GND", "14": "TGT_D2", "13": "TGT_D3", "12": "NC", "11": "NC",
              "10": "GND", "9": "GND",
          }, "C2680200")

    # SW2: Physical RO/RW slide switch
    place("SW2", "HAT:SW_SPDT", "RO_RW_SW",
          "Button_Switch_THT:SW_Slide_SPDT_Straight_CK_OS102011MS2Q",
          233.68, 96.52, {"1": "GND", "3": "3V3", "2": "RW_SENSE"}, "C128955")
    place("R5", "HAT:TWO_PIN", "10k", "Resistor_SMD:R_0603_1608Metric", 233.68, 114.30,
          {"1": "RW_SENSE", "2": "GND"}, "C25804")

    # J2: Target SOIC-8 / WSON-8 header + CS# pull-up + local decoupling
    place("J2", "HAT:J_TARGET", "SOIC8_WSON8",
          "Connector_PinHeader_2.54mm:PinHeader_2x04_P2.54mm_Vertical",
          233.68, 142.24, {
              "1": "TGT_CS#", "2": "TGT_D1", "3": "TGT_D2", "4": "GND",
              "5": "TGT_D0", "6": "TGT_CLK", "7": "TGT_D3", "8": "V_TGT",
          }, "C492401")
    place("R4", "HAT:TWO_PIN", "10k", "Resistor_SMD:R_0603_1608Metric", 233.68, 165.10,
          {"1": "TGT_CS#", "2": "V_TGT"}, "C25804")
    place("C3", "HAT:TWO_PIN", "100nF", "Capacitor_SMD:C_0603_1608Metric", 205.74, 165.10,
          {"1": "V_TGT", "2": "GND"}, "C14663")
    place("C4", "HAT:TWO_PIN", "10uF", "Capacitor_SMD:C_0805_2012Metric", 261.62, 165.10,
          {"1": "V_TGT", "2": "GND"}, "C15850")

    return (
        '(kicad_sch (version 20231120) (generator "gen_schematic.py")\n'
        f'  (uuid "{uid("root")}")\n'
        '  (paper "A4")\n'
        '  (title_block\n'
        '    (title "ESP32-S3 Chip Hat Carrier Board")\n'
        '    (rev "v1.0")\n'
        '    (comment 1 "3.3V/1.8V selectable rail, AO3401A power switch, dual SN74AXC4T774, RO/RW switch")\n'
        '  )\n'
        '  (lib_symbols\n'
        + "\n".join(symbols_sexp) + "\n"
        '  )\n'
        + "\n".join(wires) + "\n"
        + "\n".join(labels) + "\n"
        + "\n".join(noconns) + "\n"
        + "\n".join(instances) + "\n"
        '  (sheet_instances (path "/" (page "1")))\n'
        ')\n'
    )


def main() -> None:
    OUT_PATH.write_text(build_schematic(), encoding="utf-8")
    print(f"Wrote {OUT_PATH}")


if __name__ == "__main__":
    main()
