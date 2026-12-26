#!/usr/bin/env python3
"""Generate a routed 2-layer KiCad 10 PCB for the ESP32-S3 Super Mini Carrier (v2.1).

Upgrades over v2.0:
- Battery power: JST-PH 2P (J7) -> SW3 main power switch -> BAT_LINK (J6) -> dual B5819W OR (D3/D4) -> V_SYS
- Battery telemetry: 100k/100k + 100nF divider (R18/R19/C10) -> GPIO7
- Optional SSD1306 I2C1 OLED header (J4: GND, 3V3, SCL, SDA)
- Passive piezo buzzer (BZ1 PKMCS0909E + Q3 BSS138 + R16/R17/R22) -> GPIO3
- Target UART console header (J5: TX, RX, GND + R20/R21 + USBLC6-2SC6 D6) -> GPIO43/44

Workflow:
    python3 hardware/esp32-s3-supermini-carrier/gen_schematic.py
    HOME=/tmp kicad-cli sch export netlist --format kicadsexpr \\
        -o /tmp/s3-v21.net hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_sch
    python3 hardware/esp32-s3-supermini-carrier/gen_pcb.py /tmp/s3-v21.net
    HOME=/tmp kicad-cli pcb upgrade hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_pcb
    HOME=/tmp kicad-cli pcb drc --schematic-parity --refill-zones --save-board \\
        --severity-error --exit-code-violations --output /tmp/s3-v21-drc.rpt \\
        hardware/esp32-s3-supermini-carrier/esp32-s3-supermini-carrier.kicad_pcb
"""
from __future__ import annotations

import heapq
import math
import pathlib
import re
import sys
import uuid
from dataclasses import dataclass, field

BOARD_W = 82.0
BOARD_H = 48.0
CORNER_R = 2.0
EDGE_MARGIN = 0.4

# Antenna copper keep-out area under the ESP32-S3 Super Mini C3 ceramic antenna
ANT_KO = (9.3, 0.0, 21.9, 7.2)

GRID = 0.25
NX = int(round(BOARD_W / GRID)) + 1
NY = int(round(BOARD_H / GRID)) + 1

SIG_W = 0.22
FINE_W = 0.18
PWR_W = 0.36
FIVE_V_W = 0.45
VIA_DIA = 0.55
VIA_DRILL = 0.25
CLEARANCE = 0.18
PWR_CLEARANCE = 0.20
CLK_CLEARANCE = 0.66     # 3W rule for 0.22 mm clock traces
FIVE_V_SEG_CLR = 0.50    # keep F.Cu traces away from explicit 5V trunk

POWER_NETS = {"5V", "VBAT_CELL", "VBAT", "V_SYS", "3V3", "3V3_TGT", "1V8_TGT", "V_SEL", "V_FUSED", "V_TGT"}
CLK_NETS = {"SPI_CLK", "TGT_CLK"}
HS_SPI_NETS = {
    "SPI_CLK", "SPI_CS", "SPI_D0", "SPI_D1", "SPI_D2", "SPI_D3",
    "TGT_CLK", "TGT_CS#", "TGT_D0", "TGT_D1", "TGT_D2", "TGT_D3",
}
GND_NET = "GND"

FP_ROOT = pathlib.Path("/usr/share/kicad/footprints")
HERE = pathlib.Path(__file__).resolve().parent
OUT_PCB = HERE / "esp32-s3-supermini-carrier.kicad_pcb"

# (x, y, rot_deg, silk_ref_dx, silk_ref_dy)
PLACEMENT: dict[str, tuple[float, float, float, float, float]] = {
    # 4x M2.5 corner mounting holes
    "H1": (3.5, 3.5, 0.0, 0.0, 0.0),
    "H2": (78.5, 3.5, 0.0, 0.0, 0.0),
    "H3": (3.5, 44.5, 0.0, 0.0, 0.0),
    "H4": (78.5, 44.5, 0.0, 0.0, 0.0),

    # ESP32-S3 Super Mini edge sockets (exact 15.24 mm row spacing, USB-C bottom, antenna top)
    "J1L": (8.0, 28.32, 180.0, 0.0, -3.2),
    "J1R": (23.24, 28.32, 180.0, 0.0, -3.2),

    # Battery link (to Super Mini B+/B-), main power switch, and JST-PH 2P battery connector
    "J6":  (26.5, 35.8, 90.0, 2.2, 1.27),
    "SW3": (11.5, 42.5, 0.0, 2.0, -3.2),
    "J7":  (22.8, 42.5, 0.0, 1.0, -2.5),

    # Schottky OR-ing (D3: 5V->V_SYS, D4: VBAT->V_SYS) & VBAT ADC divider
    "D3":  (29.5, 5.2, 180.0, 0.0, 2.0),
    "D4":  (29.5, 9.2, 180.0, 0.0, 2.0),
    "R18": (29.0, 13.5, 0.0, 0.0, -1.5),
    "R19": (32.8, 13.5, 0.0, 0.0, -1.5),
    "C10": (29.0, 16.4, 180.0, 0.0, -1.5),

    # Top power corridor: V_SYS -> dual AP2112K (3.3V & 1.8V) -> SW1 -> Q2/Q1 -> F1
    "C1":  (34.2, 7.2, 270.0, 2.5, 0.0),
    "U1":  (38.5, 6.0, 0.0, 0.0, -2.4),
    "C2":  (42.5, 6.0, 270.0, -2.4, 0.0),
    "U2":  (38.5, 10.6, 0.0, 0.0, -2.4),
    "C3":  (42.5, 10.6, 270.0, -2.4, 0.0),
    "SW1": (51.8, 6.6, 180.0, 6.6, 3.2),
    "R2":  (46.8, 11.8, 0.0, 0.0, 1.7),
    "R3":  (51.0, 11.8, 0.0, 0.0, 1.7),
    "Q2":  (55.2, 11.8, 0.0, 0.0, 2.4),
    "R1":  (57.5, 6.6, 90.0, -2.0, 0.0),
    "Q1":  (61.2, 6.6, 0.0, 0.0, -2.3),
    "F1":  (66.8, 6.6, 0.0, 0.0, -2.1),

    # Center translation corridor: SN74LVC2T45 (CLK/CS) + TXS0104E (D0-D3)
    "C7": (35.0, 16.8, 0.0, -2.3, 0.0),
    "U3": (38.5, 19.6, 0.0, 0.0, -2.2),
    "R7": (43.5, 16.8, 0.0, 0.0, -1.5),
    "C5": (41.8, 22.8, 0.0, 0.0, -1.5),
    "U4": (39.0, 27.0, 180.0, 0.0, 3.6),
    "C6": (36.0, 32.0, 0.0, -2.3, 0.0),
    "R6": (41.5, 32.0, 0.0, 0.0, -1.5),

    # 33R series damping resistors (CLK, D0..D3)
    "R8":  (48.5, 19.2, 0.0, 0.0, -1.5),
    "R9":  (48.5, 21.8, 0.0, 0.0, -1.5),
    "R10": (48.5, 24.4, 0.0, 0.0, -1.5),
    "R11": (48.5, 27.0, 0.0, 0.0, -1.5),
    "R12": (48.5, 29.6, 0.0, 0.0, -1.5),

    # ESD diode arrays (SRV05-4)
    "D1": (54.5, 21.2, 0.0, 0.0, -2.4),
    "D2": (54.5, 27.8, 0.0, 0.0, -2.4),

    # Right edge: decoupling + 2x4 clip header + optional 208-mil SOIC-8 DNP pad
    "C4": (61.5, 13.8, 90.0, -2.6, 0.0),
    "C9": (61.5, 21.0, 270.0, 2.2, 0.0),
    "J2": (69.0, 13.5, 0.0, 1.27, -2.5),
    "J3": (68.5, 28.5, 0.0, 0.0, -3.7),

    # Mid-bottom row: RO/RW switch + V_TGT LED + 10k/10k V_TGT ADC divider
    "R5":   (35.5, 35.8, 0.0, 0.0, 1.6),
    "SW2":  (43.0, 36.2, 0.0, 2.0, -3.1),
    "R15":  (58.5, 35.8, 0.0, 0.0, -1.6),
    "LED1": (62.5, 35.8, 0.0, 0.0, -1.6),
    "R13":  (66.5, 35.8, 0.0, 0.0, -1.6),
    "R14":  (70.5, 35.8, 0.0, 0.0, -1.6),
    "C8":   (74.5, 35.8, 0.0, 0.0, -1.5),

    # Bottom row: OLED header (J4), piezo buzzer (BZ1/Q3/R16/R17/R22), Target UART (R20/R21/D6/J5)
    "J4":  (30.0, 43.2, 90.0, 2.3, 3.81),
    "R17": (42.0, 41.8, 0.0, 0.0, 1.4),
    "R16": (42.0, 44.6, 0.0, 0.0, 1.5),
    "Q3":  (46.8, 43.0, 0.0, 0.0, -2.3),
    "BZ1": (56.0, 42.6, 0.0, 0.0, 0.0),
    "R22": (63.6, 40.2, 0.0, 0.0, -1.5),
    "R20": (63.6, 43.0, 0.0, 0.0, -1.5),
    "R21": (63.6, 45.6, 0.0, 0.0, -1.5),
    "D6":  (68.2, 43.2, 0.0, 0.0, -2.4),
    "J5":  (73.2, 40.5, 0.0, 2.4, 0.0),
}

HIDE_REF = {"H1", "H2", "H3", "H4"}


def uid(seed: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"esp32-s3-supermini-carrier-pcb-v21:{seed}"))


def parse_sexp(s: str):
    tokens = re.findall(r"\(|\)|\"(?:\\.|[^\"\\])*\"|[^\s()]+", s)
    stack: list[list] = [[]]
    for t in tokens:
        if t == "(":
            lst: list = []
            stack[-1].append(lst)
            stack.append(lst)
        elif t == ")":
            stack.pop()
        elif t.startswith('"'):
            stack[-1].append(t[1:-1].replace('\\"', '"').replace("\\\\", "\\"))
        else:
            stack[-1].append(t)
    return stack[0][0]


def find_all(node, key: str) -> list:
    return [c for c in node if isinstance(c, list) and c and c[0] == key]


def find_one(node, key: str):
    for c in node:
        if isinstance(c, list) and c and c[0] == key:
            return c
    return None


def fmt_sexp(node, indent: int = 0) -> str:
    if isinstance(node, str):
        if not node or any(ch in node for ch in ' \t\n\r()"'):
            esc = node.replace("\\", "\\\\").replace('"', '\\"')
            return f'"{esc}"'
        return node
    if all(not isinstance(x, list) for x in node):
        return "(" + " ".join(fmt_sexp(x) for x in node) + ")"
    pad = "\t" * indent
    inner = "\t" * (indent + 1)
    parts = [f"({fmt_sexp(node[0])}"]
    for child in node[1:]:
        if isinstance(child, list):
            parts.append(f"\n{inner}{fmt_sexp(child, indent + 1)}")
        else:
            parts.append(f" {fmt_sexp(child)}")
    parts.append(f"\n{pad})")
    return "".join(parts)


def rot_pt(dx: float, dy: float, deg: float) -> tuple[float, float]:
    rad = math.radians(deg)
    c, s = math.cos(rad), math.sin(rad)
    return dx * c + dy * s, -dx * s + dy * c


@dataclass
class PadInfo:
    ref: str
    num: str
    net_code: int
    net_name: str
    x: float
    y: float
    w: float
    h: float
    is_tht: bool
    is_npth: bool


@dataclass
class CompInfo:
    ref: str
    value: str
    footprint: str
    tstamp: str
    lcsc: str
    dnp: bool
    in_bom: bool
    x: float
    y: float
    rot: float
    pads: list[PadInfo] = field(default_factory=list)


@dataclass
class Seg:
    x1: float
    y1: float
    x2: float
    y2: float
    w: float
    layer: str
    net: int


@dataclass
class Via:
    x: float
    y: float
    dia: float
    drill: float
    net: int


def parse_netlist(path: pathlib.Path):
    tree = parse_sexp(path.read_text(encoding="utf-8"))
    comps_node = find_one(tree, "components")
    nets_node = find_one(tree, "nets")

    net_codes: dict[str, int] = {}
    pin_to_net: dict[tuple[str, str], tuple[int, str]] = {}
    net_list: list[tuple[int, str]] = []

    for n in find_all(nets_node, "net"):
        code = int(find_one(n, "code")[1])
        name = find_one(n, "name")[1]
        net_codes[name] = code
        net_list.append((code, name))
        for nd in find_all(n, "node"):
            r = find_one(nd, "ref")[1]
            p = find_one(nd, "pin")[1]
            pin_to_net[(r, p)] = (code, name)

    comps: dict[str, CompInfo] = {}
    for c in find_all(comps_node, "comp"):
        ref = find_one(c, "ref")[1]
        val = find_one(c, "value")[1]
        fp = find_one(c, "footprint")[1]
        ts = find_one(c, "tstamps")[1]
        lcsc = ""
        flds = find_one(c, "fields")
        if flds:
            for f in find_all(flds, "field"):
                name_kv = find_one(f, "name")
                if name_kv and len(name_kv) > 1 and name_kv[1] == "LCSC" and len(f) > 2:
                    lcsc = f[2]
        props = find_all(c, "property")
        is_dnp = any(find_one(pr, "name") and find_one(pr, "name")[1] == "dnp" for pr in props) or ref == "J3"
        in_bom = ref not in HIDE_REF and ref != "J3"
        x, y, rot, _, _ = PLACEMENT[ref]
        comps[ref] = CompInfo(ref, val, fp, ts, lcsc, is_dnp, in_bom, x, y, rot)

    return comps, net_list, net_codes, pin_to_net


def load_footprint_sexp(comp: CompInfo, pin_to_net: dict[tuple[str, str], tuple[int, str]]) -> str:
    lib, name = comp.footprint.split(":", 1)
    mod_path = FP_ROOT / f"{lib}.pretty" / f"{name}.kicad_mod"
    tree = parse_sexp(mod_path.read_text(encoding="utf-8"))

    _, _, _, rdx, rdy = PLACEMENT[comp.ref]
    out: list = ["footprint", comp.footprint]
    out.append(["layer", "F.Cu"])
    out.append(["uuid", uid(f"fp:{comp.ref}")])
    at_node = ["at", f"{comp.x:.4f}", f"{comp.y:.4f}"]
    if comp.rot % 360 != 0:
        at_node.append(f"{comp.rot:.0f}")
    out.append(at_node)

    ref_prop = [
        "property", "Reference", comp.ref,
        ["at", f"{rdx:.3f}", f"{rdy:.3f}", "0"],
        ["layer", "F.SilkS"],
        ["uuid", uid(f"prop:ref:{comp.ref}")],
        ["effects", ["font", ["size", "0.8", "0.8"], ["thickness", "0.14"]]],
    ]
    if comp.ref in HIDE_REF:
        ref_prop.insert(4, ["hide", "yes"])
    out.append(ref_prop)
    out.append([
        "property", "Value", comp.value,
        ["at", "0", "2.0", "0"],
        ["layer", "F.Fab"],
        ["hide", "yes"],
        ["uuid", uid(f"prop:val:{comp.ref}")],
        ["effects", ["font", ["size", "0.8", "0.8"], ["thickness", "0.14"]]],
    ])
    if comp.lcsc:
        out.append([
            "property", "LCSC", comp.lcsc,
            ["at", "0", "0", "0"],
            ["layer", "F.Fab"],
            ["hide", "yes"],
            ["uuid", uid(f"prop:lcsc:{comp.ref}")],
            ["effects", ["font", ["size", "0.8", "0.8"], ["thickness", "0.14"]]],
        ])
    out.append(["path", f"/{comp.tstamp}"])

    attrs = []
    if comp.ref in HIDE_REF:
        attrs = ["exclude_from_pos_files", "exclude_from_bom"]
    elif comp.dnp:
        attrs = ["smd", "dnp", "exclude_from_pos_files", "exclude_from_bom"]

    for item in tree[2:]:
        if not isinstance(item, list) or not item:
            continue
        tag = item[0]
        if tag in ("version", "generator", "generator_version", "layer", "property", "embedded_fonts", "model"):
            continue
        if tag == "attr" and attrs:
            out.append(["attr", *attrs])
            attrs = []
            continue
        if tag == "fp_text":
            continue
        if tag == "pad":
            pad_num = item[1]
            pad_type = item[2]
            at = find_one(item, "at")
            lx, ly = float(at[1]), float(at[2])
            lrot = float(at[3]) if len(at) > 3 else 0.0
            sz = find_one(item, "size")
            sw, sh = float(sz[1]), float(sz[2])

            wx_off, wy_off = rot_pt(lx, ly, comp.rot)
            wx, wy = comp.x + wx_off, comp.y + wy_off
            total_rot = (comp.rot + lrot) % 360
            bw, bh = (sh, sw) if int(round(total_rot)) % 180 == 90 else (sw, sh)

            net_info = pin_to_net.get((comp.ref, pad_num)) if pad_num != "" else None
            net_code, net_name = net_info if net_info else (0, "")

            new_pad = [x for x in item if not (isinstance(x, list) and x and x[0] in ("uuid", "net", "at"))]
            pad_at = ["at", f"{lx:.4f}", f"{ly:.4f}"]
            if int(round(total_rot)) % 360 != 0:
                pad_at.append(f"{total_rot:.0f}")
            new_pad.insert(4, pad_at)
            if net_code:
                new_pad.append(["net", str(net_code), net_name])
            new_pad.append(["uuid", uid(f"pad:{comp.ref}:{pad_num}:{lx:.3f}:{ly:.3f}")])
            out.append(new_pad)

            comp.pads.append(PadInfo(
                ref=comp.ref, num=pad_num, net_code=net_code, net_name=net_name,
                x=wx, y=wy, w=bw, h=bh,
                is_tht=(pad_type == "thru_hole"),
                is_npth=(pad_type == "np_thru_hole"),
            ))
        else:
            cp = list(item)
            if tag in ("fp_line", "fp_rect", "fp_circle", "fp_arc", "fp_poly"):
                if not find_one(cp, "uuid"):
                    cp.append(["uuid", uid(f"gfx:{comp.ref}:{len(out)}")])
            out.append(cp)

    if attrs:
        out.append(["attr", *attrs])

    return fmt_sexp(out, indent=1)


def dist_pt_to_seg(px: float, py: float, x1: float, y1: float, x2: float, y2: float) -> float:
    dx, dy = x2 - x1, y2 - y1
    if dx == 0 and dy == 0:
        return math.hypot(px - x1, py - y1)
    t = max(0.0, min(1.0, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)))
    return math.hypot(px - (x1 + t * dx), py - (y1 + t * dy))


def dist_pt_to_rect(px: float, py: float, rx: float, ry: float, rw: float, rh: float) -> float:
    dx = max(abs(px - rx) - rw * 0.5, 0.0)
    dy = max(abs(py - ry) - rh * 0.5, 0.0)
    return math.hypot(dx, dy)


class Router:
    def __init__(self, all_pads: list[PadInfo], code_to_name: dict[int, str] | None = None):
        self.all_pads = all_pads
        self.code_to_name = code_to_name or {}
        self.pad_pos_by_net: dict[int, list[tuple[float, float]]] = {}
        for p in all_pads:
            if p.net_code:
                self.pad_pos_by_net.setdefault(p.net_code, []).append((p.x, p.y))
        self.segs: list[Seg] = []
        self.vias: list[Via] = []

    def to_grid(self, x: float, y: float) -> tuple[int, int]:
        return max(0, min(NX - 1, int(round(x / GRID)))), max(0, min(NY - 1, int(round(y / GRID))))

    def inside_board(self, x: float, y: float, margin: float) -> bool:
        if x < margin or x > BOARD_W - margin or y < margin or y > BOARD_H - margin:
            return False
        if ANT_KO[0] - margin < x < ANT_KO[2] + margin and ANT_KO[1] <= y < ANT_KO[3] + margin:
            return False
        r = CORNER_R
        for cx, cy in ((r, r), (BOARD_W - r, r), (r, BOARD_H - r), (BOARD_W - r, BOARD_H - r)):
            if (cx == r and x < r or cx > r and x > BOARD_W - r) and (cy == r and y < r or cy > r and y > BOARD_H - r):
                if math.hypot(x - cx, y - cy) > r - margin:
                    return False
        return True

    def add_seg(self, x1: float, y1: float, x2: float, y2: float, w: float, layer: str, net: int) -> None:
        if math.hypot(x2 - x1, y2 - y1) < 1e-4:
            return
        self.segs.append(Seg(x1, y1, x2, y2, w, layer, net))

    def add_via(self, x: float, y: float, net: int) -> None:
        if any(v.net == net and math.hypot(v.x - x, v.y - y) < 0.05 for v in self.vias):
            return
        self.vias.append(Via(x, y, VIA_DIA, VIA_DRILL, net))

    def build_blocked(self, net: int, width: float, is_pwr: bool = False,
                      reserved_boxes: list[tuple[float, float, float, float, int]] | None = None,
                      clk_clr: float = CLK_CLEARANCE,
                      enforce_5v_clr: bool = True) -> list[list[bytearray]]:
        half_w = width * 0.5
        net_name = self.code_to_name.get(net, "")
        clr_val = PWR_CLEARANCE if is_pwr else CLEARANCE
        pad_clr = half_w + clr_val
        seg_clr_extra = half_w + clr_val
        via_clr = half_w + VIA_DIA * 0.5 + clr_val
        blocked = [[bytearray(NX) for _ in range(NY)] for _ in range(2)]
        my_pads = self.pad_pos_by_net.get(net, [])

        edge_m = max(0.50, half_w + 0.32)
        for gy in range(NY):
            y = gy * GRID
            for gx in range(NX):
                if not self.inside_board(gx * GRID, y, edge_m):
                    blocked[0][gy][gx] = 1
                    blocked[1][gy][gx] = 1

        if reserved_boxes:
            for bx1, by1, bx2, by2, bnet in reserved_boxes:
                if bnet == net and bnet != 0:
                    continue
                for gy in range(max(0, int(math.floor(by1 / GRID))), min(NY, int(math.ceil(by2 / GRID)) + 1)):
                    for gx in range(max(0, int(math.floor(bx1 / GRID))), min(NX, int(math.ceil(bx2 / GRID)) + 1)):
                        blocked[0][gy][gx] = 1

        for p in self.all_pads:
            if p.net_code == net and net != 0:
                continue
            layers = (0, 1) if (p.is_tht or p.is_npth) else (0,)
            min_x = max(0, int(math.floor((p.x - p.w * 0.5 - pad_clr) / GRID)))
            max_x = min(NX - 1, int(math.ceil((p.x + p.w * 0.5 + pad_clr) / GRID)))
            min_y = max(0, int(math.floor((p.y - p.h * 0.5 - pad_clr) / GRID)))
            max_y = min(NY - 1, int(math.ceil((p.y + p.h * 0.5 + pad_clr) / GRID)))
            for gy in range(min_y, max_y + 1):
                y = gy * GRID
                for gx in range(min_x, max_x + 1):
                    if dist_pt_to_rect(gx * GRID, y, p.x, p.y, p.w, p.h) < pad_clr:
                        for li in layers:
                            blocked[li][gy][gx] = 1

        for s in self.segs:
            if s.net == net:
                continue
            li = 0 if s.layer == "F.Cu" else 1
            s_name = self.code_to_name.get(s.net, "")
            s_is_pwr = s_name in POWER_NETS
            clr = seg_clr_extra + s.w * 0.5
            if s.w >= PWR_W - 0.01:
                clr = max(clr, half_w + PWR_CLEARANCE + s.w * 0.5)
            if enforce_5v_clr and (net_name == "5V" or s_name == "5V"):
                clr = max(clr, half_w + FIVE_V_SEG_CLR + s.w * 0.5)
            use_clk_clr = (
                clk_clr > 0.0
                and not is_pwr
                and not s_is_pwr
                and (net_name in CLK_NETS or s_name in CLK_NETS)
            )
            eff_clk = max(clr, half_w + clk_clr + s.w * 0.5) if use_clk_clr else clr
            min_x = max(0, int(math.floor((min(s.x1, s.x2) - eff_clk) / GRID)))
            max_x = min(NX - 1, int(math.ceil((max(s.x1, s.x2) + eff_clk) / GRID)))
            min_y = max(0, int(math.floor((min(s.y1, s.y2) - eff_clk) / GRID)))
            max_y = min(NY - 1, int(math.ceil((max(s.y1, s.y2) + eff_clk) / GRID)))
            s_pads = self.pad_pos_by_net.get(s.net, []) if use_clk_clr else ()
            for gy in range(min_y, max_y + 1):
                y = gy * GRID
                for gx in range(min_x, max_x + 1):
                    wx = gx * GRID
                    d = dist_pt_to_seg(wx, y, s.x1, s.y1, s.x2, s.y2)
                    if d < clr:
                        blocked[li][gy][gx] = 1
                    elif use_clk_clr and d < eff_clk:
                        near_pad = any(math.hypot(wx - px, y - py) < 2.2 for px, py in my_pads) or \
                                   any(math.hypot(wx - px, y - py) < 2.2 for px, py in s_pads)
                        if not near_pad:
                            blocked[li][gy][gx] = 1

        for v in self.vias:
            if v.net == net:
                continue
            min_x = max(0, int(math.floor((v.x - via_clr) / GRID)))
            max_x = min(NX - 1, int(math.ceil((v.x + via_clr) / GRID)))
            min_y = max(0, int(math.floor((v.y - via_clr) / GRID)))
            max_y = min(NY - 1, int(math.ceil((v.y + via_clr) / GRID)))
            for gy in range(min_y, max_y + 1):
                y = gy * GRID
                for gx in range(min_x, max_x + 1):
                    if math.hypot(gx * GRID - v.x, y - v.y) < via_clr:
                        blocked[0][gy][gx] = 1
                        blocked[1][gy][gx] = 1

        return blocked

    def can_place_via(self, x: float, y: float, net: int) -> bool:
        if not self.inside_board(x, y, VIA_DIA * 0.5 + 0.35):
            return False
        vr = VIA_DIA * 0.5
        for p in self.all_pads:
            clr = PWR_CLEARANCE if p.net_name in POWER_NETS else CLEARANCE
            if dist_pt_to_rect(x, y, p.x, p.y, p.w, p.h) < vr + clr:
                return False
        for s in self.segs:
            if s.net == net:
                continue
            clr = PWR_CLEARANCE if s.w >= PWR_W - 0.01 else CLEARANCE
            if dist_pt_to_seg(x, y, s.x1, s.y1, s.x2, s.y2) < vr + s.w * 0.5 + clr:
                return False
        for v in self.vias:
            if v.net == net:
                continue
            if math.hypot(x - v.x, y - v.y) < VIA_DIA + PWR_CLEARANCE + 0.05:
                return False
        return True

    def is_segment_clear(self, x1: float, y1: float, x2: float, y2: float,
                         w: float, layer: str, net: int) -> bool:
        dist = math.hypot(x2 - x1, y2 - y1)
        steps = max(2, int(math.ceil(dist / 0.1)))
        pts = [(x1 + (x2 - x1) * (i / steps), y1 + (y2 - y1) * (i / steps)) for i in range(steps + 1)]
        clr_pad = w * 0.5 + CLEARANCE
        for p in self.all_pads:
            if p.net_code == net and net != 0:
                continue
            if not (p.is_tht or p.is_npth) and layer == "B.Cu":
                continue
            for sx, sy in pts:
                if dist_pt_to_rect(sx, sy, p.x, p.y, p.w, p.h) < clr_pad:
                    return False
        for s in self.segs:
            if s.net == net or s.layer != layer:
                continue
            clr_val = PWR_CLEARANCE if s.w >= PWR_W - 0.01 else CLEARANCE
            clr_seg = w * 0.5 + s.w * 0.5 + clr_val
            for sx, sy in pts:
                if dist_pt_to_seg(sx, sy, s.x1, s.y1, s.x2, s.y2) < clr_seg:
                    return False
        for v in self.vias:
            if v.net == net:
                continue
            clr_via = w * 0.5 + v.dia * 0.5 + CLEARANCE
            for sx, sy in pts:
                if math.hypot(sx - v.x, sy - v.y) < clr_via:
                    return False
        return True

    def fanout_pad(self, p: PadInfo, net_name: str) -> tuple[float, float, int]:
        if p.is_tht:
            return p.x, p.y, 0
        w = PWR_W if net_name in POWER_NETS else SIG_W
        if p.ref == "U3":  # VSSOP-8 (0.50 mm pitch)
            pnum = int(p.num)
            dir_x = -1.0 if pnum <= 4 else 1.0
            if pnum in (1, 8):
                ex, ey = p.x + dir_x * 0.75, p.y - 1.0
                egx, egy = round(ex / GRID) * GRID, round(ey / GRID) * GRID
                self.add_seg(p.x, p.y, p.x, egy, 0.25, "F.Cu", p.net_code)
                self.add_seg(p.x, egy, egx, egy, 0.25, "F.Cu", p.net_code)
                return egx, egy, 0
            if pnum == 5:
                ex, ey = p.x + 0.5, p.y + 1.2
                egx, egy = round(ex / GRID) * GRID, round(ey / GRID) * GRID
                self.add_seg(p.x, p.y, p.x, egy, 0.22, "F.Cu", p.net_code)
                self.add_seg(p.x, egy, egx, egy, 0.22, "F.Cu", p.net_code)
                return egx, egy, 0
            depth = 1.6 if pnum in (2, 7) else 2.2
            ex = p.x + dir_x * depth
            egx, egy = round(ex / GRID) * GRID, round(p.y / GRID) * GRID
            self.add_seg(p.x, p.y, egx, p.y, FINE_W, "F.Cu", p.net_code)
            self.add_seg(egx, p.y, egx, egy, FINE_W, "F.Cu", p.net_code)
            return egx, egy, 0
        if p.ref == "U4":  # TSSOP-14 rotated 180° (1..7 right, 8..14 left)
            pnum = int(p.num)
            dir_x = 1.0 if pnum <= 7 else -1.0
            depth = {1: 1.15, 2: 1.65, 3: 2.15, 4: 2.65, 5: 2.15, 7: 1.15,
                     14: 1.15, 13: 1.65, 12: 2.15, 11: 2.65, 10: 2.15, 8: 1.15}.get(pnum, 1.5)
            egx = round((p.x + dir_x * depth) / GRID) * GRID
            egy = round(p.y / GRID) * GRID
            self.add_seg(p.x, p.y, egx, p.y, w, "F.Cu", p.net_code)
            self.add_seg(egx, p.y, egx, egy, w, "F.Cu", p.net_code)
            return egx, egy, 0
        if p.ref in ("U1", "U2"):
            dir_x = -1.0 if int(p.num) <= 3 else 1.0
            egx = round((p.x + dir_x * 1.0) / GRID) * GRID
            egy = round(p.y / GRID) * GRID
            self.add_seg(p.x, p.y, egx, p.y, w, "F.Cu", p.net_code)
            self.add_seg(egx, p.y, egx, egy, w, "F.Cu", p.net_code)
            return egx, egy, 0
        if p.ref in ("Q1", "Q2", "Q3"):
            dir_x = -1.0 if int(p.num) in (1, 2) else 1.0
            egx = round((p.x + dir_x * 1.0) / GRID) * GRID
            egy = round(p.y / GRID) * GRID
            self.add_seg(p.x, p.y, egx, p.y, w, "F.Cu", p.net_code)
            self.add_seg(egx, p.y, egx, egy, w, "F.Cu", p.net_code)
            return egx, egy, 0
        if p.ref in ("D1", "D2", "D6"):
            dir_x = -1.0 if int(p.num) <= 3 else 1.0
            if int(p.num) == 5:
                egx = round((p.x + 2.0) / GRID) * GRID
                egy = round(p.y / GRID) * GRID
                self.add_seg(p.x, p.y, egx, p.y, 0.22, "F.Cu", p.net_code)
                self.add_seg(egx, p.y, egx, egy, 0.22, "F.Cu", p.net_code)
                return egx, egy, 0
            egx = round((p.x + dir_x * 1.0) / GRID) * GRID
            egy = round(p.y / GRID) * GRID
            self.add_seg(p.x, p.y, egx, p.y, w, "F.Cu", p.net_code)
            self.add_seg(egx, p.y, egx, egy, w, "F.Cu", p.net_code)
            return egx, egy, 0
        if p.ref == "J3":
            dir_x = -1.0 if int(p.num) <= 4 else 1.0
            egx = round((p.x + dir_x * 1.2) / GRID) * GRID
            egy = round(p.y / GRID) * GRID
            self.add_seg(p.x, p.y, egx, p.y, w, "F.Cu", p.net_code)
            self.add_seg(egx, p.y, egx, egy, w, "F.Cu", p.net_code)
            return egx, egy, 0
        egx, egy = round(p.x / GRID) * GRID, round(p.y / GRID) * GRID
        self.add_seg(p.x, p.y, egx, egy, w, "F.Cu", p.net_code)
        return egx, egy, 0

    def route_pair(self, sx: float, sy: float, sl: int,
                   tx: float, ty: float, tl: int,
                   net: int, width: float, bcu_mult: float = 2.8,
                   is_pwr: bool = False,
                   reserved_boxes: list[tuple[float, float, float, float, int]] | None = None,
                   s_tht: bool = False, t_tht: bool = False,
                   via_cost: float = 12.0,
                   clk_clr: float = CLK_CLEARANCE,
                   enforce_5v_clr: bool = True):
        blocked = self.build_blocked(
            net, width, is_pwr=is_pwr, reserved_boxes=reserved_boxes,
            clk_clr=clk_clr, enforce_5v_clr=enforce_5v_clr,
        )
        s_grid = self.to_grid(sx, sy)
        t_grid = self.to_grid(tx, ty)
        starts = [(s_grid[0], s_grid[1], 0), (s_grid[0], s_grid[1], 1)] if s_tht else [(s_grid[0], s_grid[1], sl)]
        goals = {(t_grid[0], t_grid[1], 0), (t_grid[0], t_grid[1], 1)} if t_tht else {(t_grid[0], t_grid[1], tl)}
        for st in starts:
            blocked[st[2]][st[1]][st[0]] = 0
        for gt in goals:
            blocked[gt[2]][gt[1]][gt[0]] = 0

        via_ok_cache: dict[tuple[int, int], bool] = {}

        def via_ok(gx: int, gy: int) -> bool:
            key = (gx, gy)
            if key not in via_ok_cache:
                via_ok_cache[key] = self.can_place_via(gx * GRID, gy * GRID, net)
            return via_ok_cache[key]

        dirs = ((1, 0), (-1, 0), (0, 1), (0, -1))
        h = lambda x, y: abs(x - t_grid[0]) + abs(y - t_grid[1])
        pq: list[tuple[float, float, int, int, int]] = []
        dist: dict[tuple[int, int, int], float] = {}
        prev: dict[tuple[int, int, int], tuple[int, int, int]] = {}
        for st in starts:
            dist[st] = 0.0
            heapq.heappush(pq, (h(st[0], st[1]), 0.0, st[0], st[1], st[2]))
        found = None
        while pq:
            _, g, cx, cy, cl = heapq.heappop(pq)
            if g > dist.get((cx, cy, cl), 1e18):
                continue
            if (cx, cy, cl) in goals:
                found = (cx, cy, cl)
                break
            for dx, dy in dirs:
                nx, ny = cx + dx, cy + dy
                if 0 <= nx < NX and 0 <= ny < NY and not blocked[cl][ny][nx]:
                    mult = 1.0 if cl == 0 else bcu_mult
                    pnode = prev.get((cx, cy, cl))
                    bend = 0.35 if (pnode and pnode[2] == cl and (cx - pnode[0], cy - pnode[1]) != (dx, dy)) else 0.0
                    ng = g + mult + bend
                    st = (nx, ny, cl)
                    if ng < dist.get(st, 1e18):
                        dist[st] = ng
                        prev[st] = (cx, cy, cl)
                        heapq.heappush(pq, (ng + h(nx, ny), ng, nx, ny, cl))
            nl = 1 - cl
            if not blocked[nl][cy][cx] and via_ok(cx, cy):
                ng = g + via_cost
                st = (cx, cy, nl)
                if ng < dist.get(st, 1e18):
                    dist[st] = ng
                    prev[st] = (cx, cy, cl)
                    heapq.heappush(pq, (ng + h(cx, cy), ng, cx, cy, nl))
        if found is None:
            return None
        path: list[tuple[int, int, int]] = []
        cur: tuple[int, int, int] | None = found
        while cur is not None:
            path.append(cur)
            cur = prev.get(cur)
        path.reverse()
        return path

    def commit_path(self, path: list[tuple[int, int, int]], width: float, net: int) -> None:
        if len(path) < 2:
            return
        sx, sy, _ = path[0]
        cdx, cdy = 0, 0
        for i in range(1, len(path)):
            nx, ny, nl = path[i]
            px, py, pl = path[i - 1]
            if nl != pl:
                if (px, py) != (sx, sy):
                    self.add_seg(sx * GRID, sy * GRID, px * GRID, py * GRID, width, "F.Cu" if pl == 0 else "B.Cu", net)
                self.add_via(px * GRID, py * GRID, net)
                sx, sy, cdx, cdy = nx, ny, 0, 0
                continue
            dx, dy = nx - px, ny - py
            if cdx == 0 and cdy == 0:
                cdx, cdy = dx, dy
            elif (dx, dy) != (cdx, cdy):
                self.add_seg(sx * GRID, sy * GRID, px * GRID, py * GRID, width, "F.Cu" if pl == 0 else "B.Cu", net)
                sx, sy, cdx, cdy = px, py, dx, dy
        ex, ey, el = path[-1]
        if (ex, ey) != (sx, sy):
            self.add_seg(sx * GRID, sy * GRID, ex * GRID, ey * GRID, width, "F.Cu" if el == 0 else "B.Cu", net)

    def place_gnd_via_near(self, x: float, y: float, net: int,
                           preferred_dirs: list[tuple[float, float]]) -> None:
        for dist in (0.9, 1.15, 1.4, 1.75, 2.2, 2.7, 3.3, 4.0):
            for dx, dy in preferred_dirs:
                norm = math.hypot(dx, dy) or 1.0
                vx = round((x + (dx / norm) * dist) / 0.1) * 0.1
                vy = round((y + (dy / norm) * dist) / 0.1) * 0.1
                if self.can_place_via(vx, vy, net) and self.is_segment_clear(x, y, vx, vy, 0.22, "F.Cu", net):
                    self.add_seg(x, y, vx, vy, 0.22, "F.Cu", net)
                    self.add_via(vx, vy, net)
                    return
        for dx, dy in preferred_dirs:
            norm = math.hypot(dx, dy) or 1.0
            for d1 in (1.0, 1.5, 2.2):
                mx = round((x + (dx / norm) * d1) / 0.1) * 0.1
                my = round((y + (dy / norm) * d1) / 0.1) * 0.1
                if not self.is_segment_clear(x, y, mx, my, 0.20, "F.Cu", net):
                    continue
                for d2 in (0.9, 1.4, 2.0, 2.8):
                    for sdx, sdy in ((0, 1), (0, -1), (1, 0), (-1, 0)):
                        vx = round((mx + sdx * d2) / 0.1) * 0.1
                        vy = round((my + sdy * d2) / 0.1) * 0.1
                        if self.can_place_via(vx, vy, net) and self.is_segment_clear(mx, my, vx, vy, 0.20, "F.Cu", net):
                            self.add_seg(x, y, mx, my, 0.20, "F.Cu", net)
                            self.add_seg(mx, my, vx, vy, 0.20, "F.Cu", net)
                            self.add_via(vx, vy, net)
                            return
        blocked = self.build_blocked(net, 0.20, is_pwr=False)
        sg = self.to_grid(x, y)
        blocked[0][sg[1]][sg[0]] = 0
        pq: list[tuple[int, int, int]] = [(0, sg[0], sg[1])]
        seen = {sg}
        prev: dict[tuple[int, int], tuple[int, int]] = {}
        while pq:
            d, cx, cy = heapq.heappop(pq)
            if d > 64:
                break
            wx, wy = cx * GRID, cy * GRID
            if (cx, cy) != sg and self.can_place_via(wx, wy, net):
                path = [(cx, cy, 0)]
                cur = (cx, cy)
                while cur in prev:
                    cur = prev[cur]
                    path.append((cur[0], cur[1], 0))
                path.reverse()
                self.add_seg(x, y, path[0][0] * GRID, path[0][1] * GRID, 0.20, "F.Cu", net)
                self.commit_path(path, 0.20, net)
                self.add_via(wx, wy, net)
                return
            for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                nx, ny = cx + dx, cy + dy
                if 0 <= nx < NX and 0 <= ny < NY and (nx, ny) not in seen and not blocked[0][ny][nx]:
                    seen.add((nx, ny))
                    prev[(nx, ny)] = (cx, cy)
                    heapq.heappush(pq, (d + 1, nx, ny))
        raise RuntimeError(f"Could not place GND via near ({x:.2f}, {y:.2f})")


def main() -> None:
    if len(sys.argv) < 2:
        print("Usage: gen_pcb.py <netlist.net>", file=sys.stderr)
        sys.exit(2)

    comps, net_list, net_codes, pin_to_net = parse_netlist(pathlib.Path(sys.argv[1]))
    fp_blocks = [load_footprint_sexp(comps[ref], pin_to_net) for ref in sorted(comps)]
    all_pads = [p for c in comps.values() for p in c.pads]

    code_to_name = {code: name for code, name in net_list}
    router = Router(all_pads, code_to_name)
    gnd_code = net_codes[GND_NET]

    net_pads: dict[str, list[PadInfo]] = {}
    for p in all_pads:
        if p.net_code and p.net_name != GND_NET and not p.net_name.startswith("unconnected-"):
            net_pads.setdefault(p.net_name, []).append(p)

    escapes: dict[tuple[str, str], tuple[float, float, int]] = {}
    for nname, plist in sorted(net_pads.items()):
        if len(plist) < 2:
            continue
        for p in plist:
            escapes[(p.ref, p.num)] = router.fanout_pad(p, nname)

    body_boxes: list[tuple[float, float, float, float, int]] = []
    for iref, hw, hh in (("U1", 1.5, 1.4), ("U2", 1.5, 1.4), ("U3", 1.5, 1.1), ("U4", 2.3, 2.3)):
        cx, cy = comps[iref].x, comps[iref].y
        body_boxes.append((cx - hw, cy - hh, cx + hw, cy + hh, 0))
    for rref in ("R1", "C1", "C4", "C9"):
        rcx, rcy = comps[rref].x, comps[rref].y
        body_boxes.append((rcx - 0.6, rcy - 0.5, rcx + 0.6, rcy + 0.5, 0))

    route_order = [
        "VBAT_CELL", "V_FUSED", "FET_G", "Q2_G", "Q3_G", "BZ_N",
        "V_SEL", "3V3_TGT", "1V8_TGT", "LED_A", "TXS_OE",
        "TGT_CLK_DRV", "TGT_D0_DRV", "TGT_D1_DRV", "TGT_D2_DRV", "TGT_D3_DRV",
        "UART_TX_EXT", "UART_RX_EXT",
        # Core power rails first (prevents J2.8<->J3.8 and D1.5 deadlocks)
        "V_TGT", "V_SYS", "3V3",
        # High-speed clocks first among signals (3W spacing), then F.Cu-preferred SPI bus
        "SPI_CLK", "TGT_CLK",
        "SPI_CS", "SPI_D0", "SPI_D1", "SPI_D2", "SPI_D3",
        "TGT_D0", "TGT_CS#", "TGT_D1", "TGT_D2", "TGT_D3",
        # Battery & low-speed peripherals / ADC telemetry
        "VBAT", "VBAT_ADC",
        "OLED_SCL", "OLED_SDA", "BUZZ_EN", "UART_TX", "UART_RX",
        "TGT_VCC_EN", "RW_SENSE", "VTGT_ADC",
    ]
    for nname, plist in sorted(net_pads.items()):
        if len(plist) >= 2 and nname not in route_order:
            route_order.append(nname)

    routed_nets: set[str] = set()
    stitched_gnd: set[tuple[str, str]] = set()
    # Explicit 0.45 mm 5V F.Cu trunk routed down open center channel (clear of J1L SPI pins)
    if "5V" in net_codes and ("D3", "2") in escapes:
        nc5 = net_codes["5V"]
        d3x, d3y, _ = escapes[("D3", "2")]
        router.add_seg(8.00, 28.32, 8.00, 31.00, FIVE_V_W, "F.Cu", nc5)
        router.add_seg(8.00, 31.00, 25.50, 31.00, FIVE_V_W, "F.Cu", nc5)
        router.add_seg(25.50, 31.00, 25.50, d3y, FIVE_V_W, "F.Cu", nc5)
        router.add_seg(25.50, d3y, d3x, d3y, FIVE_V_W, "F.Cu", nc5)
        routed_nets.add("5V")
        print(f"Routed {'5V':<14} ( 2 pads, {FIVE_V_W:.2f} mm, explicit F.Cu trunk)")

    # Pre-stitch C10.2 GND via before routing signals around C10
    for gp in all_pads:
        if gp.ref == "C10" and gp.num == "2" and gp.net_code == gnd_code:
            router.place_gnd_via_near(gp.x, gp.y, gnd_code, [(-1, 0), (0, 1), (0, -1), (1, 0)])
            stitched_gnd.add(("C10", "2"))

    for nname in route_order:
        if nname in routed_nets:
            continue
        plist = net_pads.get(nname, [])
        if len(plist) < 2:
            continue
        ncode = net_codes[nname]
        is_pwr = nname in POWER_NETS
        is_hs = nname in HS_SPI_NETS
        w = FIVE_V_W if nname == "5V" else (PWR_W if is_pwr else SIG_W)
        pts = [(*escapes[(p.ref, p.num)], p) for p in plist]

        reserved = list(body_boxes)
        for on, opl in net_pads.items():
            if on == nname or on in routed_nets or len(opl) < 2:
                continue
            for op in opl:
                if op.ref in ("U3", "U4", "D1", "D2", "D6", "J3"):
                    ex, ey, _ = escapes[(op.ref, op.num)]
                    reserved.append((ex - 0.35, ey - 0.25, ex + 0.35, ey + 0.25, op.net_code))

        connected = [pts[0]]
        remaining = pts[1:]
        while remaining:
            a, b = min(
                ((a, b) for a in connected for b in remaining),
                key=lambda ab: math.hypot(ab[0][0] - ab[1][0], ab[0][1] - ab[1][1]),
            )
            path = None
            eff_w = w
            if is_hs:
                attempts = (
                    (w, 5.0, 18.0, is_pwr, reserved, CLK_CLEARANCE, True),
                    (w, 2.8, 14.0, is_pwr, body_boxes, CLK_CLEARANCE, True),
                    (w, 2.0, 14.0, is_pwr, body_boxes, 0.45, True),
                    (FINE_W, 1.2, 12.0, is_pwr, None, 0.0, True),
                )
            else:
                attempts = (
                    (w, 2.8, 12.0, is_pwr, reserved, CLK_CLEARANCE, True),
                    (w, 1.3, 12.0, is_pwr, body_boxes, CLK_CLEARANCE, True),
                    (FINE_W if not is_pwr else (0.36 if nname == "5V" else 0.32), 0.9, 12.0, is_pwr, body_boxes, 0.45, True),
                    (FINE_W if not is_pwr else 0.24, 0.8, 12.0, is_pwr, None, 0.0, False),
                )
            for try_w, try_bcu, try_via, try_pwr, try_res, try_clk, try_5v in attempts:
                p_try = router.route_pair(
                    a[0], a[1], a[2], b[0], b[1], b[2], ncode, try_w, try_bcu, try_pwr, try_res,
                    s_tht=a[3].is_tht, t_tht=b[3].is_tht,
                    via_cost=try_via, clk_clr=try_clk, enforce_5v_clr=try_5v,
                )
                if p_try is not None:
                    path = p_try
                    eff_w = try_w
                    break
            if path is None:
                raise RuntimeError(
                    f"Failed to route net {nname} from {a[3].ref}.{a[3].num} "
                    f"({a[0]:.2f},{a[1]:.2f}) to {b[3].ref}.{b[3].num} ({b[0]:.2f},{b[1]:.2f})"
                )
            router.commit_path(path, eff_w, ncode)
            connected.append(b)
            remaining.remove(b)
        routed_nets.add(nname)
        print(f"Routed {nname:<14} ({len(plist):>2} pads, {w:.2f} mm)")

    gnd_smd_pads = [p for p in all_pads if p.net_code == gnd_code and not p.is_tht]
    for p in sorted(gnd_smd_pads, key=lambda x: (x.ref, x.num)):
        if (p.ref, p.num) in stitched_gnd:
            continue
        if p.ref in ("U1", "U2"):
            dirs = [(1, 0), (-1, 0), (0, 1), (0, -1)]
        elif p.ref == "U3":
            dirs = [(0, 1), (-1, 0.5), (-1, 0), (1, 0.5)]
        elif p.ref == "U4":
            dirs = [(0, -1), (1, -0.5), (1, 0), (-1, -0.5)]
        elif p.ref in ("D1", "D2", "D6"):
            dirs = [(-1, 0), (1, 0), (0, 1), (0, -1)]
        else:
            dirs = [(0, 1), (1, 0), (-1, 0), (0, -1)]
        router.place_gnd_via_near(p.x, p.y, gnd_code, dirs)
    print(f"Stitched {len(gnd_smd_pads)} SMD GND pads to B.Cu GND pour")

    r, w, h = CORNER_R, BOARD_W, BOARD_H
    k = r * (1.0 - math.sqrt(0.5))
    edge_items = [
        ("gr_line", (r, 0), (w - r, 0)),
        ("gr_arc", (w - r, 0), (w - k, k), (w, r)),
        ("gr_line", (w, r), (w, h - r)),
        ("gr_arc", (w, h - r), (w - k, h - k), (w - r, h)),
        ("gr_line", (w - r, h), (r, h)),
        ("gr_arc", (r, h), (k, h - k), (0, h - r)),
        ("gr_line", (0, h - r), (0, r)),
        ("gr_arc", (0, r), (k, k), (r, 0)),
    ]
    edge_lines = []
    for idx, it in enumerate(edge_items):
        if it[0] == "gr_line":
            (_, (x1, y1), (x2, y2)) = it
            edge_lines.append(
                f'\t(gr_line (start {x1:.3f} {y1:.3f}) (end {x2:.3f} {y2:.3f}) '
                f'(stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "{uid(f"edge:{idx}")}"))'
            )
        else:
            (_, (x1, y1), (xm, ym), (x2, y2)) = it
            edge_lines.append(
                f'\t(gr_arc (start {x1:.3f} {y1:.3f}) (mid {xm:.3f} {ym:.3f}) (end {x2:.3f} {y2:.3f}) '
                f'(stroke (width 0.1) (type solid)) (layer "Edge.Cuts") (uuid "{uid(f"edge:{idx}")}"))'
            )

    silk_graphics = [
        f'\t(gr_rect (start {ANT_KO[0] + 0.45:.2f} {0.8:.2f}) (end {ANT_KO[2] - 0.45:.2f} {ANT_KO[3]:.2f}) '
        f'(stroke (width 0.12) (type dash)) (fill no) (layer "F.SilkS") (uuid "{uid("ant_box")}"))',
    ]
    silk_texts = [
        ("ANT KEEP-OUT", 15.62, 4.0, 0.85, 0.15, "F.SilkS", 0),
        ("S3 SUPER MINI", 15.62, 18.0, 0.9, 0.15, "F.SilkS", 0),
        ("USB-C v", 15.62, 31.8, 0.85, 0.14, "F.SilkS", 0),
        ("ON   OFF", 13.5, 46.2, 0.8, 0.14, "F.SilkS", 0),
        ("BAT+-", 23.8, 46.2, 0.8, 0.14, "F.SilkS", 0),
        ("B+ -", 27.8, 38.2, 0.8, 0.14, "F.SilkS", 0),
        ("OLED G3CD", 33.8, 46.2, 0.8, 0.14, "F.SilkS", 0),
        ("UART", 73.2, 37.9, 0.8, 0.14, "F.SilkS", 0),
        ("v2.1 | BAT+USB", 54.0, 1.8, 0.9, 0.15, "F.SilkS", 0),
        ("1V8 <-- 3V3", 51.8, 3.3, 0.8, 0.14, "F.SilkS", 0),
        ("RO    RW", 45.0, 39.4, 0.8, 0.14, "F.SilkS", 0),
        ("TARGET J2", 69.5, 23.2, 0.8, 0.14, "F.SilkS", 0),
        ("S3 Super Mini Carrier v2.1 | Pocket Lab Bench", 42.0, 30.5, 0.95, 0.15, "B.SilkS", 0),
    ]
    silk_lines = list(silk_graphics)
    for i, (txt, tx, ty, sz, th, lyr, rot) in enumerate(silk_texts):
        justify = " (justify mirror)" if lyr == "B.SilkS" else ""
        silk_lines.append(
            f'\t(gr_text "{txt}" (at {tx:.2f} {ty:.2f} {rot}) (layer "{lyr}") '
            f'(uuid "{uid(f"silk:{i}")}")\n'
            f'\t\t(effects (font (size {sz} {sz}) (thickness {th})){justify}))'
        )

    net_lines = ['\t(net 0 "")']
    for code, name in sorted(net_list):
        net_lines.append(f'\t(net {code} "{name}")')

    seg_lines = [
        f'\t(segment (start {s.x1:.4f} {s.y1:.4f}) (end {s.x2:.4f} {s.y2:.4f}) '
        f'(width {s.w:.3f}) (layer "{s.layer}") (net {s.net}) (uuid "{uid(f"seg:{i}")}"))'
        for i, s in enumerate(router.segs)
    ]
    via_lines = [
        f'\t(via (at {v.x:.4f} {v.y:.4f}) (size {v.dia:.3f}) (drill {v.drill:.3f}) '
        f'(layers "F.Cu" "B.Cu") (net {v.net}) (uuid "{uid(f"via:{i}")}"))'
        for i, v in enumerate(router.vias)
    ]

    m = EDGE_MARGIN
    zone_pts = f"(xy {m:.2f} {m:.2f}) (xy {w - m:.2f} {m:.2f}) (xy {w - m:.2f} {h - m:.2f}) (xy {m:.2f} {h - m:.2f})"
    zone_block = (
        f'\t(zone (net {gnd_code}) (net_name "{GND_NET}") (layer "B.Cu") (uuid "{uid("zone:gnd")}")\n'
        f'\t\t(hatch edge 0.5)\n'
        f'\t\t(connect_pads (clearance 0.22))\n'
        f'\t\t(min_thickness 0.2)\n'
        f'\t\t(filled_areas_thickness no)\n'
        f'\t\t(fill (thermal_gap 0.25) (thermal_bridge_width 0.3) (island_removal_mode 0))\n'
        f'\t\t(polygon (pts {zone_pts}))\n'
        f'\t)\n'
        f'\t(zone (net 0) (net_name "") (layers "F.Cu" "B.Cu") (uuid "{uid("zone:ant_ko")}")\n'
        f'\t\t(name "ANTENNA_KEEPOUT")\n'
        f'\t\t(hatch edge 0.5)\n'
        f'\t\t(keepout (tracks not_allowed) (vias not_allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))\n'
        f'\t\t(polygon (pts (xy {ANT_KO[0]:.2f} {ANT_KO[1]:.2f}) (xy {ANT_KO[2]:.2f} {ANT_KO[1]:.2f}) '
        f'(xy {ANT_KO[2]:.2f} {ANT_KO[3]:.2f}) (xy {ANT_KO[0]:.2f} {ANT_KO[3]:.2f})))\n'
        f'\t)'
    )

    pcb = (
        '(kicad_pcb\n'
        '\t(version 20260206)\n'
        '\t(generator "gen_pcb.py")\n'
        '\t(generator_version "10.0")\n'
        '\t(general (thickness 1.6) (legacy_teardrops no))\n'
        '\t(paper "A4")\n'
        '\t(layers\n'
        '\t\t(0 "F.Cu" signal)\n'
        '\t\t(2 "B.Cu" signal)\n'
        '\t\t(9 "F.Adhes" user "F.Adhesive")\n'
        '\t\t(11 "B.Adhes" user "B.Adhesive")\n'
        '\t\t(13 "F.Paste" user)\n'
        '\t\t(15 "B.Paste" user)\n'
        '\t\t(5 "F.SilkS" user "F.Silkscreen")\n'
        '\t\t(7 "B.SilkS" user "B.Silkscreen")\n'
        '\t\t(1 "F.Mask" user)\n'
        '\t\t(3 "B.Mask" user)\n'
        '\t\t(17 "Dwgs.User" user "User.Drawings")\n'
        '\t\t(19 "Cmts.User" user "User.Comments")\n'
        '\t\t(21 "Eco1.User" user "User.Eco1")\n'
        '\t\t(23 "Eco2.User" user "User.Eco2")\n'
        '\t\t(25 "Edge.Cuts" user)\n'
        '\t\t(27 "Margin" user)\n'
        '\t\t(31 "F.CrtYd" user "F.Courtyard")\n'
        '\t\t(29 "B.CrtYd" user "B.Courtyard")\n'
        '\t\t(35 "F.Fab" user)\n'
        '\t\t(33 "B.Fab" user)\n'
        '\t)\n'
        '\t(setup\n'
        '\t\t(pad_to_mask_clearance 0)\n'
        '\t\t(allow_soldermask_bridges_in_footprints no)\n'
        '\t\t(pcbplotparams\n'
        '\t\t\t(layerselection 0x00010fc_ffffffff)\n'
        '\t\t\t(plot_on_all_layers_selection 0x0000000_00000000)\n'
        '\t\t\t(disableapertmacros no)\n'
        '\t\t\t(usegerberextensions no)\n'
        '\t\t\t(usegerberattributes yes)\n'
        '\t\t\t(usegerberadvancedattributes yes)\n'
        '\t\t\t(creategerberjobfile yes)\n'
        '\t\t\t(dashed_line_dash_ratio 12.0)\n'
        '\t\t\t(dashed_line_gap_ratio 3.0)\n'
        '\t\t\t(svgprecision 4)\n'
        '\t\t\t(plotframeref no)\n'
        '\t\t\t(mode 1)\n'
        '\t\t\t(useauxorigin no)\n'
        '\t\t\t(hpglpennumber 1)\n'
        '\t\t\t(hpglpenspeed 20)\n'
        '\t\t\t(hpglpendiameter 15.0)\n'
        '\t\t\t(pdf_negative no)\n'
        '\t\t\t(dxfusenetnames yes)\n'
        '\t\t\t(psnegative no)\n'
        '\t\t\t(psa4output no)\n'
        '\t\t\t(plotreference yes)\n'
        '\t\t\t(plotvalue no)\n'
        '\t\t\t(plotfptext yes)\n'
        '\t\t\t(excludeedgelayer yes)\n'
        '\t\t\t(plotpadonsilk no)\n'
        '\t\t\t(subtractmaskfromarray yes)\n'
        '\t\t\t(outputformat 1)\n'
        '\t\t\t(mirror no)\n'
        '\t\t\t(drillshape 1)\n'
        '\t\t\t(scaleselection 1)\n'
        '\t\t\t(outputdirectory "fab/")\n'
        '\t\t)\n'
        '\t)\n'
        + "\n".join(net_lines) + "\n"
        + "\n".join(fp_blocks) + "\n"
        + "\n".join(edge_lines) + "\n"
        + "\n".join(silk_lines) + "\n"
        + "\n".join(seg_lines) + "\n"
        + "\n".join(via_lines) + "\n"
        + zone_block + "\n"
        ')\n'
    )
    OUT_PCB.write_text(pcb, encoding="utf-8")
    print(f"\nWrote {OUT_PCB}: {len(comps)} footprints, {len(router.segs)} segments, {len(router.vias)} vias")


if __name__ == "__main__":
    main()
