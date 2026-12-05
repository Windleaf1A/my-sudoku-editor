export const DIGITS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
export const INDICES = Array.from({ length: 81 }, (_, i) => i);
export const EMPTY_PUZZLE = "0".repeat(81);
export const EXAMPLE = "530070000600195000098000060800060003400803001700020006060000280000419005000080079";
export const COLORS = {
  red: { label: "紅", fill: "#f4aab3", code: "r" },
  blue: { label: "藍", fill: "#a8c8ff", code: "b" },
  green: { label: "綠", fill: "#a7daba", code: "g" },
  yellow: { label: "黃", fill: "#f8de87", code: "y" },
  purple: { label: "紫", fill: "#d4b6ef", code: "p" },
  orange: { label: "橙", fill: "#ffc29b", code: "o" },
  pink: { label: "粉紅", fill: "#eea3d0", code: "m", sdnVersion: 3 },
  teal: { label: "青綠", fill: "#87dade", code: "t", sdnVersion: 3 },
  gray: { label: "灰", fill: "#c3c9d2", code: "s", sdnVersion: 3 },
};
export const COLOR_IDS = Object.keys(COLORS);

export const row = i => Math.floor(i / 9);
export const col = i => i % 9;
const box = i => Math.floor(row(i) / 3) * 3 + Math.floor(col(i) / 3);
export const coordinate = i => `r${row(i) + 1}c${col(i) + 1}`;
const houses = [row, col, box].flatMap(house => DIGITS.map(d => INDICES.filter(i => house(i) === d - 1)));
const peers = INDICES.map(i => Object.freeze(INDICES.filter(j => i !== j &&
  (row(i) === row(j) || col(i) === col(j) || box(i) === box(j)))));
export const getPeers = i => peers[i];

export function initialBoard(puzzle) {
  return Array.from(puzzle, digit => ({
    given: Number(digit) || null,
    value: Number(digit) || null,
    cornerMarks: [],
    candidates: [],
    cellColors: [],
    candidateColors: {},
    candidatesInitialized: false,
  }));
}

export function findConflicts(board) {
  const conflicts = new Set();
  for (const house of houses) {
    const seen = new Map();
    for (const i of house) {
      const { value } = board[i];
      if (value === null) continue;
      if (seen.has(value)) {
        conflicts.add(seen.get(value));
        conflicts.add(i);
      } else {
        seen.set(value, i);
      }
    }
  }
  return conflicts;
}

export function parsePuzzle(input) {
  const puzzle = input.replace(/\s/g, "").replace(/\./g, "0");
  if (!/^[0-9]*$/.test(puzzle)) throw new Error("請只輸入 0–9 或用 . 代表空格。");
  if (puzzle.length !== 81) throw new Error(`題目必須有 81 個數字，目前有 ${puzzle.length} 個。`);
  const conflicts = [...findConflicts(initialBoard(puzzle))].sort((a, b) => a - b);
  if (conflicts.length) throw new Error(`給定數字重複，請檢查 ${conflicts.map(coordinate).join("、")}。`);
  return puzzle;
}

export const boardString = board => board.map(cell => cell.value ?? 0).join("");
export const isSolved = board => board.every(cell => cell.value !== null) && !findConflicts(board).size;
export function legalCandidates(board, i) {
  const used = new Set(getPeers(i).map(j => board[j].value));
  return DIGITS.filter(digit => !used.has(digit));
}

export function fieldEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length &&
    keys.every(key => Object.prototype.hasOwnProperty.call(b, key) && fieldEqual(a[key], b[key]));
}

function updateColors(cell, nextCandidates) {
  return Object.fromEntries(Object.entries(cell.candidateColors)
    .filter(([digit]) => nextCandidates.includes(Number(digit))));
}

function colorTargets(board, action) {
  if (action.target === "cell") {
    return [...new Set(action.cells)].map(i => ({ i, digit: null, colors: board[i].cellColors }));
  }
  const unique = new Map();
  for (const { i, digit } of action.candidates) {
    if (board[i].candidates.includes(digit)) {
      unique.set(`${i}:${digit}`, { i, digit, colors: board[i].candidateColors[digit] ?? [] });
    }
  }
  return [...unique.values()];
}

export function transact(board, action, autoEliminate = true) {
  const next = board.slice();
  const changes = [];
  const update = (i, fields, source = "manual") => {
    for (const [field, after] of Object.entries(fields)) {
      const before = next[i][field];
      if (fieldEqual(before, after)) continue;
      next[i] = { ...next[i], [field]: after };
      changes.push({ cellIndex: i, field, before, after, source });
    }
  };
  const { kind, digit } = action;
  const cells = [...new Set(action.cells ?? [])];
  const empty = cells.filter(i => board[i].value === null);

  if (kind === "place" || kind === "clear-value") {
    const [i] = cells;
    if (cells.length !== 1 || board[i].given !== null) return { board, changes };
    if (kind === "clear-value") {
      if (board[i].value !== null) update(i, { value: null, candidatesInitialized: false });
    } else if (board[i].value !== digit) {
      update(i, { value: digit, cornerMarks: [], candidates: [], candidateColors: {}, candidatesInitialized: false });
      if (autoEliminate) {
        for (const j of getPeers(i)) {
          const cell = board[j];
          if (cell.value !== null) continue;
          const candidates = cell.candidates.filter(d => d !== digit);
          update(j, {
            candidates,
            cornerMarks: cell.cornerMarks.filter(d => d !== digit),
            candidateColors: updateColors(cell, candidates),
          }, "auto-elimination");
        }
      }
    }
  }

  if (kind === "corner" || kind === "candidate" || kind === "clear-corner" || kind === "clear-candidate") {
    const field = kind.endsWith("corner") ? "cornerMarks" : "candidates";
    const clear = kind.startsWith("clear");
    const remove = empty.every(i => board[i][field].includes(digit));
    for (const i of empty) {
      const cell = board[i];
      const marks = clear ? [] : DIGITS.filter(d => d === digit ? !remove : cell[field].includes(d));
      if (field === "cornerMarks") update(i, { cornerMarks: marks });
      else if (!clear || cell.candidatesInitialized) {
        update(i, { candidates: marks, candidateColors: updateColors(cell, marks), candidatesInitialized: true });
      }
    }
  }

  if (kind === "auto-fill") {
    for (const i of INDICES) {
      const cell = board[i];
      const hasCandidates = action.uninitializedOnly ? cell.candidatesInitialized : cell.candidates.length > 0;
      if (cell.value !== null || (!action.all && hasCandidates)) continue;
      const candidates = legalCandidates(board, i);
      update(i, { candidates, candidateColors: updateColors(cell, candidates), candidatesInitialized: true }, "auto-fill");
    }
  }

  if (kind === "prune-candidates") {
    for (const i of INDICES) {
      const cell = board[i];
      if (cell.value !== null || !cell.candidates.length) continue;
      const legal = legalCandidates(board, i);
      const candidates = cell.candidates.filter(digit => legal.includes(digit));
      if (candidates.length === cell.candidates.length) continue;
      update(i, { candidates, candidateColors: updateColors(cell, candidates) });
    }
  }

  if (kind === "clear-all-colors") {
    for (const i of INDICES) update(i, { cellColors: [], candidateColors: {} });
  }

  if (kind === "color" || kind === "clear-color") {
    const targets = colorTargets(board, action);
    const { color } = action;
    const remove = targets.every(target => target.colors.includes(color));
    if (kind === "color" && !remove && targets.some(target => !target.colors.includes(color) && target.colors.length === 4)) {
      throw new Error("每個目標最多保留四種顏色。請先移除一種再加入。");
    }
    for (const { i, digit: targetDigit, colors } of targets) {
      const nextColors = kind === "clear-color" ? [] :
        COLOR_IDS.filter(id => id === color ? !remove : colors.includes(id));
      if (targetDigit === null) update(i, { cellColors: nextColors });
      else {
        const candidateColors = { ...next[i].candidateColors };
        if (nextColors.length) candidateColors[targetDigit] = nextColors;
        else delete candidateColors[targetDigit];
        update(i, { candidateColors });
      }
    }
  }

  return { board: changes.length ? next : board, changes };
}

export function candidateText(board) {
  const marks = board.map(cell => cell.value?.toString() ?? (cell.candidates.join("") || "."));
  const widths = DIGITS.map((_, c) => Math.max(...DIGITS.map((_, r) => marks[r * 9 + c].length)));
  const groups = [0, 3, 6];
  const divider = groups.map(start => "-".repeat(widths.slice(start, start + 3).reduce((a, b) => a + b, 4))).join("+");
  return DIGITS.flatMap((_, r) => {
    const line = groups.map(start => " " + widths.slice(start, start + 3)
      .map((width, j) => marks[r * 9 + start + j].padStart(width)).join(" ") + " ").join("|");
    return r === 3 || r === 6 ? [divider, line] : [line];
  }).join("\n");
}
