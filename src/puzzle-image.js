import { DIGITS } from "./board.js";

const MAX_SIDE = 1200;
const GLYPH_WIDTH = 20;
const GLYPH_HEIGHT = 28;
const MIN_CELL = 13;

function raster(width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

// Subtract a local background so a moderate shadow does not erase the grid or digits.
function localContrast({ data, width, height }) {
  const stride = width + 1;
  const integral = new Uint32Array(stride * (height + 1));
  const gray = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    let sum = 0;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const p = i * 4;
      gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
      sum += gray[i];
      integral[(y + 1) * stride + x + 1] = sum + integral[y * stride + x + 1];
    }
  }
  const contrast = new Int16Array(gray.length);
  const radius = Math.max(5, Math.round(Math.min(width, height) / 56));
  for (let y = 0; y < height; y++) {
    const top = Math.max(0, y - radius);
    const bottom = Math.min(height, y + radius + 1);
    for (let x = 0; x < width; x++) {
      const left = Math.max(0, x - radius);
      const right = Math.min(width, x + radius + 1);
      const sum = integral[bottom * stride + right] - integral[top * stride + right] -
        integral[bottom * stride + left] + integral[top * stride + left];
      contrast[y * width + x] = sum / ((right - left) * (bottom - top)) - gray[y * width + x];
    }
  }
  return contrast;
}

function linePeaks(contrast, width, height, vertical, polarity) {
  const length = vertical ? height : width;
  const lines = [];
  let band;
  for (let at = 0; at < (vertical ? width : height); at++) {
    let start = -1;
    let last = -4;
    let from = 0;
    let to = 0;
    let strength = 0;
    for (let along = 0; along < length; along++) {
      const i = vertical ? along * width + at : at * width + along;
      const ink = contrast[i] * polarity;
      if (ink < 15) continue;
      if (start < 0 || along - last > 4) start = along;
      last = along;
      if (last - start > to - from) {
        from = start;
        to = last;
        strength = ink;
      }
    }
    const span = to - from;
    if (span < MIN_CELL * 8) {
      band = undefined;
      continue;
    }
    const score = span * (1 + Math.min(strength, 120) / 180);
    if (!band) {
      band = { at, from, to, score, first: at, last: at };
      lines.push(band);
    } else if (score > band.score) {
      Object.assign(band, { at, from, to, score, first: at, last: at });
    } else if (score >= band.score * 0.94) {
      band.last = at;
      band.at = Math.round((band.first + band.last) / 2);
    }
  }
  return lines.sort((a, b) => b.score - a.score).slice(0, 54).sort((a, b) => a.at - b.at);
}

function gridAxes(peaks) {
  const axes = [];
  for (let a = 0; a < peaks.length - 7; a++) {
    for (let b = a + 7; b < peaks.length; b++) {
      const start = peaks[a].at;
      const span = peaks[b].at - start;
      const gap = span / 9;
      if (gap < MIN_CELL) continue;
      const lines = [peaks[a]];
      let score = 2;
      for (let n = 1, i = a + 1; n < 9; n++) {
        const at = start + n * gap;
        while (i < b - 1 && Math.abs(peaks[i + 1].at - at) < Math.abs(peaks[i].at - at)) i++;
        const diff = Math.abs(peaks[i].at - at);
        const found = diff <= Math.max(2, gap * 0.15);
        if (found) score += 1 - diff / gap;
        lines.push(found ? peaks[i] : null);
      }
      lines.push(peaks[b]);
      if (lines.filter(Boolean).length >= 8) axes.push({ start, span, lines, score });
    }
  }
  return axes.sort((a, b) => b.score - a.score).slice(0, 24);
}

function alignedLines(axis, other) {
  const tolerance = Math.max(6, other.span * 0.085);
  return axis.lines.filter(line => line && Math.abs(line.from - other.start) <= tolerance &&
    Math.abs(line.to - other.start - other.span) <= tolerance);
}

function findGrid(contrast, width, height) {
  let best;
  for (const polarity of [1, -1]) {
    const columns = gridAxes(linePeaks(contrast, width, height, true, polarity));
    const rows = gridAxes(linePeaks(contrast, width, height, false, polarity));
    for (const col of columns) {
      for (const row of rows) {
        if (Math.max(col.span, row.span) > Math.min(col.span, row.span) * 1.23) continue;
        const vertical = alignedLines(col, row);
        const horizontal = alignedLines(row, col);
        if (vertical.length < 8 || horizontal.length < 8) continue;
        const strength = [...vertical, ...horizontal].reduce((sum, line) => sum + line.score, 0);
        const score = vertical.length + horizontal.length + col.score + row.score +
          4 * strength / (10 * (col.span + row.span));
        if (!best || score > best.score) best = { col, row, polarity, score };
      }
    }
  }
  if (!best) throw new Error("找不到完整的 9 × 9 棋盤。請換一張格線清楚、從正面拍攝或截取的圖片，並儘量裁掉棋盤外的內容。");
  const edges = ({ start, span, lines }) => lines.map((line, i) => line?.at ?? Math.round(start + i * span / 9));
  return { x: edges(best.col), y: edges(best.row), polarity: best.polarity };
}

function mainGlyph(mask, width, height) {
  const queue = new Int32Array(mask.length);
  let best;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    let left = width;
    let right = 0;
    let top = height;
    let bottom = 0;
    let count = 1;
    queue[0] = i;
    mask[i] = 0;
    for (let n = 0; n < count; n++) {
      const x = queue[n] % width;
      const y = Math.floor(queue[n] / width);
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
      for (let yy = Math.max(0, y - 1); yy <= Math.min(y + 1, height - 1); yy++) {
        for (let xx = Math.max(0, x - 1); xx <= Math.min(x + 1, width - 1); xx++) {
          const j = yy * width + xx;
          if (!mask[j]) continue;
          mask[j] = 0;
          queue[count++] = j;
        }
      }
    }
    const glyphWidth = right - left + 1;
    const glyphHeight = bottom - top + 1;
    if (glyphHeight < height * 0.20 || glyphWidth < 2 || count < Math.max(5, width * height * 0.009) ||
        (best && count <= best.count)) continue;
    const bits = new Uint8Array(glyphWidth * glyphHeight);
    for (let n = 0; n < count; n++) {
      bits[(Math.floor(queue[n] / width) - top) * glyphWidth + queue[n] % width - left] = 1;
    }
    best = { bits, width: glyphWidth, height: glyphHeight, count };
  }
  return best;
}

function glyphDescriptor({ bits, width, height }) {
  const shape = new Uint8Array(GLYPH_WIDTH * GLYPH_HEIGHT);
  const near = new Uint8Array(shape.length);
  let filled = 0;
  for (let y = 0; y < GLYPH_HEIGHT; y++) {
    for (let x = 0; x < GLYPH_WIDTH; x++) {
      const source = Math.floor((y + 0.5) * height / GLYPH_HEIGHT) * width +
        Math.floor((x + 0.5) * width / GLYPH_WIDTH);
      if (!bits[source]) continue;
      shape[y * GLYPH_WIDTH + x] = 1;
      filled++;
      for (let yy = Math.max(y - 1, 0); yy <= Math.min(y + 1, GLYPH_HEIGHT - 1); yy++) {
        for (let xx = Math.max(x - 1, 0); xx <= Math.min(x + 1, GLYPH_WIDTH - 1); xx++) {
          near[yy * GLYPH_WIDTH + xx] = 1;
        }
      }
    }
  }
  return { shape, near, filled, aspect: width / height };
}

let digitTemplates;
function templates() {
  if (digitTemplates) return digitTemplates;
  const canvas = raster(76, 76);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const fonts = ["Arial", "Georgia", "Verdana", "Times New Roman", "Courier New", "Trebuchet MS",
    "Helvetica Neue", "Tahoma", "Gill Sans", "Palatino", "Avenir", "Roboto", "system-ui", "sans-serif", "serif", "monospace"];
  digitTemplates = [0, ...DIGITS].flatMap(digit => fonts.flatMap(font => [400, 700].map(weight => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.font = `${weight} 54px ${font}`;
    ctx.fillText(digit, 38, 38);
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const mask = Uint8Array.from({ length: canvas.width * canvas.height }, (_, i) => Number(data[i * 4 + 3] >= 128));
    return { digit, ...glyphDescriptor(mainGlyph(mask, canvas.width, canvas.height)) };
  })));
  return digitTemplates;
}

function classify(glyph, models) {
  const sample = glyphDescriptor(glyph);
  // Some sans-serif faces print 1 as a nearly straight stroke with no base.
  if (sample.aspect < 0.23 && glyph.count > 0.68 * glyph.width * glyph.height) {
    return { digit: 1, uncertain: true };
  }
  const scores = Array(10).fill(Infinity);
  for (const model of models) {
    let difference = 0;
    let outside = 0;
    for (let i = 0; i < sample.shape.length; i++) {
      if (sample.shape[i] === model.shape[i]) continue;
      difference++;
      if ((sample.shape[i] && !model.near[i]) || (model.shape[i] && !sample.near[i])) outside++;
    }
    const aspectPenalty = 0.16 * Math.min(1, Math.abs(Math.log(model.aspect / sample.aspect)));
    const score = (0.6 * difference + outside) / (sample.filled + model.filled) + aspectPenalty;
    scores[model.digit] = Math.min(scores[model.digit], score);
  }
  const [best, next] = scores.map((score, digit) => ({ score, digit })).sort((a, b) => a.score - b.score);
  const digit = best.score <= 0.46 ? best.digit : 0;
  return { digit, uncertain: !digit || best.score > 0.24 || next.score - best.score < 0.05 };
}

function readCells(contrast, width, grid, models) {
  return Array.from({ length: 81 }, (_, i) => {
    const col = i % 9;
    const row = Math.floor(i / 9);
    const xInset = Math.max(2, Math.round((grid.x[col + 1] - grid.x[col]) * 0.13));
    const yInset = Math.max(2, Math.round((grid.y[row + 1] - grid.y[row]) * 0.13));
    const left = grid.x[col] + xInset;
    const top = grid.y[row] + yInset;
    const w = grid.x[col + 1] - xInset - left;
    const h = grid.y[row + 1] - yInset - top;
    const mask = Uint8Array.from({ length: w * h }, (_, j) => Number(
      contrast[(top + Math.floor(j / w)) * width + left + j % w] * grid.polarity >= 20));
    const glyph = mainGlyph(mask, w, h);
    return glyph ? classify(glyph, models) : { digit: 0, uncertain: false };
  });
}

export async function recognizePuzzleImage(file) {
  if (file.size > 20 * 1024 * 1024) throw new Error("請選擇不超過 20 MB 的圖片。");
  const url = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
  } catch {
    throw new Error("無法讀取圖片。請選擇 PNG、JPEG 或 WebP 圖片。");
  } finally {
    URL.revokeObjectURL(url);
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = raster(Math.max(1, Math.round(image.naturalWidth * scale)),
    Math.max(1, Math.round(image.naturalHeight * scale)));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const contrast = localContrast(pixels);
  const grid = findGrid(contrast, canvas.width, canvas.height);
  const cells = readCells(contrast, canvas.width, grid, templates());
  const w = grid.x[9] - grid.x[0];
  const h = grid.y[9] - grid.y[0];
  const preview = raster(w, h);
  preview.getContext("2d").drawImage(canvas, grid.x[0], grid.y[0], w, h, 0, 0, w, h);
  return { cells, preview };
}
