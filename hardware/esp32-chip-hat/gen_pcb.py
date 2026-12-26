#!/usr/bin/env python3
"""Generate a routed 2-layer KiCad 10 PCB for the ESP32-S3 Chip Hat carrier board.

Workflow:
    HOME=/tmp kicad-cli sch export netlist --format kicadsexpr \\
        -o /tmp/chip-hat.net hardware/esp32-chip-hat/esp32-chip-hat.kicad_sch
    python3 hardware/esp32-chip-hat/gen_pcb.py /tmp/chip-hat.net
    HOME=/tmp kicad-cli pcb upgrade hardware/esp32-chip-hat/esp32-chip-hat.kicad_pcb
    HOME=/tmp kicad-cli pcb drc --schematic-parity --refill-zones --save-board \\
        --severity-all --exit-code-violations --output /tmp/drc.rpt \\
        hardware/esp32-chip-hat/esp32-chip-hat.kicad_pcb
"""
from __future__ import annotations

import heapq
import math
import pathlib
import re
import sys
import uuid
from dataclasses import dataclass, field

BOARD_W = 56.0
BOARD_H = 38.0
CORNER_R = 2.0
EDGE_MARGIN = 0.4

GRID = 0.25
NX = int(round(BOARD_W / GRID)) + 1
NY = int(round(BOARD_H / GRID)) + 1

SIG_W = 0.25
PWR_W = 0.40
VIA_DIA = 0.60
VIA_DRILL = 0.30
CLEARANCE = 0.18  # Signal routing clearance (>= 0.15 Default / 0.127 JLCPCB)
PWR_CLEARANCE = 0.22  # Power routing clearance (>= 0.20 Power)

POWER_NETS = {"3V3", "1V8", "V_SEL", "V_FUSED", "V_TGT"}
GND_NET = "GND"

FP_ROOT = pathlib.Path("/usr/share/kicad/footprints")
HERE = pathlib.Path(__file__).resolve().parent
OUT_PCB = HERE / "esp32-chip-hat.kicad_pcb"

# (x, y, rot_deg, silk_ref_offset_dx, silk_ref_offset_dy)
PLACEMENT: dict[str, tuple[float, float, float, float, float]] = {
    # Left edge: ESP32-S3 host header (1x10, pitch 2.54 mm)
    "J1": (4.0, 7.57, 0.0, 0.0, -2.6),

    # Top power corridor: 1.8V LDO -> voltage select -> P-FET switch -> PTC fuse
    "C1": (11.0, 8.0, 270.0, 2.0, 0.0),
    "U1": (15.0, 8.0, 0.0, 0.0, -2.6),
    "C2": (19.0, 8.0, 270.0, 2.0, 0.0),
    "SW1": (30.5, 7.0, 180.0, -2.0, -3.2),
    "R1": (36.2, 7.0, 90.0, -2.0, 0.0),
    "Q1": (40.5, 7.0, 0.0, 0.0, -2.5),
    "R2": (39.5, 11.2, 0.0, 0.0, 1.8),
    "F1": (47.0, 7.0, 0.0, 0.0, -2.2),

    # Center signal corridor: dual directional SN74AXC4T774 level shifters
    "U2": (22.0, 17.5, 0.0, 0.0, -3.6),
    "U3": (22.0, 27.5, 0.0, 0.0, -3.6),

    # Bottom right: physical RO/RW interlock switch + pull-down
    "R5": (37.0, 26.8, 0.0, 0.0, -1.8),
    "SW2": (35.0, 31.5, 0.0, 2.0, 3.2),

    # Right edge: target SOIC-8/WSON-8 header + decoupling + CS# pull-up
    "C4": (48.5, 12.2, 0.0, 0.0, -2.0),
    "R4": (43.5, 15.0, 0.0, 0.0, -1.8),
    "J2": (48.0, 17.5, 0.0, 1.27, -2.6),
    "C3": (48.5, 29.0, 180.0, 0.0, 1.9),
}


def uid(seed: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"esp32-chip-hat-pcb:{seed}"))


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
    # Keep short leaf lists on one line
    if all(not isinstance(x, list) for x in node):
        return "(" + " ".join(fmt_sexp(x) for x in node) + ")"
    pad = "\t" * indent
    inner = "\t" * (indent + 1)
    head = fmt_sexp(node[0])
    parts = [f"({head}"]
    for child in node[1:]:
        if isinstance(child, list):
            parts.append(f"\n{inner}{fmt_sexp(child, indent + 1)}")
        else:
            parts.append(f" {fmt_sexp(child)}")
    parts.append(f"\n{pad})")
    return "".join(parts)


def rot_pt(dx: float, dy: float, deg: float) -> tuple[float, float]:
    """KiCad board coordinate transform (CCW rotation in Y-down screen space)."""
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
    w: float  # world bbox width
    h: float  # world bbox height
    is_tht: bool
    shape: str


@dataclass
class CompInfo:
    ref: str
    value: str
    footprint: str
    tstamp: str
    lcsc: str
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
        x, y, rot, _, _ = PLACEMENT[ref]
        comps[ref] = CompInfo(ref, val, fp, ts, lcsc, x, y, rot)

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

    # Emit clean properties
    out.append([
        "property", "Reference", comp.ref,
        ["at", f"{rdx:.3f}", f"{rdy:.3f}", "0"],
        ["layer", "F.SilkS"],
        ["uuid", uid(f"prop:ref:{comp.ref}")],
        ["effects", ["font", ["size", "0.8", "0.8"], ["thickness", "0.15"]]],
    ])
    out.append([
        "property", "Value", comp.value,
        ["at", "0", "2.0", "0"],
        ["layer", "F.Fab"],
        ["hide", "yes"],
        ["uuid", uid(f"prop:val:{comp.ref}")],
        ["effects", ["font", ["size", "0.8", "0.8"], ["thickness", "0.15"]]],
    ])
    if comp.lcsc:
        out.append([
            "property", "LCSC", comp.lcsc,
            ["at", "0", "0", "0"],
            ["layer", "F.Fab"],
            ["hide", "yes"],
            ["uuid", uid(f"prop:lcsc:{comp.ref}")],
            ["effects", ["font", ["size", "0.8", "0.8"], ["thickness", "0.15"]]],
        ])
    out.append(["path", f"/{comp.tstamp}"])

    for item in tree[2:]:
        if not isinstance(item, list) or not item:
            continue
        tag = item[0]
        if tag in ("version", "generator", "generator_version", "layer", "property", "embedded_fonts", "model"):
            continue
        if tag == "fp_text":
            # Skip duplicate ${REFERENCE} on F.Fab to keep things clean
            continue
        if tag == "pad":
            pad_num = item[1]
            pad_type = item[2]
            pad_shape = item[3]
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

            new_pad = list(item)
            new_pad = [x for x in new_pad if not (isinstance(x, list) and x and x[0] in ("uuid", "net"))]
            if net_code:
                new_pad.append(["net", str(net_code), net_name])
            new_pad.append(["uuid", uid(f"pad:{comp.ref}:{pad_num}:{lx:.3f}:{ly:.3f}")])
            out.append(new_pad)

            comp.pads.append(PadInfo(
                ref=comp.ref, num=pad_num, net_code=net_code, net_name=net_name,
                x=wx, y=wy, w=bw, h=bh,
                is_tht=(pad_type == "thru_hole"), shape=pad_shape,
            ))
        else:
            # Copy silk/fab/crtyd line, assign uuid if missing
            cp = list(item)
            if tag in ("fp_line", "fp_rect", "fp_circle", "fp_arc", "fp_poly"):
                if not find_one(cp, "uuid"):
                    cp.append(["uuid", uid(f"gfx:{comp.ref}:{len(out)}")])
            out.append(cp)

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
    def __init__(self, all_pads: list[PadInfo]):
        self.all_pads = all_pads
        self.segs: list[Seg] = []
        self.vias: list[Via] = []
        # Pre-index board bounds (keep inside edge clearance)
        self.min_margin = 0.65

    def to_grid(self, x: float, y: float) -> tuple[int, int]:
        gx = max(0, min(NX - 1, int(round(x / GRID))))
        gy = max(0, min(NY - 1, int(round(y / GRID))))
        return gx, gy

    def to_world(self, gx: int, gy: int) -> tuple[float, float]:
        return gx * GRID, gy * GRID

    def inside_board(self, x: float, y: float, margin: float) -> bool:
        if x < margin or x > BOARD_W - margin or y < margin or y > BOARD_H - margin:
            return False
        # Corner rounding check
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
        self.vias.append(Via(x, y, VIA_DIA, VIA_DRILL, net))

    def build_blocked(self, net: int, width: float, is_pwr: bool = False,
                      reserved_boxes: list[tuple[float, float, float, float, int]] | None = None) -> list[list[bytearray]]:
        """Build 2-layer blocked mask for routing `net` with trace `width`."""
        half_w = width * 0.5
        clr_val = PWR_CLEARANCE if is_pwr else CLEARANCE
        pad_clr = half_w + clr_val
        seg_clr_extra = half_w + clr_val
        via_clr = half_w + VIA_DIA * 0.5 + clr_val
        # blocked[layer_idx][gy][gx] (0=F.Cu, 1=B.Cu)
        blocked = [[bytearray(NX) for _ in range(NY)] for _ in range(2)]

        # Board edge
        edge_m = max(0.55, half_w + 0.35)
        for gy in range(NY):
            y = gy * GRID
            for gx in range(NX):
                x = gx * GRID
                if not self.inside_board(x, y, edge_m):
                    blocked[0][gy][gx] = 1
                    blocked[1][gy][gx] = 1

        # Optional reserved F.Cu boxes (IC bodies + unrouted pin escape lanes)
        if reserved_boxes:
            for bx1, by1, bx2, by2, bnet in reserved_boxes:
                if bnet == net and bnet != 0:
                    continue
                min_x = max(0, int(math.floor(bx1 / GRID)))
                max_x = min(NX - 1, int(math.ceil(bx2 / GRID)))
                min_y = max(0, int(math.floor(by1 / GRID)))
                max_y = min(NY - 1, int(math.ceil(by2 / GRID)))
                for gy in range(min_y, max_y + 1):
                    for gx in range(min_x, max_x + 1):
                        blocked[0][gy][gx] = 1

        # Foreign pads (including un-netted mechanical mounting pads)
        for p in self.all_pads:
            if p.net_code == net and net != 0:
                continue
            layers = (0, 1) if p.is_tht else (0,)
            # Add extra pad clearance for safety around round/oval pads
            min_x = max(0, int(math.floor((p.x - p.w * 0.5 - pad_clr) / GRID)))
            max_x = min(NX - 1, int(math.ceil((p.x + p.w * 0.5 + pad_clr) / GRID)))
            min_y = max(0, int(math.floor((p.y - p.h * 0.5 - pad_clr) / GRID)))
            max_y = min(NY - 1, int(math.ceil((p.y + p.h * 0.5 + pad_clr) / GRID)))
            for gy in range(min_y, max_y + 1):
                y = gy * GRID
                for gx in range(min_x, max_x + 1):
                    x = gx * GRID
                    if dist_pt_to_rect(x, y, p.x, p.y, p.w, p.h) < pad_clr:
                        for li in layers:
                            blocked[li][gy][gx] = 1

        # Foreign segments
        for s in self.segs:
            if s.net == net:
                continue
            li = 0 if s.layer == "F.Cu" else 1
            clr = seg_clr_extra + s.w * 0.5
            # Use max(clr, pwr_clr) if foreign segment is wider (power trace)
            if s.w >= PWR_W - 0.01:
                clr = max(clr, half_w + PWR_CLEARANCE + s.w * 0.5)
            min_x = max(0, int(math.floor((min(s.x1, s.x2) - clr) / GRID)))
            max_x = min(NX - 1, int(math.ceil((max(s.x1, s.x2) + clr) / GRID)))
            min_y = max(0, int(math.floor((min(s.y1, s.y2) - clr) / GRID)))
            max_y = min(NY - 1, int(math.ceil((max(s.y1, s.y2) + clr) / GRID)))
            for gy in range(min_y, max_y + 1):
                y = gy * GRID
                for gx in range(min_x, max_x + 1):
                    x = gx * GRID
                    if dist_pt_to_seg(x, y, s.x1, s.y1, s.x2, s.y2) < clr:
                        blocked[li][gy][gx] = 1

        # Foreign vias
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
                    x = gx * GRID
                    if math.hypot(x - v.x, y - v.y) < via_clr:
                        blocked[0][gy][gx] = 1
                        blocked[1][gy][gx] = 1

        return blocked

    def can_place_via(self, x: float, y: float, net: int) -> bool:
        if not self.inside_board(x, y, VIA_DIA * 0.5 + 0.4):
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
            if not p.is_tht and layer == "B.Cu":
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
        """Compute clean escape point (on F.Cu or B.Cu) from a pad center."""
        # THT pads can start on either layer directly at pad center
        if p.is_tht:
            return p.x, p.y, 0

        # TSSOP-16 / SOT-23 / SOT-23-5: escape horizontally outward
        w = PWR_W if net_name in POWER_NETS else SIG_W
        if p.ref in ("U2", "U3"):
            pnum = int(p.num)
            dir_x = -1.0 if pnum <= 8 else 1.0
            # Stagger inner pins further out so neighbor traces never wall them off
            depth_map = {1: 1.15, 2: 1.15, 3: 1.65, 4: 2.15, 5: 2.15, 6: 1.65, 7: 1.15, 8: 1.15,
                         16: 1.15, 15: 1.15, 14: 1.65, 13: 2.15, 12: 2.15, 11: 1.65, 10: 1.15, 9: 1.15}
            ex = p.x + dir_x * depth_map[pnum]
            egx = round(ex / GRID) * GRID
            # Round pins 7 & 10 downward (away from signal pins 6 & 11) and pins 2 & 15 downward
            if pnum in (7, 10):
                egy = math.ceil(p.y / GRID) * GRID
            else:
                egy = round(p.y / GRID) * GRID
            self.add_seg(p.x, p.y, egx, p.y, w, "F.Cu", p.net_code)
            self.add_seg(egx, p.y, egx, egy, w, "F.Cu", p.net_code)
            return egx, egy, 0
        if p.ref == "U1":
            dir_x = -1.0 if int(p.num) <= 3 else 1.0
            ex = p.x + dir_x * 1.0
            egx = round(ex / GRID) * GRID
            egy = round(p.y / GRID) * GRID
            self.add_seg(p.x, p.y, egx, p.y, w, "F.Cu", p.net_code)
            self.add_seg(egx, p.y, egx, egy, w, "F.Cu", p.net_code)
            return egx, egy, 0
        if p.ref == "Q1":
            dir_x = -1.0 if int(p.num) in (1, 2) else 1.0
            ex = p.x + dir_x * 1.0
            egx = round(ex / GRID) * GRID
            egy = round(p.y / GRID) * GRID
            self.add_seg(p.x, p.y, egx, p.y, w, "F.Cu", p.net_code)
            self.add_seg(egx, p.y, egx, egy, w, "F.Cu", p.net_code)
            return egx, egy, 0

        # 2-pin SMD caps/resistors/fuse: snap straight from pad center
        egx = round(p.x / GRID) * GRID
        egy = round(p.y / GRID) * GRID
        self.add_seg(p.x, p.y, egx, egy, w, "F.Cu", p.net_code)
        return egx, egy, 0

    def route_pair(self, sx: float, sy: float, sl: int,
                   tx: float, ty: float, tl: int,
                   net: int, width: float, allow_bcu: bool = True,
                   bcu_mult: float = 3.0, is_pwr: bool = False,
                   reserved_boxes: list[tuple[float, float, float, float, int]] | None = None) -> list[tuple[int, int, int]] | None:
        blocked = self.build_blocked(net, width, is_pwr=is_pwr, reserved_boxes=reserved_boxes)
        sg = (*self.to_grid(sx, sy), sl)
        tg = (*self.to_grid(tx, ty), tl)
        # Ensure endpoints are unblocked on their own layer
        blocked[sg[2]][sg[1]][sg[0]] = 0
        blocked[tg[2]][tg[1]][tg[0]] = 0

        # Also unblock tiny radius around target/source own pads? Only exact endpoint needed
        # Precompute via-allowed cache lazily
        via_ok_cache: dict[tuple[int, int], bool] = {}

        def via_ok(gx: int, gy: int) -> bool:
            key = (gx, gy)
            if key not in via_ok_cache:
                wx, wy = self.to_world(gx, gy)
                via_ok_cache[key] = self.can_place_via(wx, wy, net)
            return via_ok_cache[key]

        dirs = [(1, 0, 1.0), (-1, 0, 1.0), (0, 1, 1.0), (0, -1, 1.0)]
        h = lambda x, y: abs(x - tg[0]) + abs(y - tg[1])

        pq: list[tuple[float, float, int, int, int]] = [(h(sg[0], sg[1]), 0.0, sg[0], sg[1], sg[2])]
        dist: dict[tuple[int, int, int], float] = {sg: 0.0}
        prev: dict[tuple[int, int, int], tuple[int, int, int]] = {}

        found = None
        while pq:
            _, g, cx, cy, cl = heapq.heappop(pq)
            if g > dist.get((cx, cy, cl), 1e18):
                continue
            if (cx, cy, cl) == tg:
                found = tg
                break
            # Allow finishing on either layer if target is a THT pad (handled outside if needed)
            for dx, dy, step_c in dirs:
                nx, ny = cx + dx, cy + dy
                if 0 <= nx < NX and 0 <= ny < NY and not blocked[cl][ny][nx]:
                    mult = 1.0 if cl == 0 else bcu_mult
                    # Slight penalty for bends encourages cleaner traces
                    bend = 0.0
                    pnode = prev.get((cx, cy, cl))
                    if pnode and pnode[2] == cl:
                        if (cx - pnode[0], cy - pnode[1]) != (dx, dy):
                            bend = 0.35
                    ng = g + step_c * mult + bend
                    st = (nx, ny, cl)
                    if ng < dist.get(st, 1e18):
                        dist[st] = ng
                        prev[st] = (cx, cy, cl)
                        heapq.heappush(pq, (ng + h(nx, ny), ng, nx, ny, cl))
            # Layer switch via
            if allow_bcu:
                nl = 1 - cl
                if not blocked[nl][cy][cx] and via_ok(cx, cy):
                    ng = g + 14.0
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
        # Compress collinear runs on same layer
        start_x, start_y, start_l = path[0]
        cur_dx, cur_dy = 0, 0
        for i in range(1, len(path)):
            nx, ny, nl = path[i]
            px, py, pl = path[i - 1]
            if nl != pl:
                # Emit run up to (px, py)
                if (px, py) != (start_x, start_y):
                    self.add_seg(start_x * GRID, start_y * GRID, px * GRID, py * GRID,
                                 width, "F.Cu" if pl == 0 else "B.Cu", net)
                self.add_via(px * GRID, py * GRID, net)
                start_x, start_y, start_l = nx, ny, nl
                cur_dx, cur_dy = 0, 0
                continue
            dx, dy = nx - px, ny - py
            if cur_dx == 0 and cur_dy == 0:
                cur_dx, cur_dy = dx, dy
            elif (dx, dy) != (cur_dx, cur_dy):
                self.add_seg(start_x * GRID, start_y * GRID, px * GRID, py * GRID,
                             width, "F.Cu" if pl == 0 else "B.Cu", net)
                start_x, start_y = px, py
                cur_dx, cur_dy = dx, dy
        ex, ey, el = path[-1]
        if (ex, ey) != (start_x, start_y):
            self.add_seg(start_x * GRID, start_y * GRID, ex * GRID, ey * GRID,
                         width, "F.Cu" if el == 0 else "B.Cu", net)

    def place_gnd_via_near(self, x: float, y: float, net: int,
                           preferred_dirs: list[tuple[float, float]]) -> tuple[float, float]:
        """Place a GND stitching via close to (x, y) without hitting any pad/track/via."""
        for dist in (0.9, 1.15, 1.4, 1.7, 2.0, 2.4, 2.9, 3.5):
            for dx, dy in preferred_dirs:
                norm = math.hypot(dx, dy) or 1.0
                vx = round((x + (dx / norm) * dist) / 0.1) * 0.1
                vy = round((y + (dy / norm) * dist) / 0.1) * 0.1
                if self.can_place_via(vx, vy, net) and self.is_segment_clear(x, y, vx, vy, 0.25, "F.Cu", net):
                    self.add_seg(x, y, vx, vy, 0.25, "F.Cu", net)
                    self.add_via(vx, vy, net)
                    return vx, vy
        # Fallback: 2-segment Manhattan search (horizontal then vertical) for crowded IC pins
        for dx, dy in preferred_dirs:
            norm = math.hypot(dx, dy) or 1.0
            mx = round((x + (dx / norm) * 1.2) / 0.1) * 0.1
            my = round((y + (dy / norm) * 1.2) / 0.1) * 0.1
            if not self.is_segment_clear(x, y, mx, my, 0.25, "F.Cu", net):
                continue
            for vdist in (1.0, 1.5, 2.0, 2.6, 3.2):
                for sdx, sdy in ((0, 1), (0, -1), (1, 0), (-1, 0)):
                    vx = round((mx + sdx * vdist) / 0.1) * 0.1
                    vy = round((my + sdy * vdist) / 0.1) * 0.1
                    if self.can_place_via(vx, vy, net) and self.is_segment_clear(mx, my, vx, vy, 0.25, "F.Cu", net):
                        self.add_seg(x, y, mx, my, 0.25, "F.Cu", net)
                        self.add_seg(mx, my, vx, vy, 0.25, "F.Cu", net)
                        self.add_via(vx, vy, net)
                        return vx, vy
        raise RuntimeError(f"Could not place GND via near ({x:.2f}, {y:.2f})")


def main() -> None:
    if len(sys.argv) < 2:
        print("Usage: gen_pcb.py <netlist.net>", file=sys.stderr)
        sys.exit(2)

    netlist_path = pathlib.Path(sys.argv[1])
    comps, net_list, net_codes, pin_to_net = parse_netlist(netlist_path)

    fp_blocks = [load_footprint_sexp(comps[ref], pin_to_net) for ref in sorted(comps)]
    all_pads = [p for c in comps.values() for p in c.pads]

    router = Router(all_pads)
    gnd_code = net_codes[GND_NET]

    # Build net -> pads map (excluding GND and unconnected single-pin nets)
    net_pads: dict[str, list[PadInfo]] = {}
    for p in all_pads:
        if p.net_code and p.net_name != GND_NET and not p.net_name.startswith("unconnected-"):
            net_pads.setdefault(p.net_name, []).append(p)

    # Clean manual escape for the single crossing net on host side:
    # SPI_CS (U2.4 -> J1.8) drops to B.Cu just outside U2 so SPI_CLK/D0/D1/D2/D3 stay planar on F.Cu
    u2_4_pad = next(p for p in all_pads if p.ref == "U2" and p.num == "4")
    j1_8_pad = next(p for p in all_pads if p.ref == "J1" and p.num == "8")
    cs_code = net_codes["SPI_CS"]
    cs_vx, cs_vy = 15.75, 17.25
    router.add_seg(u2_4_pad.x, u2_4_pad.y, cs_vx, u2_4_pad.y, SIG_W, "F.Cu", cs_code)
    router.add_seg(cs_vx, u2_4_pad.y, cs_vx, cs_vy, SIG_W, "F.Cu", cs_code)
    router.add_via(cs_vx, cs_vy, cs_code)
    # Route on B.Cu from (15.75, 17.25) straight to J1.8 (THT pad)
    j1_8_x, j1_8_y = j1_8_pad.x, j1_8_pad.y
    router.add_seg(cs_vx, cs_vy, 6.5, cs_vy, SIG_W, "B.Cu", cs_code)
    router.add_seg(6.5, cs_vy, 6.5, j1_8_y, SIG_W, "B.Cu", cs_code)
    router.add_seg(6.5, j1_8_y, j1_8_x, j1_8_y, SIG_W, "B.Cu", cs_code)
    pre_routed = {"SPI_CS"}
    print(f"Routed {'SPI_CS':<14} ( 2 pads, {SIG_W:.2f} mm, B.Cu under bus)")

    # Tie adjacent 3V3 pins (U2.7+U2.8 and U3.7+U3.8) directly on F.Cu,
    # and run U2.7 (left) -> U2.10 (right) straight under the U2 TSSOP-16 body (no thermal pad).
    vcc_code = net_codes["3V3"]
    for uref in ("U2", "U3"):
        p7 = next(p for p in all_pads if p.ref == uref and p.num == "7")
        p8 = next(p for p in all_pads if p.ref == uref and p.num == "8")
        router.add_seg(p7.x, p7.y, p8.x, p8.y, PWR_W, "F.Cu", vcc_code)
    u2_7 = next(p for p in all_pads if p.ref == "U2" and p.num == "7")
    u2_10 = next(p for p in all_pads if p.ref == "U2" and p.num == "10")
    router.add_seg(u2_7.x, u2_7.y, u2_10.x, u2_10.y, PWR_W, "F.Cu", vcc_code)
    # Pre-joined 3V3 pins that don't need separate MST edges
    skip_mst_pins = {("U2", "8"), ("U2", "10"), ("U3", "8")}

    # Create clean fanout escape points for every non-GND multi-pin pad
    escapes: dict[tuple[str, str], tuple[float, float, int]] = {}
    for nname, plist in sorted(net_pads.items()):
        if len(plist) < 2 or nname in pre_routed:
            continue
        for p in plist:
            if nname == "3V3" and (p.ref, p.num) in skip_mst_pins:
                continue
            escapes[(p.ref, p.num)] = router.fanout_pad(p, nname)

    # Routing order: short direct local nets first, then signal buses, then power rails
    route_order = [
        "V_FUSED",
        "FET_G",
        "V_SEL",
        "1V8",
        "TGT_CS#",
        "TGT_CLK",
        "TGT_D0",
        "TGT_D1",
        "TGT_D2",
        "TGT_D3",
        "SPI_CLK",
        "SPI_D0",
        "SPI_D1",
        "SPI_D2",
        "SPI_D3",
        "SPI_CS",
        "TGT_VCC_EN#",
        "RW_SENSE",
        "V_TGT",
        "3V3",
    ]
    # Include any remaining multi-pin nets just in case
    for nname, plist in sorted(net_pads.items()):
        if len(plist) >= 2 and nname not in route_order:
            route_order.append(nname)

    # Keepout boxes on F.Cu inside U1/U2/U3 bodies so tracks never cross IC center/GND pins
    body_boxes: list[tuple[float, float, float, float, int]] = []
    for iref in ("U2", "U3"):
        cx, cy = comps[iref].x, comps[iref].y
        body_boxes.append((cx - 2.3, cy - 2.6, cx + 2.3, cy + 2.6, 0))
    u1cx, u1cy = comps["U1"].x, comps["U1"].y
    body_boxes.append((u1cx - 1.6, u1cy - 1.4, u1cx + 1.6, u1cy + 1.4, 0))

    # Build MST per net and route each edge
    routed_nets: set[str] = set(pre_routed)
    for nname in route_order:
        if nname in pre_routed:
            continue
        plist = net_pads.get(nname, [])
        if len(plist) < 2:
            continue
        ncode = net_codes[nname]
        is_pwr = nname in POWER_NETS
        w = PWR_W if is_pwr else SIG_W
        pts = [(*escapes[(p.ref, p.num)], p) for p in plist
               if not (nname == "3V3" and (p.ref, p.num) in skip_mst_pins)]

        # Reserve short escape corridors ahead of every unrouted U2/U3 pin
        reserved = list(body_boxes)
        for other_n, other_pl in net_pads.items():
            if other_n == nname or other_n in routed_nets or len(other_pl) < 2:
                continue
            for op in other_pl:
                if op.ref in ("U2", "U3") and (op.ref, op.num) in escapes:
                    ex, ey, _ = escapes[(op.ref, op.num)]
                    dx = -1.0 if int(op.num) <= 8 else 1.0
                    x1 = min(ex, ex + dx * 0.8)
                    x2 = max(ex, ex + dx * 0.8)
                    reserved.append((x1, ey - 0.30, x2, ey + 0.30, op.net_code))

        connected = [pts[0]]
        remaining = pts[1:]
        while remaining:
            best_pair = None
            best_d = 1e18
            for a in connected:
                for b in remaining:
                    d = math.hypot(a[0] - b[0], a[1] - b[1])
                    if d < best_d:
                        best_d = d
                        best_pair = (a, b)
            assert best_pair is not None
            a, b = best_pair
            # Route with F.Cu strong preference so B.Cu ground plane stays solid
            path = router.route_pair(a[0], a[1], a[2], b[0], b[1], b[2], ncode, w,
                                     allow_bcu=True, bcu_mult=3.2, is_pwr=is_pwr,
                                     reserved_boxes=reserved)
            if path is None:
                # Retry without temporary escape lane reservation and with lower B.Cu penalty
                path = router.route_pair(a[0], a[1], a[2], b[0], b[1], b[2], ncode, w,
                                         allow_bcu=True, bcu_mult=1.2, is_pwr=is_pwr,
                                         reserved_boxes=body_boxes)
            if path is None:
                # Final retry: keep body keepout on F.Cu, allow B.Cu freely
                path = router.route_pair(a[0], a[1], a[2], b[0], b[1], b[2], ncode, w,
                                         allow_bcu=True, bcu_mult=0.8, is_pwr=is_pwr,
                                         reserved_boxes=body_boxes)
            if path is None:
                raise RuntimeError(
                    f"Failed to route net {nname} from {a[3].ref}.{a[3].num} "
                    f"({a[0]:.2f},{a[1]:.2f}) to {b[3].ref}.{b[3].num} ({b[0]:.2f},{b[1]:.2f})"
                )
            router.commit_path(path, w, ncode)
            connected.append(b)
            remaining.remove(b)
        routed_nets.add(nname)
        print(f"Routed {nname:<14} ({len(plist):>2} pads, {w:.2f} mm)")

    # Stitch all SMD GND pads directly to the B.Cu ground pour
    def pad_by(ref: str, num: str) -> PadInfo:
        for p in all_pads:
            if p.ref == ref and p.num == num:
                return p
        raise KeyError(f"{ref}.{num}")

    # Group adjacent GND pads cleanly
    for ref, num, dirs in [
        ("C1", "2", [(0, 1), (-1, 0), (1, 0), (0, -1)]),
        ("C2", "2", [(0, 1), (1, 0), (-1, 0), (0, -1)]),
        ("C3", "2", [(0, 1), (-1, 0), (1, 0), (0, -1)]),
        ("C4", "2", [(1, 0), (0, -1), (0, 1), (-1, 0)]),
        ("R5", "2", [(1, 0), (0, -1), (0, 1), (-1, 0)]),
    ]:
        p = pad_by(ref, num)
        router.place_gnd_via_near(p.x, p.y, gnd_code, dirs)

    # Under-body GND spines & vias for U1, U2, U3 (all TSSOP-16 / SOT-23-5 have no thermal pad)
    u1_2 = pad_by("U1", "2")
    # Route U1.2 GND cleanly via B.Cu right beside U1.2, or straight to a clear GND via under U1
    u1_vx, u1_vy = 15.0, 8.0
    if router.can_place_via(u1_vx, u1_vy, gnd_code) and router.is_segment_clear(u1_2.x, u1_2.y, u1_vx, u1_vy, 0.25, "F.Cu", gnd_code):
        router.add_seg(u1_2.x, u1_2.y, u1_vx, u1_vy, 0.25, "F.Cu", gnd_code)
        router.add_via(u1_vx, u1_vy, gnd_code)
    else:
        c2_2 = pad_by("C2", "2")
        router.add_seg(u1_2.x, u1_2.y, 17.5, u1_2.y, 0.25, "F.Cu", gnd_code)
        router.add_seg(17.5, u1_2.y, c2_2.x, c2_2.y, 0.25, "F.Cu", gnd_code)

    def gnd_via_under(px: float, py: float, vx: float, vy: float) -> None:
        router.add_seg(px, py, vx, py, 0.25, "F.Cu", gnd_code)
        if abs(vy - py) > 1e-4:
            router.add_seg(vx, py, vx, vy, 0.25, "F.Cu", gnd_code)
        if not router.can_place_via(vx, vy, gnd_code):
            raise RuntimeError(f"Could not place under-body GND via at ({vx:.2f}, {vy:.2f})")
        router.add_via(vx, vy, gnd_code)

    # U2.2 <-> U2.15 directly across top of U2 body + shared center GND via
    u2_2, u2_15 = pad_by("U2", "2"), pad_by("U2", "15")
    gnd_via_under(u2_2.x, u2_2.y, 22.0, u2_2.y)
    router.add_seg(u2_15.x, u2_15.y, 22.0, u2_15.y, 0.25, "F.Cu", gnd_code)

    # U2.9 inward under bottom edge of U2 body -> center GND via (shifted +0.35 y clear of 3V3 at 19.125)
    u2_9 = pad_by("U2", "9")
    gnd_via_under(u2_9.x, u2_9.y, 22.0, u2_9.y + 0.35)

    # U3.2 <-> U3.15 directly across top of U3 body + shared center GND via
    u3_2, u3_15 = pad_by("U3", "2"), pad_by("U3", "15")
    gnd_via_under(u3_2.x, u3_2.y, 22.0, u3_2.y)
    router.add_seg(u3_15.x, u3_15.y, 22.0, u3_15.y, 0.25, "F.Cu", gnd_code)

    # U3.5 & U3.6 inward -> center GND via; U3.9 & U3.10 inward -> center GND via
    p5, p6 = pad_by("U3", "5"), pad_by("U3", "6")
    router.add_seg(p5.x, p5.y, p6.x, p6.y, 0.25, "F.Cu", gnd_code)
    mid56 = (p5.y + p6.y) * 0.5
    router.add_seg(p5.x, mid56, 22.0, mid56, 0.25, "F.Cu", gnd_code)
    if not router.can_place_via(22.0, mid56, gnd_code):
        raise RuntimeError(f"Could not place U3.5/6 GND via at (22.0, {mid56:.2f})")
    router.add_via(22.0, mid56, gnd_code)

    p9, p10 = pad_by("U3", "9"), pad_by("U3", "10")
    router.add_seg(p9.x, p9.y, p10.x, p10.y, 0.25, "F.Cu", gnd_code)
    mid910 = (p9.y + p10.y) * 0.5
    router.add_seg(p9.x, mid910, 22.0, mid910, 0.25, "F.Cu", gnd_code)
    if not router.can_place_via(22.0, mid910, gnd_code):
        raise RuntimeError(f"Could not place U3.9/10 GND via at (22.0, {mid910:.2f})")
    router.add_via(22.0, mid910, gnd_code)

    # Note: Perimeter stitching vias are omitted because this 2-layer board only pours
    # GND on B.Cu (single-layer vias would trigger KiCad via_dangling warnings). Every
    # SMD GND pad connects via a dedicated stitching via directly to the B.Cu GND plane.

    # Rounded rectangle Edge.Cuts outline
    r = CORNER_R
    w, h = BOARD_W, BOARD_H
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

    # Silkscreen labels
    silk_texts = [
        ("ESP32-S3 Chip Hat v1.0", 28.0, 2.2, 1.1, 0.18, "F.SilkS", 0),
        ("1V8  <--  3V3", 28.5, 11.4, 0.8, 0.15, "F.SilkS", 0),
        ("RO      RW", 37.0, 36.2, 0.8, 0.15, "F.SilkS", 0),
        ("ESP32-S3", 4.0, 34.8, 0.8, 0.15, "F.SilkS", 0),
        ("TARGET J2", 49.0, 32.8, 0.8, 0.15, "F.SilkS", 0),
        ("ESP32-S3 Chip Hat v1.0 | 2L 1.6mm", 28.0, 19.0, 1.1, 0.16, "B.SilkS", 0),
    ]
    silk_lines = []
    for i, (txt, tx, ty, sz, th, lyr, rot) in enumerate(silk_texts):
        justify = " (justify mirror)" if lyr == "B.SilkS" else ""
        silk_lines.append(
            f'\t(gr_text "{txt}" (at {tx:.2f} {ty:.2f} {rot}) (layer "{lyr}") '
            f'(uuid "{uid(f"silk:{i}")}")\n'
            f'\t\t(effects (font (size {sz} {sz}) (thickness {th})){justify}))'
        )

    # Nets table
    net_lines = ['\t(net 0 "")']
    for code, name in sorted(net_list):
        net_lines.append(f'\t(net {code} "{name}")')

    # Segments and vias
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

    # Solid B.Cu GND pour zone (0.4 mm inset from board edge)
    m = EDGE_MARGIN
    zone_pts = f"(xy {m:.2f} {m:.2f}) (xy {w - m:.2f} {m:.2f}) (xy {w - m:.2f} {h - m:.2f}) (xy {m:.2f} {h - m:.2f})"
    zone_block = (
        f'\t(zone (net {gnd_code}) (net_name "{GND_NET}") (layer "B.Cu") (uuid "{uid("zone:gnd")}")\n'
        f'\t\t(hatch edge 0.5)\n'
        f'\t\t(connect_pads (clearance 0.25))\n'
        f'\t\t(min_thickness 0.2)\n'
        f'\t\t(filled_areas_thickness no)\n'
        f'\t\t(fill (thermal_gap 0.3) (thermal_bridge_width 0.3) (island_removal_mode 1) (island_area_min 2.0))\n'
        f'\t\t(polygon (pts {zone_pts}))\n'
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
