import { DIGITS, COLORS, COLOR_IDS, EXAMPLE, EMPTY_PUZZLE, boardString, candidateText, coordinate, findConflicts,
  initialBoard, parsePuzzle, transact } from "./board.js";
import { activePath, audit, boardAt, changeCheckpoint, commit, createClock, createSession, moveCursor, parsePuzzleName,
  PUZZLE_NAME_LIMIT, reviewIndex, sessionOnActivePath } from "./history.js";
import { importRecord, openStorage, serializeSession, sessionSummary } from "./storage.js";
import { detectFormat, encodeSdn } from "./sdn.js";
import { $, button, cellsAlongSegment, clearSelection, dateString, digitFromKey, effectiveTool, element, initBoard, isCandidateColor, moveIndex, normalDigitIntent,
  OUTLINES, playCompletionConfetti, pressed, renderBoard, selectAll, selectCell, selectMark, timeString, viewFor } from "./view.js";

const cells = initBoard();
const boardNode = $("board");
const clock = createClock();
const sessions = new Map();
const dialog = $("dialog");
let storage;
let session;
let screen = "solve";
let draft;
let solveView;
let view;
let review;
let submitDialog;
let afterDialog;
let onPuzzleImagePaste;
let ready = false;
let feedbackTimer;
let lastTickSave = 0;
let liveMode = "checkpoints";
let liveKey;
let reviewNoteKey;
let modifiers = {};
let boardDrag;
let skipDragClick = false;
let solutionCheck;
const OUTLINE_KEY = "my-sudoku-editor:highlight-outline";
let outline = readOutline();

function readOutline() {
  try {
    const stored = localStorage.getItem(OUTLINE_KEY);
    return OUTLINES.includes(stored) ? stored : "none";
  } catch { return "none"; }
}

function writeOutline(value) {
  outline = OUTLINES.includes(value) ? value : "none";
  try { localStorage.setItem(OUTLINE_KEY, outline); } catch { /* the preference stays for this page only */ }
}

const actionLabels = {
  place: "填入或替換大數字", "clear-value": "清除大數字", corner: "切換角落標記",
  "clear-corner": "清除角落標記", candidate: "切換中央候選", "clear-candidate": "清除中央候選",
  "auto-fill": "自動填候選", "prune-candidates": "刪除不合法候選",
  color: "切換染色", "clear-color": "清除染色", "clear-all-colors": "清除全盤染色",
};
const fieldLabels = {
  value: "大數字", cornerMarks: "角落", candidates: "候選", candidateColors: "候選色",
  cellColors: "整格色", candidatesInitialized: "候選初始化",
};
const elapsed = () => clock.elapsed(session.elapsedMs);
const displayedPath = () => session.paths.find(path => path.id === review.pathId);
const canSolve = () => screen === "solve" && !session.completedAt;
const isReviewEditing = () => screen === "review" && Boolean(review?.draft);
const canEdit = () => canSolve() || isReviewEditing();
const currentTool = (keys = modifiers) => canEdit() ? effectiveTool(view.tool, keys) : "normal";
const modifierKeys = event => ({ shift: event.shiftKey, center: event.ctrlKey || event.metaKey });
const highlightToggle = digit => { view.highlight = digit === view.highlight ? null : digit; };
function highlightCell(i) {
  const { value } = board()[i];
  if (value !== null) view.highlight = value;
}
function board() {
  if (screen === "editor") return draft;
  if (isReviewEditing()) return review.draft.boards[review.draft.cursor];
  if (screen === "review") return boardAt(session, displayedPath(), review.index);
  return boardAt(session);
}

function clearStaleSolutionCheck(currentBoard) {
  if (!solutionCheck || solutionCheck.values === boardString(currentBoard)) return;
  solutionCheck.worker?.terminate();
  solutionCheck = undefined;
  $("check-solutions").disabled = false;
  $("solution-result").textContent = "";
}

function checkSolutions() {
  const check = { values: boardString(board()) };
  solutionCheck = check;
  const control = $("check-solutions");
  const result = $("solution-result");
  control.disabled = true;
  result.textContent = "檢查中…";

  function finish(count) {
    check.worker?.terminate();
    check.worker = undefined;
    if (solutionCheck !== check) return;
    result.textContent = ["無解", "唯一解", "多解"][count] ?? "檢查失敗，請再試一次。";
    control.disabled = false;
  }

  async function checkOnPage() {
    check.worker?.terminate();
    check.worker = undefined;
    try {
      const { countSolutions } = await import("./solution-check.js");
      if (solutionCheck === check) finish(countSolutions(check.values));
    } catch { finish(null); }
  }

  try {
    const url = new URL("./solution-check.js", import.meta.url);
    url.search = new URL(import.meta.url).search;
    check.worker = new Worker(url, { type: "module" });
    check.worker.onmessage = event => finish(event.data);
    check.worker.onerror = event => {
      event.preventDefault();
      checkOnPage();
    };
    check.worker.postMessage(check.values);
  } catch { checkOnPage(); }
}
const displayButtons = [...document.querySelectorAll("[data-display]")];
const toolButtons = [...document.querySelectorAll("[data-tool]")];
const colorTargetButtons = [...document.querySelectorAll("[data-color-target]")];
const navButtons = [...document.querySelectorAll("[data-nav]")];
const digitButtons = DIGITS.map(digit => button(digit, { digit }));
$("digits").append(...digitButtons);
const paletteButtons = COLOR_IDS.map((id, index) => {
  const { label, fill } = COLORS[id];
  const shortcut = String(index + 1);
  const swatch = button("", { color: id });
  swatch.append(element("kbd", shortcut), element("span", `${label}色`));
  swatch.style.setProperty("--swatch", fill);
  swatch.setAttribute("aria-label", `${label}色，快捷鍵 ${shortcut}`);
  swatch.setAttribute("aria-keyshortcuts", shortcut);
  return swatch;
});
$("palette").append(...paletteButtons);

function feedback(message, error = false) {
  clearTimeout(feedbackTimer);
  $("feedback").textContent = message;
  $("feedback").dataset.error = error;
  feedbackTimer = setTimeout(() => { $("feedback").textContent = ""; }, 6000);
}

function storageError(error) {
  $("storage-error").hidden = false;
  $("storage-error").textContent = `本機儲存失敗。請先用「複製與匯出」保存解題過程字串。 ${error.message ?? error}`;
}

function save(makeActive = false, item = session) {
  if (!storage || clearingLibrary || !sessions.has(item.id) || item.id === deletingId) return;
  const snapshot = item === session ? { ...item, elapsedMs: elapsed() } : item;
  storage.save(snapshot, makeActive).catch(storageError);
}

function stamp() {
  session.elapsedMs = clock.stop(session.elapsedMs);
  if (session.timerRunning) clock.start();
  return session.elapsedMs;
}

function pause(reason, automatic = false) {
  if (!session.timerRunning) return;
  session.elapsedMs = clock.stop(session.elapsedMs);
  session.timerRunning = false;
  session.autoPaused = automatic;
  audit(session, "timer-pause", session.elapsedMs, { reason });
  save();
}

function resume(reason) {
  if (session.timerRunning || session.completedAt || document.hidden || screen !== "solve") return;
  session.timerRunning = true;
  session.autoPaused = false;
  clock.start();
  audit(session, "timer-resume", session.elapsedMs, { reason });
  save();
}

function enterSession(item, nextScreen = "solve") {
  if (session === item) stamp();
  else if (session) pause("switch-session", true);
  clock.reset();
  $("completion-confetti").replaceChildren();
  session = item;
  sessions.set(item.id, item);
  screen = nextScreen;
  review = undefined;
  solveView = viewFor(item.settings.display, item.settings.tool);
  modifiers = {};
  view = solveView;
  if (nextScreen === "review") {
    view = viewFor(item.settings.display);
    review = { pathId: item.activePathId, index: activePath(item).cursor };
    reviewNoteKey = undefined;
    pause("review", true);
  } else if (item.timerRunning && !document.hidden) clock.start();
  else if (item.timerRunning) pause("background", true);
  else if (item.autoPaused) resume("return");
  save(true);
  render();
}

function newSession(puzzle, name = "") {
  const item = createSession(puzzle, { ...session?.settings, tool: "normal" }, undefined, name);
  item.autoPaused = !item.completedAt;
  enterSession(item);
}

function apply(action) {
  if (!canEdit()) return false;
  if (isReviewEditing()) {
    const { board: next, changes } = transact(board(), action, session.settings.autoEliminate);
    if (!changes.length) return false;
    const attempt = review.draft;
    attempt.boards.length = attempt.cursor + 1;
    attempt.boards.push(next);
    attempt.cursor++;
    return true;
  }
  if (!commit(session, action, stamp())) return false;
  if (session.completedAt) clock.reset();
  save();
  if (session.completedAt) playCompletionConfetti($("completion-confetti"));
  return true;
}

function editDraft(digit) {
  if (view.selected.size !== 1) return;
  const i = view.selected.values().next().value;
  draft[i] = { ...draft[i], value: digit, given: digit };
}

function pickDigit(digit, tool = currentTool()) {
  if (screen === "editor") {
    editDraft(digit);
    return;
  }
  if (tool === "normal") {
    const intent = normalDigitIntent(board(), view.selected, !canEdit());
    if (intent === "highlight") highlightToggle(digit);
    else if (intent === "multiple") feedback("請選取一格來填入大數字。");
    else if (intent === "place") {
      apply({ kind: "place", digit, cells: [...view.selected] });
      view.highlight = digit;
    }
    return;
  }
  if (tool === "corner" && view.display === "grid") return;
  if (tool === "color") {
    colorAction("color", COLOR_IDS[digit - 1]);
    return;
  }
  apply({ kind: tool === "corner" ? "corner" : "candidate", digit, cells: [...view.selected] });
}

function selectedColorCandidates(currentBoard) {
  return view.allSelected
    ? currentBoard.flatMap((cell, i) => cell.candidates.map(digit => ({ i, digit }))) : [...view.marks.values()];
}

function colorAction(kind, color) {
  const target = isCandidateColor(view) ? "candidate" : "cell";
  const candidates = target === "candidate" ? selectedColorCandidates(board()) : [];
  if (kind === "color" && !(target === "cell" ? view.selected.size : candidates.length)) {
    feedback(target === "cell" ? "請先選取格子。" : "請先選取盤面上的候選數字。");
    return;
  }
  apply({ kind, color, target, cells: [...view.selected], candidates });
}

function clearEntry(tool = currentTool()) {
  if (screen === "editor") editDraft(null);
  else if (!canEdit()) view.highlight = null;
  else if (tool === "corner" && view.display === "grid") return;
  else if (tool === "color") {
    if (view.allSelected) apply({ kind: "clear-all-colors" });
    else colorAction("clear-color");
  } else {
    const kind = { normal: "clear-value", corner: "clear-corner", center: "clear-candidate" }[tool];
    apply({ kind, cells: [...view.selected] });
  }
}

function changeDisplay(display) {
  view.display = display;
  if (display === "grid" && view.tool === "corner") view.tool = "center";
  if (display === "notes") {
    view.colorTarget = "cell";
    view.marks.clear();
  }
  if (screen === "solve" && session.settings.display !== display) {
    session.settings.display = display;
    session.settings.tool = view.tool;
    save();
  }
}

function changeTool(tool) {
  if (!canEdit() || (tool === "corner" && view.display === "grid")) return;
  if (tool !== "color") view.marks.clear();
  view.tool = tool;
  if (canSolve() && session.settings.tool !== tool) {
    session.settings.tool = tool;
    save();
  }
}

function enterEditor(puzzle, name = "") {
  if (screen === "solve") pause("editor", true);
  screen = "editor";
  review = undefined;
  draft = initialBoard(puzzle);
  $("draft-name").value = name;
  view = viewFor();
  selectCell(view, 0);
}

function openBlankDraft(settings) {
  clock.reset();
  session = createSession(EMPTY_PUZZLE, { ...settings, tool: "normal" });
  modifiers = {};
  review = undefined;
  reviewNoteKey = undefined;
  enterEditor(EMPTY_PUZZLE);
}

function leaveEditor() {
  if (!sessions.has(session.id)) return;
  screen = "solve";
  view = solveView;
  if (session.autoPaused) resume("return");
}

function enterReview(index = activePath(session).cursor) {
  pause("review", true);
  screen = "review";
  view = viewFor(solveView.display);
  review = { pathId: session.activePathId, index };
  reviewNoteKey = undefined;
}

function leaveReview() {
  screen = "solve";
  review = undefined;
  view = solveView;
  if (session.autoPaused) resume("return");
}

function toggleReviewEditing() {
  if (screen !== "review") return;
  if (review.draft) {
    view = review.draft.returnView;
    delete review.draft;
  } else {
    const returnView = view;
    review.draft = { boards: [board()], cursor: 0, returnView };
    view = viewFor(returnView.display);
    if (returnView.selected.has(returnView.focus)) selectCell(view, returnView.focus);
    view.highlight = returnView.highlight;
  }
  modifiers = {};
  boardDrag = undefined;
}

function checkpoints(path) {
  return path.checkpoints.map(point => button(`${point.historyIndex} · ${point.title || "未命名大步"}`,
    { checkpointIndex: point.historyIndex }));
}

function liveSteps(path, start, end) {
  const list = element("div", undefined, "live-steps");
  for (let index = start; index <= end; index++) {
    const step = path.steps[index - 1];
    const entry = button(`第 ${index} 步 · ${step ? actionLabels[step.action] : "初始盤面"}`, { preview: index });
    const timed = step?.elapsedMs ?? 0;
    const status = index === path.cursor ? " · 解題進度" : index > path.cursor ? " · 可重做" : "";
    entry.append(element("span", timeString(timed) + status));
    if (index === path.cursor) entry.setAttribute("aria-current", "step");
    list.append(entry);
  }
  return list;
}

function liveGroup(path, point, start, end, expanded) {
  const group = element("article", undefined, "history-group");
  group.append(element("h3", point ? point.title || "未命名大步" : "尚未標記大步"));
  if (point?.description) group.append(element("p", point.description, "checkpoint-description"));
  const stepCount = Math.max(0, end - start + 1);
  const created = point ? ` · 標記於 ${dateString(point.createdAt)}` : "";
  const updated = point && point.updatedAt !== point.createdAt ? ` · 更新於 ${dateString(point.updatedAt)}` : "";
  const boardTime = point ? ` · 盤面時間 ${timeString(point.boardElapsedMs)}` : "";
  group.append(element("p", `${stepCount} 小步${boardTime}${created}${updated}`, "hint"));
  if (point) {
    const actions = element("div", undefined, "button-row");
    actions.append(button("預覽大步盤面", { preview: point.historyIndex }),
      button("編輯大步", { checkpointIndex: point.historyIndex }, "quiet"));
    group.append(actions);
  }
  if (stepCount) {
    const details = element("details");
    details.dataset.liveGroup = point?.id ?? "tail";
    details.open = expanded.has(details.dataset.liveGroup);
    details.append(element("summary", `查看 ${stepCount} 個小步`), liveSteps(path, start, end));
    group.append(details);
  }
  return group;
}

function renderLiveHistory(path) {
  const panel = $("live-history");
  panel.hidden = screen !== "solve";
  if (panel.hidden) return;
  $("live-count").textContent = `${path.steps.length} 小步`;
  if (!panel.open) return;
  const key = JSON.stringify([liveMode, path.id, path.steps.length, path.cursor, path.checkpoints]);
  if (key === liveKey) return;
  liveKey = key;
  for (const node of panel.querySelectorAll("[data-history-mode]")) pressed(node, node.dataset.historyMode === liveMode);
  const entries = $("live-entries");
  const expanded = new Set([...entries.querySelectorAll("details[open]")].map(node => node.dataset.liveGroup));
  if (liveMode === "steps") {
    entries.replaceChildren(liveSteps(path, 0, path.steps.length));
    return;
  }
  let start = 1;
  const groups = [];
  for (const point of path.checkpoints) {
    groups.push(liveGroup(path, point, start, point.historyIndex, expanded));
    start = point.historyIndex + 1;
  }
  if (start <= path.steps.length) groups.push(liveGroup(path, null, start, path.steps.length, expanded));
  entries.replaceChildren(...(groups.length ? groups : [element("p", "盤面變更與大步會顯示在這裡。", "hint")]));
}

$("live-history").addEventListener("toggle", () => {
  if (ready) renderLiveHistory(activePath(session));
});

function renderTimer() {
  $("elapsed").textContent = timeString(elapsed());
  $("timer-toggle").textContent = session.timerRunning ? "暫停" : "繼續";
}

function renderTools(currentBoard) {
  const edit = canEdit();
  const tool = currentTool();
  const coloring = edit && tool === "color";
  const candidateColor = isCandidateColor(view, tool);
  boardNode.classList.toggle("touch-multiselect", edit && view.multi && !candidateColor);
  $("display-panel").hidden = screen === "editor";
  $("solve-panel").querySelector("h2").textContent = isReviewEditing() ? "暫編工具"
    : edit ? "解題工具" : screen === "editor" ? "輸入給定數字" : "盤面檢視";
  $("solve-panel").querySelector(".tools").hidden = !edit;
  $("editor-panel").hidden = screen !== "editor";
  $("cancel-editor").hidden = !sessions.has(session.id);
  $("assist-panel").hidden = !edit;
  $("history-panel").hidden = !canSolve();
  $("review-panel").hidden = screen !== "review";
  $("color-panel").hidden = !coloring;
  $("color-targets").hidden = view.display === "notes";
  $("clear-entry").hidden = coloring;
  $("select-all").hidden = !edit;
  $("multi").hidden = !edit;
  $("selection-actions").hidden = false;
  $("unselect").disabled = view.selected.size === 0;
  $("digits").hidden = coloring;
  $("tool-hint").hidden = false;
  $("clear-highlight").hidden = screen === "editor";
  $("clear-highlight").disabled = view.highlight === null;

  for (const node of displayButtons) pressed(node, node.dataset.display === view.display);
  for (const node of toolButtons) {
    const name = node.dataset.tool;
    node.disabled = name === "corner" && view.display === "grid";
    node.title = node.disabled ? "切換至角落＋中央模式以編輯角落標記" : "";
    if (node.disabled) node.setAttribute("aria-label", node.title);
    else node.removeAttribute("aria-label");
    pressed(node, tool === name);
  }
  for (const node of colorTargetButtons) pressed(node, node.dataset.colorTarget === view.colorTarget);
  for (const node of digitButtons) {
    pressed(node, view.highlight === Number(node.dataset.digit));
  }
  const marked = candidateColor ? selectedColorCandidates(currentBoard).map(({ i, digit }) => currentBoard[i].candidateColors[digit] ?? [])
    : [...view.selected].map(i => currentBoard[i].cellColors);
  for (const node of paletteButtons) {
    const { color } = node.dataset;
    pressed(node, marked.length > 0 && marked.every(colors => colors.includes(color)));
  }

  pressed($("multi"), view.multi);
  pressed($("select-all"), view.allSelected);
  const selection = view.allSelected ? "已全選 81 格" : view.selected.size ? `已選 ${view.selected.size} 格` : "尚未選取格子";
  const hints = {
    normal: `${selection}。${view.selected.size ? "填數時同步高亮。" : "按數字切換高亮。"}`,
    corner: view.display === "grid" ? "九宮格模式停用角落標記。" : `${selection}。角落筆記獨立於中央候選。`,
    center: `${selection}。再次輸入同一數字可消去候選。`,
    color: candidateColor ? `${view.allSelected ? "已全選所有候選" : `已選 ${view.marks.size} 個候選`}。選好候選後按 1–9 染色。`
      : `${selection}。按 1–9 染色，每格最多四色。`,
  };
  const highlight = view.highlight ? `目前高亮 ${view.highlight}。` : "";
  $("tool-hint").textContent = screen === "editor" ? "點選格子，再輸入要固定的數字。"
    : edit ? hints[tool] + highlight : (highlight || "選擇要凸顯的數字。");
}

function printChangeValue(value) {
  if (value === null) return "空";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (Array.isArray(value)) return value.map(item => COLORS[item]?.label ?? item).join("、") || "無";
  if (typeof value === "object") return Object.entries(value)
    .map(([digit, colors]) => `${digit}［${printChangeValue(colors)}］`).join("、") || "無";
  return String(value);
}

function renderReview() {
  const path = displayedPath();
  const { index } = review;
  const count = path.steps.length;
  const checkpoint = [...path.checkpoints].reverse().find(point => point.historyIndex <= index);
  $("review-position").textContent = `小步 ${index} / ${count}`;
  $("review-checkpoint").textContent = checkpoint ? `大步 ${checkpoint.historyIndex} · ${checkpoint.title || "未命名"}` : "";
  $("review-checkpoint-label").textContent = checkpoint?.historyIndex === index ? "編輯大步" : "新增大步";
  $("review-notes").hidden = !path.checkpoints.length;
  const noteKey = JSON.stringify([path.id, path.checkpoints]);
  if (reviewNoteKey !== noteKey) {
    $("review-note-list").replaceChildren(...checkpoints(path));
    reviewNoteKey = noteKey;
  }
  const attempt = review.draft;
  $("review-edit").textContent = attempt ? "結束暫編" : "暫時編輯";
  $("review-edit").setAttribute("aria-expanded", String(Boolean(attempt)));
  $("review-scratch").hidden = !attempt;
  $("review-navigation").hidden = Boolean(attempt);
  if (attempt) {
    $("review-undo").disabled = attempt.cursor === 0;
    $("review-redo").disabled = attempt.cursor === attempt.boards.length - 1;
    return;
  }
  const pathSelect = $("review-path");
  if (pathSelect.options.length !== session.paths.length || pathSelect.value !== path.id) {
    pathSelect.replaceChildren(...session.paths.map((item, i) => {
      const option = element("option", item === activePath(session) ? "目前解題路徑" : `封存路徑 ${i + 1}（${item.steps.length} 步）`);
      option.value = item.id;
      return option;
    }));
    pathSelect.value = path.id;
  }
  const timeline = $("timeline");
  timeline.max = count;
  timeline.value = index;
  timeline.disabled = count === 0;
  $("timeline-points").replaceChildren(...checkpoints(path).map(node => {
    node.title = node.textContent;
    node.setAttribute("aria-label", node.textContent);
    node.textContent = "";
    node.style.left = `${Number(node.dataset.checkpointIndex) / Math.max(1, count) * 100}%`;
    node.dataset.jump = node.dataset.checkpointIndex;
    delete node.dataset.checkpointIndex;
    return node;
  }));
  for (const node of navButtons) node.disabled = reviewIndex(path, index, node.dataset.nav) === index;
  const step = path.steps[index - 1];
  const detail = $("review-details");
  detail.replaceChildren(
    element("strong", step ? actionLabels[step.action] : "初始盤面"),
    element("p", `${dateString(step?.timestamp ?? session.startedAt)} · 有效時間 ${timeString(step?.elapsedMs ?? 0)}`, "hint"),
  );
  if (checkpoint?.description) detail.append(element("p", checkpoint.description, "checkpoint-description"));
  if (!step) return;
  const list = element("ul");
  for (const change of step.changes) {
    const source = change.source === "auto-elimination" ? " · 同儕自動消去" : change.source === "auto-fill" ? " · 自動填候選" : "";
    list.append(element("li", `${coordinate(change.cellIndex)} ${fieldLabels[change.field]} · ${printChangeValue(change.before)} → ${printChangeValue(change.after)}${source}`));
  }
  const changes = element("details");
  changes.append(element("summary", `${step.changes.length} 項盤面變更`), list);
  detail.append(changes);
}

function render() {
  if (!session) return;
  const currentBoard = board();
  clearStaleSolutionCheck(currentBoard);
  const conflicts = findConflicts(currentBoard);
  const path = activePath(session);
  $("heading").textContent = isReviewEditing() ? "覆盤暫編" : { solve: "解題盤面", editor: "編輯題目", review: "覆盤盤面" }[screen];
  $("puzzle-identity").hidden = screen === "editor";
  $("puzzle-name").textContent = session.name || "未命名題目";
  $("rename-puzzle").textContent = session.name ? "更名" : "命名";
  $("board-meta").textContent = `標準 9 × 9 · ${currentBoard.filter(cell => cell.given !== null).length} 個給定數字`;
  $("timer-panel").hidden = screen !== "solve";
  $("timer-toggle").disabled = Boolean(session.completedAt);
  $("export-action").hidden = screen === "editor" || isReviewEditing();
  renderTimer();
  renderBoard(cells, currentBoard, view, conflicts, currentTool(), outline);
  const complete = screen === "solve" && session.completedAt;
  const status = $("board-status");
  status.dataset.status = conflicts.size ? "conflict" : complete ? "complete" : "progress";
  status.textContent = conflicts.size ? `${conflicts.size} 格數字衝突`
    : complete ? "已完成" : `${currentBoard.filter(cell => cell.value !== null).length} / 81 格已填`;
  $("completion").hidden = !complete;
  const confetti = $("completion-confetti");
  if (!complete && confetti.hasChildNodes()) confetti.replaceChildren();
  if (complete) {
    const actualMs = Date.parse(session.completedAt) - Date.parse(session.startedAt);
    $("completion-detail").textContent = `有效時間 ${timeString(session.completedElapsedMs)} · 實際經過 ${timeString(actualMs)} · ${path.cursor} 小步 · ${path.checkpoints.length} 大步`;
  }
  renderTools(currentBoard);
  $("undo").disabled = path.cursor === 0;
  $("redo").disabled = path.cursor === path.steps.length;
  $("step-count").textContent = `${path.cursor} / ${path.steps.length} 小步`;
  $("solve-checkpoint-label").textContent = path.checkpoints.some(point => point.historyIndex === path.cursor) ? "編輯大步" : "新增大步";
  $("solve-checkpoints").hidden = path.checkpoints.length === 0;
  $("solve-checkpoints").replaceChildren(...checkpoints(path));
  renderLiveHistory(path);
  if (screen === "editor") $("draft-string").textContent = boardString(currentBoard);
  if (screen === "review") renderReview();
}

let suspendedForImport = false;
let dialogBusy = false;
let deletingId;
let clearingLibrary = false;

function dialogError(message) {
  $("dialog-error").textContent = message;
  $("dialog-error").hidden = !message;
}

function openDialog(title, children, actions = [], onSubmit, onClose) {
  $("dialog-title").textContent = title;
  $("dialog-body").replaceChildren(...children);
  $("dialog-actions").replaceChildren(...actions);
  dialogError("");
  submitDialog = onSubmit;
  afterDialog = onClose;
  onPuzzleImagePaste = undefined;
  updateModifiers({});
  if (!dialog.open) dialog.showModal();
}

function field(label, input) {
  const node = element("label", undefined, "field");
  node.append(element("span", label), input);
  return node;
}

function submitButton(label, className = "primary") {
  const node = button(label, {}, className);
  node.type = "submit";
  return node;
}

function puzzleNameInput(value = "") {
  const input = element("input");
  input.type = "text";
  input.id = "puzzle-name-input";
  input.maxLength = PUZZLE_NAME_LIMIT;
  input.value = value;
  return input;
}

function confirmAction(title, message, label, action) {
  openDialog(title, [element("p", message)], [submitButton(label)], async () => {
    await action();
    dialog.close();
    render();
  });
}

async function copy(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    dialog.close();
    feedback(`已複製${label}。`);
  } catch {
    const textarea = element("textarea");
    textarea.value = text;
    textarea.readOnly = true;
    openDialog(`複製${label}`, [field("請使用瀏覽器的複製功能", textarea)]);
    textarea.focus();
    textarea.select();
  }
}

function suspendImportTimer() {
  if (!session.timerRunning || suspendedForImport) return;
  session.elapsedMs = clock.stop(session.elapsedMs);
  suspendedForImport = true;
  renderTimer();
}

function restoreImportTimer() {
  const wasRunning = suspendedForImport;
  suspendedForImport = false;
  if (!wasRunning || document.hidden) return;
  if (session.timerRunning) clock.start();
  else if (session.autoPaused) resume("return");
}

function startImportedPuzzle(raw, rawName) {
  const puzzle = parsePuzzle(raw);
  const name = parsePuzzleName(rawName);
  suspendedForImport = false;
  dialog.close();
  newSession(puzzle, name);
}

const isImageType = type => type.startsWith("image/");
const isImageFile = file => isImageType(file.type) || (!file.type && /\.(png|jpe?g|webp)$/i.test(file.name));

function pastedImage(data) {
  for (const item of Array.from(data?.items ?? [])) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file && (isImageType(item.type) || isImageFile(file))) return file;
  }
  return Array.from(data?.files ?? []).find(isImageFile);
}

async function readClipboardImage() {
  for (const item of await navigator.clipboard.read()) {
    const type = item.types.includes("image/png") ? "image/png" : item.types.find(isImageType);
    if (type) return item.getType(type);
  }
}

function openPuzzleImport(value = "", draftName = "") {
  suspendImportTimer();
  const input = element("textarea");
  input.id = "puzzle-input";
  input.value = value;
  input.placeholder = "貼上 81 個數字。用 0 或 . 代表空格。";
  input.spellcheck = false;
  input.setAttribute("autocapitalize", "off");
  const name = puzzleNameInput(draftName);
  const imageImport = button("從圖片匯入", {}, "soft");
  imageImport.addEventListener("click", () => openImageImport(input.value, name.value));
  openDialog("匯入題目", [
    field("81 字元題目字串", input),
    field("新題名稱（選填）", name),
    imageImport,
    button("帶入示範題", { action: "example" }),
    button("匯入解題過程", { action: "import-session" }, "soft"),
    element("p", "也可以直接貼上以 @SDN1 開頭的解題過程字串，會匯入完整紀錄。", "hint"),
  ], [submitButton("開始解題")], () => {
    const format = detectFormat(input.value);
    if (format === "sdn" || format === "sdn-packed" || format === "json") return importText(input.value);
    startImportedPuzzle(input.value, name.value);
  }, restoreImportTimer);
  onPuzzleImagePaste = image => { if (image) openImageImport(input.value, name.value, image); };
  input.focus();
}

function imageProofreading({ cells: readings, preview }, setPuzzle) {
  const review = element("div", undefined, "image-import-review");
  const original = element("figure");
  preview.setAttribute("role", "img");
  preview.setAttribute("aria-label", "原圖的棋盤範圍");
  original.append(element("figcaption", "原圖"), preview);
  const sheet = element("fieldset");
  sheet.append(element("legend", "校對給定數字"));
  const grid = element("div", undefined, "image-import-grid");
  const inputs = readings.map(({ digit, uncertain }, i) => {
    const input = element("input");
    input.type = "text";
    input.inputMode = "numeric";
    input.maxLength = 1;
    input.autocomplete = "off";
    input.value = digit || "";
    input.tabIndex = i === 0 ? 0 : -1;
    input.setAttribute("aria-label", coordinate(i));
    if (uncertain) input.setAttribute("aria-describedby", "image-import-status");
    input.toggleAttribute("data-uncertain", uncertain);
    input.addEventListener("focus", () => {
      for (const item of inputs) item.tabIndex = item === input ? 0 : -1;
      input.select();
    });
    input.addEventListener("input", () => {
      input.value = input.value.normalize("NFKC").replace(/[^1-9]/g, "");
      input.removeAttribute("data-uncertain");
      input.removeAttribute("aria-describedby");
      updatePuzzle();
    });
    input.addEventListener("keydown", event => {
      if (!event.key.startsWith("Arrow") || event.altKey || event.metaKey || event.ctrlKey) return;
      event.preventDefault();
      inputs[moveIndex(i, event.key)].focus();
    });
    return input;
  });
  function updatePuzzle() {
    const puzzle = inputs.map(input => input.value || "0").join("");
    const conflicts = findConflicts(initialBoard(puzzle));
    inputs.forEach((input, i) => input.setAttribute("aria-invalid", String(conflicts.has(i))));
    setPuzzle(puzzle);
  }
  grid.append(...inputs);
  sheet.append(grid);
  review.append(original, sheet);
  updatePuzzle();
  return review;
}

function openImageImport(previousText, draftName, initialFile) {
  const pane = element("div", undefined, "image-import");
  const file = element("input");
  file.type = "file";
  file.accept = "image/png,image/jpeg,image/webp";
  const pasteTarget = element("input");
  pasteTarget.id = "puzzle-image-paste";
  pasteTarget.type = "text";
  pasteTarget.inputMode = "none";
  pasteTarget.autocomplete = "off";
  pasteTarget.placeholder = "按 ⌘V／Ctrl+V，或長按後選「貼上」";
  pasteTarget.addEventListener("beforeinput", event => event.preventDefault());
  const pasteButton = button("貼上剪貼簿圖片", {}, "soft");
  pasteButton.hidden = !navigator.clipboard?.read;
  const status = element("p", "請使用清楚、完整且只有給定數字的 9 × 9 棋盤。辨識在此瀏覽器內完成。", "hint");
  status.id = "image-import-status";
  status.setAttribute("role", "status");
  const result = element("div");
  const name = puzzleNameInput(draftName);
  const back = button("返回題目字串", {});
  back.addEventListener("click", () => openPuzzleImport(previousText, name.value));
  const start = submitButton("開始解題");
  start.disabled = true;
  let puzzle;
  let latestScan = 0;
  const isCurrent = id => id === latestScan && pane.isConnected && dialog.open;
  async function scan(image) {
    const id = ++latestScan;
    puzzle = undefined;
    start.disabled = true;
    result.replaceChildren();
    dialogError("");
    status.textContent = "正在辨識棋盤與給定數字…";
    try {
      const { recognizePuzzleImage } = await import("./puzzle-image.js");
      if (!isCurrent(id)) return;
      const reading = await recognizePuzzleImage(image);
      if (!isCurrent(id)) return;
      const count = reading.cells.filter(cell => cell.digit).length;
      const uncertain = reading.cells.filter(cell => cell.uncertain).length;
      status.textContent = `辨識出 ${count} 個給定數字。請對照原圖校對所有格子，空格可留白。` +
        (uncertain ? ` 黃色標出 ${uncertain} 個需優先檢查的格子。` : "");
      result.replaceChildren(imageProofreading(reading, value => { puzzle = value; dialogError(""); }));
      start.disabled = false;
    } catch (error) {
      if (!isCurrent(id)) return;
      status.textContent = "請重新選擇或貼上圖片。";
      dialogError(error.message);
    }
  }
  file.addEventListener("change", () => { if (file.files.length) scan(file.files[0]); });
  function scanPastedImage(image) {
    if (!image) {
      dialogError("剪貼簿裡沒有可辨識的圖片。請先複製圖片本身或螢幕截圖，也可以直接選檔。");
      return;
    }
    file.value = "";
    scan(image);
  }
  pasteButton.addEventListener("click", async () => {
    const attempt = latestScan;
    pasteButton.disabled = true;
    dialogError("");
    try {
      const image = await readClipboardImage();
      if (isCurrent(attempt)) scanPastedImage(image);
    } catch {
      if (isCurrent(attempt)) dialogError("瀏覽器無法讀取剪貼簿。請在貼上區按 ⌘V／Ctrl+V，或直接選檔。");
    } finally { pasteButton.disabled = false; }
  });
  pane.append(field("選擇題目圖片", file), field("貼上題目圖片", pasteTarget), pasteButton, status, result, field("新題名稱（選填）", name));
  openDialog("從圖片匯入題目", [pane], [back, start], () => {
    if (puzzle !== undefined) startImportedPuzzle(puzzle, name.value);
  }, restoreImportTimer);
  onPuzzleImagePaste = scanPastedImage;
  pasteTarget.focus({ preventScroll: true });
  if (initialFile) scan(initialFile);
}

function openSessionImport() {
  suspendImportTimer();
  const file = element("input");
  file.id = "session-file";
  file.type = "file";
  file.accept = ".sdn,.txt,.json,text/plain,application/json";
  const input = element("textarea");
  input.id = "session-input";
  input.placeholder = "貼上以 @SDN1 開頭的解題過程字串";
  input.spellcheck = false;
  input.setAttribute("autocapitalize", "off");
  openDialog("匯入解題過程", [
    field("選擇 .sdn 或 .json 檔案", file),
    field("或貼上解題過程字串", input),
    element("p", "匯入會建立獨立紀錄。匯入期間暫停有效解題計時。", "hint"),
  ], [submitButton("匯入解題紀錄")], async () => {
    if (!file.files.length && !input.value.trim()) throw new Error("請選擇檔案或貼上解題過程字串。");
    await importText(file.files.length ? await file.files[0].text() : input.value);
  }, restoreImportTimer);
}

async function importText(text) {
  if (!storage) throw new Error("瀏覽器目前無法寫入本機資料庫。");
  const { session: item, format, warnings } = await importRecord(text, storage);
  suspendedForImport = false;
  dialog.close();
  enterSession(item);
  const source = format === "json" ? "Session JSON" : "解題過程字串";
  feedback(`已從${source}匯入完整解題紀錄。${warnings.join("；")}`);
}

function openExports() {
  const activeOnly = element("input");
  activeOnly.type = "checkbox";
  activeOnly.id = "export-active-path-only";
  const scope = element("label");
  scope.append(activeOnly, document.createTextNode(" 只匯出主幹（目前解題路徑）"));
  const backups = element("div", undefined, "button-row");
  backups.append(button("下載 Session JSON", { action: "download-session-json" }),
    button("複製 Session JSON", { action: "copy-session-json" }));
  openDialog("複製與匯出", [
    scope,
    element("p", "此選項適用於下方的解題過程字串、.sdn 檔和 Session JSON。", "hint"),
    button("複製解題過程字串", { action: "copy-sdn" }, "primary"),
    button("下載 .sdn 檔", { action: "download-sdn" }),
    button("複製可讀版", { action: "copy-sdn-text" }),
    element("p", "Session JSON 備份保留完整盤面和毫秒時間。", "hint"),
    backups,
    element("p", "以下格式只包含目前盤面，無法還原解題歷史。", "hint"),
    button("複製原始題目字串", { action: "copy-puzzle" }),
    button("複製此盤面的大數字字串", { action: "copy-board" }),
    button("複製此盤面的候選文字", { action: "copy-candidates" }),
  ]);
}

function sessionForExport() {
  const source = { ...session, elapsedMs: elapsed() };
  return $("export-active-path-only")?.checked ? sessionOnActivePath(source) : source;
}

function exportSdn(packed) {
  return encodeSdn(sessionForExport(), { packed });
}

const pad = n => String(n).padStart(2, "0");
function exportFileName(extension, date = new Date()) {
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  return `sudoku-${day}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}.${extension}`;
}

function exportSessionJson() {
  return serializeSession(sessionForExport());
}

function downloadRecord(text, extension, type, label) {
  const url = URL.createObjectURL(new Blob([text + "\n"], { type }));
  const link = element("a");
  link.href = url;
  link.download = exportFileName(extension);
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  dialog.close();
  feedback(`已下載${label}。`);
}

function exporting(task, suggestBackup = false) {
  return async () => {
    dialogError("");
    try { await task(); }
    catch (error) {
      const message = `匯出失敗：${error.message}${suggestBackup ? " 可以改用 Session JSON 備份。" : ""}`;
      if (dialog.open) dialogError(message);
      else feedback(message, true);
    }
  };
}

function openLibrary() {
  const list = element("div", undefined, "library-list");
  const ordered = [...sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const item of ordered) {
    const summary = sessionSummary(item);
    const entry = element("article", undefined, "library-item");
    const date = element("time", dateString(item.startedAt));
    date.dateTime = item.startedAt;
    const status = `${summary.givens} 個給定數字 · ${item.completedAt ? "完成" : "未完成"}${item.id === session.id ? " · 目前題目" : ""}`;
    const actions = element("div", undefined, "button-row");
    actions.append(
      button(item.completedAt ? "開啟" : "繼續解題", { sessionId: item.id, library: "solve" }),
      button("覆盤", { sessionId: item.id, library: "review" }),
      button(item.name ? "更名" : "命名", { sessionId: item.id, library: "rename" }),
      button("刪除", { sessionId: item.id, library: "delete" }, "quiet"),
    );
    entry.append(element("strong", item.name || "未命名題目", "puzzle-name"), element("p", status, "hint"), date,
      element("p", `${timeString(item === session ? elapsed() : item.elapsedMs)} · ${summary.steps} 小步 · ${summary.checkpoints} 大步`, "hint"),
      actions);
    list.append(entry);
  }
  if (!list.childElementCount) list.append(element("p", "目前沒有解題紀錄。", "hint"));
  const commands = [button("匯入解題過程", { action: "import-session" })];
  if (ordered.length) commands.push(button("刪除全部紀錄", { action: "delete-all-records" }, "danger"));
  openDialog("題目歷史", [list], commands);
}

function confirmClearLibrary() {
  if (!sessions.size) return;
  const cancel = button("取消", { action: "library" });
  openDialog("刪除全部解題紀錄", [
    element("p", `將永久刪除此瀏覽器中的 ${sessions.size} 筆紀錄，包含目前題目、解題時間、大步和封存分支。刪除後會回到空白建題畫面。`),
  ], [cancel, submitButton("永久刪除全部紀錄", "primary danger")], async () => {
    if (!storage) throw new Error("目前無法存取本機資料庫，請重新整理後再試。");
    clearingLibrary = true;
    try {
      await storage.clearAll();
      sessions.clear();
      openBlankDraft(session.settings);
      dialog.close();
      render();
      feedback("已刪除全部解題紀錄。");
    } finally { clearingLibrary = false; }
  });
  cancel.focus();
}

function pickLibraryItem(id, action) {
  const item = sessions.get(id);
  if (action === "rename") {
    openRenamePuzzle(item, true);
    return;
  }
  if (action === "delete") {
    confirmAction("刪除解題紀錄", "這筆紀錄的歷史和封存分支會一併移除。", "刪除紀錄", async () => {
      const fallback = [...sessions.values()].find(candidate => candidate.id !== id);
      deletingId = id;
      try { await storage?.remove(id, item === session ? fallback?.id : undefined); }
      finally { deletingId = undefined; }
      if (item === session) {
        // The durable removal has completed. Do not save the record while switching.
        session = null;
        clock.reset();
        if (fallback) enterSession(fallback);
        else newSession(EXAMPLE);
      }
      sessions.delete(id);
    });
    return;
  }
  dialog.close();
  if (item === session && screen === "solve" && action === "review") enterReview();
  else enterSession(item, action);
}

function openRenamePuzzle(item = session, fromLibrary = false) {
  if (!sessions.has(item.id)) return;
  const name = puzzleNameInput(item.name);
  const buttons = fromLibrary ? [button("返回題目歷史", { action: "library" })] : [];
  buttons.push(submitButton("儲存題目名稱"));
  openDialog("題目名稱", [field("名稱（選填）", name)], buttons, () => {
    const value = parsePuzzleName(name.value);
    if (item.name !== value) {
      item.name = value;
      save(false, item);
    }
    if (fromLibrary) openLibrary();
    else dialog.close();
    render();
  });
  name.focus();
  name.select();
}

function openCurrentCheckpoint() {
  if (screen === "review") openCheckpoint(review.index, displayedPath());
  else if (canSolve()) openCheckpoint();
}

function openCheckpoint(index = activePath(session).cursor, path = activePath(session)) {
  const point = path.checkpoints.find(item => item.historyIndex === index);
  const title = element("input");
  title.type = "text";
  title.id = "checkpoint-title";
  title.value = point?.title ?? "";
  title.placeholder = "例如 XY-chain";
  const description = element("textarea");
  description.id = "checkpoint-description";
  description.value = point?.description ?? "";
  description.placeholder = "記錄推理過程、鏈的構造或消去結果";
  const actions = [submitButton(point ? "儲存大步" : "新增大步")];
  if (point) actions.unshift(button("刪除大步", { removeCheckpoint: index, pathId: path.id }, "danger"));
  const fields = [field("標題（選填）", title), field("內文（選填）", description)];
  if (isReviewEditing()) fields.push(element("p", `大步會記在第 ${index} 步的原覆盤盤面。`, "hint"));
  openDialog(point ? `編輯第 ${index} 步的大步` : `標記第 ${index} 步為大步`,
    fields, actions, () => {
      if (changeCheckpoint(session, { title: title.value, description: description.value }, stamp(), undefined, index, path.id)) save();
      dialog.close();
      render();
    });
  title.focus();
}

function openSettings() {
  const toggle = element("input");
  toggle.type = "checkbox";
  toggle.checked = session.settings.autoEliminate;
  toggle.id = "auto-eliminate";
  const label = element("label");
  label.append(toggle, document.createTextNode(" 填數時自動消去同儕的相同候選與角落標記"));
  const outlineSelect = element("select");
  outlineSelect.id = "highlight-outline";
  for (const [value, text] of [["none", "無（只用底色）"], ["merged", "合併外框"]]) {
    const option = element("option", text);
    option.value = value;
    outlineSelect.append(option);
  }
  outlineSelect.value = outline;
  const shortcuts = element("dl", undefined, "shortcut-list");
  const rows = [
    ["1–9", "使用目前工具，染色模式下對應色票"], ["方向鍵", "移動格子（在邊界環繞）或切換覆盤小步"],
    ["Alt / Option + 數字", "在個別候選染色模式選取焦點格的候選"],
    ["N / K / C / G", "大數字、角落、中央候選、染色"],
    ["Shift + 數字", "暫用角落。九宮格模式停用角落"],
    ["Shift + 點選或方向鍵", "加選點到或移到的格子"],
    ["Ctrl / Cmd + 點選或拖曳", "切換個別格子的選取"],
    ["Ctrl / Cmd + 數字", "暫用中央候選。瀏覽器可能保留此快捷鍵，可改按數字面板"],
    ["V / A", "切換顯示、補候選"], ["M", "新增或編輯目前解題或覆盤步驟的大步"],
    ["L", "展開或收合解題過程"], ["Ctrl / Cmd + A", "全選棋盤"],
    ["Ctrl / Cmd + Z", "復原目前解題或暫編的操作"], ["Ctrl / Cmd + Shift + Z", "重做目前解題或暫編的操作"],
    ["Delete / Backspace", "清除目前工具的項目"], ["Escape", "清除高亮或選取"],
    ["Shift + ← / →", "上一大步或下一大步"], ["Home / End", "覆盤初始或最後一步"],
  ];
  for (const [key, description] of rows) {
    const term = element("dt");
    term.append(element("kbd", key));
    shortcuts.append(term, element("dd", description));
  }
  openDialog("設定與快捷鍵", [
    label,
    field("單數字高亮外框", outlineSelect),
    element("p", "有效時間會在切換背景、匯入紀錄、編輯題目或進入覆盤時暫停。", "hint"),
    shortcuts,
  ], [submitButton("儲存設定")], () => {
    session.settings.autoEliminate = toggle.checked;
    writeOutline(outlineSelect.value);
    save();
    dialog.close();
    render();
  });
}

function openAudit() {
  const labels = {
    transaction: "盤面操作", fork: "封存並建立分支", undo: "復原", redo: "重做", complete: "完成",
    "checkpoint-create": "新增大步", "checkpoint-edit": "編輯大步", "checkpoint-remove": "取消大步",
    "timer-pause": "暫停計時", "timer-resume": "繼續計時",
  };
  const list = element("ol", undefined, "audit-list");
  for (const event of session.auditLog) {
    const step = event.pathId && session.paths.find(path => path.id === event.pathId)?.steps[event.historyIndex - 1];
    const operation = event.type === "transaction" && step ? actionLabels[step.action] : labels[event.type];
    const label = event.title ? ` · ${event.title}` : "";
    list.append(element("li", `${operation} · ${dateString(event.timestamp)} · ${timeString(event.elapsedMs)}${label}`));
  }
  openDialog("操作日誌", [list.childElementCount ? list : element("p", "尚無操作事件。", "hint")]);
}

function moveHistory(direction) {
  if (isReviewEditing()) {
    const attempt = review.draft;
    const index = attempt.cursor + direction;
    if (index >= 0 && index < attempt.boards.length) attempt.cursor = index;
  } else if (canSolve() && moveCursor(session, direction, stamp())) save();
}

const actions = {
  import: () => openPuzzleImport(),
  "delete-all-records": confirmClearLibrary,
  "import-session": openSessionImport,
  example: () => { $("puzzle-input").value = EXAMPLE; $("puzzle-input").focus(); },
  new: () => openDialog("新題", [
    button("從空白盤面建題", { action: "edit-blank" }, "primary"),
    ...(sessions.has(session.id) ? [button("編輯目前題目的原始給定數字", { action: "edit-givens" })] : []),
    button("開始示範題", { action: "restart-example" }),
  ]),
  "edit-blank": () => { dialog.close(); enterEditor(EMPTY_PUZZLE); },
  "edit-givens": () => { dialog.close(); enterEditor(session.puzzle, session.name); },
  "restart-example": () => { dialog.close(); newSession(EXAMPLE); },
  "cancel-editor": leaveEditor,
  start: () => newSession(boardString(draft), $("draft-name").value),
  library: openLibrary,
  settings: openSettings,
  "check-solutions": checkSolutions,
  exports: openExports,
  "copy-puzzle": () => copy(session.puzzle, "原始題目"),
  "copy-board": () => copy(boardString(board()), "盤面大數字"),
  "copy-candidates": () => copy(candidateText(board()), "候選盤面"),
  "copy-sdn": exporting(async () => copy(await exportSdn(true), "解題過程字串"), true),
  "copy-sdn-text": exporting(async () => copy(await exportSdn(false), "可讀版解題過程"), true),
  "download-sdn": exporting(async () => downloadRecord(await exportSdn(true), "sdn", "text/plain;charset=utf-8", "解題過程檔"), true),
  "copy-session-json": exporting(() => copy(exportSessionJson(), " Session JSON")),
  "download-session-json": exporting(() => downloadRecord(exportSessionJson(), "json", "application/json", " Session JSON")),
  "clear-highlight": () => { view.highlight = null; },
  restart: () => newSession(session.puzzle, session.name),
  "rename-puzzle": () => openRenamePuzzle(),
  review: () => enterReview(),
  "review-edit": toggleReviewEditing,
  "leave-review": leaveReview,
  timer: () => session.timerRunning ? pause("manual") : resume("manual"),
  audit: openAudit,
  undo: () => moveHistory(-1),
  redo: () => moveHistory(1),
  checkpoint: openCurrentCheckpoint,
  fill: () => apply({ kind: "auto-fill", all: false }),
  "prune-candidates": () => {
    const changed = apply({ kind: "prune-candidates" });
    feedback(changed ? "已刪除不合法的中央候選。" : "沒有需要刪除的中央候選。");
  },
  recalculate: () => confirmAction("重新計算所有候選", "全部重算會依目前大數字產生合法候選，可能還原先前手動消去的數字。",
    "全部重算", () => apply({ kind: "auto-fill", all: true })),
  clear: event => clearEntry(currentTool(modifierKeys(event))),
  unselect: () => clearSelection(view),
  "clear-colors": () => apply({ kind: "clear-all-colors" }),
  "select-all": () => { if (canEdit()) selectAll(view); },
  multi: () => { view.multi = !view.multi; },
  "close-dialog": () => { if (!dialogBusy) dialog.close(); },
};

function clickCell(i, event) {
  const digit = Number(event.target.closest("[data-candidate]")?.dataset.candidate);
  const toggle = event.metaKey || event.ctrlKey || view.multi;
  if (isCandidateColor(view, currentTool(modifierKeys(event))) && digit && canEdit()) selectMark(view, i, digit, toggle || event.shiftKey);
  else selectCell(view, i, { add: canEdit() && event.shiftKey, toggle: canEdit() && toggle });
  if (screen !== "editor" && view.selected.has(i)) highlightCell(i);
}

function boardPoint(event) {
  const rect = boardNode.getBoundingClientRect();
  return {
    x: (event.clientX - rect.left - boardNode.clientLeft) * 9 / boardNode.clientWidth,
    y: (event.clientY - rect.top - boardNode.clientTop) * 9 / boardNode.clientHeight,
  };
}

document.addEventListener("pointerdown", event => {
  if (!event.isPrimary) return;
  boardDrag = undefined;
  skipDragClick = false;
  if (!ready || dialog.open || event.button !== 0 || !canEdit()) return;
  const cell = event.target.closest("#board [data-cell]");
  if (!cell || (event.pointerType === "touch" && !view.multi) ||
      isCandidateColor(view, currentTool(modifierKeys(event)))) return;
  const start = Number(cell.dataset.cell);
  boardDrag = {
    id: event.pointerId, start, x: event.clientX, y: event.clientY, point: boardPoint(event),
    toggle: event.ctrlKey || event.metaKey, visited: new Set(), active: false,
  };
});

document.addEventListener("pointermove", event => {
  const drag = boardDrag;
  if (drag?.id !== event.pointerId || dialog.open || !canEdit()) return;
  if (!drag.active && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4) return;
  const point = boardPoint(event);
  const crossed = cellsAlongSegment(drag.point, point).filter(i => !drag.visited.has(i));
  drag.point = point;
  if (!crossed.length || (!drag.active && crossed.every(i => i === drag.start))) return;
  if (!drag.active) {
    if (drag.toggle) view.allSelected = false;
    else clearSelection(view);
    if (!crossed.includes(drag.start)) crossed.unshift(drag.start);
    drag.active = true;
  }
  for (const i of crossed) {
    selectCell(view, i, { add: !drag.toggle, toggle: drag.toggle });
    drag.visited.add(i);
  }
  render();
});

document.addEventListener("pointerup", event => {
  if (boardDrag?.id !== event.pointerId) return;
  if (boardDrag.active) {
    skipDragClick = true;
    if (!dialog.open && canEdit() && view.focus !== null) cells[view.focus].focus({ preventScroll: true });
  }
  boardDrag = undefined;
});

document.addEventListener("pointercancel", event => {
  if (boardDrag?.id === event.pointerId) boardDrag = undefined;
});

document.addEventListener("click", event => {
  if (!ready || dialogBusy) return;
  if (skipDragClick && event.detail > 0) {
    skipDragClick = false;
    return;
  }
  const { target } = event;
  if (!(target instanceof Element)) return;
  const node = target.closest("button");
  if (!node) {
    if (dialog.open || (!view.selected.size && view.highlight === null) ||
        target.closest("#board, a, input, textarea, select, label, summary, [contenteditable], [role='button']")) return;
    clearSelection(view);
    view.highlight = null;
    render();
    return;
  }
  if (node.disabled) return;
  const data = node.dataset;
  try {
    if (data.cell !== undefined) clickCell(Number(data.cell), event);
    else if (data.action) actions[data.action]?.(event);
    else if (data.display) changeDisplay(data.display);
    else if (data.tool) changeTool(data.tool);
    else if (data.digit) pickDigit(Number(data.digit), currentTool(modifierKeys(event)));
    else if (data.color) colorAction("color", data.color);
    else if (data.colorTarget) { view.colorTarget = data.colorTarget; view.marks.clear(); }
    else if (data.nav && !isReviewEditing()) review.index = reviewIndex(displayedPath(), review.index, data.nav);
    else if (data.jump !== undefined && !isReviewEditing()) review.index = Number(data.jump);
    else if (data.library) pickLibraryItem(data.sessionId, data.library);
    else if (data.checkpointIndex !== undefined) openCheckpoint(Number(data.checkpointIndex),
      screen === "review" ? displayedPath() : activePath(session));
    else if (data.preview !== undefined) enterReview(Number(data.preview));
    else if (data.historyMode) liveMode = data.historyMode;
    else if (data.removeCheckpoint !== undefined) {
      changeCheckpoint(session, null, stamp(), undefined, Number(data.removeCheckpoint), data.pathId);
      save();
      dialog.close();
    } else return;
    if (!dialog.open) render();
  } catch (error) { feedback(error.message, true); }
});

$("timeline").addEventListener("input", event => {
  if (isReviewEditing()) return;
  review.index = Number(event.target.value);
  render();
});
$("review-path").addEventListener("change", event => {
  if (isReviewEditing()) return;
  review.pathId = event.target.value;
  review.index = review.pathId === session.activePathId ? activePath(session).cursor : displayedPath().steps.length;
  render();
});
dialog.addEventListener("cancel", event => {
  if (dialogBusy) event.preventDefault();
});
dialog.addEventListener("close", () => {
  if (dialog.open) return;
  afterDialog?.();
  afterDialog = null;
  onPuzzleImagePaste = undefined;
});
document.addEventListener("paste", event => {
  if (!dialog.open || dialogBusy || !onPuzzleImagePaste || event.defaultPrevented) return;
  const image = pastedImage(event.clipboardData);
  if (!image && event.target.id !== "puzzle-image-paste") return;
  event.preventDefault();
  onPuzzleImagePaste(image);
});
$("dialog-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (!submitDialog || dialogBusy) return;
  dialogBusy = true;
  const submit = event.submitter;
  if (submit) submit.disabled = true;
  dialogError("");
  try { await submitDialog(); }
  catch (error) { dialogError(error.message); }
  finally {
    dialogBusy = false;
    if (submit) submit.disabled = false;
  }
});

function handleShortcut(event) {
  const { key } = event;
  const lower = key.toLowerCase();
  const command = event.ctrlKey || event.metaKey;
  const digit = digitFromKey(key, event.code ?? "");
  if (command && (lower === "a" || lower === "z")) {
    if (lower === "a" && canEdit()) selectAll(view);
    else if (lower === "z" && canEdit()) moveHistory(event.shiftKey ? 1 : -1);
    else return false;
  } else if (event.altKey) {
    const i = view.focus;
    if (command || !digit || !isCandidateColor(view, currentTool()) || i === null ||
        !board()[i].candidates.includes(digit)) return false;
    selectMark(view, i, digit, view.multi);
  } else if (digit) pickDigit(digit);
  else if (key === "Delete" || key === "Backspace") clearEntry();
  else if (command) return false;
  else if (key === "Escape") {
    if (view.highlight !== null) view.highlight = null;
    else clearSelection(view);
  } else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(key)) {
    if (screen === "review" && !isReviewEditing()) {
      const direction = { Home: "first", End: "last", ArrowLeft: "prev", ArrowRight: "next" }[key];
      if (!direction) return false;
      review.index = reviewIndex(displayedPath(), review.index,
        event.shiftKey && key.startsWith("Arrow") ? direction + "-point" : direction);
    } else if (key.startsWith("Arrow")) {
      const from = view.focus;
      const target = from === null ? 0 : moveIndex(from, key);
      selectCell(view, target, { add: canEdit() && event.shiftKey });
      cells[target].focus();
      if (screen !== "editor") highlightCell(target);
    } else return false;
  } else if (lower === "v" && screen !== "editor") changeDisplay(view.display === "notes" ? "grid" : "notes");
  else if (lower === "a" && canEdit()) apply({ kind: "auto-fill", all: false });
  else if (lower === "m" && (canSolve() || screen === "review")) openCurrentCheckpoint();
  else if (lower === "l" && screen === "solve") $("live-history").open = !$("live-history").open;
  else {
    const tool = { n: "normal", k: "corner", c: "center", g: "color" }[lower];
    if (!tool || screen === "editor") return false;
    changeTool(tool);
  }
  return true;
}

document.addEventListener("keydown", event => {
  if (!ready || event.defaultPrevented || event.isComposing || dialog.open ||
    event.target.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
  updateModifiers(modifierKeys(event));
  try {
    if (!handleShortcut(event)) return;
    event.preventDefault();
    render();
  } catch (error) { feedback(error.message, true); }
});

function updateModifiers(next) {
  if (currentTool() === currentTool(next)) {
    modifiers = next;
    return;
  }
  modifiers = next;
  if (ready) renderTools(board());
}
document.addEventListener("keyup", event => {
  if (ready) updateModifiers(dialog.open ? {} : modifierKeys(event));
});
window.addEventListener("blur", () => {
  boardDrag = undefined;
  if (ready) updateModifiers({});
});

document.addEventListener("visibilitychange", () => {
  if (!ready) return;
  if (document.hidden) { updateModifiers({}); pause("background", true); }
  else if (session.autoPaused && !suspendedForImport) resume("return");
  renderTimer();
});
window.addEventListener("pagehide", () => {
  if (ready) pause("background", true);
});
window.addEventListener("pageshow", event => {
  if (ready && event.persisted && session.autoPaused && !suspendedForImport) {
    resume("return");
    renderTimer();
  }
});
setInterval(() => {
  if (!ready || screen !== "solve" || !session.timerRunning || suspendedForImport) return;
  renderTimer();
  if (performance.now() - lastTickSave >= 1000) {
    save();
    lastTickSave = performance.now();
  }
}, 250);

async function boot() {
  try {
    storage = await openStorage();
    const library = await storage.load();
    for (const item of library.sessions) sessions.set(item.id, item);
    const saved = sessions.get(library.activeId) ?? library.sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (saved) enterSession(saved);
    else if (library.historyCleared) { openBlankDraft(); render(); }
    else newSession(EXAMPLE);
  } catch (error) {
    storage = undefined;
    storageError(error);
    newSession(EXAMPLE);
  }
  ready = true;
}

boot();
