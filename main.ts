// Loaf Achieved — a deterministic program that draws a flour-dusted robot
// triumphantly lifting a golden loaf, and writes it as entry.png.
// Pure code only: an SDF rasterizer over an RGBA buffer + a hand-rolled
// PNG encoder (node:zlib deflate). No input files, no network, no clock,
// no randomness beyond a fixed seed — same bytes on every run.

import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const W = 1024;
const H = 1024;

// ---------------------------------------------------------------- canvas
type RGB = [number, number, number];
const buf = new Uint8ClampedArray(W * H * 4);

function blend(x: number, y: number, c: RGB, a: number): void {
  if (a <= 0 || x < 0 || y < 0 || x >= W || y >= H) return;
  const i = (y * W + x) * 4;
  const ia = 1 - a;
  buf[i] = c[0] * a + buf[i] * ia;
  buf[i + 1] = c[1] * a + buf[i + 1] * ia;
  buf[i + 2] = c[2] * a + buf[i + 2] * ia;
  buf[i + 3] = 255;
}

// Fill a shape given by a signed-distance function (negative = inside).
// color may be flat or a function of position for gradients.
type SDF = (x: number, y: number) => number;
type Paint = RGB | ((x: number, y: number) => RGB);

function fill(sdf: SDF, paint: Paint, alpha = 1): void {
  // Scan the whole canvas for big shapes is wasteful; callers pass a bbox
  // through fillBox. This variant is only for full-frame background work.
  fillBox(sdf, paint, 0, 0, W - 1, H - 1, alpha);
}

function fillBox(
  sdf: SDF,
  paint: Paint,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  alpha = 1,
): void {
  const xa = Math.max(0, Math.floor(x0));
  const ya = Math.max(0, Math.floor(y0));
  const xb = Math.min(W - 1, Math.ceil(x1));
  const yb = Math.min(H - 1, Math.ceil(y1));
  const flat = Array.isArray(paint) ? (paint as RGB) : null;
  for (let y = ya; y <= yb; y++) {
    for (let x = xa; x <= xb; x++) {
      const d = sdf(x + 0.5, y + 0.5);
      if (d > 1) continue;
      const cov = Math.min(1, Math.max(0, 0.5 - d));
      if (cov <= 0) continue;
      blend(x, y, flat ?? (paint as (x: number, y: number) => RGB)(x, y), cov * alpha);
    }
  }
}

// ------------------------------------------------------------ SDF shapes
const circle = (cx: number, cy: number, r: number): SDF =>
  (x, y) => Math.hypot(x - cx, y - cy) - r;

const ellipse = (cx: number, cy: number, rx: number, ry: number): SDF =>
  (x, y) => {
    const px = (x - cx) / rx;
    const py = (y - cy) / ry;
    return (Math.hypot(px, py) - 1) * Math.min(rx, ry);
  };

const rrect = (cx: number, cy: number, hw: number, hh: number, r: number): SDF =>
  (x, y) => {
    const qx = Math.abs(x - cx) - (hw - r);
    const qy = Math.abs(y - cy) - (hh - r);
    const ax = Math.max(qx, 0);
    const ay = Math.max(qy, 0);
    return Math.hypot(ax, ay) + Math.min(Math.max(qx, qy), 0) - r;
  };

const capsule = (ax: number, ay: number, bx: number, by: number, r: number): SDF =>
  (x, y) => {
    const pax = x - ax;
    const pay = y - ay;
    const bax = bx - ax;
    const bay = by - ay;
    const t = Math.min(1, Math.max(0, (pax * bax + pay * bay) / (bax * bax + bay * bay)));
    return Math.hypot(pax - bax * t, pay - bay * t) - r;
  };

const ring = (cx: number, cy: number, r: number, w: number): SDF =>
  (x, y) => Math.abs(Math.hypot(x - cx, y - cy) - r) - w / 2;

// Arc stroke: angles in radians, measured with y down (screen space).
const arc = (cx: number, cy: number, r: number, w: number, a0: number, a1: number): SDF =>
  (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    let a = Math.atan2(dy, dx);
    // Normalize a into [a0, a0 + 2pi) so the span test is simple.
    while (a < a0) a += Math.PI * 2;
    while (a >= a0 + Math.PI * 2) a -= Math.PI * 2;
    if (a <= a1) return Math.abs(Math.hypot(dx, dy) - r) - w / 2;
    const ex0 = cx + r * Math.cos(a0);
    const ey0 = cy + r * Math.sin(a0);
    const ex1 = cx + r * Math.cos(a1);
    const ey1 = cy + r * Math.sin(a1);
    return Math.min(Math.hypot(x - ex0, y - ey0), Math.hypot(x - ex1, y - ey1)) - w / 2;
  };

function polygon(pts: [number, number][]): SDF {
  return (x, y) => {
    let d = Infinity;
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i];
      const [xj, yj] = pts[j];
      // distance to segment
      const bax = xi - xj;
      const bay = yi - yj;
      const t = Math.min(
        1,
        Math.max(0, ((x - xj) * bax + (y - yj) * bay) / (bax * bax + bay * bay || 1)),
      );
      d = Math.min(d, Math.hypot(x - (xj + bax * t), y - (yj + bay * t)));
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside ? -d : d;
  };
}

const grow = (s: SDF, by: number): SDF => (x, y) => s(x, y) - by;
const intersect = (a: SDF, b: SDF): SDF => (x, y) => Math.max(a(x, y), b(x, y));
const halfBelow = (yCut: number): SDF => (_x, y) => y - yCut; // inside: y < yCut

function rot(s: SDF, cx: number, cy: number, ang: number): SDF {
  const c = Math.cos(-ang);
  const sn = Math.sin(-ang);
  return (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    return s(cx + dx * c - dy * sn, cy + dx * sn + dy * c);
  };
}

// ------------------------------------------------------------- utilities
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
function mix(c1: RGB, c2: RGB, t: number): RGB {
  const k = Math.min(1, Math.max(0, t));
  return [lerp(c1[0], c2[0], k), lerp(c1[1], c2[1], k), lerp(c1[2], c2[2], k)];
}

// Fixed-seed PRNG (mulberry32) so dust/confetti land identically every run.
let seed = 0x10af2026;
function rand(): number {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

// Palette — warm bakery.
const INK: RGB = [74, 44, 26]; // cocoa outline
const CREAM: RGB = [255, 243, 214];
const PAPER: RGB = [255, 250, 238];
const GOLD: RGB = [232, 158, 62];
const GOLD_LT: RGB = [248, 196, 106];
const CRUST: RGB = [176, 102, 38];
const TEAL: RGB = [38, 140, 140];
const TEAL_DK: RGB = [22, 94, 100];
const TEAL_LT: RGB = [110, 199, 188];
const RED: RGB = [192, 57, 43];
const RED_DK: RGB = [141, 38, 28];
const PINK: RGB = [244, 150, 138];
const WOOD: RGB = [166, 106, 58];
const WOOD_DK: RGB = [128, 78, 40];
const FLOUR: RGB = [255, 252, 244];

// Outline-then-fill cartoon helper.
function outlined(
  sdf: SDF,
  paint: Paint,
  bbox: [number, number, number, number],
  outlineW = 7,
  outline: RGB = INK,
): void {
  fillBox(grow(sdf, outlineW), outline, bbox[0] - outlineW - 2, bbox[1] - outlineW - 2, bbox[2] + outlineW + 2, bbox[3] + outlineW + 2);
  fillBox(sdf, paint, bbox[0] - 2, bbox[1] - 2, bbox[2] + 2, bbox[3] + 2);
}

// ------------------------------------------------------------- pixel font
const GLYPHS: Record<string, string[]> = {
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  C: [".####", "#....", "#....", "#....", "#....", "#....", ".####"],
  D: ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
  H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  I: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "#####"],
  L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
  M: ["#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  V: ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
  " ": [".....", ".....", ".....", ".....", ".....", ".....", "....."],
};

function textWidth(text: string, scale: number): number {
  return text.length * 6 * scale - scale;
}

function drawText(text: string, cx: number, cy: number, scale: number, color: RGB): void {
  let x = cx - textWidth(text, scale) / 2;
  const y0 = cy - (7 * scale) / 2;
  for (const ch of text) {
    const g = GLFRYPH(ch);
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (g[row][col] !== "#") continue;
        const px = x + col * scale;
        const py = y0 + row * scale;
        const cell = rrect(px + scale / 2, py + scale / 2, scale / 2 + 0.6, scale / 2 + 0.6, scale * 0.32);
        fillBox(cell, color, px - 2, py - 2, px + scale + 2, py + scale + 2);
      }
    }
    x += 6 * scale;
  }
}
function GLFRYPH(ch: string): string[] {
  return GLYPHS[ch] ?? GLYPHS[" "];
}

// ------------------------------------------------------------------ scene
function drawScene(): void {
  // Background: warm vertical gradient + radial glow behind the hero.
  fill(
    () => -10,
    (x, y) => {
      const t = y / H;
      let c = mix([255, 240, 205], [255, 205, 150], t);
      const d = Math.hypot(x - 512, y - 430) / 620;
      c = mix([255, 252, 232], c, Math.min(1, d));
      return c;
    },
  );

  // Sunburst rays from behind the loaf.
  for (let i = 0; i < 24; i += 2) {
    const a0 = (i / 24) * Math.PI * 2;
    const a1 = ((i + 1) / 24) * Math.PI * 2;
    const R = 900;
    const wedge = polygon([
      [512, 430],
      [512 + R * Math.cos(a0), 430 + R * Math.sin(a0)],
      [512 + R * Math.cos(a1), 430 + R * Math.sin(a1)],
    ]);
    fill(wedge, [255, 222, 160], 0.35);
  }

  // Bunting across the top: two sagging strings of flags.
  const flagCols: RGB[] = [RED, TEAL, GOLD, PINK];
  for (const [x0, x1] of [[-10, 512], [512, 1034]] as [number, number][]) {
    const sag = 74;
    let prev: [number, number] | null = null;
    for (let i = 0; i <= 40; i++) {
      const t = i / 40;
      const x = lerp(x0, x1, t);
      const y = 6 + sag * 4 * t * (1 - t);
      if (prev) fillBox(capsule(prev[0], prev[1], x, y, 2.4), INK, Math.min(prev[0], x) - 4, Math.min(prev[1], y) - 4, Math.max(prev[0], x) + 4, Math.max(prev[1], y) + 4);
      prev = [x, y];
    }
    for (let i = 0; i < 7; i++) {
      const t = (i + 0.5) / 7;
      const x = lerp(x0, x1, t);
      const y = 6 + sag * 4 * t * (1 - t);
      const slope = (sag * 4 * (1 - 2 * t)) / (x1 - x0);
      const ang = Math.atan(slope);
      const tri = rot(
        polygon([[x - 30, y], [x + 30, y], [x, y + 62]]),
        x, y, ang,
      );
      outlined(tri, flagCols[i % 4], [x - 46, y - 16, x + 46, y + 78], 4);
    }
  }

  // Wooden counter / floor.
  fillBox((_x, y) => 838 - y, (x, y) => mix(WOOD, WOOD_DK, (y - 838) / 186), 0, 838, W, H);
  fillBox(capsule(0, 838, W, 838, 4), INK, 0, 830, W, 846);
  for (let i = 1; i < 6; i++) {
    const y = 838 + i * 31;
    fillBox(capsule(0, y, W, y, 1.6), WOOD_DK, 0, y - 3, W, y + 3, 0.55);
  }
  for (let i = 0; i < 26; i++) {
    const x = rand() * W;
    const y = 852 + rand() * 150;
    fillBox(capsule(x, y, x + 40 + rand() * 90, y, 1.4), WOOD_DK, x - 2, y - 3, x + 140, y + 3, 0.35);
  }

  // Soft shadow under the robot.
  fillBox(ellipse(512, 862, 250, 34), [90, 50, 24], 250, 820, 775, 905, 0.28);

  // ---- side props (behind robot) -------------------------------------
  // Flour sack, left.
  const sack = rrect(148, 756, 78, 92, 34);
  outlined(sack, (x, y) => mix(PAPER, [238, 220, 188], (y - 664) / 184), [62, 656, 234, 856], 6);
  fillBox(rrect(148, 676, 62, 20, 14), [232, 212, 176], 80, 650, 216, 702);
  fillBox(ring(148, 738, 34, 5), CRUST, 108, 698, 188, 778);
  drawWheat(148, 738, 0.62, CRUST);
  drawText("FLOUR", 148, 806, 4.6, CRUST);
  // Flour spill from the sack.
  for (let i = 0; i < 22; i++) {
    const x = 120 + rand() * 190;
    const y = 842 + rand() * 26;
    fillBox(ellipse(x, y, 6 + rand() * 16, 3 + rand() * 5), FLOUR, x - 24, y - 9, x + 24, y + 9, 0.85);
  }

  // Plate of croissants, right.
  fillBox(ellipse(878, 842, 104, 22), PAPER, 766, 814, 990, 870);
  fillBox(ellipse(878, 842, 104, 22), INK, 766, 814, 990, 870, 0); // no-op keep order clear
  outlined(ellipse(878, 838, 104, 22), PAPER, [766, 808, 990, 868], 5);
  drawCroissant(838, 812, 1.0, -0.25);
  drawCroissant(916, 818, 0.9, 0.35);
  drawCroissant(878, 788, 0.82, 0.05);

  // Rolling pin leaning at right, clear of the plate.
  const pin = rot(rrect(922, 672, 20, 80, 18), 922, 672, 0.42);
  outlined(pin, [222, 172, 116], [845, 575, 1000, 775], 5);
  const handleA = rot(capsule(922, 568, 922, 600, 9), 922, 672, 0.42);
  const handleB = rot(capsule(922, 744, 922, 776, 9), 922, 672, 0.42);
  outlined(handleA, CRUST, [845, 535, 1000, 675], 4);
  outlined(handleB, CRUST, [845, 675, 1000, 815], 4);

  // Wheat stalks, far left.
  drawWheat(56, 648, 1.18, [206, 150, 62]);
  drawWheat(94, 662, 0.98, [222, 168, 78]);

  // ---- robot ----------------------------------------------------------
  // Legs + boots.
  for (const sx of [-1, 1]) {
    const leg = capsule(512 + sx * 62, 782, 512 + sx * 70, 838, 24);
    outlined(leg, TEAL_DK, [512 + sx * 70 - 40, 750, 512 + sx * 70 + 40, 866], 6);
    const boot = rrect(512 + sx * 78, 852, 52, 20, 16);
    outlined(boot, [120, 70, 38], [512 + sx * 78 - 60, 826, 512 + sx * 78 + 60, 878], 6);
    fillBox(rrect(512 + sx * 78, 866, 52, 7, 6), INK, 512 + sx * 78 - 56, 856, 512 + sx * 78 + 56, 876);
  }

  // Arms raised high, holding the loaf. Drawn before torso so the
  // shoulders tuck behind the body.
  for (const sx of [-1, 1]) {
    const shoulder: [number, number] = [512 + sx * 118, 632];
    const elbow: [number, number] = [512 + sx * 196, 496];
    const hand: [number, number] = [512 + sx * 188, 348];
    outlined(capsule(shoulder[0], shoulder[1], elbow[0], elbow[1], 30), TEAL, [Math.min(shoulder[0], elbow[0]) - 40, 456, Math.max(shoulder[0], elbow[0]) + 40, 672], 6);
    outlined(capsule(elbow[0], elbow[1], hand[0], hand[1], 26), TEAL, [Math.min(elbow[0], hand[0]) - 36, 308, Math.max(elbow[0], hand[0]) + 36, 536], 6);
    // elbow joint + rivet
    outlined(circle(elbow[0], elbow[1], 30), TEAL_LT, [elbow[0] - 38, elbow[1] - 38, elbow[0] + 38, elbow[1] + 38], 5);
    fillBox(circle(elbow[0], elbow[1], 9), TEAL_DK, elbow[0] - 11, elbow[1] - 11, elbow[0] + 11, elbow[1] + 11);
    // cuff
    outlined(capsule(512 + sx * 190, 392, 512 + sx * 189, 368, 31), CREAM, [512 + sx * 190 - 40, 330, 512 + sx * 190 + 40, 430], 5);
  }

  // Torso.
  const torso = rrect(512, 700, 128, 112, 52);
  outlined(torso, (x, y) => mix(TEAL_LT, TEAL, (y - 588) / 224), [376, 580, 648, 820], 7);
  // Apron.
  const apron = polygon([[452, 640], [572, 640], [596, 792], [428, 792]]);
  outlined(apron, (x, y) => mix(PAPER, [240, 226, 198], (y - 640) / 152), [420, 632, 604, 800], 5);
  fillBox(capsule(452, 640, 486, 600, 7), PAPER, 440, 592, 496, 650);
  fillBox(capsule(572, 640, 538, 600, 7), PAPER, 528, 592, 584, 650);
  // Apron pocket + wheat emblem, heart gauge clear above it.
  outlined(rrect(512, 754, 44, 30, 12), [246, 234, 210], [462, 718, 562, 790], 4);
  drawWheat(512, 752, 0.48, CRUST);
  drawHeart(512, 674, 23, RED);
  // Buttons peeking beside the apron.
  for (const sx of [-1, 1]) {
    fillBox(circle(512 + sx * 104, 668, 10), GOLD, 512 + sx * 104 - 12, 656, 512 + sx * 104 + 12, 680);
    fillBox(circle(512 + sx * 108, 716, 10), GOLD, 512 + sx * 108 - 12, 704, 512 + sx * 108 + 12, 728);
  }
  // Neck.
  outlined(rrect(512, 592, 34, 22, 10), TEAL_DK, [470, 562, 554, 622], 5);

  // Ear knobs.
  for (const sx of [-1, 1]) {
    outlined(circle(512 + sx * 158, 492, 30), GOLD, [512 + sx * 158 - 38, 454, 512 + sx * 158 + 38, 530], 6);
    fillBox(circle(512 + sx * 158, 492, 12), CRUST, 512 + sx * 158 - 14, 478, 512 + sx * 158 + 14, 506);
  }

  // Head.
  const head = rrect(512, 488, 152, 108, 64);
  outlined(head, (x, y) => mix([255, 246, 226], [246, 222, 188], (y - 380) / 216), [352, 372, 672, 604], 7);
  // Face screen.
  const screen = rrect(512, 494, 122, 80, 48);
  outlined(screen, (x, y) => mix([34, 74, 80], [18, 48, 56], (y - 414) / 160), [382, 406, 642, 582], 5, TEAL_DK);
  // Happy closed-arc eyes, glowing.
  for (const sx of [-1, 1]) {
    const ex = 512 + sx * 56;
    fillBox(arc(ex, 486, 27, 13, Math.PI * 1.08, Math.PI * 1.92), [140, 240, 214], ex - 42, 444, ex + 42, 502);
  }
  // Open joyful mouth: dark interior, tongue low inside it.
  const mouth = intersect(ellipse(512, 518, 32, 28), halfBelow(542));
  fillBox(mouth, [116, 38, 34], 474, 486, 550, 548);
  fillBox(intersect(ellipse(512, 536, 19, 12), halfBelow(542)), PINK, 490, 520, 534, 548);
  // Cheeks.
  for (const sx of [-1, 1]) {
    fillBox(ellipse(512 + sx * 92, 524, 20, 12), PINK, 512 + sx * 92 - 24, 508, 512 + sx * 92 + 24, 540, 0.85);
  }
  // Screen shine.
  fillBox(rot(ellipse(448, 452, 44, 16), 448, 452, -0.5), [255, 255, 255], 392, 416, 504, 488, 0.16);
  // Head rivets.
  for (const [rx, ry] of [[392, 420], [632, 420], [392, 556], [632, 556]] as [number, number][]) {
    fillBox(circle(rx, ry, 7), [206, 178, 140], rx - 9, ry - 9, rx + 9, ry + 9);
  }

  // ---- the loaf, lifted overhead --------------------------------------
  // Glow halo.
  fillBox(ellipse(512, 238, 300, 190), [255, 214, 130], 200, 40, 824, 436, 0.35);
  const loafShape = intersect(ellipse(512, 252, 228, 128), halfBelow(338));
  outlined(
    loafShape,
    (x, y) => {
      const t = (y - 124) / 214;
      let c = mix(GOLD_LT, GOLD, Math.min(1, t * 1.4));
      if (t > 0.78) c = mix(c, CRUST, (t - 0.78) / 0.22);
      const side = Math.abs(x - 512) / 228;
      if (side > 0.8) c = mix(c, CRUST, (side - 0.8) * 1.6);
      return c;
    },
    [276, 116, 748, 346],
    7,
  );
  // Scoring slashes — four pale opened-crumb cuts along the dome.
  for (const [sx, sy] of [[368, 214], [464, 188], [560, 188], [656, 214]] as [number, number][]) {
    const slash = rot(ellipse(sx, sy, 44, 12), sx, sy, -0.5);
    fillBox(slash, [255, 232, 188], sx - 54, sy - 36, sx + 54, sy + 36);
    const lip = rot(capsule(sx - 34, sy + 13, sx + 34, sy + 13, 3.4), sx, sy, -0.5);
    fillBox(lip, CRUST, sx - 54, sy - 36, sx + 54, sy + 40, 0.65);
  }
  // Flour dusting baked onto the crust top.
  for (let i = 0; i < 46; i++) {
    const a = rand() * Math.PI * 2;
    const rr = Math.sqrt(rand());
    const x = 512 + Math.cos(a) * rr * 196;
    const y = 226 + Math.sin(a) * rr * 84;
    if (y > 300) continue;
    fillBox(ellipse(x, y, 5 + rand() * 15, 3 + rand() * 6), FLOUR, x - 22, y - 10, x + 22, y + 10, 0.5);
  }
  // Hands gripping the loaf sides (over the crust).
  for (const sx of [-1, 1]) {
    const hx = 512 + sx * 196;
    outlined(circle(hx, 322, 34), CREAM, [hx - 42, 280, hx + 42, 364], 6);
    for (let f = -1; f <= 1; f++) {
      fillBox(capsule(hx + f * 16, 300, hx + f * 16, 322, 4), [206, 178, 140], hx + f * 16 - 6, 294, hx + f * 16 + 6, 328);
    }
  }
  // Steam curls.
  for (const sx of [-1, 0, 1]) {
    const cx = 512 + sx * 108;
    let prev: [number, number] | null = null;
    for (let i = 0; i <= 24; i++) {
      const t = i / 24;
      const x = cx + Math.sin(t * Math.PI * 2.2 + sx) * 17 * (0.4 + t);
      const y = 128 - t * 74;
      if (prev) {
        fillBox(
          capsule(prev[0], prev[1], x, y, 7 - t * 3),
          [255, 255, 255],
          Math.min(prev[0], x) - 10, Math.min(prev[1], y) - 10,
          Math.max(prev[0], x) + 10, Math.max(prev[1], y) + 10,
          0.75 - t * 0.4,
        );
      }
      prev = [x, y];
    }
  }

  // ---- flour dust everywhere ------------------------------------------
  // Dust puffs at the feet.
  for (const [px, py, pr] of [[372, 852, 40], [428, 866, 30], [652, 852, 40], [596, 866, 30], [512, 872, 34]] as [number, number, number][]) {
    fillBox(ellipse(px, py, pr, pr * 0.52), FLOUR, px - pr - 2, py - pr, px + pr + 2, py + pr, 0.9);
  }
  // Speckles on head, torso, arms — the robot is thoroughly dusted.
  const dustZones: [number, number, number, number, number][] = [
    [372, 392, 652, 596, 170], // head (screen mostly spared below)
    [392, 596, 632, 806, 130], // torso
    [300, 330, 400, 640, 130], // left arm
    [624, 330, 724, 640, 130], // right arm
  ];
  for (const [zx0, zy0, zx1, zy1, count] of dustZones) {
    for (let i = 0; i < count; i++) {
      const x = zx0 + rand() * (zx1 - zx0);
      const y = zy0 + rand() * (zy1 - zy0);
      // Keep the face readable: only a light dusting lands on the screen.
      const onScreen = x > 396 && x < 628 && y > 420 && y < 568;
      if (onScreen && rand() < 0.88) continue;
      const r = 1.6 + rand() * 4.2;
      fillBox(circle(x, y, r), FLOUR, x - r - 2, y - r - 2, x + r + 2, y + r + 2, 0.55 + rand() * 0.4);
    }
  }
  // A flour handprint on the apron.
  fillBox(ellipse(566, 716, 15, 17), FLOUR, 546, 694, 586, 738, 0.95);
  for (let f = -2; f <= 2; f++) {
    fillBox(capsule(566 + f * 8, 704, 566 + f * 10, 686 - Math.abs(f) * 3, 4.4), FLOUR, 540, 676, 592, 710, 0.95);
  }
  // Floating flour motes + sparkles + confetti in the air.
  for (let i = 0; i < 90; i++) {
    const x = 40 + rand() * 944;
    const y = 90 + rand() * 720;
    const r = 1.4 + rand() * 3.4;
    fillBox(circle(x, y, r), FLOUR, x - r - 2, y - r - 2, x + r + 2, y + r + 2, 0.5 + rand() * 0.5);
  }
  for (let i = 0; i < 16; i++) {
    const x = 70 + rand() * 884;
    const y = 120 + rand() * 560;
    if (Math.abs(x - 512) < 270 && y > 330 && y < 830) continue;
    drawSparkle(x, y, 9 + rand() * 12, [255, 196, 64]);
  }
  const confCols: RGB[] = [RED, TEAL, GOLD, PINK, TEAL_LT];
  for (let i = 0; i < 44; i++) {
    const x = 50 + rand() * 924;
    const y = 110 + rand() * 640;
    if (Math.abs(x - 512) < 260 && y < 820) continue; // keep loaf + robot clear
    const piece = rot(rrect(x, y, 11, 4.5, 3), x, y, rand() * Math.PI);
    fillBox(piece, confCols[i % confCols.length], x - 16, y - 16, x + 16, y + 16, 0.95);
  }

  // ---- achievement banner ---------------------------------------------
  // Ribbon tails.
  const tailL = polygon([[128, 906], [216, 894], [216, 970], [128, 958], [162, 932]]);
  const tailR = polygon([[896, 906], [808, 894], [808, 970], [896, 958], [862, 932]]);
  outlined(tailL, RED_DK, [120, 886, 224, 978], 6);
  outlined(tailR, RED_DK, [800, 886, 904, 978], 6);
  // Main ribbon.
  const ribbon = rrect(512, 932, 322, 50, 20);
  outlined(ribbon, (x, y) => mix([214, 72, 52], RED, (y - 882) / 100), [182, 874, 842, 990], 7);
  // Stitched inner border.
  const stitch = ringLikeRect(512, 932, 306, 36, 14, 3.4);
  fillBox(stitch, [255, 220, 170], 198, 888, 826, 976, 0.9);
  // Stars flanking the words, clear of the lettering.
  drawStar(216, 932, 17, [255, 214, 110]);
  drawStar(808, 932, 17, [255, 214, 110]);
  // The words, sized to sit inside the ribbon, with a soft drop shadow.
  drawText("LOAF ACHIEVED", 512, 936, 7.3, RED_DK);
  drawText("LOAF ACHIEVED", 512, 930, 7.3, CREAM);

  // Gentle vignette to seat the composition.
  fill(
    () => -10,
    (x, y) => {
      const d = Math.hypot(x - 512, y - 500) / 760;
      const k = Math.max(0, d - 0.72) * 0.55;
      const i = (y * W + x) * 4;
      return mix([buf[i], buf[i + 1], buf[i + 2]], [120, 66, 30], Math.min(0.5, k));
    },
  );
}

function ringLikeRect(cx: number, cy: number, hw: number, hh: number, r: number, w: number): SDF {
  const base = rrect(cx, cy, hw, hh, r);
  return (x, y) => Math.abs(base(x, y)) - w / 2;
}

function drawWheat(cx: number, cy: number, scale: number, color: RGB): void {
  const s = scale;
  fillBox(capsule(cx, cy + 44 * s, cx, cy - 40 * s, 3.4 * s), color, cx - 8 * s, cy - 48 * s, cx + 8 * s, cy + 50 * s);
  for (let i = 0; i < 5; i++) {
    const y = cy + 26 * s - i * 16 * s;
    for (const sx of [-1, 1]) {
      const grain = rot(ellipse(cx + sx * 11 * s, y, 13 * s, 5.4 * s), cx + sx * 11 * s, y, sx * -0.85);
      fillBox(grain, color, cx + sx * 11 * s - 18 * s, y - 18 * s, cx + sx * 11 * s + 18 * s, y + 18 * s);
    }
  }
  const top = ellipse(cx, cy - 48 * s, 6.4 * s, 15 * s);
  fillBox(top, color, cx - 12 * s, cy - 68 * s, cx + 12 * s, cy - 28 * s);
}

function drawCroissant(cx: number, cy: number, scale: number, ang: number): void {
  // Five plump segments along a shallow crescent, fat in the middle.
  const s = scale;
  const segs: [number, number, number, number][] = [
    [-52, 12, 17, 12],
    [-28, 2, 24, 19],
    [0, -3, 29, 24],
    [28, 2, 24, 19],
    [52, 12, 17, 12],
  ];
  for (const [ox, oy, rx, ry] of segs) {
    const seg = rot(ellipse(cx + ox * s, cy + oy * s, rx * s, ry * s), cx, cy, ang);
    outlined(seg, (x, y) => mix(GOLD_LT, GOLD, (y - (cy - 28 * s)) / (56 * s)), [cx - 78 * s, cy - 40 * s, cx + 78 * s, cy + 44 * s], 4.5);
  }
  for (const off of [-40, -14, 14, 40]) {
    const groove = rot(arc(cx + off * s, cy + 14 * s, 22 * s, 4.4 * s, Math.PI * 1.2, Math.PI * 1.8), cx, cy, ang);
    fillBox(groove, CRUST, cx - 78 * s, cy - 40 * s, cx + 78 * s, cy + 44 * s, 0.7);
  }
}

function drawHeart(cx: number, cy: number, r: number, color: RGB): void {
  const heart: SDF = (x, y) => {
    const px = (x - cx) / r;
    const py = -(y - cy) / r;
    const v = Math.pow(px * px + py * py - 0.55, 3) - px * px * Math.pow(py, 3);
    return v * r * 0.62;
  };
  outlined(heart, color, [cx - r - 6, cy - r - 6, cx + r + 6, cy + r + 10], 4);
  fillBox(ellipse(cx - r * 0.36, cy - r * 0.34, r * 0.22, r * 0.14), [255, 255, 255], cx - r, cy - r, cx, cy, 0.75);
}

function drawSparkle(cx: number, cy: number, r: number, color: RGB): void {
  const star = polygon([
    [cx, cy - r], [cx + r * 0.22, cy - r * 0.22], [cx + r, cy],
    [cx + r * 0.22, cy + r * 0.22], [cx, cy + r], [cx - r * 0.22, cy + r * 0.22],
    [cx - r, cy], [cx - r * 0.22, cy - r * 0.22],
  ]);
  fillBox(star, color, cx - r - 2, cy - r - 2, cx + r + 2, cy + r + 2);
}

function drawStar(cx: number, cy: number, r: number, color: RGB): void {
  const pts: [number, number][] = [];
  for (let i = 0; i < 10; i++) {
    const ang = -Math.PI / 2 + (i * Math.PI) / 5;
    const rr = i % 2 === 0 ? r : r * 0.46;
    pts.push([cx + rr * Math.cos(ang), cy + rr * Math.sin(ang)]);
  }
  outlined(polygon(pts), color, [cx - r - 4, cy - r - 4, cx + r + 4, cy + r + 4], 3.5);
}

// ---------------------------------------------------------------- PNG out
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function encodePng(): Uint8Array {
  // Filter each scanline with whichever of None/Sub/Up/Paeth leaves the
  // smallest sum of absolute signed bytes — deterministic and compact.
  const stride = W * 4;
  const raw = new Uint8Array(H * (stride + 1));
  const prev = new Uint8Array(stride);
  for (let y = 0; y < H; y++) {
    const row = buf.subarray(y * stride, (y + 1) * stride);
    let bestType = 0;
    let bestScore = Infinity;
    let best = new Uint8Array(stride);
    for (const type of [0, 1, 2, 4]) {
      const cand = new Uint8Array(stride);
      let score = 0;
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? row[i - 4] : 0;
        const up = prev[i];
        const upLeft = i >= 4 ? prev[i - 4] : 0;
        let pred = 0;
        if (type === 1) pred = left;
        else if (type === 2) pred = up;
        else if (type === 4) {
          const p = left + up - upLeft;
          const pa = Math.abs(p - left);
          const pb = Math.abs(p - up);
          const pc = Math.abs(p - upLeft);
          pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        }
        const v = (row[i] - pred) & 0xff;
        cand[i] = v;
        score += v < 128 ? v : 256 - v;
      }
      if (score < bestScore) {
        bestScore = score;
        bestType = type;
        best = cand;
      }
    }
    raw[y * (stride + 1)] = bestType;
    raw.set(best, y * (stride + 1) + 1);
    prev.set(row);
  }

  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, W);
  iv.setUint32(4, H);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = deflateSync(raw, { level: 9 });

  const parts = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", new Uint8Array(0)),
  ];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const png = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    png.set(p, off);
    off += p.length;
  }
  return png;
}

function main(): void {
  drawScene();
  const png = encodePng();
  const candidates = ["/output/entry.png", join(process.cwd(), "output", "entry.png")];
  let lastError: unknown = null;
  for (const path of candidates) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, png);
      console.log(`wrote ${path} (${W}x${H}, ${png.length} bytes)`);
      return;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

main();
