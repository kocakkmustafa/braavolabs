/**
 * A QR code (ISO/IEC 18004) for a short text: bytes, correction level L, versions 1 to 20. Drawn here in the browser,
 * because the text it is used for is a secret that no service may see (GUV-01).
 */
const CHECK_BYTES = [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28];
const BLOCKS = [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8];

/** Places of the alignment patterns, the same for both directions. */
function alignment(version: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  return [6, ...Array.from({ length: count - 1 }, (_, i) => version * 4 + 10 - (count - 2 - i) * step)];
}

/** Bits left for data and correction in this version. */
function capacity(version: number): number {
  const align = version === 1 ? 0 : Math.floor(version / 7) + 2;
  const patterns = align ? (25 * align - 10) * align - 55 : 0;
  return (16 * version + 128) * version + 64 - patterns - (version >= 7 ? 36 : 0);
}

const times = (x: number, y: number) => {
  let z = 0;
  for (let i = 7; i >= 0; i--) z = (z << 1) ^ ((z >>> 7) * 0x11d) ^ (((y >>> i) & 1) * x);
  return z;
};

function checkBytes(data: number[], degree: number): number[] {
  const divisor = [...Array<number>(degree - 1).fill(0), 1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) divisor[j] = times(divisor[j], root) ^ (divisor[j + 1] ?? 0);
    root = times(root, 2);
  }
  const rest = Array<number>(degree).fill(0);
  for (const byte of data) {
    const factor = byte ^ rest.shift()!;
    rest.push(0);
    divisor.forEach((d, i) => { rest[i] ^= times(d, factor); });
  }
  return rest;
}

/** Data and correction bytes in the order in which they are drawn. */
function codewords(bytes: Uint8Array, version: number): number[] {
  const total = Math.floor(capacity(version) / 8);
  const [check, blocks] = [CHECK_BYTES[version - 1], BLOCKS[version - 1]];
  const room = total - check * blocks;
  const bits: number[] = [];
  const add = (value: number, length: number) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  add(4, 4);
  add(bytes.length, version < 10 ? 8 : 16);
  bytes.forEach((byte) => add(byte, 8));
  add(0, Math.min(4, room * 8 - bits.length));
  add(0, (8 - (bits.length % 8)) % 8);
  const data = Array.from({ length: bits.length / 8 }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8).join(""), 2));
  for (let pad = 0xec; data.length < room; pad ^= 0xec ^ 0x11) data.push(pad);
  const short = blocks - (total % blocks);
  const length = Math.floor(total / blocks) - check;
  let from = 0;
  const parts = Array.from({ length: blocks }, (_, i) => data.slice(from, (from += length + (i < short ? 0 : 1))));
  const checks = parts.map((part) => checkBytes(part, check));
  const out: number[] = [];
  for (let i = 0; i <= length; i++) for (const part of parts) if (i < part.length) out.push(part[i]);
  for (let i = 0; i < check; i++) for (const part of checks) out.push(part[i]);
  return out;
}

const MASKS: Array<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0, (_x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function penalty(m: boolean[][]): number {
  const size = m.length;
  let sum = 0;
  let dark = 0;
  for (const line of [...m, ...m[0].map((_, x) => m.map((row) => row[x]))]) {
    const text = line.map((d) => (d ? 1 : 0)).join("");
    for (const run of text.match(/0{5,}|1{5,}/g) ?? []) sum += run.length - 2;
    for (let i = 0; i + 11 <= size; i++) if (["10111010000", "00001011101"].includes(text.slice(i, i + 11))) sum += 40;
  }
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (m[y][x]) dark++;
    if (x && y && m[y][x] === m[y - 1][x] && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x - 1]) sum += 3;
  }
  return sum + Math.floor(Math.abs(dark * 20 - size * size * 10) / (size * size)) * 10;
}

/** Rows of modules, true is dark, without the quiet border of four. Null: the text is too long. */
export function qrModules(text: string): boolean[][] | null {
  const bytes = new TextEncoder().encode(text);
  const version = BLOCKS.findIndex((blocks, i) =>
    Math.floor(capacity(i + 1) / 8) - CHECK_BYTES[i] * blocks >= bytes.length + (i + 1 < 10 ? 2 : 3)) + 1;
  if (!version) return null;
  const size = version * 4 + 17;
  const grid: Array<Array<boolean | null>> = Array.from({ length: size }, () => Array<boolean | null>(size).fill(null));
  const set = (x: number, y: number, dark: boolean) => { if (grid[y]?.[x] !== undefined) grid[y][x] = dark; };
  const square = (cx: number, cy: number, reach: number, light: number[]) => {
    for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++)
      set(cx + dx, cy + dy, !light.includes(Math.max(Math.abs(dx), Math.abs(dy))));
  };
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) square(x, y, 4, [2, 4]);
  const places = alignment(version);
  const last = places.length - 1;
  places.forEach((x, i) => places.forEach((y, j) => {
    if (!((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0))) square(x, y, 2, [1]);
  }));
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const [a, b, dark] = [size - 11 + (i % 3), Math.floor(i / 3), ((bits >>> i) & 1) === 1];
      set(a, b, dark);
      set(b, a, dark);
    }
  }
  const format = (mask: number) => {
    const data = (1 << 3) | mask; // 1: correction level L
    let rest = data;
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((data << 10) | rest) ^ 0x5412;
    const bit = (i: number) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i < 15; i++) {
      if (i < 8) { set(8, i < 6 ? i : i + 1, bit(i)); set(size - 1 - i, 8, bit(i)); }
      else { set(i === 8 ? 7 : 14 - i, 8, bit(i)); set(8, size - 15 + i, bit(i)); }
    }
    set(8, size - 8, true);
  };
  format(0); // keeps the places free
  const free = grid.map((row) => row.map((cell) => cell === null));
  const words = codewords(bytes, version);
  let at = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) for (const x of [right, right - 1]) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
      if (!free[y][x]) continue;
      grid[y][x] = ((words[at >>> 3] ?? 0) >>> (7 - (at & 7)) & 1) === 1;
      at++;
    }
  }
  let best: boolean[][] | null = null;
  let least = Infinity;
  MASKS.forEach((mask, i) => {
    format(i);
    const drawn = grid.map((row, y) => row.map((cell, x) => (cell === true) !== (free[y][x] && mask(x, y))));
    const cost = penalty(drawn);
    if (cost < least) [best, least] = [drawn, cost];
  });
  return best;
}

/** The dark modules as one path; the drawing is `size + 8` wide, with the quiet border. */
export function qrPath(text: string): { path: string; width: number } | null {
  const modules = qrModules(text);
  if (!modules) return null;
  const path = modules.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x + 4} ${y + 4}h1v1h-1z`] : []))).join("");
  return { path, width: modules.length + 8 };
}
