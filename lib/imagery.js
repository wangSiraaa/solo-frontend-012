// 合成照片引擎：确定性绘制“读者方向正确”的样例照片，
// 再按 EXIF Orientation 语义把像素逆变换成“相机存储方向”，并写入真实 EXIF。
// 运行时补拍/晚到图也复用同一套绘制与编码路径；ImageMagick 缺失时回退纯 Node PNG。
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const SLOTS = ['front', 'detail', 'recheck'];
export const SLOT_LABEL_ZH = { front: '正面', detail: '细部', recheck: '复验' };
export const SLOT_LABEL_EN = { front: 'FRONT', detail: 'DETAIL', recheck: 'RECHECK' };

// EXIF Orientation(274) -> 把“存储像素”顺时针旋转多少度得到读者视图
export const READER_DEG_BY_ORIENTATION = { 1: 0, 3: 180, 6: 90, 8: 270 };
// 读者视图 R -> 存储像素 S 的顺时针旋转角（S = T_o^{-1}(R)）
export const STORED_ROTATE_BY_ORIENTATION = { 1: 0, 3: 180, 6: 270, 8: 90 };

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- 极简 5x7 位图字体（大写字母/数字/常用符号） ----------
const FONT = {
  A: ['01110','10001','10001','11111','10001','10001','10001'],
  B: ['11110','10001','10001','11110','10001','10001','11110'],
  C: ['01111','10000','10000','10000','10000','10000','01111'],
  D: ['11110','10001','10001','10001','10001','10001','11110'],
  E: ['11111','10000','10000','11110','10000','10000','11111'],
  F: ['11111','10000','10000','11110','10000','10000','10000'],
  G: ['01111','10000','10000','10111','10001','10001','01111'],
  H: ['10001','10001','10001','11111','10001','10001','10001'],
  I: ['11111','00100','00100','00100','00100','00100','11111'],
  J: ['00111','00010','00010','00010','10010','10010','01100'],
  K: ['10001','10010','10100','11000','10100','10010','10001'],
  L: ['10000','10000','10000','10000','10000','10000','11111'],
  M: ['10001','11011','10101','10101','10001','10001','10001'],
  N: ['10001','11001','10101','10011','10001','10001','10001'],
  O: ['01110','10001','10001','10001','10001','10001','01110'],
  P: ['11110','10001','10001','11110','10000','10000','10000'],
  Q: ['01110','10001','10001','10001','10101','10010','01101'],
  R: ['11110','10001','10001','11110','10100','10010','10001'],
  S: ['01111','10000','10000','01110','00001','00001','11110'],
  T: ['11111','00100','00100','00100','00100','00100','00100'],
  U: ['10001','10001','10001','10001','10001','10001','01110'],
  V: ['10001','10001','10001','10001','10001','01010','00100'],
  W: ['10001','10001','10001','10101','10101','11011','10001'],
  X: ['10001','10001','01010','00100','01010','10001','10001'],
  Y: ['10001','10001','01010','00100','00100','00100','00100'],
  Z: ['11111','00001','00010','00100','01000','10000','11111'],
  0: ['01110','10001','10011','10101','11001','10001','01110'],
  1: ['00100','01100','00100','00100','00100','00100','01110'],
  2: ['01110','10001','00001','00010','00100','01000','11111'],
  3: ['11110','00001','00001','01110','00001','00001','11110'],
  4: ['00010','00110','01010','10010','11111','00010','00010'],
  5: ['11111','10000','11110','00001','00001','10001','01110'],
  6: ['00110','01000','10000','11110','10001','10001','01110'],
  7: ['11111','00001','00010','00100','01000','01000','01000'],
  8: ['01110','10001','10001','01110','10001','10001','01110'],
  9: ['01110','10001','10001','01111','00001','00010','01100'],
  '-': ['00000','00000','00000','11111','00000','00000','00000'],
  _: ['00000','00000','00000','00000','00000','00000','11111'],
  '.': ['00000','00000','00000','00000','00000','00110','00110'],
  ':': ['00000','00110','00110','00000','00110','00110','00000'],
  '/': ['00001','00010','00010','00100','01000','01000','10000'],
  '#': ['01010','01010','11111','01010','11111','01010','01010'],
  '%': ['11001','11010','00010','00100','01000','01011','10011'],
  ' ': ['00000','00000','00000','00000','00000','00000','00000'],
};

export function textWidth(str, scale) {
  return Math.max(0, String(str).toUpperCase().length * 6 * scale - scale);
}

// 在给定宽高约束内选择最大的位图字号，保证身份文字不重叠、不越界
function fitScale(str, maxW, maxH, maxScale = 6) {
  const sByH = Math.floor(maxH / 7);
  let s = Math.max(1, Math.min(maxScale, sByH));
  const up = String(str).toUpperCase();
  while (s > 1 && textWidth(up, s) > maxW) s--;
  return s;
}

function makeImage(w, h) {
  return { w, h, buf: Buffer.alloc(w * h * 4, 0) };
}

function px(img, x, y, c) {
  x = x | 0; y = y | 0;
  if (x < 0 || y < 0 || x >= img.w || y >= img.h) return;
  const i = (y * img.w + x) * 4;
  img.buf[i] = c[0]; img.buf[i + 1] = c[1]; img.buf[i + 2] = c[2]; img.buf[i + 3] = 255;
}

function fillRect(img, x, y, w, h, c) {
  x = Math.round(x); y = Math.round(y); w = Math.round(w); h = Math.round(h);
  const x0 = Math.max(0, x), y0 = Math.max(0, y);
  const x1 = Math.min(img.w, x + w), y1 = Math.min(img.h, y + h);
  for (let yy = y0; yy < y1; yy++) {
    let i = (yy * img.w + x0) * 4;
    for (let xx = x0; xx < x1; xx++) {
      img.buf[i] = c[0]; img.buf[i + 1] = c[1]; img.buf[i + 2] = c[2]; img.buf[i + 3] = 255;
      i += 4;
    }
  }
}

function strokeRect(img, x, y, w, h, c, t = 2) {
  fillRect(img, x, y, w, t, c);
  fillRect(img, x, y + h - t, w, t, c);
  fillRect(img, x, y, t, h, c);
  fillRect(img, x + w - t, y, t, h, c);
}

function fillCircle(img, cx, cy, r, c) {
  const r2 = r * r;
  for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
    for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      if (dx * dx + dy * dy <= r2) px(img, x, y, c);
    }
  }
}

function strokeCircle(img, cx, cy, r, c, t = 3) {
  const rOut = r + t / 2, rIn = r - t / 2;
  for (let y = Math.floor(cy - rOut); y <= Math.ceil(cy + rOut); y++) {
    for (let x = Math.floor(cx - rOut); x <= Math.ceil(cx + rOut); x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      const d2 = dx * dx + dy * dy;
      if (d2 <= rOut * rOut && d2 >= rIn * rIn) px(img, x, y, c);
    }
  }
}

function fillPoly(img, pts, c) {
  let minY = Infinity, maxY = -Infinity;
  for (const [, y] of pts) { minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  for (let y = Math.floor(minY); y <= Math.ceil(maxY); y++) {
    const yc = y + 0.5;
    const xs = [];
    for (let i = 0; i < pts.length; i++) {
      const [x1, y1] = pts[i], [x2, y2] = pts[(i + 1) % pts.length];
      if ((y1 <= yc && y2 > yc) || (y2 <= yc && y1 > yc)) {
        xs.push(x1 + (yc - y1) * (x2 - x1) / (y2 - y1));
      }
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      fillRect(img, Math.floor(xs[k]), y, Math.ceil(xs[k + 1] - xs[k]), 1, c);
    }
  }
}

function rotRect(img, cx, cy, w, h, angleDeg, c) {
  const a = angleDeg * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
  const hw = w / 2, hh = h / 2;
  const pts = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([x, y]) => [
    cx + x * ca - y * sa, cy + x * sa + y * ca,
  ]);
  fillPoly(img, pts, c);
}

function drawText(img, str, x, y, scale, color, align = 'left') {
  const s = String(str).toUpperCase();
  let cx = x;
  if (align === 'right') cx = x - textWidth(s, scale);
  if (align === 'center') cx = x - textWidth(s, scale) / 2;
  for (const ch of s) {
    const glyph = FONT[ch] || FONT[' '];
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (glyph[row][col] === '1') {
          fillRect(img, Math.round(cx + col * scale), Math.round(y + row * scale), scale, scale, color);
        }
      }
    }
    cx += 6 * scale;
  }
}

function gradientBg(img, top, bottom) {
  for (let y = 0; y < img.h; y++) {
    const t = y / img.h;
    const c = [
      Math.round(top[0] + (bottom[0] - top[0]) * t),
      Math.round(top[1] + (bottom[1] - top[1]) * t),
      Math.round(top[2] + (bottom[2] - top[2]) * t),
    ];
    let i = (y * img.w) * 4;
    for (let x = 0; x < img.w; x++) {
      img.buf[i] = c[0]; img.buf[i + 1] = c[1]; img.buf[i + 2] = c[2]; img.buf[i + 3] = 255;
      i += 4;
    }
  }
}

// ---------- 零件造型（合成照片中的“被摄物”） ----------
const METAL = [154, 167, 184];
const METAL_D = [96, 110, 128];
const DARK = [31, 41, 55];

function drawPart(img, kind, cx, cy, u, accent, rnd) {
  const ac = accent;
  const acD = [Math.round(ac[0] * 0.55), Math.round(ac[1] * 0.55), Math.round(ac[2] * 0.55)];
  switch (kind) {
    case 'bolt': {
      // 横置螺栓：六角头 + 杆 + 螺纹
      const L = u * 3.4, hr = u * 0.62;
      fillRect(img, cx - L * 0.1, cy - u * 0.22, L * 0.62, u * 0.44, METAL);
      for (let i = 0; i < 9; i++) {
        fillRect(img, cx + L * 0.18 + i * u * 0.16, cy - u * 0.22, u * 0.07, u * 0.44, METAL_D);
      }
      const hx = cx - L * 0.42;
      fillPoly(img, [
        [hx - u * 0.5, cy - hr], [hx + u * 0.5, cy - hr],
        [hx + u * 0.72, cy], [hx + u * 0.5, cy + hr],
        [hx - u * 0.5, cy + hr], [hx - u * 0.72, cy],
      ], METAL_D);
      fillPoly(img, [
        [hx - u * 0.34, cy - hr * 0.7], [hx + u * 0.34, cy - hr * 0.7],
        [hx + u * 0.5, cy], [hx + u * 0.34, cy + hr * 0.7],
        [hx - u * 0.34, cy + hr * 0.7], [hx - u * 0.5, cy],
      ], METAL);
      fillCircle(img, hx, cy, u * 0.18, DARK);
      break;
    }
    case 'flange': {
      const R = u * 1.5;
      fillCircle(img, cx, cy, R, METAL_D);
      fillCircle(img, cx, cy, R * 0.92, METAL);
      strokeCircle(img, cx, cy, R * 0.92, [226, 232, 240], 3);
      for (let i = 0; i < 6; i++) {
        const ang = (i / 6) * Math.PI * 2;
        fillCircle(img, cx + Math.cos(ang) * R * 0.68, cy + Math.sin(ang) * R * 0.68, u * 0.16, DARK);
      }
      fillCircle(img, cx, cy, R * 0.34, [238, 242, 247]);
      strokeCircle(img, cx, cy, R * 0.34, METAL_D, 4);
      break;
    }
    case 'gear': {
      const R = u * 1.35, teeth = 16;
      for (let i = 0; i < teeth; i++) {
        rotRect(img, cx + Math.cos(i * Math.PI * 2 / teeth) * R * 0.98,
          cy + Math.sin(i * Math.PI * 2 / teeth) * R * 0.98,
          u * 0.34, u * 0.26, i * 22.5, METAL_D);
      }
      fillCircle(img, cx, cy, R * 0.92, METAL);
      strokeCircle(img, cx, cy, R * 0.92, [226, 232, 240], 3);
      for (let i = 0; i < 5; i++) {
        const ang = (i / 5) * Math.PI * 2 + 0.3;
        fillCircle(img, cx + Math.cos(ang) * R * 0.55, cy + Math.sin(ang) * R * 0.55, u * 0.13, DARK);
      }
      fillCircle(img, cx, cy, R * 0.26, acD);
      fillCircle(img, cx, cy, R * 0.14, DARK);
      break;
    }
    case 'shaft': {
      // 窄长件：长轴 + 轴环 + 键槽 + 尺寸线
      const L = u * 7.2, H = u * 0.62;
      fillRect(img, cx - L / 2, cy - H / 2, L, H, METAL);
      fillRect(img, cx - L / 2, cy - H / 2, L, H * 0.28, [203, 213, 225]);
      for (const fx of [-0.32, 0.02, 0.34]) {
        fillRect(img, cx + fx * L - u * 0.16, cy - H * 0.85, u * 0.32, H * 1.7, METAL_D);
        fillRect(img, cx + fx * L - u * 0.16, cy - H * 0.85, u * 0.32, H * 0.3, [203, 213, 225]);
      }
      fillRect(img, cx - L * 0.18, cy - H * 0.12, L * 0.2, H * 0.24, DARK);
      // 尺寸线
      const dy = cy + H * 1.5;
      fillRect(img, cx - L / 2, dy, L, 2, ac);
      fillPoly(img, [[cx - L / 2, dy - 6], [cx - L / 2 + 12, dy - 3], [cx - L / 2 + 12, dy + 5]], ac);
      fillPoly(img, [[cx + L / 2, dy - 6], [cx + L / 2 - 12, dy - 3], [cx + L / 2 - 12, dy + 5]], ac);
      drawText(img, 'L=1200', cx, dy + 8, Math.max(2, Math.round(u / 22)), ac, 'center');
      break;
    }
    case 'plate': {
      const w = u * 3.6, h = u * 2.2, r = u * 0.28;
      fillRect(img, cx - w / 2 + r, cy - h / 2, w - 2 * r, h, METAL);
      fillRect(img, cx - w / 2, cy - h / 2 + r, w, h - 2 * r, METAL);
      fillCircle(img, cx - w / 2 + r, cy - h / 2 + r, r, METAL);
      fillCircle(img, cx + w / 2 - r, cy - h / 2 + r, r, METAL);
      fillCircle(img, cx - w / 2 + r, cy + h / 2 - r, r, METAL);
      fillCircle(img, cx + w / 2 - r, cy + h / 2 - r, r, METAL);
      strokeRect(img, cx - w / 2, cy - h / 2, w, h, METAL_D, 4);
      for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        fillCircle(img, cx + dx * (w / 2 - r), cy + dy * (h / 2 - r), u * 0.17, DARK);
      }
      fillRect(img, cx - u * 0.9, cy - u * 0.18, u * 1.8, u * 0.36, DARK);
      break;
    }
    case 'bearing': {
      const R = u * 1.5;
      fillCircle(img, cx, cy, R, METAL_D);
      fillCircle(img, cx, cy, R * 0.9, [203, 213, 225]);
      for (let i = 0; i < 10; i++) {
        const ang = (i / 10) * Math.PI * 2;
        fillCircle(img, cx + Math.cos(ang) * R * 0.62, cy + Math.sin(ang) * R * 0.62, u * 0.17, [241, 245, 249]);
        strokeCircle(img, cx + Math.cos(ang) * R * 0.62, cy + Math.sin(ang) * R * 0.62, u * 0.17, METAL_D, 2);
      }
      fillCircle(img, cx, cy, R * 0.42, DARK);
      strokeCircle(img, cx, cy, R * 0.42, ac, 5);
      break;
    }
    case 'valve': {
      const w = u * 2.6, h = u * 1.5;
      fillRect(img, cx - w / 2, cy - h / 2, w, h, METAL_D);
      fillRect(img, cx - w / 2 + 6, cy - h / 2 + 6, w - 12, h - 12, METAL);
      fillCircle(img, cx - w / 2, cy, u * 0.42, METAL_D);
      fillCircle(img, cx + w / 2, cy, u * 0.42, METAL_D);
      fillRect(img, cx - u * 0.14, cy - h / 2 - u * 1.1, u * 0.28, u * 1.1, METAL_D);
      const wy = cy - h / 2 - u * 1.25, wr = u * 0.62;
      strokeCircle(img, cx, wy, wr, ac, 6);
      fillRect(img, cx - wr, wy - 3, wr * 2, 6, ac);
      fillRect(img, cx - 3, wy - wr, 6, wr * 2, ac);
      fillCircle(img, cx, wy, u * 0.12, DARK);
      fillCircle(img, cx, cy, u * 0.3, DARK);
      break;
    }
    case 'bracket': {
      const s = u * 2.6;
      fillPoly(img, [
        [cx - s / 2, cy + s / 2], [cx - s / 2, cy - s / 2],
        [cx - s * 0.1, cy - s / 2], [cx - s * 0.1, cy + s * 0.1],
        [cx + s / 2, cy + s * 0.1], [cx + s / 2, cy + s / 2],
      ], METAL_D);
      fillPoly(img, [
        [cx - s / 2 + 8, cy + s / 2 - 8], [cx - s / 2 + 8, cy - s / 2 + 8],
        [cx - s * 0.1 - 6, cy - s / 2 + 8], [cx - s * 0.1 - 6, cy + s * 0.1 + 6],
        [cx + s / 2 - 8, cy + s * 0.1 + 6], [cx + s / 2 - 8, cy + s / 2 - 8],
      ], METAL);
      fillCircle(img, cx - s * 0.32, cy - s * 0.28, u * 0.16, DARK);
      fillCircle(img, cx + s * 0.28, cy + s * 0.32, u * 0.16, DARK);
      break;
    }
    case 'gasket': {
      // 同名相邻对：两件造型完全一致，仅强调色（A 蓝 / B 橙）与身份文字不同
      const R = u * 1.55;
      fillCircle(img, cx, cy, R, [203, 213, 225]);
      strokeCircle(img, cx, cy, R, ac, Math.max(5, u * 0.22));
      strokeCircle(img, cx, cy, R * 0.72, METAL_D, 3);
      for (let i = 0; i < 8; i++) {
        const ang = (i / 8) * Math.PI * 2 + Math.PI / 8;
        fillCircle(img, cx + Math.cos(ang) * R * 0.86, cy + Math.sin(ang) * R * 0.86, u * 0.11, DARK);
      }
      fillCircle(img, cx, cy, R * 0.5, [238, 242, 247]);
      strokeCircle(img, cx, cy, R * 0.5, acD, 3);
      break;
    }
    case 'pin': {
      const L = u * 4.2, r = u * 0.34;
      fillRect(img, cx - L / 2 + r, cy - r, L - 2 * r, r * 2, METAL);
      fillCircle(img, cx - L / 2 + r, cy, r, METAL);
      fillCircle(img, cx + L / 2 - r, cy, r, METAL_D);
      fillRect(img, cx + L * 0.18, cy - r * 1.5, u * 0.22, r * 3, ac);
      break;
    }
    case 'coupling': {
      const w = u * 2.4, h = u * 1.8;
      fillRect(img, cx - w / 2, cy - h / 2, w, h, METAL_D);
      fillRect(img, cx - w / 2 + 5, cy - h / 2 + 5, w - 10, h - 10, METAL);
      fillRect(img, cx - u * 0.18, cy - h / 2 - u * 0.3, u * 0.36, h + u * 0.6, acD);
      fillCircle(img, cx - w * 0.28, cy, u * 0.3, DARK);
      fillCircle(img, cx + w * 0.28, cy, u * 0.3, DARK);
      for (let i = 0; i < 4; i++) fillCircle(img, cx - w * 0.3 + i * w * 0.2, cy - h / 2 + 8, u * 0.09, DARK);
      break;
    }
    case 'bushing': {
      const R = u * 1.3;
      fillCircle(img, cx, cy, R, METAL_D);
      fillCircle(img, cx, cy, R * 0.85, METAL);
      fillCircle(img, cx, cy, R * 0.45, DARK);
      strokeCircle(img, cx, cy, R * 0.45, ac, 5);
      strokeCircle(img, cx, cy, R * 0.85, [226, 232, 240], 2);
      break;
    }
    default: {
      fillRect(img, cx - u, cy - u, u * 2, u * 2, METAL);
    }
  }
  // 确定性的轻微拍摄杂点（合成照片质感，不影响身份/方向核验）
  const rnd2 = rnd || mulberry32(7);
  for (let i = 0; i < 260; i++) {
    const x = Math.floor(rnd2() * img.w), y = Math.floor(rnd2() * img.h);
    const i4 = (y * img.w + x) * 4;
    const d = (rnd2() - 0.5) * 26;
    img.buf[i4] = Math.max(0, Math.min(255, img.buf[i4] + d));
    img.buf[i4 + 1] = Math.max(0, Math.min(255, img.buf[i4 + 1] + d));
    img.buf[i4 + 2] = Math.max(0, Math.min(255, img.buf[i4 + 2] + d));
  }
}

// 读者方向场景（所有文字/标记在这个空间里都是“正的”）
export function renderReaderScene(spec) {
  const W = spec.narrow ? 1080 : 720;
  const H = spec.narrow ? 300 : 540;
  const img = makeImage(W, H);
  const rnd = mulberry32(spec.seed ?? 1);

  gradientBg(img, [232, 237, 245], [178, 188, 204]);
  // 工作台点阵
  for (let y = 30; y < H; y += 26) {
    for (let x = 26; x < W; x += 26) {
      if (((x + y) % 52) < 26) fillRect(img, x, y, 2, 2, [160, 172, 190]);
    }
  }
  // 照片外框
  strokeRect(img, 4, 4, W - 8, H - 8, [24, 32, 44], 8);

  const topBand = Math.round(H * 0.075);
  const botBand = topBand;
  // —— 顶部方向边带（品红 = 读者视角上边缘）——
  fillRect(img, 8, 8, W - 16, topBand - 4, [255, 46, 166]);
  fillRect(img, 8, 8 + topBand - 8, W - 16, 4, [120, 10, 70]);
  const ts = Math.max(10, Math.round(topBand * 0.42));
  for (const fx of [0.26, 0.5, 0.74]) {
    fillRect(img, Math.round(W * fx) - ts / 2, 8 + (topBand - 4 - ts) / 2, ts, ts, [255, 255, 255]);
  }
  const fsBand = Math.max(2, Math.round(topBand / 16));
  drawText(img, 'TOP', 16, 8 + (topBand - 4 - 7 * fsBand) / 2, fsBand, [255, 255, 255]);
  // 向上箭头
  const ax = W - 34, ay = 8 + (topBand - 4) / 2, as = topBand * 0.42;
  fillPoly(img, [[ax, ay - as], [ax - as * 0.7, ay + as * 0.2], [ax - as * 0.25, ay + as * 0.2],
    [ax - as * 0.25, ay + as], [ax + as * 0.25, ay + as], [ax + as * 0.25, ay + as * 0.2],
    [ax + as * 0.7, ay + as * 0.2]], [255, 255, 255]);

  // —— 底部方向边带（绿色 = 读者视角下边缘）——
  fillRect(img, 8, H - 8 - botBand + 4, W - 16, botBand - 4, [18, 183, 106]);
  fillRect(img, 8, H - 8 - botBand, W - 16, 4, [6, 95, 58]);
  for (const fx of [0.26, 0.5, 0.74]) {
    fillRect(img, Math.round(W * fx) - ts / 2, H - 8 - botBand + 4 + (botBand - 4 - ts) / 2, ts, ts, [255, 255, 255]);
  }
  drawText(img, 'BOTTOM', 16, H - 8 - botBand + 4 + (botBand - 4 - 7 * fsBand) / 2, fsBand, [255, 255, 255]);

  // 身份头带（左：槽位；右：图号。字号按可用宽度自适应，互不压盖）
  const hdrH = Math.round(H * 0.125);
  const hdrY = 8 + topBand;
  fillRect(img, 14, hdrY, W - 28, hdrH, [31, 41, 55]);
  fillRect(img, 14, hdrY, 6, hdrH, spec.accent);
  const slotEn = SLOT_LABEL_EN[spec.slot] || 'PHOTO';
  const fsH = Math.max(2, fitScale(slotEn, W * 0.34, hdrH - 12, 5));
  drawText(img, slotEn, 30, hdrY + (hdrH - 7 * fsH) / 2, fsH, [255, 255, 255]);
  const fsCode = Math.max(2, fitScale(spec.code, W * 0.44, hdrH - 10, 6));
  drawText(img, spec.code, W - 26, hdrY + (hdrH - 7 * fsCode) / 2, fsCode, [251, 191, 36], 'right');

  // 零件承托底板（mat）
  const footH = Math.round(H * 0.11);
  const matY = hdrY + hdrH + 12;
  const matH = H - 8 - botBand - footH - matY - 10;
  const matX = 22, matW = W - 44;
  fillRect(img, matX, matY, matW, matH, [248, 250, 252]);
  strokeRect(img, matX, matY, matW, matH, [148, 163, 184], 3);
  // 四角定位十字
  for (const [cx, cy] of [[matX + 14, matY + 14], [matX + matW - 14, matY + 14],
    [matX + 14, matY + matH - 14], [matX + matW - 14, matY + matH - 14]]) {
    fillRect(img, cx - 8, cy - 1, 16, 2, [100, 116, 139]);
    fillRect(img, cx - 1, cy - 8, 2, 16, [100, 116, 139]);
  }
  const u = Math.min(matW / 9.5, matH / 3.4);
  drawPart(img, spec.category, matX + matW / 2, matY + matH / 2, u, spec.accent, rnd);

  // EXIF 方向徽标：放在承托板右上角空白处（读者空间内文字始终正立）
  const o = spec.orientation || 1;
  const badge = `ORI:${o}`;
  const bs = Math.max(2, fitScale(badge, Math.min(190, matW * 0.28), Math.min(34, matH * 0.24), 3));
  const bw = textWidth(badge, bs) + 18, bh = 7 * bs + 12;
  const bx = matX + matW - bw - 10, by = matY + 10;
  fillRect(img, bx, by, bw, bh, spec.orientation !== 1 ? [220, 38, 38] : [71, 85, 105]);
  drawText(img, badge, bx + 9, by + 6, bs, [255, 255, 255]);

  // 页脚身份条（三段分别限定区域，统一取最小自适应字号）
  const footY = H - 8 - botBand - footH;
  fillRect(img, 14, footY, W - 28, footH, [51, 65, 85]);
  const footL = `WO ${spec.orderNo}`;
  const footC = `LOC ${spec.location}`;
  const footR = `SN ${spec.serial}`;
  const fsF = Math.max(2, Math.min(
    fitScale(footL, W * 0.30, footH - 8, 4),
    fitScale(footC, W * 0.38, footH - 8, 4),
    fitScale(footR, W * 0.30, footH - 8, 4),
  ));
  const fy = footY + (footH - 7 * fsF) / 2;
  drawText(img, footL, 26, fy, fsF, [226, 232, 240]);
  drawText(img, footC, W / 2, fy, fsF, [147, 197, 253], 'center');
  drawText(img, footR, W - 26, fy, fsF, [226, 232, 240], 'right');

  return img;
}

export function rotateRgba(img, degCW) {
  const { w, h, buf } = img;
  if (degCW === 0) return img;
  if (degCW === 180) {
    const out = makeImage(w, h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const si = (y * w + x) * 4, di = ((h - 1 - y) * w + (w - 1 - x)) * 4;
      out.buf[di] = buf[si]; out.buf[di + 1] = buf[si + 1];
      out.buf[di + 2] = buf[si + 2]; out.buf[di + 3] = 255;
    }
    return out;
  }
  const nw = degCW === 90 ? h : h; // 90/270 交换宽高
  const nh = w;
  const out = makeImage(nw, nh);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let dx, dy;
      if (degCW === 90) { dx = h - 1 - y; dy = x; }
      else { dx = y; dy = w - 1 - x; } // 270 CW
      const si = (y * w + x) * 4, di = (dy * nw + dx) * 4;
      out.buf[di] = buf[si]; out.buf[di + 1] = buf[si + 1];
      out.buf[di + 2] = buf[si + 2]; out.buf[di + 3] = 255;
    }
  }
  return out;
}

// ---------- PNG 编码（纯 Node，回退路径） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td), 0);
  return Buffer.concat([len, td, crc]);
}
export function encodePNG(img) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.w, 0); ihdr.writeUInt32BE(img.h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = img.w * 4;
  const raw = Buffer.alloc((stride + 1) * img.h);
  for (let y = 0; y < img.h; y++) {
    raw[y * (stride + 1)] = 0;
    img.buf.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- JPEG EXIF Orientation 注入 / 解析 ----------
export function injectExifOrientation(jpeg, orientation) {
  if (!Number.isInteger(orientation) || orientation === 1) return jpeg;
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('not a JPEG');
  const tiff = Buffer.alloc(26);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(0x002a, 2);
  tiff.writeUInt32LE(8, 4);                 // IFD0 偏移
  tiff.writeUInt16LE(1, 8);                 // IFD 条目数
  tiff.writeUInt16LE(0x0112, 10);           // Orientation tag
  tiff.writeUInt16LE(3, 12);                // type SHORT
  tiff.writeUInt32LE(1, 14);                // count
  tiff.writeUInt16LE(orientation, 18);       // value（低 2 字节）
  tiff.writeUInt32LE(0, 22);                // 下一 IFD
  const payload = Buffer.concat([Buffer.from('Exif\0\0', 'ascii'), tiff]);
  const seg = Buffer.alloc(4 + payload.length);
  seg[0] = 0xff; seg[1] = 0xe1;
  seg.writeUInt16BE(payload.length + 2, 2); // 段长度含长度字段自身
  payload.copy(seg, 4);
  return Buffer.concat([jpeg.subarray(0, 2), seg, jpeg.subarray(2)]);
}

export function parseExifOrientation(jpeg) {
  try {
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
    let p = 2;
    while (p < jpeg.length - 4) {
      if (jpeg[p] !== 0xff) { p++; continue; }
      const marker = jpeg[p + 1];
      if (marker === 0xda || marker === 0xd9) break;
      const len = jpeg.readUInt16BE(p + 2);
      if (marker === 0xe1 && jpeg.subarray(p + 4, p + 10).toString('ascii') === 'Exif\0\0') {
        const t = p + 10; // TIFF 数据起始（绝对偏移）
        const le = jpeg[t] === 0x49 && jpeg[t + 1] === 0x49;
        const rd16 = (abs) => (le ? jpeg.readUInt16LE(abs) : jpeg.readUInt16BE(abs));
        const rd32 = (abs) => (le ? jpeg.readUInt32LE(abs) : jpeg.readUInt32BE(abs));
        if (rd16(t + 2) !== 0x002a) return null;
        const ifdOff = rd32(t + 4);
        const n = rd16(t + ifdOff);
        for (let i = 0; i < n; i++) {
          const e = t + ifdOff + 2 + i * 12; // 条目绝对地址
          if (rd16(e) === 0x0112) return rd16(e + 8); // Orientation 值在 value 字段低 16 位
        }
        return 1;
      }
      p += 2 + len;
    }
  } catch { return null; }
  return null;
}

let _imChecked = null;
export function imageMagickAvailable() {
  if (_imChecked !== null) return _imChecked;
  try {
    execFileSync('convert', ['-version'], { stdio: 'ignore' });
    _imChecked = true;
  } catch { _imChecked = false; }
  return _imChecked;
}

function imJpegFromRgba(img, { maxDim = 0, quality = 88 } = {}) {
  const args = ['-size', `${img.w}x${img.h}`, '-depth', '8', 'rgba:-'];
  if (maxDim > 0) args.push('-resize', `${maxDim}x${maxDim}>`);
  args.push('-quality', String(quality), '-sampling-factor', '4:2:0', 'jpg:-');
  return execFileSync('convert', args, { input: img.buf, maxBuffer: 128 * 1024 * 1024 });
}

// 生成一张完整照片：返回最终原图字节（含 EXIF）、缩略图字节与方向元数据
export function producePhoto(spec) {
  const reader = renderReaderScene(spec);
  const orientation = READER_DEG_BY_ORIENTATION[spec.orientation] != null ? spec.orientation : 1;
  const storedDeg = STORED_ROTATE_BY_ORIENTATION[orientation] ?? 0;
  const stored = rotateRgba(reader, storedDeg);
  const readerRotationDeg = READER_DEG_BY_ORIENTATION[orientation] ?? 0;

  let image, ext = 'jpg';
  if (imageMagickAvailable()) {
    const rawJpeg = imJpegFromRgba(stored, { quality: 88 });
    image = injectExifOrientation(rawJpeg, orientation);
  } else {
    image = encodePNG(stored);
    ext = 'png';
  }
  let thumb;
  try {
    thumb = imJpegFromRgba(reader, { maxDim: 260, quality: 82 });
  } catch {
    const th = downscaleNearest(reader, 260);
    thumb = encodePNG(th);
  }
  return {
    image, thumb, ext,
    sha256: sha256(image),
    thumbSha256: sha256(thumb),
    width: stored.w, height: stored.h,           // 实际编码像素（含方向存储）
    readerWidth: reader.w, readerHeight: reader.h,
    exifOrientation: orientation, readerRotationDeg,
  };
}

function downscaleNearest(img, maxDim) {
  const k = Math.min(1, maxDim / Math.max(img.w, img.h));
  const w = Math.max(1, Math.round(img.w * k)), h = Math.max(1, Math.round(img.h * k));
  const out = makeImage(w, h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const sx = Math.min(img.w - 1, Math.floor(x / k)), sy = Math.min(img.h - 1, Math.floor(y / k));
    const si = (sy * img.w + sx) * 4, di = (y * w + x) * 4;
    img.buf.copy(out.buf, di, si, si + 4);
  }
  return out;
}

// 供 Node 侧方向核验：用 ImageMagick -auto-orient 解码后采样顶/底边带颜色
export function verifyOrientationByDecode(jpegBuf, orientation) {
  if (!imageMagickAvailable()) return { available: false };
  const out = execFileSync('convert', ['jpg:-', '-auto-orient', 'rgba:-'], {
    input: jpegBuf, maxBuffer: 128 * 1024 * 1024,
  });
  // -auto-orient 输出尺寸需要从 EXIF/文件推断；这里调用方传入 readerWidth/Height
  return { rgba: out };
}
