/* Local QR encoder for authenticator otpauth URIs. Byte mode, ECC M, versions 1-10.
   No network, no third-party script. */
(() => {
  "use strict";

  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (() => {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  const mul = (a, b) => (a && b) ? EXP[LOG[a] + LOG[b]] : 0;

  // ECC M: [ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
  const ECC_M = [
    null,
    [10, 1, 16, 0, 0],
    [16, 1, 28, 0, 0],
    [26, 1, 44, 0, 0],
    [18, 2, 32, 0, 0],
    [24, 2, 43, 0, 0],
    [16, 4, 27, 0, 0],
    [18, 4, 31, 0, 0],
    [22, 2, 38, 2, 39],
    [22, 3, 36, 2, 37],
    [26, 4, 43, 1, 44],
  ];
  const ALIGN = [
    [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
    [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  ];

  function dataCapacity(version) {
    const [, g1, d1, g2, d2] = ECC_M[version];
    return g1 * d1 + g2 * d2;
  }

  function rsGenerator(ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(poly.length + 1).fill(0);
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= mul(poly[j], EXP[i]);
      }
      poly = next;
    }
    return poly;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGenerator(ecLen);
    const ecc = new Array(ecLen).fill(0);
    for (const b of data) {
      const factor = b ^ ecc[0];
      ecc.shift();
      ecc.push(0);
      if (!factor) continue;
      for (let i = 0; i < ecLen; i++) ecc[i] ^= mul(gen[i + 1], factor);
    }
    return ecc;
  }

  function utf8Bytes(text) {
    const out = [];
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
      else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    return out;
  }
  function utf8Text(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; ) {
      const b = bytes[i++];
      if (b < 0x80) out += String.fromCharCode(b);
      else if (b < 0xe0) out += String.fromCharCode(((b & 31) << 6) | (bytes[i++] & 63));
      else if (b < 0xf0) out += String.fromCharCode(((b & 15) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63));
      else {
        const cp = ((b & 7) << 18) | ((bytes[i++] & 63) << 12) | ((bytes[i++] & 63) << 6) | (bytes[i++] & 63);
        out += String.fromCodePoint(cp);
      }
    }
    return out;
  }

  function chooseVersion(nbytes) {
    for (let v = 1; v <= 10; v++) {
      const lenBits = v < 10 ? 8 : 16;
      const need = 4 + lenBits + nbytes * 8 + 4;
      if (need <= dataCapacity(v) * 8) return v;
    }
    throw new Error("That authenticator URI is too long for a local QR code.");
  }

  function encodeData(text, version) {
    const bytes = utf8Bytes(text);
    const bits = [];
    const push = (value, n) => { for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
    push(0b0100, 4);
    push(bytes.length, version < 10 ? 8 : 16);
    for (const b of bytes) push(b, 8);
    const cap = dataCapacity(version) * 8;
    const term = Math.min(4, cap - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      data.push(b);
    }
    const pads = [0xec, 0x11];
    let p = 0;
    while (data.length < dataCapacity(version)) data.push(pads[p++ % 2]);
    return data;
  }

  function interleave(data, version) {
    const [ecLen, g1, d1, g2, d2] = ECC_M[version];
    const blocks = [];
    let offset = 0;
    for (let i = 0; i < g1; i++) { const slice = data.slice(offset, offset + d1); offset += d1; blocks.push({ data: slice, ecc: rsEncode(slice, ecLen) }); }
    for (let i = 0; i < g2; i++) { const slice = data.slice(offset, offset + d2); offset += d2; blocks.push({ data: slice, ecc: rsEncode(slice, ecLen) }); }
    const out = [];
    const maxData = Math.max(d1, d2);
    for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]);
    for (let i = 0; i < ecLen; i++) for (const b of blocks) out.push(b.ecc[i]);
    return out;
  }

  function sizeOf(version) { return 21 + (version - 1) * 4; }

  function reservedMask(version) {
    const n = sizeOf(version);
    const reserved = Array.from({ length: n }, () => Array(n).fill(false));
    const mark = (r, c) => { if (r >= 0 && c >= 0 && r < n && c < n) reserved[r][c] = true; };
    const finder = (r0, c0) => { for (let r = -1; r <= 7; r++) for (let c = -1; c <= 7; c++) mark(r0 + r, c0 + c); };
    finder(0, 0); finder(0, n - 7); finder(n - 7, 0);
    for (let i = 0; i < n; i++) { mark(6, i); mark(i, 6); }
    for (const r of ALIGN[version]) for (const c of ALIGN[version]) {
      if ((r < 9 && c < 9) || (r < 9 && c > n - 10) || (r > n - 10 && c < 9)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) mark(r + dr, c + dc);
    }
    for (let i = 0; i < 9; i++) { mark(8, i); mark(i, 8); }
    for (let i = 0; i < 8; i++) { mark(8, n - 1 - i); mark(n - 1 - i, 8); }
    mark(n - 8, 8);
    if (version >= 7) {
      for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) { mark(i, n - 11 + j); mark(n - 11 + j, i); }
    }
    return reserved;
  }

  function placeFinders(mod, n) {
    const draw = (r0, c0) => {
      for (let r = 0; r < 7; r++) for (let c = 0; c < 7; c++) {
        const edge = r === 0 || c === 0 || r === 6 || c === 6;
        const core = r >= 2 && r <= 4 && c >= 2 && c <= 4;
        mod[r0 + r][c0 + c] = edge || core;
      }
    };
    draw(0, 0); draw(0, n - 7); draw(n - 7, 0);
  }

  function placeAlign(mod, version) {
    const n = sizeOf(version);
    for (const r of ALIGN[version]) for (const c of ALIGN[version]) {
      if ((r < 9 && c < 9) || (r < 9 && c > n - 10) || (r > n - 10 && c < 9)) continue;
      for (let dr = -2; dr <= 2; dr++) for (let dc = -2; dc <= 2; dc++) {
        const d = Math.max(Math.abs(dr), Math.abs(dc));
        mod[r + dr][c + dc] = d !== 1;
      }
    }
  }

  function placeTiming(mod, n) {
    for (let i = 8; i < n - 8; i++) { mod[6][i] = i % 2 === 0; mod[i][6] = i % 2 === 0; }
  }

  function maskFn(id, r, c) {
    switch (id) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return (r * c) % 2 + (r * c) % 3 === 0;
      case 6: return ((r * c) % 2 + (r * c) % 3) % 2 === 0;
      default: return ((r + c) % 2 + (r * c) % 3) % 2 === 0;
    }
  }

  function formatBits(mask) {
    // ECC M is 00, then mask, then BCH.
    let data = (0b00 << 3) | mask;
    let bits = data << 10;
    const gen = 0b10100110111;
    for (let i = 14; i >= 10; i--) if ((bits >>> i) & 1) bits ^= gen << (i - 10);
    return ((data << 10) | bits) ^ 0b101010000010010;
  }

  function versionBits(version) {
    let bits = version << 12;
    const gen = 0b1111100100101;
    for (let i = 17; i >= 12; i--) if ((bits >>> i) & 1) bits ^= gen << (i - 12);
    return (version << 12) | bits;
  }

  function placeFormat(mod, n, mask) {
    const bits = formatBits(mask);
    const get = (i) => ((bits >>> (14 - i)) & 1) === 1;
    for (let i = 0; i <= 5; i++) mod[8][i] = get(i);
    mod[8][7] = get(6);
    mod[8][8] = get(7);
    mod[7][8] = get(8);
    for (let i = 9; i <= 14; i++) mod[14 - i][8] = get(i);
    for (let i = 0; i <= 7; i++) mod[n - 1 - i][8] = get(i);
    for (let i = 8; i <= 14; i++) mod[8][n - 15 + i] = get(i);
    mod[n - 8][8] = true;
  }

  function placeVersion(mod, n, version) {
    if (version < 7) return;
    const bits = versionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) === 1;
      const r = Math.floor(i / 3), c = i % 3;
      mod[r][n - 11 + c] = bit;
      mod[n - 11 + c][r] = bit;
    }
  }

  function placeData(mod, reserved, codewords) {
    const n = mod.length;
    const bits = [];
    for (const b of codewords) for (let i = 7; i >= 0; i--) bits.push((b >>> i) & 1);
    let k = 0, up = true;
    for (let col = n - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let i = 0; i < n; i++) {
        const row = up ? n - 1 - i : i;
        for (const c of [col, col - 1]) {
          if (reserved[row][c]) continue;
          mod[row][c] = k < bits.length ? bits[k++] === 1 : false;
        }
      }
      up = !up;
    }
  }

  function applyMask(mod, reserved, mask) {
    const n = mod.length;
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      if (!reserved[r][c] && maskFn(mask, r, c)) mod[r][c] = !mod[r][c];
    }
  }

  function penalty(mod) {
    const n = mod.length;
    let score = 0;
    const runScore = (line) => {
      let run = 1, s = 0;
      for (let i = 1; i < n; i++) {
        if (line[i] === line[i - 1]) run++;
        else { if (run >= 5) s += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) s += 3 + (run - 5);
      return s;
    };
    for (let r = 0; r < n; r++) score += runScore(mod[r]);
    for (let c = 0; c < n; c++) score += runScore(mod.map(row => row[c]));
    for (let r = 0; r < n - 1; r++) for (let c = 0; c < n - 1; c++) {
      const v = mod[r][c];
      if (v === mod[r][c + 1] && v === mod[r + 1][c] && v === mod[r + 1][c + 1]) score += 3;
    }
    const finder = [true, false, true, true, true, false, true, false, false, false, false];
    const finderRev = finder.slice().reverse();
    const has = (line, i, pat) => pat.every((v, k) => line[i + k] === v);
    for (let r = 0; r < n; r++) for (let c = 0; c <= n - 11; c++) {
      if (has(mod[r], c, finder) || has(mod[r], c, finderRev)) score += 40;
    }
    for (let c = 0; c < n; c++) {
      const col = mod.map(row => row[c]);
      for (let r = 0; r <= n - 11; r++) if (has(col, r, finder) || has(col, r, finderRev)) score += 40;
    }
    let dark = 0;
    for (const row of mod) for (const v of row) if (v) dark++;
    score += Math.floor(Math.abs(dark * 100 / (n * n) - 50) / 5) * 10;
    return score;
  }

  function clone(mod) { return mod.map(row => row.slice()); }

  function build(text) {
    const version = chooseVersion(utf8Bytes(text).length);
    const n = sizeOf(version);
    const reserved = reservedMask(version);
    const base = Array.from({ length: n }, () => Array(n).fill(false));
    placeFinders(base, n);
    placeAlign(base, version);
    placeTiming(base, n);
    placeData(base, reserved, interleave(encodeData(text, version), version));
    let best = null, bestScore = Infinity, bestMask = 0;
    for (let mask = 0; mask < 8; mask++) {
      const mod = clone(base);
      applyMask(mod, reserved, mask);
      placeFormat(mod, n, mask);
      placeVersion(mod, n, version);
      const score = penalty(mod);
      if (score < bestScore) { bestScore = score; best = mod; bestMask = mask; }
    }
    return { version, size: n, mask: bestMask, modules: best };
  }

  function decode(qr) {
    const mod = clone(qr.modules);
    const n = qr.size;
    const version = (n - 17) / 4;
    const reserved = reservedMask(version);
    const format = (() => {
      const bits = [];
      for (let i = 0; i <= 5; i++) bits.push(mod[8][i] ? 1 : 0);
      bits.push(mod[8][7] ? 1 : 0, mod[8][8] ? 1 : 0, mod[7][8] ? 1 : 0);
      for (let i = 9; i <= 14; i++) bits.push(mod[14 - i][8] ? 1 : 0);
      let value = 0;
      for (const b of bits) value = (value << 1) | b;
      value ^= 0b101010000010010;
      return (value >>> 10) & 0b11111;
    })();
    const mask = format & 0b111;
    applyMask(mod, reserved, mask);
    const bits = [];
    let up = true;
    for (let col = n - 1; col > 0; col -= 2) {
      if (col === 6) col--;
      for (let i = 0; i < n; i++) {
        const row = up ? n - 1 - i : i;
        for (const c of [col, col - 1]) {
          if (!reserved[row][c]) bits.push(mod[row][c] ? 1 : 0);
        }
      }
      up = !up;
    }
    const codewords = [];
    for (let i = 0; i + 7 < bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      codewords.push(b);
    }
    const [ecLen, g1, d1, g2, d2] = ECC_M[version];
    const blocks = [];
    for (let i = 0; i < g1; i++) blocks.push({ data: [], ecc: [], d: d1 });
    for (let i = 0; i < g2; i++) blocks.push({ data: [], ecc: [], d: d2 });
    let k = 0;
    const maxData = Math.max(d1, d2);
    for (let i = 0; i < maxData; i++) for (const b of blocks) if (i < b.d) b.data.push(codewords[k++]);
    for (let i = 0; i < ecLen; i++) for (const b of blocks) b.ecc.push(codewords[k++]);
    const data = blocks.flatMap(b => b.data);
    const dataBits = [];
    for (const b of data) for (let i = 7; i >= 0; i--) dataBits.push((b >>> i) & 1);
    let p = 0;
    const take = (w) => { let v = 0; for (let i = 0; i < w; i++) v = (v << 1) | dataBits[p++]; return v; };
    const mode = take(4);
    if (mode !== 0b0100) throw new Error("expected byte mode");
    const len = take(version < 10 ? 8 : 16);
    const out = [];
    for (let i = 0; i < len; i++) out.push(take(8));
    return utf8Text(out);
  }

  function svg(text) {
    const qr = build(text);
    const n = qr.size, quiet = 4, dim = n + quiet * 2;
    let path = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      if (qr.modules[r][c]) path += `M${c + quiet} ${r + quiet}h1v1h-1z`;
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" role="img" aria-label="Authenticator QR code"><rect width="${dim}" height="${dim}" fill="#fff"/><path fill="#000" d="${path}"/></svg>`;
  }

  globalThis.NXTQr = { build, decode, svg };
})();
