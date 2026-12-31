/**
 * A QR code (ISO/IEC 18004) for an address: bytes only, error correction M, versions 1 to 25, which is up
 * to 997 bytes. The setup page may load nothing from elsewhere, and this is all it needs of a library.
 */

/** Codewords for error correction in each block, and the number of blocks, for each version from 1. */
const EC_PER_BLOCK = [
  10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28,
  28,
];
const BLOCKS = [
  1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21,
];
/** The two bits of level M in the format information. */
const LEVEL = 0;

type Grid = (boolean | undefined)[][];

/** Where the small squares are, on both axes. */
const alignment = (version: number): number[] => {
  if (version === 1) {
    return [];
  }
  const count = Math.floor(version / 7) + 2;
  const last = version * 4 + 10;
  const step = Math.ceil((last - 6) / (count - 1) / 2) * 2;
  return [6, ...Array.from({ length: count - 1 }, (_, i) => last - (count - 2 - i) * step)];
};

/** Codewords of a version, data and correction together. */
const codewords = (version: number): number => {
  const squares = alignment(version).length;
  const alignmentModules = version === 1 ? 0 : (25 * squares - 10) * squares - 55;
  const modules = (16 * version + 128) * version + 64 - alignmentModules;
  return Math.floor((modules - (version >= 7 ? 36 : 0)) / 8);
};

const multiply = (a: number, b: number): number => {
  let product = 0;
  for (let i = 7; i >= 0; i--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((b >>> i) & 1) * a;
  }
  return product;
};

/** Reed-Solomon: the remainder of the data, for `length` codewords. */
const correction = (data: readonly number[], length: number): number[] => {
  const divisor = [...Array(length - 1).fill(0), 1] as number[];
  let root = 1;
  for (let i = 0; i < length; i++) {
    for (let j = 0; j < length; j++) {
      divisor[j] = multiply(divisor[j] as number, root) ^ (divisor[j + 1] ?? 0);
    }
    root = multiply(root, 2);
  }
  const rest = Array(length).fill(0) as number[];
  for (const byte of data) {
    const factor = byte ^ (rest.shift() as number);
    rest.push(0);
    for (const [i, d] of divisor.entries()) {
      rest[i] = (rest[i] as number) ^ multiply(d, factor);
    }
  }
  return rest;
};

/** The codewords in the order they are drawn, or undefined if the text is too long. */
const encode = (text: string): { version: number; bytes: number[] } | undefined => {
  const data = [...new TextEncoder().encode(text)];
  const room = (v: number) =>
    codewords(v) - (EC_PER_BLOCK[v - 1] as number) * (BLOCKS[v - 1] as number);
  const version = BLOCKS.findIndex((_, i) => data.length + (i < 9 ? 2 : 3) <= room(i + 1)) + 1;
  if (version === 0) {
    return undefined;
  }
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) {
      bits.push((value >>> i) & 1);
    }
  };
  push(0b0100, 4);
  push(data.length, version < 10 ? 8 : 16);
  for (const byte of data) {
    push(byte, 8);
  }
  push(0, 4);
  const filled = Array.from({ length: Math.ceil(bits.length / 8) }, (_, i) =>
    bits.slice(8 * i, 8 * i + 8).reduce((byte, bit) => (byte << 1) | bit, 0),
  );
  for (let pad = 0xec; filled.length < room(version); pad ^= 0xec ^ 0x11) {
    filled.push(pad);
  }

  const count = BLOCKS[version - 1] as number;
  const short = Math.floor(filled.length / count);
  const longer = filled.length % count;
  let at = 0;
  const blocks = Array.from({ length: count }, (_, i) => {
    const block = filled.slice(at, at + short + (i >= count - longer ? 1 : 0));
    at += block.length;
    return block;
  });
  const woven = (parts: number[][]): number[] =>
    Array.from({ length: Math.max(...parts.map((p) => p.length)) }, (_, i) =>
      parts.flatMap((p) => (i < p.length ? [p[i] as number] : [])),
    ).flat();
  const ec = blocks.map((b) => correction(b, EC_PER_BLOCK[version - 1] as number));
  return { version, bytes: [...woven(blocks), ...woven(ec)] };
};

const MASKS: ((x: number, y: number) => number)[] = [
  (x, y) => (x + y) % 2,
  (_x, y) => y % 2,
  (x) => x % 3,
  (x, y) => (x + y) % 3,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2,
  (x, y) => ((x * y) % 2) + ((x * y) % 3),
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2,
];

/** The value with the check bits of its BCH code behind it. */
const checked = (value: number, length: number, generator: number): number => {
  let rest = value;
  for (let i = 0; i < length; i++) {
    rest = (rest << 1) ^ ((rest >>> (length - 1)) * generator);
  }
  return (value << length) | rest;
};

/** The two copies of level and mask. */
const drawFormat = (grid: Grid, mask: number): void => {
  const size = grid.length;
  const bits = checked((LEVEL << 3) | mask, 10, 0x537) ^ 0x5412;
  const set = (x: number, y: number, i: number) => {
    (grid[y] as boolean[])[x] = ((bits >>> i) & 1) === 1;
  };
  for (let i = 0; i < 15; i++) {
    // Around the corner at the top left, past the line of dots.
    const [a, b] = i < 8 ? [8, i < 6 ? i : i + 1] : [i === 8 ? 7 : 14 - i, 8];
    set(a, b, i);
    if (i < 8) {
      set(size - 1 - i, 8, i);
    } else {
      set(8, size - 15 + i, i);
    }
  }
  (grid[size - 8] as boolean[])[8] = true;
};

/** Everything but the data. */
const frame = (version: number): Grid => {
  const size = version * 4 + 17;
  const grid: Grid = Array.from({ length: size }, () => Array(size).fill(undefined));
  const set = (x: number, y: number, dark: boolean) => {
    const row = grid[y];
    if (row && x >= 0 && x < size) {
      row[x] = dark;
    }
  };
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  const square = (cx: number, cy: number, radius: number, light: readonly number[]) => {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        set(cx + dx, cy + dy, !light.includes(Math.max(Math.abs(dx), Math.abs(dy))));
      }
    }
  };
  for (const [x, y] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    square(x, y, 4, [2, 4]);
  }
  const places = alignment(version);
  const last = places.at(-1);
  for (const x of places) {
    for (const y of places) {
      const corner = (x === 6 && y === 6) || (x === 6 && y === last) || (x === last && y === 6);
      if (!corner) {
        square(x, y, 2, [1]);
      }
    }
  }
  drawFormat(grid, 0);
  if (version >= 7) {
    const bits = checked(version, 12, 0x1f25);
    for (let i = 0; i < 18; i++) {
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
      set(a, b, ((bits >>> i) & 1) === 1);
      set(b, a, ((bits >>> i) & 1) === 1);
    }
  }
  return grid;
};

/** How hard it is to read, by the four rules of the standard. */
const penalty = (rows: boolean[][]): number => {
  const size = rows.length;
  const columns = rows.map((_, x) => rows.map((row) => row[x] as boolean));
  let sum = 0;
  for (const line of [...rows, ...columns]) {
    const text = line.map((dark) => (dark ? "1" : "0")).join("");
    for (const run of text.match(/0{5,}|1{5,}/g) ?? []) {
      sum += run.length - 2;
    }
    sum += 40 * [...text.matchAll(/(?=10111010000|00001011101)/g)].length;
  }
  for (let y = 1; y < size; y++) {
    for (let x = 1; x < size; x++) {
      const here = rows[y]?.[x];
      if (here === rows[y - 1]?.[x] && here === rows[y]?.[x - 1] && here === rows[y - 1]?.[x - 1]) {
        sum += 3;
      }
    }
  }
  const dark = rows.flat().filter(Boolean).length;
  return sum + 10 * Math.floor(Math.abs((dark * 100) / size ** 2 - 50) / 5);
};

/** The rows of the code, true for dark, without the light border. Undefined if the text is too long. */
export const qrCode = (text: string): boolean[][] | undefined => {
  const encoded = encode(text);
  if (!encoded) {
    return undefined;
  }
  const { version, bytes } = encoded;
  const empty = frame(version);
  const size = empty.length;
  const bits = bytes.flatMap((byte) => Array.from({ length: 8 }, (_, i) => (byte >>> (7 - i)) & 1));
  // Two columns at a time from the right, up and down in turn, past the line of dots.
  const path: [number, number][] = [];
  for (let right = size - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) {
      right--;
    }
    for (let i = 0; i < size; i++) {
      const y = up ? size - 1 - i : i;
      for (const x of [right, right - 1]) {
        if (empty[y]?.[x] === undefined) {
          path.push([x, y]);
        }
      }
    }
  }
  const candidates = MASKS.map((mask, number) => {
    const grid = empty.map((row) => [...row]);
    for (const [i, [x, y]] of path.entries()) {
      (grid[y] as boolean[])[x] = (bits[i] === 1) !== (mask(x, y) === 0);
    }
    drawFormat(grid, number);
    return grid as boolean[][];
  });
  return candidates.reduce((best, next) => (penalty(next) < penalty(best) ? next : best));
};

/** The light border that readers need. */
const BORDER = 4;

/** Always dark on white, also on a dark page: some readers want it so. */
export const qrSvg = (text: string, label: string): string => {
  const rows = qrCode(text);
  if (!rows) {
    return "";
  }
  const size = rows.length + 2 * BORDER;
  const path = rows
    .flatMap((row, y) =>
      row.flatMap((dark, x) => (dark ? [`M${x + BORDER} ${y + BORDER}h1v1h-1z`] : [])),
    )
    .join("");
  return `<svg class="qr" role="img" aria-label="${label}" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><path fill="#fff" d="M0 0h${size}v${size}H0z"/><path fill="#000" d="${path}"/></svg>`;
};

/** For a terminal: two rows in one line, black on white whatever its colours are. */
export const qrText = (text: string): string[] => {
  const rows = qrCode(text);
  if (!rows) {
    return [];
  }
  const size = rows.length + 2 * BORDER;
  const dark = (x: number, y: number) => rows[y - BORDER]?.[x - BORDER] === true;
  return Array.from({ length: Math.ceil(size / 2) }, (_, i) => {
    const line = Array.from({ length: size }, (_x, x) => {
      const [above, below] = [dark(x, 2 * i), dark(x, 2 * i + 1)];
      return above ? (below ? "█" : "▀") : below ? "▄" : " ";
    });
    return `\u001b[30;107m${line.join("")}\u001b[0m`;
  });
};
