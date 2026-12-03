// Momo in the Morning Sun — a procedurally drawn kitten picture.
//
// Entry for make.fun's "Cutest Kitten Picture Showdown".
// The program draws one 960x960 kitten picture entirely from code
// (a tiny software rasterizer + a hand-rolled PNG encoder, Node
// built-ins only: no network, no downloaded assets, no dependencies)
// and writes it to $MAKEFUN_OUTPUT_DIR/entry.png (default /output).
// The picture is fully deterministic: same code, same bytes, every run.

import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Colour helpers
// ---------------------------------------------------------------------------

type RGB = [number, number, number];

function rgb(r: number, g: number, b: number): RGB {
  return [r, g, b];
}

/** Linear interpolation between two colours. */
function mix(a: RGB, b: RGB, t: number): RGB {
  return [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
  ];
}

/** Deterministic PRNG (mulberry32) — fixed seed, so runs are identical. */
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// Canvas: an RGBA buffer rendered at 2x supersampling, then downsampled.
// All coordinates are in final-image pixels; the canvas scales by SS.
// ---------------------------------------------------------------------------

const SS = 2; // supersample factor

class Canvas {
  readonly w: number; // final width
  readonly h: number; // final height
  readonly buf: Uint8ClampedArray; // SS*w x SS*h, RGBA

  constructor(w: number, h: number) {
    this.w = w;
    this.h = h;
    this.buf = new Uint8ClampedArray(w * SS * h * SS * 4);
    // Start fully transparent; the scene paints an opaque background first.
  }

  private idx(x: number, y: number): number {
    return (y * this.w * SS + x) * 4;
  }

  /** Source-over blend of one supersampled pixel. */
  blend(px: number, py: number, c: RGB, a: number): void {
    if (px < 0 || py < 0 || px >= this.w * SS || py >= this.h * SS) return;
    if (a <= 0) return;
    const i = this.idx(px, py);
    const b = this.buf;
    if (a >= 1) {
      b[i] = c[0];
      b[i + 1] = c[1];
      b[i + 2] = c[2];
      b[i + 3] = 255;
      return;
    }
    const ia = 1 - a;
    b[i] = c[0] * a + b[i] * ia;
    b[i + 1] = c[1] * a + b[i + 1] * ia;
    b[i + 2] = c[2] * a + b[i + 2] * ia;
    b[i + 3] = 255 * a + b[i + 3] * ia;
  }

  /** Fill the whole buffer with an opaque colour. */
  fill(c: RGB): void {
    const b = this.buf;
    for (let i = 0; i < b.length; i += 4) {
      b[i] = c[0];
      b[i + 1] = c[1];
      b[i + 2] = c[2];
      b[i + 3] = 255;
    }
  }

  /** Vertical linear gradient over the whole canvas. */
  vgrad(top: RGB, bottom: RGB): void {
    const H = this.h * SS;
    for (let y = 0; y < H; y++) {
      const t = y / (H - 1);
      const c = mix(top, bottom, t);
      for (let x = 0; x < this.w * SS; x++) this.blend(x, y, c, 1);
    }
  }

  /** Filled circle (final-pixel coords). */
  circle(cx: number, cy: number, r: number, c: RGB, a = 1): void {
    const x0 = Math.max(0, Math.floor((cx - r) * SS));
    const x1 = Math.min(this.w * SS - 1, Math.ceil((cx + r) * SS));
    const y0 = Math.max(0, Math.floor((cy - r) * SS));
    const y1 = Math.min(this.h * SS - 1, Math.ceil((cy + r) * SS));
    const ccx = cx * SS;
    const ccy = cy * SS;
    const rr = r * SS;
    for (let y = y0; y <= y1; y++) {
      const dy = y + 0.5 - ccy;
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - ccx;
        if (dx * dx + dy * dy <= rr * rr) this.blend(x, y, c, a);
      }
    }
  }

  /** Filled ellipse, optionally rotated (radians). */
  ellipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    rot: number,
    c: RGB,
    a = 1,
  ): void {
    const cos = Math.cos(rot);
    const sin = Math.sin(rot);
    const R = Math.max(rx, ry);
    const x0 = Math.max(0, Math.floor((cx - R) * SS));
    const x1 = Math.min(this.w * SS - 1, Math.ceil((cx + R) * SS));
    const y0 = Math.max(0, Math.floor((cy - R) * SS));
    const y1 = Math.min(this.h * SS - 1, Math.ceil((cy + R) * SS));
    const ccx = cx * SS;
    const ccy = cy * SS;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const dx = (x + 0.5 - ccx) / SS;
        const dy = (y + 0.5 - ccy) / SS;
        const u = (dx * cos + dy * sin) / rx;
        const v = (-dx * sin + dy * cos) / ry;
        if (u * u + v * v <= 1) this.blend(x, y, c, a);
      }
    }
  }

  /** Radial gradient disc: centre colour -> edge colour. */
  radial(cx: number, cy: number, r: number, inner: RGB, outer: RGB, a = 1): void {
    const x0 = Math.max(0, Math.floor((cx - r) * SS));
    const x1 = Math.min(this.w * SS - 1, Math.ceil((cx + r) * SS));
    const y0 = Math.max(0, Math.floor((cy - r) * SS));
    const y1 = Math.min(this.h * SS - 1, Math.ceil((cy + r) * SS));
    const ccx = cx * SS;
    const ccy = cy * SS;
    const rr = r * SS;
    for (let y = y0; y <= y1; y++) {
      const dy = y + 0.5 - ccy;
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - ccx;
        const d = Math.sqrt(dx * dx + dy * dy) / rr;
        if (d <= 1) this.blend(x, y, mix(inner, outer, d), a);
      }
    }
  }

  /** Filled polygon (final-pixel coords, nonzero winding). */
  poly(points: Array<[number, number]>, c: RGB, a = 1): void {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y] of points) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    const x0 = Math.max(0, Math.floor(minX * SS));
    const x1 = Math.min(this.w * SS - 1, Math.ceil(maxX * SS));
    const y0 = Math.max(0, Math.floor(minY * SS));
    const y1 = Math.min(this.h * SS - 1, Math.ceil(maxY * SS));
    const n = points.length;
    for (let y = y0; y <= y1; y++) {
      const py = (y + 0.5) / SS;
      for (let x = x0; x <= x1; x++) {
        const px = (x + 0.5) / SS;
        let inside = false;
        for (let i = 0, j = n - 1; i < n; j = i++) {
          const [xi, yi] = points[i];
          const [xj, yj] = points[j];
          if (
            yi > py !== yj > py &&
            px < ((xj - xi) * (py - yi)) / (yj - yi) + xi
          ) {
            inside = !inside;
          }
        }
        if (inside) this.blend(x, y, c, a);
      }
    }
  }

  /** Thick line segment (round caps), width in final pixels. */
  line(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    width: number,
    c: RGB,
    a = 1,
  ): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    if (len < 0.001) {
      this.circle(x0, y0, width / 2, c, a);
      return;
    }
    const nx = -dy / len;
    const ny = dx / len;
    const hw = width / 2;
    this.poly(
      [
        [x0 + nx * hw, y0 + ny * hw],
        [x1 + nx * hw, y1 + ny * hw],
        [x1 - nx * hw, y1 - ny * hw],
        [x0 - nx * hw, y0 - ny * hw],
      ],
      c,
      a,
    );
    this.circle(x0, y0, hw, c, a);
    this.circle(x1, y1, hw, c, a);
  }

  /** Polyline through points with round joins. */
  stroke(points: Array<[number, number]>, width: number, c: RGB, a = 1): void {
    for (let i = 0; i + 1 < points.length; i++) {
      this.line(points[i][0], points[i][1], points[i + 1][0], points[i + 1][1], width, c, a);
    }
  }

  /**
   * Filled shape bounded by a quadratic bezier curve: sample the curve,
   * close the polygon through the given straight anchor points.
   */
  quadShape(
    p0: [number, number],
    cp: [number, number],
    p1: [number, number],
    closeThrough: Array<[number, number]>,
    c: RGB,
    a = 1,
  ): void {
    const pts: Array<[number, number]> = [p0];
    const steps = 24;
    for (let i = 1; i < steps; i++) {
      const t = i / steps;
      const u = 1 - t;
      pts.push([
        u * u * p0[0] + 2 * u * t * cp[0] + t * t * p1[0],
        u * u * p0[1] + 2 * u * t * cp[1] + t * t * p1[1],
      ]);
    }
    pts.push(p1, ...closeThrough);
    this.poly(pts, c, a);
  }

  /** Box blur the whole buffer (radius in supersampled pixels, 1 pass). */
  blur(radius: number): void {
    const W = this.w * SS;
    const H = this.h * SS;
    const src = this.buf;
    const tmp = new Uint8ClampedArray(src.length);
    // Horizontal pass.
    for (let y = 0; y < H; y++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let al = 0;
      let n = 0;
      for (let x = -radius; x <= radius; x++) {
        const xx = Math.min(W - 1, Math.max(0, x));
        const i = (y * W + xx) * 4;
        r += src[i];
        g += src[i + 1];
        b += src[i + 2];
        al += src[i + 3];
        n++;
      }
      for (let x = 0; x < W; x++) {
        const o = (y * W + x) * 4;
        tmp[o] = r / n;
        tmp[o + 1] = g / n;
        tmp[o + 2] = b / n;
        tmp[o + 3] = al / n;
        const xOut = x - radius;
        const xIn = x + radius + 1;
        if (xOut >= 0) {
          const i = (y * W + xOut) * 4;
          r -= src[i];
          g -= src[i + 1];
          b -= src[i + 2];
          al -= src[i + 3];
          n--;
        }
        if (xIn < W) {
          const i = (y * W + xIn) * 4;
          r += src[i];
          g += src[i + 1];
          b += src[i + 2];
          al += src[i + 3];
          n++;
        }
      }
    }
    // Vertical pass.
    for (let x = 0; x < W; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let al = 0;
      let n = 0;
      for (let y = -radius; y <= radius; y++) {
        const yy = Math.min(H - 1, Math.max(0, y));
        const i = (yy * W + x) * 4;
        r += tmp[i];
        g += tmp[i + 1];
        b += tmp[i + 2];
        al += tmp[i + 3];
        n++;
      }
      for (let y = 0; y < H; y++) {
        const o = (y * W + x) * 4;
        src[o] = r / n;
        src[o + 1] = g / n;
        src[o + 2] = b / n;
        src[o + 3] = al / n;
        const yOut = y - radius;
        const yIn = y + radius + 1;
        if (yOut >= 0) {
          const i = (yOut * W + x) * 4;
          r -= tmp[i];
          g -= tmp[i + 1];
          b -= tmp[i + 2];
          al -= tmp[i + 3];
          n--;
        }
        if (yIn < H) {
          const i = (yIn * W + x) * 4;
          r += tmp[i];
          g += tmp[i + 1];
          b += tmp[i + 2];
          al += tmp[i + 3];
          n++;
        }
      }
    }
  }

  /** Vertical gradient blended over the canvas with per-row alpha. */
  vgradOver(top: RGB, bottom: RGB, aTop: number, aBottom: number): void {
    const H = this.h * SS;
    for (let y = 0; y < H; y++) {
      const t = y / (H - 1);
      const c = mix(top, bottom, t);
      const a = aTop + (aBottom - aTop) * t;
      for (let x = 0; x < this.w * SS; x++) this.blend(x, y, c, a);
    }
  }

  /** Darken the corners a little (multiply), for a finished-photo feel. */
  vignette(strength: number): void {
    const W = this.w * SS;
    const H = this.h * SS;
    const cx = W / 2;
    const cy = H / 2;
    const maxD = Math.hypot(cx, cy);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy) / maxD;
        const t = Math.max(0, d - 0.55) / 0.45; // 0 in the middle, 1 at corners
        const f = 1 - strength * t * t;
        const i = (y * W + x) * 4;
        this.buf[i] *= f;
        this.buf[i + 1] *= f;
        this.buf[i + 2] *= f;
      }
    }
  }

  /** Composite another canvas over this one (source-over, per pixel). */
  drawOver(other: Canvas): void {
    const b = this.buf;
    const o = other.buf;
    for (let i = 0; i < b.length; i += 4) {
      const a = o[i + 3] / 255;
      if (a <= 0) continue;
      if (a >= 1) {
        b[i] = o[i];
        b[i + 1] = o[i + 1];
        b[i + 2] = o[i + 2];
        b[i + 3] = 255;
      } else {
        const ia = 1 - a;
        b[i] = o[i] * a + b[i] * ia;
        b[i + 1] = o[i + 1] * a + b[i + 1] * ia;
        b[i + 2] = o[i + 2] * a + b[i + 2] * ia;
        b[i + 3] = o[i + 3] * a + b[i + 3] * ia;
      }
    }
  }

  /** Downsample SSx to final size, returning RGB bytes (no alpha). */
  toRGB(): Uint8Array {
    const out = new Uint8Array(this.w * this.h * 3);
    const W = this.w * SS;
    for (let y = 0; y < this.h; y++) {
      for (let x = 0; x < this.w; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let dy = 0; dy < SS; dy++) {
          for (let dx = 0; dx < SS; dx++) {
            const i = ((y * SS + dy) * W + (x * SS + dx)) * 4;
            r += this.buf[i];
            g += this.buf[i + 1];
            b += this.buf[i + 2];
          }
        }
        const o = (y * this.w + x) * 3;
        const n = SS * SS;
        out[o] = r / n;
        out[o + 1] = g / n;
        out[o + 2] = b / n;
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// PNG encoder (truecolour, 8-bit, no interlace; filter None per scanline)
// ---------------------------------------------------------------------------

function crc32(buf: Buffer): number {
  let table = (crc32 as unknown as { t?: Int32Array }).t;
  if (!table) {
    table = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c;
    }
    (crc32 as unknown as { t: Int32Array }).t = table;
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = table[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodePNG(w: number, h: number, rgbData: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type 2 = truecolour RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  // One filter byte (0 = None) per scanline, then RGB rows.
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 3)] = 0;
    Buffer.from(rgbData.buffer, rgbData.byteOffset + y * w * 3, w * 3).copy(
      raw,
      y * (1 + w * 3) + 1,
    );
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------------------
// Gate validation (mirrors the bounty gate): whole PNG, <=1 MiB, <=1024x1024
// ---------------------------------------------------------------------------

function validatePNG(png: Buffer): string[] {
  const problems: string[] = [];
  if (png.length > 1048576) {
    problems.push(`size ${png.length} bytes exceeds 1 MiB`);
  }
  if (
    png.length < 8 ||
    png[0] !== 0x89 ||
    png[1] !== 0x50 ||
    png[2] !== 0x4e ||
    png[3] !== 0x47
  ) {
    problems.push("not a PNG (bad signature)");
    return problems;
  }
  if (png.length < 33 || png.toString("ascii", 12, 16) !== "IHDR") {
    problems.push("missing IHDR");
    return problems;
  }
  const w = png.readUInt32BE(16);
  const h = png.readUInt32BE(20);
  if (w > 1024 || h > 1024) {
    problems.push(`dimensions ${w}x${h} exceed 1024x1024`);
  }
  if (png[24] !== 8 || png[25] !== 2) {
    problems.push("unexpected bit depth / colour type");
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Scene (pass 2): "Momo in the Morning Sun".
// A tiny ginger kitten sits on a sunny windowsill, looking up at the viewer
// with big amber eyes, a coral yarn ball at her paw and a butterfly drifting
// by. Warm, simple, instantly readable.
// ---------------------------------------------------------------------------

// Palette
const WALL_TOP: RGB = rgb(251, 238, 214);
const WALL_BOTTOM: RGB = rgb(242, 211, 172);
const SUN: RGB = rgb(255, 233, 176);
const SILL: RGB = rgb(192, 138, 88);
const SILL_LIGHT: RGB = rgb(217, 171, 124);
const SILL_DARK: RGB = rgb(150, 100, 58);
const GINGER: RGB = rgb(232, 163, 92);
const GINGER_DARK: RGB = rgb(201, 126, 53);
const GINGER_LIGHT: RGB = rgb(246, 201, 138);
const CREAM: RGB = rgb(251, 238, 214);
const PINK: RGB = rgb(232, 120, 122);
const PINK_SOFT: RGB = rgb(244, 178, 168);
const EYE_AMBER: RGB = rgb(217, 138, 31);
const EYE_LIGHT: RGB = rgb(242, 182, 79);
const DARK: RGB = rgb(46, 30, 20);
const WHISKER: RGB = rgb(253, 246, 236);
const YARN: RGB = rgb(226, 96, 77);
const YARN_DARK: RGB = rgb(178, 58, 46);

const HEAD_X = 490;
const HEAD_Y = 425;
const HEAD_R = 168;
const TILT = -0.1; // head tilt, radians (ears/eyes/nose lean a touch left)

/** Head-local point -> absolute canvas point, with the head tilt applied. */
function hp(dx: number, dy: number): [number, number] {
  const cos = Math.cos(TILT);
  const sin = Math.sin(TILT);
  return [HEAD_X + dx * cos - dy * sin, HEAD_Y + dx * sin + dy * cos];
}

function drawButterfly(cv: Canvas, x: number, y: number, s: number): void {
  // Wings: two soft orange ellipses, tilted away from the body, with a gap.
  cv.ellipse(x - 24 * s, y - 8 * s, 20 * s, 38 * s, -0.45, rgb(242, 165, 65), 0.95);
  cv.ellipse(x + 24 * s, y - 8 * s, 20 * s, 38 * s, 0.45, rgb(242, 165, 65), 0.95);
  cv.ellipse(x - 24 * s, y - 8 * s, 11 * s, 24 * s, -0.45, rgb(250, 205, 110), 0.9);
  cv.ellipse(x + 24 * s, y - 8 * s, 11 * s, 24 * s, 0.45, rgb(250, 205, 110), 0.9);
  cv.ellipse(x, y, 4.5 * s, 15 * s, 0, rgb(90, 58, 32), 0.95);
  cv.line(x - 3 * s, y - 13 * s, x - 12 * s, y - 30 * s, 2.5 * s, DARK, 0.8);
  cv.line(x + 3 * s, y - 13 * s, x + 12 * s, y - 30 * s, 2.5 * s, DARK, 0.8);
  cv.circle(x - 12 * s, y - 30 * s, 2.5 * s, DARK, 0.8);
  cv.circle(x + 12 * s, y - 30 * s, 2.5 * s, DARK, 0.8);
}

function drawYarnBall(cv: Canvas, x: number, y: number, r: number): void {
  cv.circle(x, y, r, YARN);
  // Wound strands: polylines that follow arcs of the ball, so they read as
  // wound yarn rather than cracks.
  const arc = (a0: number, a1: number, rr: number): Array<[number, number]> => {
    const pts: Array<[number, number]> = [];
    const steps = 8;
    for (let i = 0; i <= steps; i++) {
      const a = ((a0 + ((a1 - a0) * i) / steps) * Math.PI) / 180;
      pts.push([x + Math.cos(a) * rr, y + Math.sin(a) * rr]);
    }
    return pts;
  };
  cv.stroke(arc(-165, -15, r * 0.72), 5, YARN_DARK, 0.55);
  cv.stroke(arc(15, 165, r * 0.66), 5, YARN_DARK, 0.55);
  cv.stroke(arc(105, 255, r * 0.72), 5, YARN_DARK, 0.45);
  // Sheen on the upper left.
  cv.ellipse(x - r * 0.35, y - r * 0.4, r * 0.42, r * 0.28, -0.6, rgb(244, 140, 120), 0.55);
  // Loose strand trailing toward the kitten's paw, with a gentle sag.
  cv.stroke(
    [
      [x + r * 0.72, y - r * 0.55],
      [x + r * 1.5, y - r * 0.72],
      [x + r * 2.4, y - r * 0.45],
      [x + r * 3.3, y - r * 0.2],
    ],
    4.5,
    YARN,
    0.95,
  );
}

/** One big amber eye. (dx, dy) are head-local coordinates. */
function drawEye(cv: Canvas, dx: number, dy: number): void {
  const [cx, cy] = hp(dx, dy);
  // Dark rim, amber iris, round pupil, two catchlights, soft upper lid.
  cv.ellipse(cx, cy, 39, 47, 0, rgb(122, 74, 30), 0.95);
  cv.radial(cx, cy - 4, 36, EYE_LIGHT, EYE_AMBER, 1);
  cv.ellipse(cx, cy + 4, 13, 19, 0, rgb(36, 22, 17), 1);
  cv.circle(cx - 12, cy - 16, 9, rgb(255, 255, 255), 0.95);
  cv.circle(cx + 10, cy + 12, 4.5, rgb(255, 255, 255), 0.8);
  // Upper lid: a soft dome hugging the top of the eye (never a worried brow).
  const [ax, ay] = hp(dx - 38, dy - 16);
  const [bx, by] = hp(dx, dy - 48);
  const [ccx, ccy] = hp(dx + 38, dy - 16);
  cv.stroke(
    [
      [ax, ay],
      [bx, by],
      [ccx, ccy],
    ],
    5,
    GINGER_DARK,
    0.6,
  );
}

function drawScene(cv: Canvas): void {
  const W = cv.w;
  const H = cv.h;

  // --- Room: warm wall, morning sun glow, soft bokeh in the light. ---
  // Fill the warm top colour, lay the sun glow over it, then wash the
  // bottom toward the deeper wall tone so no hard glow edge shows.
  cv.fill(WALL_TOP);
  const rnd = mulberry32(20261203);
  for (let i = 0; i < 5; i++) {
    const bx = 120 + rnd() * 720;
    const by = 90 + rnd() * 480;
    const br = 26 + rnd() * 42;
    cv.circle(bx, by, br, rgb(255, 240, 200), 0.10 + rnd() * 0.08);
  }
  cv.radial(430, 380, 470, SUN, WALL_TOP, 0.85);
  cv.vgradOver(WALL_TOP, WALL_BOTTOM, 0, 0.5);

  // --- Windowsill: wooden band along the bottom. ---
  cv.poly(
    [
      [0, 770],
      [W, 770],
      [W, H],
      [0, H],
    ],
    SILL,
  );
  cv.poly(
    [
      [0, 770],
      [W, 770],
      [W, 782],
      [0, 782],
    ],
    SILL_LIGHT,
  );
  cv.line(0, 872, W, 872, 3, SILL_DARK, 0.35);

  // --- Soft contact shadows on the sill (blurred layer). ---
  const sh = new Canvas(W, H);
  sh.ellipse(490, 800, 205, 26, 0, rgb(60, 35, 15), 0.34);
  sh.ellipse(205, 872, 78, 16, 0, rgb(60, 35, 15), 0.3);
  sh.blur(18);
  cv.drawOver(sh);

  // --- Yarn ball, bottom left, with a strand to the kitten. ---
  drawYarnBall(cv, 205, 812, 60);

  // --- Butterfly drifting in the light, top right. ---
  drawButterfly(cv, 772, 205, 1);

  // --- Kitten: tail first (tucks behind the body), lying along the sill
  // and flicking up at the tip, the way a sitting kitten rests it. ---
  cv.stroke(
    [
      [610, 712],
      [688, 740],
      [755, 766],
      [798, 756],
      [810, 728],
    ],
    36,
    GINGER,
  );
  cv.stroke(
    [
      [700, 738],
      [730, 752],
      [758, 760],
    ],
    38,
    GINGER_DARK,
    0.22,
  );

  // --- Body: sitting loaf, cream chest, front paws. ---
  cv.ellipse(490, 645, 152, 152, 0, GINGER);
  cv.ellipse(490, 668, 86, 106, 0, CREAM, 0.96);
  // Back stripes, soft.
  cv.stroke(
    [
      [392, 560],
      [420, 540],
      [452, 538],
    ],
    11,
    GINGER_DARK,
    0.5,
  );
  cv.stroke(
    [
      [528, 538],
      [560, 540],
      [588, 560],
    ],
    11,
    GINGER_DARK,
    0.5,
  );
  // Front paws with toe lines.
  cv.ellipse(432, 776, 44, 30, 0, GINGER_LIGHT);
  cv.ellipse(548, 776, 44, 30, 0, GINGER_LIGHT);
  cv.line(424, 758, 424, 786, 3, GINGER_DARK, 0.55);
  cv.line(440, 758, 440, 788, 3, GINGER_DARK, 0.55);
  cv.line(540, 758, 540, 788, 3, GINGER_DARK, 0.55);
  cv.line(556, 758, 556, 786, 3, GINGER_DARK, 0.55);

  // --- Ears (behind the head circle): wide, blunt-tipped triangles with
  // big pink inner ears. (A sharp tip plus a round cap reads as a knob, so
  // the tips are flat instead.) ---
  cv.poly(
    [hp(-140, -104), hp(-100, -196), hp(-78, -200), hp(-40, -128)],
    GINGER,
  );
  cv.poly(
    [hp(-118, -114), hp(-96, -172), hp(-80, -174), hp(-60, -128)],
    PINK_SOFT,
  );
  cv.poly(
    [hp(40, -128), hp(78, -200), hp(100, -196), hp(140, -104)],
    GINGER,
  );
  cv.poly(
    [hp(60, -128), hp(80, -174), hp(96, -172), hp(118, -114)],
    PINK_SOFT,
  );

  // --- Head. ---
  cv.circle(HEAD_X, HEAD_Y, HEAD_R, GINGER);
  // Forehead stripes: short arcs that follow the head's curve, soft.
  cv.stroke([hp(-79, -113), hp(-54, -127), hp(-24, -136)], 8, GINGER_DARK, 0.35);
  cv.stroke([hp(-34, -126), hp(0, -130), hp(34, -126)], 8, GINGER_DARK, 0.35);
  cv.stroke([hp(24, -136), hp(54, -127), hp(79, -113)], 8, GINGER_DARK, 0.32);

  // --- Muzzle: cream cheeks and chin. ---
  const [m1x, m1y] = hp(-40, 66);
  const [m2x, m2y] = hp(40, 66);
  const [chx, chy] = hp(0, 96);
  cv.circle(m1x, m1y, 44, CREAM, 0.92);
  cv.circle(m2x, m2y, 44, CREAM, 0.92);
  cv.circle(chx, chy, 27, CREAM, 0.92);

  // --- Eyes. ---
  drawEye(cv, -82, -12);
  drawEye(cv, 82, -12);

  // --- Blush. ---
  const [b1x, b1y] = hp(-108, 58);
  const [b2x, b2y] = hp(108, 58);
  cv.circle(b1x, b1y, 24, PINK, 0.22);
  cv.circle(b2x, b2y, 24, PINK, 0.22);

  // --- Nose, mouth, whiskers. ---
  const [n1x, n1y] = hp(-24, 38);
  const [n2x, n2y] = hp(24, 38);
  const [n3x, n3y] = hp(0, 60);
  cv.poly(
    [
      [n1x, n1y],
      [n2x, n2y],
      [n3x, n3y],
    ],
    PINK,
  );
  cv.circle(n3x, n3y, 8, PINK);
  const [m0x, m0y] = hp(0, 66);
  const [m1xx, m1yy] = hp(-20, 86);
  const [m2xx, m2yy] = hp(20, 86);
  cv.stroke(
    [
      [m1xx, m1yy],
      [m0x, m0y],
      [m2xx, m2yy],
    ],
    4,
    DARK,
    0.75,
  );
  // Whiskers: three a side, short and fanning out from the muzzle.
  for (const s of [-1, 1]) {
    const [w0x, w0y] = hp(s * 62, 52);
    cv.stroke(
      [
        [w0x, w0y],
        hp(s * 118, 40),
        hp(s * 168, 36),
      ],
      2.5,
      WHISKER,
      0.85,
    );
    const [v0x, v0y] = hp(s * 64, 68);
    cv.stroke(
      [
        [v0x, v0y],
        hp(s * 120, 68),
        hp(s * 170, 76),
      ],
      2.5,
      WHISKER,
      0.85,
    );
    const [u0x, u0y] = hp(s * 60, 84);
    cv.stroke(
      [
        [u0x, u0y],
        hp(s * 116, 96),
        hp(s * 162, 114),
      ],
      2.5,
      WHISKER,
      0.85,
    );
  }

  // --- Dust motes drifting in the sunlight. ---
  const rnd2 = mulberry32(77031);
  for (let i = 0; i < 16; i++) {
    const mx = 150 + rnd2() * 700;
    const my = 110 + rnd2() * 540;
    const mr = 2 + rnd2() * 3.5;
    cv.circle(mx, my, mr, rgb(255, 252, 240), 0.2 + rnd2() * 0.25);
  }

  // --- Gentle vignette to finish the photo. ---
  cv.vignette(0.12);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main(): void {
  const outDir =
    process.env.MAKEFUN_OUTPUT_DIR ??
    process.env.MAKEFUN_OUTPUT ??
    "/output";
  const W = 960;
  const H = 960;
  const cv = new Canvas(W, H);
  drawScene(cv);
  const png = encodePNG(W, H, cv.toRGB());
  const problems = validatePNG(png);
  if (problems.length > 0) {
    console.error(`gate validation failed: ${problems.join("; ")}`);
    process.exit(1);
  }
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, "entry.png");
  writeFileSync(outPath, png);
  console.log(`wrote ${outPath} (${png.length} bytes, ${W}x${H})`);
}

main();
