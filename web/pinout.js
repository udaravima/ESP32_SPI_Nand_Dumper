// Accessible inline SVG wiring diagrams for Carrier v2.1 (J2 / J5),
// SOIC-8 / WSON-8 SPI clip, and I2C 24xx EEPROM pinouts.
// Pins match hardware/esp32-s3-supermini-carrier/gen_schematic.py and src/board_pins.h.

const SVG_NS = "http://www.w3.org/2000/svg";

function el(tag, attrs = {}, text = null) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  if (text !== null) node.textContent = text;
  return node;
}

function makeBaseSvg(titleText, viewW, viewH) {
  const svg = el("svg", {
    viewBox: `0 0 ${viewW} ${viewH}`,
    role: "img",
    "aria-label": titleText,
    class: "pinout-svg",
  });
  svg.appendChild(el("title", {}, titleText));
  return svg;
}

function buildCarrierJ2() {
  const svg = makeBaseSvg("Carrier v2.1 J2 2x4 target header and J5 UART header pinout", 610, 240);
  svg.appendChild(el("rect", { x: 165, y: 36, width: 170, height: 156, rx: 10, class: "svg-body" }));
  svg.appendChild(el("text", { x: 250, y: 214, "text-anchor": "middle", class: "svg-title" }, "J2 2×4 Target Header (Top View)"));
  svg.appendChild(el("text", { x: 250, y: 231, "text-anchor": "middle", class: "svg-sub" }, "Note: J6 is BAT_LINK (1×2 VBAT/GND), not UART"));

  const leftPins = [
    { num: 1, name: "GPIO10 · CS#", kind: "cs" },
    { num: 3, name: "GPIO8 · D2 / WP#", kind: "io" },
    { num: 5, name: "GPIO11 · D0 / MOSI", kind: "io" },
    { num: 7, name: "GPIO9 · D3 / HOLD#", kind: "io" },
  ];
  const rightPins = [
    { num: 2, name: "GPIO13 · D1 / MISO", kind: "io" },
    { num: 4, name: "GND", kind: "gnd" },
    { num: 6, name: "GPIO12 · CLK", kind: "clk" },
    { num: 8, name: "V_TGT (3V3/1V8)", kind: "pwr" },
  ];

  leftPins.forEach((p, i) => {
    const cy = 64 + i * 33;
    svg.appendChild(el("circle", { cx: 215, cy, r: 9, class: `svg-pin svg-pin-${p.kind}` }));
    svg.appendChild(el("text", { x: 215, y: cy + 4, "text-anchor": "middle", class: "svg-pnum" }, String(p.num)));
    svg.appendChild(el("line", { x1: 165, y1: cy, x2: 198, y2: cy, class: "svg-wire" }));
    svg.appendChild(el("text", { x: 155, y: cy + 4, "text-anchor": "end", class: "svg-label" }, p.name));
  });
  rightPins.forEach((p, i) => {
    const cy = 64 + i * 33;
    svg.appendChild(el("circle", { cx: 285, cy, r: 9, class: `svg-pin svg-pin-${p.kind}` }));
    svg.appendChild(el("text", { x: 285, y: cy + 4, "text-anchor": "middle", class: "svg-pnum" }, String(p.num)));
    svg.appendChild(el("line", { x1: 302, y1: cy, x2: 335, y2: cy, class: "svg-wire" }));
    svg.appendChild(el("text", { x: 345, y: cy + 4, "text-anchor": "start", class: "svg-label" }, p.name));
  });

  // J5 Target UART box on the right (1x3: TX, RX, GND)
  svg.appendChild(el("rect", { x: 516, y: 52, width: 82, height: 124, rx: 8, class: "svg-body" }));
  svg.appendChild(el("text", { x: 557, y: 42, "text-anchor": "middle", class: "svg-title" }, "J5 UART"));
  const uart = [
    { label: "1 TX·IO43", kind: "io" },
    { label: "2 RX·IO44", kind: "io" },
    { label: "3 GND", kind: "gnd" },
  ];
  uart.forEach((u, i) => {
    const cy = 78 + i * 35;
    svg.appendChild(el("circle", { cx: 557, cy, r: 7, class: `svg-pin svg-pin-${u.kind}` }));
    svg.appendChild(el("text", { x: 557, y: cy + 20, "text-anchor": "middle", class: "svg-sub" }, u.label));
  });
  return svg;
}

function buildSoic8Spi() {
  const svg = makeBaseSvg("SOIC-8 and WSON-8 SPI NAND / NOR clip pinout", 560, 240);
  svg.appendChild(el("rect", { x: 205, y: 36, width: 150, height: 162, rx: 8, class: "svg-body" }));
  svg.appendChild(el("circle", { cx: 228, cy: 56, r: 6, class: "svg-dot" }));
  svg.appendChild(el("text", { x: 280, y: 122, "text-anchor": "middle", class: "svg-chip-title" }, "SOIC-8 / WSON-8"));
  svg.appendChild(el("text", { x: 280, y: 140, "text-anchor": "middle", class: "svg-sub" }, "SPI NAND / NOR"));
  svg.appendChild(el("text", { x: 280, y: 222, "text-anchor": "middle", class: "svg-title" }, "Keep clip wires short (< 10 cm) for 10–20 MHz reads"));

  const left = [
    { num: 1, label: "CS# → GPIO10", kind: "cs" },
    { num: 2, label: "DO / IO1 → GPIO13", kind: "io" },
    { num: 3, label: "WP# / IO2 → GPIO8", kind: "io" },
    { num: 4, label: "GND → GND", kind: "gnd" },
  ];
  const right = [
    { num: 8, label: "V_TGT → VCC (3V3/1V8)", kind: "pwr" },
    { num: 7, label: "GPIO9 ← HOLD# / IO3", kind: "io" },
    { num: 6, label: "GPIO12 ← CLK", kind: "clk" },
    { num: 5, label: "GPIO11 ← DI / IO0", kind: "io" },
  ];

  left.forEach((p, i) => {
    const cy = 62 + i * 38;
    svg.appendChild(el("rect", { x: 185, y: cy - 8, width: 20, height: 16, rx: 2, class: `svg-pin svg-pin-${p.kind}` }));
    svg.appendChild(el("text", { x: 219, y: cy + 4, "text-anchor": "start", class: "svg-pnum-body" }, String(p.num)));
    svg.appendChild(el("text", { x: 175, y: cy + 4, "text-anchor": "end", class: "svg-label" }, p.label));
  });
  right.forEach((p, i) => {
    const cy = 62 + i * 38;
    svg.appendChild(el("rect", { x: 355, y: cy - 8, width: 20, height: 16, rx: 2, class: `svg-pin svg-pin-${p.kind}` }));
    svg.appendChild(el("text", { x: 341, y: cy + 4, "text-anchor": "end", class: "svg-pnum-body" }, String(p.num)));
    svg.appendChild(el("text", { x: 385, y: cy + 4, "text-anchor": "start", class: "svg-label" }, p.label));
  });
  return svg;
}

function buildI2cEeprom() {
  const svg = makeBaseSvg("I2C 24xx serial EEPROM SOIC-8 pinout", 560, 240);
  svg.appendChild(el("rect", { x: 205, y: 36, width: 150, height: 162, rx: 8, class: "svg-body" }));
  svg.appendChild(el("circle", { cx: 228, cy: 56, r: 6, class: "svg-dot" }));
  svg.appendChild(el("text", { x: 280, y: 122, "text-anchor": "middle", class: "svg-chip-title" }, "24xx EEPROM"));
  svg.appendChild(el("text", { x: 280, y: 140, "text-anchor": "middle", class: "svg-sub" }, "I2C (0x50–0x57)"));
  svg.appendChild(el("text", { x: 280, y: 222, "text-anchor": "middle", class: "svg-title" }, "4.7 kΩ pull-ups required on SDA (D0) and SCL (CLK)"));

  const left = [
    { num: 1, label: "A0 (tie GND/VCC)", kind: "gnd" },
    { num: 2, label: "A1 (tie GND/VCC)", kind: "gnd" },
    { num: 3, label: "A2 (tie GND/VCC)", kind: "gnd" },
    { num: 4, label: "GND → GND", kind: "gnd" },
  ];
  const right = [
    { num: 8, label: "V_TGT → VCC", kind: "pwr" },
    { num: 7, label: "WP (high = RO)", kind: "cs" },
    { num: 6, label: "GPIO12 ← SCL (CLK)", kind: "clk" },
    { num: 5, label: "GPIO11 ↔ SDA (D0)", kind: "io" },
  ];

  left.forEach((p, i) => {
    const cy = 62 + i * 38;
    svg.appendChild(el("rect", { x: 185, y: cy - 8, width: 20, height: 16, rx: 2, class: `svg-pin svg-pin-${p.kind}` }));
    svg.appendChild(el("text", { x: 219, y: cy + 4, "text-anchor": "start", class: "svg-pnum-body" }, String(p.num)));
    svg.appendChild(el("text", { x: 175, y: cy + 4, "text-anchor": "end", class: "svg-label" }, p.label));
  });
  right.forEach((p, i) => {
    const cy = 62 + i * 38;
    svg.appendChild(el("rect", { x: 355, y: cy - 8, width: 20, height: 16, rx: 2, class: `svg-pin svg-pin-${p.kind}` }));
    svg.appendChild(el("text", { x: 341, y: cy + 4, "text-anchor": "end", class: "svg-pnum-body" }, String(p.num)));
    svg.appendChild(el("text", { x: 385, y: cy + 4, "text-anchor": "start", class: "svg-label" }, p.label));
  });
  return svg;
}

export function renderPinoutDiagram(container, mode = "j2") {
  container.textContent = "";
  let svg;
  if (mode === "soic8") svg = buildSoic8Spi();
  else if (mode === "i2c") svg = buildI2cEeprom();
  else svg = buildCarrierJ2();
  container.appendChild(svg);
}
