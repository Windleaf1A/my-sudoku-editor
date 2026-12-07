import { COLORS, COLOR_IDS, DIGITS, INDICES, coordinate } from "./board.js";

export const $ = id => document.getElementById(id);

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function button(text, data, className) {
  const node = element("button", text, className);
  node.type = "button";
  Object.assign(node.dataset, data);
  return node;
}

export function playCompletionConfetti(layer) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const colors = ["#16866a", "#2478cf", "#e2a108", "#dc4b71", "#8355d4", "#e66b24"];
  const { clientWidth: width, clientHeight: height } = layer;
  const pieces = Array.from({ length: 42 }, (_, i) => {
    const piece = element("span", undefined, "confetti-piece");
    const direction = i / 41;
    const x = (direction - 0.5) * width * (0.58 + Math.random() * 0.36);
    const rise = -(0.16 + Math.sin(Math.PI * direction) * 0.3) * height * (0.64 + Math.random() * 0.36);
    const drop = (0.32 + Math.random() * 0.2) * height;
    const spin = (i % 2 ? -1 : 1) * (260 + Math.random() * 650);
    piece.style.backgroundColor = colors[i % colors.length];
    piece.style.setProperty("--peak-x", `${x * 0.56}px`);
    piece.style.setProperty("--peak-y", `${rise}px`);
    piece.style.setProperty("--end-x", `${x}px`);
    piece.style.setProperty("--end-y", `${drop}px`);
    piece.style.setProperty("--spin", `${spin}deg`);
    piece.style.animationDuration = `${1040 + Math.floor(Math.random() * 420)}ms`;
    piece.style.animationDelay = `${Math.floor(Math.random() * 100)}ms`;
    piece.addEventListener("animationend", () => piece.remove(), { once: true });
    return piece;
  });
  layer.replaceChildren(...pieces);
  // Remove pieces even if an animation was cancelled while the page was hidden.
  setTimeout(() => { for (const piece of pieces) piece.remove(); }, 1700);
}

export const TOOLS = ["normal", "corner", "center", "color"];

export function effectiveTool(base, { shift = false, center = false } = {}) {
  if (center) return "center";
  if (shift) return "corner";
  return base;
}

export function digitFromKey(key, code) {
  if (/^(?:Digit|Numpad)[1-9]$/.test(code)) return Number(code.slice(-1));
  return /^[1-9]$/.test(key) ? Number(key) : null;
}

export function normalDigitIntent(board, selected, readOnly = false) {
  if (readOnly || selected.size === 0) return "highlight";
  if (selected.size !== 1) return "multiple";
  return board[selected.values().next().value].given === null ? "place" : "given";
}

const ARROWS = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };

// Arrow keys wrap within the same row or column: up from r1 reaches r9, right from c9 reaches c1.
export function moveIndex(i, key) {
  const [dr, dc] = ARROWS[key] ?? [0, 0];
  const r = (Math.floor(i / 9) + dr + 9) % 9;
  const c = (i % 9 + dc + 9) % 9;
  return r * 9 + c;
}

export function cellsAlongSegment(from, to) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const stops = [0, 1];
  for (const [start, distance] of [[from.x, dx], [from.y, dy]]) {
    if (!distance) continue;
    for (let edge = 0; edge <= 9; edge++) {
      const t = (edge - start) / distance;
      if (t > 0 && t < 1) stops.push(t);
    }
  }
  stops.sort((a, b) => a - b);

  const cells = new Set();
  const addAt = t => {
    const row = Math.floor(from.y + t * dy);
    const col = Math.floor(from.x + t * dx);
    if (row >= 0 && row < 9 && col >= 0 && col < 9) cells.add(row * 9 + col);
  };
  // Each interval between grid lines lies in one cell. A corner hit has no interval.
  addAt(0);
  for (let i = 1; i < stops.length; i++) {
    if (stops[i] - stops[i - 1] > 1e-10) addAt((stops[i - 1] + stops[i]) / 2);
  }
  addAt(1);
  return [...cells];
}

export const OUTLINES = ["none", "merged"];

// Edge sides of each cell that border a cell outside its highlight group.
// Neighbours across the board edge do not wrap; the board border counts as outside.
export function highlightEdges(groupOf) {
  const sides = [["top", -9, i => i >= 9], ["right", 1, i => i % 9 !== 8], ["bottom", 9, i => i < 72], ["left", -1, i => i % 9 !== 0]];
  return INDICES.map(i => {
    const group = groupOf[i];
    if (!group) return [];
    return sides.filter(([, step, inside]) => !inside(i) || groupOf[i + step] !== group).map(([side]) => side);
  });
}

const OUTLINE_SHADOWS = { top: "inset 0 2px 0 0", right: "inset -2px 0 0 0", bottom: "inset 0 -2px 0 0", left: "inset 2px 0 0 0" };
const OUTLINE_COLORS = { value: "#765009", mark: "#a16d0a" };
const NO_OUTLINE = "0 0 0 0 transparent";

export function viewFor(display = "notes", tool = "normal") {
  return {
    display,
    tool: TOOLS.includes(tool) && !(display === "grid" && tool === "corner") ? tool : "normal",
    selected: new Set(),
    marks: new Map(),
    focus: null,
    allSelected: false,
    multi: false,
    highlight: null,
    colorTarget: "cell",
  };
}

const note = (digit, highlight) => element("span", digit, digit === highlight ? "note-highlight" : "");
const markKey = (i, digit) => `${i}:${digit}`;

export function clearSelection(view) {
  view.selected.clear();
  view.marks.clear();
  view.focus = null;
  view.allSelected = false;
}

export function selectAll(view) {
  view.selected = new Set(INDICES);
  view.marks.clear();
  view.allSelected = true;
  view.focus ??= 0;
}

export function selectCell(view, i, { add = false, toggle = false } = {}) {
  if (view.allSelected) clearSelection(view);
  view.marks.clear();
  if (!add && toggle && view.selected.has(i)) {
    view.selected.delete(i);
    view.focus = view.selected.values().next().value ?? null;
    return;
  }
  if (!add && !toggle) view.selected.clear();
  view.selected.add(i);
  view.focus = i;
}

export function selectMark(view, i, digit, multiple = false) {
  if (!multiple || view.allSelected) view.marks.clear();
  view.allSelected = false;
  const key = markKey(i, digit);
  if (view.marks.has(key)) view.marks.delete(key);
  else view.marks.set(key, { i, digit });
  view.selected = new Set([...view.marks.values()].map(mark => mark.i));
  view.focus = i;
}

export const isCandidateColor = (view, tool = view.tool) => tool === "color" && view.display === "grid" && view.colorTarget === "candidate";

export function fillColors(colors) {
  if (!colors.length) return "";
  const fills = COLOR_IDS.filter(id => colors.includes(id)).map(id => COLORS[id].fill);
  if (fills.length === 1) return fills[0];
  const stops = fills.map((fill, i) => `${fill} ${100 * i / fills.length}% ${100 * (i + 1) / fills.length}%`);
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

function displayNotes(cell, highlight) {
  const notes = element("span", undefined, "notes");
  if (cell.cornerMarks.length) {
    const top = element("span", undefined, "corner-line top");
    const bottom = element("span", undefined, "corner-line bottom");
    const half = Math.ceil(cell.cornerMarks.length / 2);
    top.append(...cell.cornerMarks.slice(0, half).map(digit => note(digit, highlight)));
    bottom.append(...cell.cornerMarks.slice(half).map(digit => note(digit, highlight)));
    notes.append(top, bottom);
  }
  if (cell.candidates.length) {
    const center = element("span", undefined, "center-line" + (cell.candidates.length > 6 ? " dense" : ""));
    center.append(...cell.candidates.map(digit => note(digit, highlight)));
    notes.append(center);
  }
  return notes;
}

function displayGrid(cell, view, i, tool) {
  const grid = element("span", undefined, "candidates");
  for (const digit of DIGITS) {
    const present = cell.candidates.includes(digit);
    const mark = element("span", present ? digit : "", "candidate");
    mark.dataset.slot = digit;
    if (present) {
      mark.dataset.candidate = digit;
      mark.classList.toggle("highlight-mark", view.highlight === digit);
      mark.classList.toggle("selected-mark", isCandidateColor(view, tool) && !view.allSelected &&
        view.marks.has(markKey(i, digit)));
      const colors = cell.candidateColors[digit] ?? [];
      if (colors.length) {
        mark.style.setProperty("--mark-fill", fillColors(colors));
        mark.title = `${coordinate(i)} 候選 ${digit} · ${colors.map(color => COLORS[color].label).join("、")}`;
      }
    }
    grid.append(mark);
  }
  return grid;
}

export function initBoard() {
  document.querySelector(".column-labels").append(...DIGITS.map(digit => element("span", digit)));
  document.querySelector(".row-labels").append(...DIGITS.map(digit => element("span", digit)));
  const cells = INDICES.map(i => button("", { cell: i }, "cell"));
  $("board").append(...cells);
  return cells;
}

export function highlightGroups(board, view) {
  return board.map(cell => {
    if (view.highlight === null) return null;
    if (cell.value === view.highlight) return "value";
    const marked = cell.value === null && view.display === "notes" &&
      (cell.candidates.includes(view.highlight) || cell.cornerMarks.includes(view.highlight));
    return marked ? "mark" : null;
  });
}

export function renderBoard(cells, board, view, conflicts, tool, outline = "none") {
  const focusIndex = view.focus ?? 0;
  const groups = highlightGroups(board, view);
  const edges = outline === "merged" ? highlightEdges(groups) : null;
  for (const [i, cell] of board.entries()) {
    const node = cells[i];
    const selected = view.selected.has(i);
    const conflict = conflicts.has(i);
    const marked = groups[i] === "mark";
    node.classList.toggle("selected", selected);
    node.classList.toggle("given", cell.given !== null);
    node.classList.toggle("conflict", conflict);
    node.classList.toggle("highlight-mark", marked);
    node.classList.toggle("highlight-value", groups[i] === "value");
    const sides = edges?.[i] ?? [];
    node.style.setProperty("--hl-outline", sides.length
      ? sides.map(side => `${OUTLINE_SHADOWS[side]} ${OUTLINE_COLORS[groups[i]]}`).join(", ") : NO_OUTLINE);
    node.style.setProperty("--cell-fill", fillColors(cell.cellColors));
    node.tabIndex = i === focusIndex ? 0 : -1;
    node.setAttribute("aria-pressed", selected);
    const label = [coordinate(i)];
    if (cell.value) label.push(`${cell.given ? "給定" : "填入"} ${cell.value}`);
    else {
      label.push("空格");
      if (cell.candidates.length) label.push(`候選 ${cell.candidates.join("、")}`);
      if (view.display === "notes" && cell.cornerMarks.length) label.push(`角落 ${cell.cornerMarks.join("、")}`);
      if (view.display === "grid" && Object.keys(cell.candidateColors).length) {
        label.push(...Object.entries(cell.candidateColors).map(([digit, colors]) =>
          `候選 ${digit} 染色 ${colors.map(color => COLORS[color].label).join("、")}`));
      }
    }
    if (cell.cellColors.length) label.push(`整格染色 ${cell.cellColors.map(color => COLORS[color].label).join("、")}`);
    if (conflict) label.push("數字衝突");
    node.setAttribute("aria-label", label.join("，"));
    if (cell.value) node.replaceChildren(element("span", cell.value, "value"));
    else node.replaceChildren(view.display === "grid" ? displayGrid(cell, view, i, tool) : displayNotes(cell, view.highlight));
  }
}

export function timeString(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(part => String(part).padStart(2, "0")).join(":");
}

const dateFormat = new Intl.DateTimeFormat("zh-TW", { dateStyle: "medium", timeStyle: "medium" });
export const dateString = timestamp => dateFormat.format(new Date(timestamp));

export function pressed(node, state) {
  node.setAttribute("aria-pressed", state);
}
