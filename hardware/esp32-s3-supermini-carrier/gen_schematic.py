#!/usr/bin/env python3
"""Generate an ERC-clean KiCad 10 schematic for the ESP32-S3 Super Mini Carrier (v2.0).

Key upgrades over v1.0 (hardware/esp32-chip-hat):
- Direct socket / castellated mount for ESP32-S3 Super Mini (FH4R2), 15.24 mm row spacing
- Isolated 5V -> dual AP2112K (3.3V & 1.8V) target rails (shorts never brown out the ESP32)
- Zero-leakage BSS138 + AO3401A high-side power switch (active-HIGH GPIO5, boot-safe OFF)
- True bidirectional Quad-SPI & I2C stage: SN74LVC2T45 (CLK/CS) + TXS0104E (D0-D3, VCCA=V_TGT)
- 33R series damping resistors (CLK, D0-D3) + dual SRV05-4 ESD diode arrays on target header
- Live V_TGT ADC voltage divider (10k/10k + 100nF -> GPIO4) + V_TGT indicator LED
- Physical RO/RW interlock switch (GPIO6) + 2x4 header + optional 208-mil SOIC-8 DNP pad
- 4x M2.5 corner mounting holes

Run from anywhere:
    python3 hardware/esp32-s3-supermini-carrier/gen_schematic.py
"""
from __future__ import annotations

import pathlib
import uuid

OUT_PATH = pathlib.Path(__file__).resolve().parent / "esp32-s3-supermini-carrier.kicad_sch"


def uid(seed: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"esp32-s3-supermini-carrier-v2:{seed}"))


def pin_def(ptype: str, x: float, y: float, angle: int, length: float, name: str, num: str) -> str:
    return (
        f'        (pin {ptype} line (at {x} {y} {angle}) (length {length})\n'
        f'          (name "{name}" (effects (font (size 1.27 1.27))))\n'
        f'          (number "{num}" (effects (font (size 1.27 1.27))))\n'
        f'        )'
    )


def make_box_symbol(lib_id: str, ref_prefix: str, value: str, left_pins: list[tuple], right_pins: list[tuple],
                    half_w: float = 10.16, step: float = 2.54) -> tuple[str, dict[str, tuple[float, float]]]:
    rows = max(len(left_pins), len(right_pins), 1)
    top = ((rows - 1) * step) / 2.0 + 2.54
    bot = -top
    pins_sexp = []
    offsets: dict[str, tuple[float, float]] = {}

    for i, (num, name, ptype) in enumerate(left_pins):
        py = round(((rows - 1) * step) / 2.0 - i * step, 2)
        px = round(-half_w - 2.54, 2)
        pins_sexp.append(pin_def(ptype, px, py, 0, 2.54, name, num))
        offsets[num] = (px, -py)

    for i, (num, name, ptype) in enumerate(right_pins):
        py = round(((rows - 1) * step) / 2.0 - i * step, 2)
        px = round(half_w + 2.54, 2)
        pins_sexp.append(pin_def(ptype, px, py, 180, 2.54, name, num))
        offsets[num] = (px, -py)

    sym_name = lib_id.split(":")[-1]
    sexp = (
        f'    (symbol "{lib_id}" (in_bom yes) (on_board yes)\n'
        f'      (property "Reference" "{ref_prefix}" (at 0 {top + 2.54:.2f} 0) (effects (font (size 1.27 1.27))))\n'
        f'      (property "Value" "{value}" (at 0 {bot - 2.54:.2f} 0) (effects (font (size 1.27 1.27))))\n'
        f'      (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))\n'
        f'      (property "Datasheet" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))\n'
        f'      (symbol "{sym_name}_0_1"\n'
        f'        (rectangle (start {-half_w} {top:.2f}) (end {half_w} {bot:.2f})\n'
        f'          (stroke (width 0.254) (type default)) (fill (type background)))\n'
        f'      )\n'
        f'      (symbol "{sym_name}_1_1"\n'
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


def make_mounting_hole_symbol() -> tuple[str, dict[str, tuple[float, float]]]:
    sexp = (
        '    (symbol "V2:MHOLE" (in_bom no) (on_board yes)\n'
        '      (property "Reference" "H" (at 0 3.81 0) (effects (font (size 1.27 1.27))))\n'
        '      (property "Value" "M2.5" (at 0 -3.81 0) (effects (font (size 1.27 1.27))))\n'
        '      (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))\n'
        '      (property "Datasheet" "" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))\n'
        '      (symbol "MHOLE_0_1"\n'
        '        (circle (center 0 0) (radius 1.27) (stroke (width 0.5) (type default)) (fill (type none)))\n'
        '      )\n'
        '    )'
    )
    return sexp, {}


def build_schematic() -> str:
    symbols_sexp = []
    pin_offsets: dict[str, dict[str, tuple[float, float]]] = {}

    defs = [
        ("V2:J_SM_L", "J", "S3_SM_LEFT", [], [
            ("1", "5V", "passive"),
            ("2", "GND", "passive"),
            ("3", "3V3", "passive"),
            ("4", "IO13_D1", "passive"),
            ("5", "IO12_CLK", "passive"),
            ("6", "IO11_D0", "passive"),
            ("7", "IO10_CS", "passive"),
            ("8", "IO9_D3", "passive"),
            ("9", "IO8_D2", "passive"),
        ], 10.16),
        ("V2:J_SM_R", "J", "S3_SM_RIGHT", [
            ("1", "TX", "passive"),
            ("2", "RX", "passive"),
            ("3", "IO1", "passive"),
            ("4", "IO2", "passive"),
            ("5", "IO3", "passive"),
            ("6", "IO4_ADC", "passive"),
            ("7", "IO5_EN", "passive"),
            ("8", "IO6_RW", "passive"),
            ("9", "IO7", "passive"),
        ], [], 10.16),
        ("V2:J_TARGET", "J", "SOIC8_HDR", [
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
        ("V2:J_1X4", "J", "OLED_I2C", [], [
            ("1", "GND", "passive"),
            ("2", "3V3", "passive"),
            ("3", "SCL", "passive"),
            ("4", "SDA", "passive"),
        ], 6.35),
        ("V2:J_1X3", "J", "UART_HDR", [], [
            ("1", "TX", "passive"),
            ("2", "RX", "passive"),
            ("3", "GND", "passive"),
        ], 6.35),
        # Verified against KiCad 10 Diode_SMD:D_SOD-123 (1=K, 2=A)
        ("V2:DIODE", "D", "B5819W", [
            ("2", "A", "passive"),
        ], [
            ("1", "K", "passive"),
        ], 3.81),
        # Verified against KiCad 10 Power_Protection:USBLC6-2SC6 (1/6=IO1, 2=GND, 3/4=IO2, 5=VBUS)
        ("V2:USBLC6", "D", "USBLC6-2SC6", [
            ("1", "IO1A", "passive"),
            ("2", "GND", "passive"),
            ("3", "IO2A", "passive"),
        ], [
            ("6", "IO1B", "passive"),
            ("5", "VBUS", "passive"),
            ("4", "IO2B", "passive"),
        ], 7.62),
        ("V2:AP2112K", "U", "AP2112K", [
            ("1", "VIN", "power_in"),
            ("2", "GND", "power_in"),
            ("3", "EN", "input"),
        ], [
            ("4", "NC", "no_connect"),
            ("5", "VOUT", "power_out"),
        ], 10.16),
        # Verified against KiCad 10 Logic_LevelTranslator:SN74LVC2T45DCUR
        ("V2:SN74LVC2T45", "U", "SN74LVC2T45DCUR", [
            ("1", "VCCA", "power_in"),
            ("2", "A1", "passive"),
            ("3", "A2", "passive"),
            ("4", "GND", "power_in"),
        ], [
            ("8", "VCCB", "power_in"),
            ("7", "B1", "passive"),
            ("6", "B2", "passive"),
            ("5", "DIR", "input"),
        ], 10.16),
        # Verified against KiCad 10 Logic_LevelTranslator:TXS0104EPW
        ("V2:TXS0104E", "U", "TXS0104EPW", [
            ("1", "VCCA", "power_in"),
            ("2", "A1", "passive"),
            ("3", "A2", "passive"),
            ("4", "A3", "passive"),
            ("5", "A4", "passive"),
            ("6", "NC", "no_connect"),
            ("7", "GND", "power_in"),
        ], [
            ("14", "VCCB", "power_in"),
            ("13", "B1", "passive"),
            ("12", "B2", "passive"),
            ("11", "B3", "passive"),
            ("10", "B4", "passive"),
            ("9", "NC", "no_connect"),
            ("8", "OE", "input"),
        ], 10.16),
        # Verified against KiCad 10 Power_Protection:SRV05-4
        ("V2:SRV05_4", "D", "SRV05-4", [
            ("1", "IO1", "passive"),
            ("2", "VN", "passive"),
            ("3", "IO2", "passive"),
        ], [
            ("6", "IO4", "passive"),
            ("5", "VP", "passive"),
            ("4", "IO3", "passive"),
        ], 7.62),
        # Verified against KiCad 10 Transistor_FET:AO3401A & BSS138
        ("V2:FET3", "Q", "MOSFET", [
            ("1", "G", "input"),
            ("2", "S", "passive"),
        ], [
            ("3", "D", "passive"),
        ], 6.35),
        ("V2:SW_SPDT", "SW", "SPDT", [
            ("1", "A", "passive"),
            ("3", "B", "passive"),
        ], [
            ("2", "COM", "passive"),
        ], 6.35),
        ("V2:TWO_PIN", "X", "2PIN", [
            ("1", "1", "passive"),
        ], [
            ("2", "2", "passive"),
        ], 3.81),
        ("V2:LED", "LED", "LED", [
            ("1", "K", "passive"),
        ], [
            ("2", "A", "passive"),
        ], 3.81),
    ]

    for lib_id, prefix, val, lp, rp, hw in defs:
        sx, offs = make_box_symbol(lib_id, prefix, val, lp, rp, half_w=hw)
        symbols_sexp.append(sx)
        pin_offsets[lib_id] = offs

    pfs, pf_offs = make_pwr_flag_symbol()
    symbols_sexp.append(pfs)
    pin_offsets["power:PWR_FLAG"] = pf_offs

    mhs, mh_offs = make_mounting_hole_symbol()
    symbols_sexp.append(mhs)
    pin_offsets["V2:MHOLE"] = mh_offs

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
              pin_nets: dict[str, str], lcsc: str = "", in_bom: str = "yes", dnp: str = "no") -> None:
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
            f'    (in_bom {in_bom}) (on_board yes) (dnp {dnp})\n'
            f'    (uuid "{uid(f"sym:{ref}")}")\n'
            f'    (property "Reference" "{ref}" (at {x:.2f} {y - 12.70:.2f} 0) (effects (font (size 1.27 1.27))))\n'
            f'    (property "Value" "{value}" (at {x:.2f} {y + 15.24:.2f} 0) (effects (font (size 1.27 1.27))))\n'
            f'    (property "Footprint" "{footprint}" (at {x:.2f} {y:.2f} 0) (effects (font (size 1.27 1.27)) hide))\n'
            f'    (property "Datasheet" "" (at {x:.2f} {y:.2f} 0) (effects (font (size 1.27 1.27)) hide))\n'
            + lcsc_prop
            + (pin_entries + "\n" if pin_entries else "")
            + f'    (instances (project "esp32-s3-supermini-carrier"\n'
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

    # Power flags so ERC confirms all supply rails are driven
    place("#FLG01", "power:PWR_FLAG", "PWR_FLAG", "", 25.40, 22.86, {"1": "5V"})
    place("#FLG02", "power:PWR_FLAG", "PWR_FLAG", "", 45.72, 22.86, {"1": "3V3"})
    place("#FLG03", "power:PWR_FLAG", "PWR_FLAG", "", 66.04, 22.86, {"1": "GND"})
    place("#FLG04", "power:PWR_FLAG", "PWR_FLAG", "", 86.36, 22.86, {"1": "V_TGT"})
    place("#FLG05", "power:PWR_FLAG", "PWR_FLAG", "", 106.68, 22.86, {"1": "V_SYS"})

    # ESP32-S3 Super Mini edge sockets (15.24 mm row spacing)
    place("J1L", "V2:J_SM_L", "S3_SM_LEFT",
          "Connector_PinHeader_2.54mm:PinHeader_1x09_P2.54mm_Vertical",
          30.48, 68.58, {
              "1": "5V", "2": "GND", "3": "3V3", "4": "SPI_D1", "5": "SPI_CLK",
              "6": "SPI_D0", "7": "SPI_CS", "8": "SPI_D3", "9": "SPI_D2",
          }, "C124377")
    place("J1R", "V2:J_SM_R", "S3_SM_RIGHT",
          "Connector_PinHeader_2.54mm:PinHeader_1x09_P2.54mm_Vertical",
          68.58, 68.58, {
              "1": "UART_TX", "2": "UART_RX", "3": "OLED_SDA", "4": "OLED_SCL", "5": "BUZZ_EN",
              "6": "VTGT_ADC", "7": "TGT_VCC_EN", "8": "RW_SENSE", "9": "VBAT_ADC",
          }, "C124377")

    # Battery input (JST-PH 2P) -> main slide switch SW3 -> BAT_LINK J6 + B5819W OR-ing -> V_SYS
    place("J7", "V2:TWO_PIN", "VBAT_JST_PH", "Connector_JST:JST_PH_B2B-PH-K_1x02_P2.00mm_Vertical",
          25.40, 114.30, {"1": "VBAT_CELL", "2": "GND"}, "C131337")
    place("SW3", "V2:SW_SPDT", "BAT_PWR_SW", "Button_Switch_THT:SW_Slide_SPDT_Straight_CK_OS102011MS2Q",
          25.40, 134.62, {"1": "VBAT_CELL", "2": "VBAT", "3": "NC"}, "C22355741")
    place("J6", "V2:TWO_PIN", "BAT_LINK", "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical",
          25.40, 152.40, {"1": "VBAT", "2": "GND"}, "C124377")
    place("D3", "V2:DIODE", "B5819W", "Diode_SMD:D_SOD-123", 114.30, 10.16, {"2": "5V", "1": "V_SYS"}, "C8598")
    place("D4", "V2:DIODE", "B5819W", "Diode_SMD:D_SOD-123", 142.24, 10.16, {"2": "VBAT", "1": "V_SYS"}, "C8598")
    place("R18", "V2:TWO_PIN", "100k", "Resistor_SMD:R_0603_1608Metric", 167.64, 10.16, {"1": "VBAT", "2": "VBAT_ADC"}, "C25803")
    place("R19", "V2:TWO_PIN", "100k", "Resistor_SMD:R_0603_1608Metric", 193.04, 10.16, {"1": "VBAT_ADC", "2": "GND"}, "C25803")
    place("C10", "V2:TWO_PIN", "100nF", "Capacitor_SMD:C_0603_1608Metric", 218.44, 10.16, {"1": "VBAT_ADC", "2": "GND"}, "C14663")

    # Isolated V_SYS (OR of 5V USB & VBAT) -> Dual AP2112K LDOs (3.3V_TGT and 1.8V_TGT)
    place("C1", "V2:TWO_PIN", "10uF", "Capacitor_SMD:C_0805_2012Metric", 114.30, 30.48, {"1": "V_SYS", "2": "GND"}, "C15850")
    place("U1", "V2:AP2112K", "AP2112K-3.3TRG1", "Package_TO_SOT_SMD:SOT-23-5", 114.30, 50.80,
          {"1": "V_SYS", "2": "GND", "3": "V_SYS", "4": "NC", "5": "3V3_TGT"}, "C51118")
    place("C2", "V2:TWO_PIN", "1uF", "Capacitor_SMD:C_0603_1608Metric", 142.24, 50.80, {"1": "3V3_TGT", "2": "GND"}, "C15849")
    place("U2", "V2:AP2112K", "AP2112K-1.8TRG1", "Package_TO_SOT_SMD:SOT-23-5", 114.30, 76.20,
          {"1": "V_SYS", "2": "GND", "3": "V_SYS", "4": "NC", "5": "1V8_TGT"}, "C176944")
    place("C3", "V2:TWO_PIN", "1uF", "Capacitor_SMD:C_0603_1608Metric", 142.24, 76.20, {"1": "1V8_TGT", "2": "GND"}, "C15849")

    # SW1: 3.3V_TGT / 1.8V_TGT rail selector
    place("SW1", "V2:SW_SPDT", "VOLT_SEL_3V3_1V8",
          "Button_Switch_THT:SW_Slide_SPDT_Straight_CK_OS102011MS2Q",
          172.72, 60.96, {"1": "3V3_TGT", "3": "1V8_TGT", "2": "V_SEL"}, "C22355741")

    # Zero-leakage high-side power switch: GPIO5 -> R2 -> Q2 (BSS138) -> FET_G -> Q1 (AO3401A) -> F1 -> V_TGT
    place("R2", "V2:TWO_PIN", "1k", "Resistor_SMD:R_0603_1608Metric", 203.20, 48.26, {"1": "TGT_VCC_EN", "2": "Q2_G"}, "C21190")
    place("R3", "V2:TWO_PIN", "100k", "Resistor_SMD:R_0603_1608Metric", 203.20, 60.96, {"1": "Q2_G", "2": "GND"}, "C25803")
    place("Q2", "V2:FET3", "BSS138", "Package_TO_SOT_SMD:SOT-23", 228.60, 55.88,
          {"1": "Q2_G", "2": "GND", "3": "FET_G"}, "C713688")
    place("R1", "V2:TWO_PIN", "10k", "Resistor_SMD:R_0603_1608Metric", 228.60, 38.10, {"1": "V_SEL", "2": "FET_G"}, "C25804")
    place("Q1", "V2:FET3", "AO3401A", "Package_TO_SOT_SMD:SOT-23", 254.00, 50.80,
          {"1": "FET_G", "2": "V_SEL", "3": "V_FUSED"}, "C15127")
    place("F1", "V2:TWO_PIN", "250mA_PTC", "Fuse:Fuse_0805_2012Metric", 254.00, 71.12,
          {"1": "V_FUSED", "2": "V_TGT"}, "C446067")

    # V_TGT LED indicator + bleed load, and 10k/10k ADC voltage divider -> GPIO4
    place("R15", "V2:TWO_PIN", "1k", "Resistor_SMD:R_0603_1608Metric", 203.20, 86.36, {"1": "V_TGT", "2": "LED_A"}, "C21190")
    place("LED1", "V2:LED", "PWR_RED", "LED_SMD:LED_0603_1608Metric", 228.60, 86.36, {"1": "GND", "2": "LED_A"}, "C2286")
    place("R13", "V2:TWO_PIN", "10k", "Resistor_SMD:R_0603_1608Metric", 203.20, 101.60, {"1": "V_TGT", "2": "VTGT_ADC"}, "C25804")
    place("R14", "V2:TWO_PIN", "10k", "Resistor_SMD:R_0603_1608Metric", 228.60, 101.60, {"1": "VTGT_ADC", "2": "GND"}, "C25804")
    place("C8", "V2:TWO_PIN", "100nF", "Capacitor_SMD:C_0603_1608Metric", 254.00, 101.60, {"1": "VTGT_ADC", "2": "GND"}, "C14663")

    # U3: SN74LVC2T45DCUR (unidirectional CLK & CS#, VCCA=3V3 -> VCCB=V_TGT)
    place("U3", "V2:SN74LVC2T45", "SN74LVC2T45DCUR", "Package_SO:VSSOP-8_2.3x2mm_P0.5mm", 45.72, 121.92, {
        "1": "3V3", "2": "SPI_CLK", "3": "SPI_CS", "4": "GND",
        "8": "V_TGT", "7": "TGT_CLK_DRV", "6": "TGT_CS#", "5": "3V3",
    }, "C15741")
    place("C7", "V2:TWO_PIN", "100nF", "Capacitor_SMD:C_0603_1608Metric", 45.72, 101.60, {"1": "3V3", "2": "GND"}, "C14663")
    place("R7", "V2:TWO_PIN", "10k", "Resistor_SMD:R_0603_1608Metric", 45.72, 142.24, {"1": "TGT_CS#", "2": "V_TGT"}, "C25804")

    # U4: TXS0104EPW (auto-bidirectional Quad-SPI D0-D3 & I2C SDA/WP, VCCA=V_TGT <= VCCB=3V3)
    place("U4", "V2:TXS0104E", "TXS0104EPWR", "Package_SO:TSSOP-14_4.4x5mm_P0.65mm", 104.14, 129.54, {
        "1": "V_TGT", "2": "TGT_D0_DRV", "3": "TGT_D1_DRV", "4": "TGT_D2_DRV", "5": "TGT_D3_DRV",
        "6": "NC", "7": "GND",
        "14": "3V3", "13": "SPI_D0", "12": "SPI_D1", "11": "SPI_D2", "10": "SPI_D3",
        "9": "NC", "8": "TXS_OE",
    }, "C44955")
    place("R6", "V2:TWO_PIN", "10k", "Resistor_SMD:R_0603_1608Metric", 104.14, 157.48, {"1": "V_TGT", "2": "TXS_OE"}, "C25804")
    place("C5", "V2:TWO_PIN", "100nF", "Capacitor_SMD:C_0603_1608Metric", 83.82, 104.14, {"1": "V_TGT", "2": "GND"}, "C14663")
    place("C6", "V2:TWO_PIN", "100nF", "Capacitor_SMD:C_0603_1608Metric", 124.46, 104.14, {"1": "3V3", "2": "GND"}, "C14663")

    # 33R series damping resistors (CLK, D0..D3)
    place("R8",  "V2:TWO_PIN", "33R", "Resistor_SMD:R_0603_1608Metric", 152.40, 114.30, {"1": "TGT_CLK_DRV", "2": "TGT_CLK"}, "C23140")
    place("R9",  "V2:TWO_PIN", "33R", "Resistor_SMD:R_0603_1608Metric", 152.40, 124.46, {"1": "TGT_D0_DRV",  "2": "TGT_D0"},  "C23140")
    place("R10", "V2:TWO_PIN", "33R", "Resistor_SMD:R_0603_1608Metric", 152.40, 134.62, {"1": "TGT_D1_DRV",  "2": "TGT_D1"},  "C23140")
    place("R11", "V2:TWO_PIN", "33R", "Resistor_SMD:R_0603_1608Metric", 152.40, 144.78, {"1": "TGT_D2_DRV",  "2": "TGT_D2"},  "C23140")
    place("R12", "V2:TWO_PIN", "33R", "Resistor_SMD:R_0603_1608Metric", 152.40, 154.94, {"1": "TGT_D3_DRV",  "2": "TGT_D3"},  "C23140")

    # ESD diode arrays (SRV05-4) clamped to V_TGT / GND
    place("D1", "V2:SRV05_4", "SRV05-4", "Package_TO_SOT_SMD:SOT-23-6", 190.50, 124.46, {
        "1": "TGT_CLK", "2": "GND", "3": "TGT_CS#",
        "4": "TGT_D0", "5": "V_TGT", "6": "TGT_D1",
    }, "C85364")
    place("D2", "V2:SRV05_4", "SRV05-4", "Package_TO_SOT_SMD:SOT-23-6", 190.50, 149.86, {
        "1": "TGT_D2", "2": "GND", "3": "TGT_D3",
        "4": "NC", "5": "V_TGT", "6": "NC",
    }, "C85364")

    # Target header J2 + parallel 208-mil SOIC-8 DNP landing pad J3 + local decoupling
    place("J2", "V2:J_TARGET", "TARGET_2x4",
          "Connector_PinHeader_2.54mm:PinHeader_2x04_P2.54mm_Vertical",
          233.68, 129.54, {
              "1": "TGT_CS#", "2": "TGT_D1", "3": "TGT_D2", "4": "GND",
              "5": "TGT_D0", "6": "TGT_CLK", "7": "TGT_D3", "8": "V_TGT",
          }, "")
    place("J3", "V2:J_TARGET", "SOIC8_208MIL",
          "Package_SO:SOIC-8_5.3x5.3mm_P1.27mm",
          233.68, 154.94, {
              "1": "TGT_CS#", "2": "TGT_D1", "3": "TGT_D2", "4": "GND",
              "5": "TGT_D0", "6": "TGT_CLK", "7": "TGT_D3", "8": "V_TGT",
          }, "", in_bom="no", dnp="yes")
    place("C4", "V2:TWO_PIN", "10uF", "Capacitor_SMD:C_0805_2012Metric", 259.08, 129.54, {"1": "V_TGT", "2": "GND"}, "C15850")
    place("C9", "V2:TWO_PIN", "100nF", "Capacitor_SMD:C_0603_1608Metric", 259.08, 144.78, {"1": "V_TGT", "2": "GND"}, "C14663")

    # Physical RO/RW interlock switch (SW2) + pull-down R5
    place("SW2", "V2:SW_SPDT", "RO_RW_SW",
          "Button_Switch_THT:SW_Slide_SPDT_Straight_CK_OS102011MS2Q",
          190.50, 177.80, {"1": "GND", "3": "3V3", "2": "RW_SENSE"}, "C22355741")
    place("R5", "V2:TWO_PIN", "10k", "Resistor_SMD:R_0603_1608Metric", 233.68, 177.80, {"1": "RW_SENSE", "2": "GND"}, "C25804")

    # Optional SSD1306 I2C1 OLED header (GPIO1 SDA / GPIO2 SCL)
    place("J4", "V2:J_1X4", "OLED_I2C", "Connector_PinHeader_2.54mm:PinHeader_1x04_P2.54mm_Vertical",
          91.44, 180.34, {"1": "GND", "2": "3V3", "3": "OLED_SCL", "4": "OLED_SDA"}, "C124377")

    # Passive piezo buzzer (GPIO3 -> R17 -> Q3 BSS138 -> BZ1 + R22 discharge)
    place("R17", "V2:TWO_PIN", "1k", "Resistor_SMD:R_0603_1608Metric", 116.84, 175.26, {"1": "BUZZ_EN", "2": "Q3_G"}, "C21190")
    place("R16", "V2:TWO_PIN", "100k", "Resistor_SMD:R_0603_1608Metric", 116.84, 187.96, {"1": "Q3_G", "2": "GND"}, "C25803")
    place("Q3", "V2:FET3", "BSS138", "Package_TO_SOT_SMD:SOT-23", 139.70, 180.34,
          {"1": "Q3_G", "2": "GND", "3": "BZ_N"}, "C713688")
    place("BZ1", "V2:TWO_PIN", "PKMCS0909E", "Buzzer_Beeper:Buzzer_Murata_PKMCS0909E", 162.56, 175.26,
          {"1": "3V3", "2": "BZ_N"}, "C910763")
    place("R22", "V2:TWO_PIN", "1k", "Resistor_SMD:R_0603_1608Metric", 162.56, 187.96,
          {"1": "3V3", "2": "BZ_N"}, "C21190")

    # Target UART console header (GPIO43/44 -> 1k R20/R21 -> USBLC6-2SC6 D6 -> J5)
    place("R20", "V2:TWO_PIN", "1k", "Resistor_SMD:R_0603_1608Metric", 25.40, 195.58, {"1": "UART_TX", "2": "UART_TX_EXT"}, "C21190")
    place("R21", "V2:TWO_PIN", "1k", "Resistor_SMD:R_0603_1608Metric", 50.80, 195.58, {"1": "UART_RX", "2": "UART_RX_EXT"}, "C21190")
    place("D6", "V2:USBLC6", "USBLC6-2SC6", "Package_TO_SOT_SMD:SOT-23-6", 81.28, 195.58, {
        "1": "UART_TX_EXT", "6": "UART_TX_EXT", "2": "GND",
        "3": "UART_RX_EXT", "4": "UART_RX_EXT", "5": "3V3",
    }, "C7519")
    place("J5", "V2:J_1X3", "UART_HDR", "Connector_PinHeader_2.54mm:PinHeader_1x03_P2.54mm_Vertical",
          111.76, 195.58, {"1": "UART_TX_EXT", "2": "UART_RX_EXT", "3": "GND"}, "C124377")

    # 4x M2.5 corner mounting holes (non-BOM mechanical, included in schematic for 100% parity)
    for i, hx in enumerate((137.16, 152.40, 167.64, 182.88), start=1):
        place(f"H{i}", "V2:MHOLE", "M2.5", "MountingHole:MountingHole_2.5mm", hx, 198.12, {}, in_bom="no")

    return (
        '(kicad_sch\n'
        '  (version 20260306)\n'
        '  (generator "gen_schematic.py")\n'
        '  (generator_version "10.0")\n'
        f'  (uuid "{uid("root")}")\n'
        '  (paper "A4")\n'
        '  (title_block\n'
        '    (title "ESP32-S3 Super Mini Carrier v2.1")\n'
        '    (rev "v2.1")\n'
        '    (comment 1 "Battery+Schottky OR, OLED, Buzzer, Target UART ESD, Dual LDOs, LVC2T45+TXS0104E")\n'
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
