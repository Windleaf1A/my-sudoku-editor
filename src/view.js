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

export function viewFor(display = "notes", tool = "normal") {
  return {
    display,
    tool: TOOLS.includes(tool) && !(display === "grid" && tool === "corner") ? tool : "normal",
    selected: new Set(),
    marks: new Map(),
    anchor: null,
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
  view.anchor = null;
  view.allSelected = false;
}

export function selectAll(view) {
  view.selected = new Set(INDICES);
  view.marks.clear();
  view.allSelected = true;
  view.anchor ??= 0;
}

export function selectCell(view, i, extend = false, toggle = false) {
  if (view.allSelected) {
    clearSelection(view);
    extend = false;
  }
  view.marks.clear();
  if (extend && view.anchor !== null) {
    const startRow = Math.min(Math.floor(view.anchor / 9), Math.floor(i / 9));
    const endRow = Math.max(Math.floor(view.anchor / 9), Math.floor(i / 9));
    const startCol = Math.min(view.anchor % 9, i % 9);
    const endCol = Math.max(view.anchor % 9, i % 9);
    view.selected.clear();
    for (let r = startRow; r <= endRow; r++) {
      for (let c = startCol; c <= endCol; c++) view.selected.add(r * 9 + c);
    }
  } else if (toggle && view.selected.has(i)) {
    view.selected.delete(i);
    view.anchor = view.selected.values().next().value ?? null;
  } else {
    if (!toggle) view.selected.clear();
    view.selected.add(i);
    view.anchor = i;
  }
}

export function selectMark(view, i, digit, multiple = false) {
  if (!multiple || view.allSelected) view.marks.clear();
  view.allSelected = false;
  const key = markKey(i, digit);
  if (view.marks.has(key)) view.marks.delete(key);
  else view.marks.set(key, { i, digit });
  view.selected = new Set([...view.marks.values()].map(mark => mark.i));
  view.anchor = i;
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

export function renderBoard(cells, board, view, conflicts, tool) {
  const focusIndex = view.anchor ?? 0;
  for (const [i, cell] of board.entries()) {
    const node = cells[i];
    const selected = view.selected.has(i);
    const conflict = conflicts.has(i);
    const marked = view.highlight !== null && cell.value === null && view.display === "notes" &&
      (cell.candidates.includes(view.highlight) || cell.cornerMarks.includes(view.highlight));
    node.classList.toggle("selected", selected);
    node.classList.toggle("given", cell.given !== null);
    node.classList.toggle("conflict", conflict);
    node.classList.toggle("highlight-mark", marked);
    node.classList.toggle("highlight-value", view.highlight !== null && cell.value === view.highlight);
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
