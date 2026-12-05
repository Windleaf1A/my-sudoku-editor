import { COLOR_IDS, DIGITS, fieldEqual, initialBoard, isSolved, parsePuzzle } from "./board.js";
import { activePath, boardAt, newId, parsePuzzleName, SCHEMA_VERSION } from "./history.js";
import { TOOLS } from "./view.js";
import { decodeSdn, detectFormat } from "./sdn.js";

const SOURCES = ["manual", "auto-elimination", "auto-fill"];
const ACTIONS = ["place", "clear-value", "corner", "clear-corner", "candidate", "clear-candidate",
  "auto-fill", "prune-candidates", "color", "clear-color", "clear-all-colors"];
const EVENTS = ["transaction", "fork", "undo", "redo", "complete", "checkpoint-create",
  "checkpoint-edit", "checkpoint-remove", "timer-pause", "timer-resume"];
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
const isId = value => typeof value === "string" && value.length > 0 && value.length <= 128;
const isTime = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isDigit = value => DIGITS.includes(value);
const isSet = (value, options, limit = options.length) => Array.isArray(value) &&
  value.length <= limit && value.every((item, i) => options.includes(item) &&
    (i === 0 || options.indexOf(value[i - 1]) < options.indexOf(item)));
const isColorSet = value => isSet(value, COLOR_IDS, 4);
const fields = {
  value: value => value === null || isDigit(value),
  cornerMarks: value => isSet(value, DIGITS),
  candidates: value => isSet(value, DIGITS),
  candidatesInitialized: value => typeof value === "boolean",
  cellColors: isColorSet,
  candidateColors: value => isRecord(value) && Object.entries(value).every(([digit, colors]) =>
    String(Number(digit)) === digit && isDigit(Number(digit)) && isColorSet(colors) && colors.length > 0),
};

function requireData(valid, message) {
  if (!valid) throw new Error(`紀錄格式錯誤：${message}。`);
}

function validateStep(step, board, elapsedBefore, elapsedTotal) {
  requireData(isRecord(step) && isId(step.id) && ACTIONS.includes(step.action) &&
    isTime(step.timestamp) && isCount(step.elapsedMs) && step.elapsedMs >= elapsedBefore &&
    step.elapsedMs <= elapsedTotal && Array.isArray(step.changes) && step.changes.length > 0, "盤面步驟無效");
  const touched = new Set();
  for (const change of step.changes) {
    requireData(isRecord(change) && isCount(change.cellIndex) && change.cellIndex < 81 &&
      Object.prototype.hasOwnProperty.call(fields, change.field) && SOURCES.includes(change.source), "盤面變更無效");
    const cell = board[change.cellIndex];
    const valid = fields[change.field];
    requireData(valid(change.before) && valid(change.after) && !fieldEqual(change.before, change.after) &&
      fieldEqual(change.before, cell[change.field]), "盤面歷史無法重建");
    board[change.cellIndex] = { ...cell, [change.field]: change.after };
    touched.add(change.cellIndex);
  }
  for (const i of touched) {
    const cell = board[i];
    requireData((cell.given === null || cell.value === cell.given) &&
      (!cell.value || (!cell.cornerMarks.length && !cell.candidates.length && !cell.candidatesInitialized)) &&
      (cell.candidatesInitialized || !cell.candidates.length) &&
      Object.keys(cell.candidateColors).every(digit => cell.candidates.includes(Number(digit))), "格子的數字或標記互相衝突");
  }
}

function migrateSession(data) {
  if (!isRecord(data)) return data;
  if (!Object.hasOwn(data, "name")) data.name = "";
  if (isRecord(data.settings)) {
    if (data.settings.tool === "highlight") {
      delete data.settings.selectedCells;
      delete data.settings.selectedCandidates;
      delete data.settings.allSelected;
      delete data.viewState;
      delete data.view;
      data.settings.tool = "normal";
    }
    data.settings.tool ??= "normal";
  }
  if (data.schemaVersion === 1) migrateLabels(data);
  if (data.schemaVersion === 2) migrateCheckpointUpdates(data);
  return data;
}

function migrateLabels(data) {
  if (Array.isArray(data.paths)) {
    for (const path of data.paths) {
      if (!Array.isArray(path?.checkpoints)) continue;
      for (const point of path.checkpoints) {
        if (!isRecord(point) || typeof point.label !== "string") continue;
        point.title = "";
        point.description = point.label;
        delete point.label;
      }
    }
  }
  if (Array.isArray(data.auditLog)) {
    for (const event of data.auditLog) {
      if (!isRecord(event) || typeof event.label !== "string") continue;
      event.title = "";
      event.description = event.label;
      delete event.label;
    }
  }
  data.schemaVersion = 2;
}

// Replay only checkpoint events. A new branch inherits the notes as they
// existed at the fork, independently of later edits to either branch.
function migrateCheckpointUpdates(data) {
  const updates = new Map();
  if (Array.isArray(data.auditLog)) {
    for (const event of data.auditLog) {
      if (!isRecord(event)) continue;
      if (event.type === "fork") {
        const parent = updates.get(event.from) ?? new Map();
        updates.set(event.to, new Map([...parent].filter(([index]) => index <= event.historyIndex)));
      } else if (["checkpoint-create", "checkpoint-edit", "checkpoint-remove"].includes(event.type)) {
        if (!updates.has(event.pathId)) updates.set(event.pathId, new Map());
        const notes = updates.get(event.pathId);
        if (event.type === "checkpoint-remove") notes.delete(event.historyIndex);
        else if (isTime(event.timestamp)) notes.set(event.historyIndex, event.timestamp);
      }
    }
  }
  if (Array.isArray(data.paths)) {
    for (const path of data.paths) {
      if (!Array.isArray(path?.checkpoints)) continue;
      for (const point of path.checkpoints) {
        if (!isRecord(point) || "updatedAt" in point) continue;
        point.updatedAt = updates.get(path.id)?.get(point.historyIndex) ?? point.createdAt;
      }
    }
  }
  data.schemaVersion = SCHEMA_VERSION;
}

export function deserializeSession(json) {
  let data;
  try { data = JSON.parse(json); } catch { throw new Error("檔案不是有效的 JSON。"); }
  data = migrateSession(data);
  requireData(isRecord(data) && data.schemaVersion === SCHEMA_VERSION, "不支援此 schemaVersion");
  data.name = parsePuzzleName(data.name);
  requireData(isId(data.id) && typeof data.puzzle === "string" && parsePuzzle(data.puzzle) === data.puzzle &&
    isTime(data.startedAt) && isTime(data.updatedAt) && isCount(data.elapsedMs) &&
    typeof data.timerRunning === "boolean" && typeof data.autoPaused === "boolean" &&
    !(data.timerRunning && data.autoPaused) && (data.completedAt === null
      ? data.completedElapsedMs === null
      : isTime(data.completedAt) && isCount(data.completedElapsedMs) && data.completedElapsedMs <= data.elapsedMs &&
        !data.timerRunning && !data.autoPaused), "題目或計時資訊無效");
  requireData(isRecord(data.settings) && ["notes", "grid"].includes(data.settings.display) &&
    typeof data.settings.autoEliminate === "boolean" && TOOLS.includes(data.settings.tool), "設定無效");
  requireData(Array.isArray(data.paths) && data.paths.length && isId(data.activePathId), "缺少解題路徑");

  requireData(fieldEqual(data.initialBoard, initialBoard(data.puzzle)), "初始盤面與原題不一致");
  const seen = new Map();
  for (const path of data.paths) {
    requireData(isRecord(path) && isId(path.id) && !seen.has(path.id) && Array.isArray(path.steps) &&
      Array.isArray(path.checkpoints) && isCount(path.cursor) && path.cursor <= path.steps.length, "解題路徑無效");
    if (seen.size === 0) requireData(path.parentPathId === null && path.forkIndex === null, "初始路徑無效");
    else {
      const parent = seen.get(path.parentPathId);
      requireData(parent && isCount(path.forkIndex) && path.forkIndex < parent.steps.length &&
        path.forkIndex < path.steps.length && path.steps.slice(0, path.forkIndex)
          .every((step, i) => fieldEqual(step, parent.steps[i])), "封存路徑的分岔點無效");
    }
    const board = initialBoard(data.puzzle);
    let elapsed = 0;
    let currentSolved = path.cursor === 0 && isSolved(board);
    const stepIds = new Set();
    for (const [i, step] of path.steps.entries()) {
      validateStep(step, board, elapsed, data.elapsedMs);
      requireData(fieldEqual(step.after, board), "盤面快照與變更明細不一致");
      requireData(!stepIds.has(step.id), "步驟編號重複");
      stepIds.add(step.id);
      elapsed = step.elapsedMs;
      if (i + 1 === path.cursor) currentSolved = isSolved(board);
    }
    if (path.id === data.activePathId) {
      requireData(currentSolved === Boolean(data.completedAt), "完成狀態與目前盤面不一致");
    }
    const pointIndices = new Set();
    const pointIds = new Set();
    for (const point of path.checkpoints) {
      requireData(isRecord(point) && isId(point.id) && !pointIds.has(point.id) && isCount(point.historyIndex) &&
        point.historyIndex <= path.steps.length && !pointIndices.has(point.historyIndex) &&
        typeof point.title === "string" && !/[\r\n]/.test(point.title) &&
        typeof point.description === "string" && isTime(point.createdAt) && isTime(point.updatedAt), "大步資訊無效");
      const step = path.steps[point.historyIndex - 1];
      requireData(point.boardTimestamp === (step?.timestamp ?? data.startedAt) &&
        point.boardElapsedMs === (step?.elapsedMs ?? 0), "大步時間與盤面不符");
      pointIndices.add(point.historyIndex);
      pointIds.add(point.id);
    }
    requireData(path.checkpoints.every((point, i) => i === 0 ||
      path.checkpoints[i - 1].historyIndex < point.historyIndex), "大步順序無效");
    seen.set(path.id, path);
  }
  requireData(seen.has(data.activePathId), "缺少目前的解題路徑");
  requireData(Array.isArray(data.auditLog), "缺少操作日誌");
  const recordedSteps = new Set();
  for (const event of data.auditLog) {
    requireData(isRecord(event) && EVENTS.includes(event.type) && isTime(event.timestamp) &&
      isCount(event.elapsedMs) && event.elapsedMs <= data.elapsedMs, "操作日誌無效");
    if (event.type.startsWith("timer-")) continue;
    if (event.type === "fork") {
      const fork = seen.get(event.to);
      requireData(fork && fork.parentPathId === event.from && fork.forkIndex === event.historyIndex, "分支日誌無效");
      continue;
    }
    const path = seen.get(event.pathId);
    requireData(path && isCount(event.historyIndex) && event.historyIndex <= path.steps.length, "日誌指向無效盤面");
    if (event.type === "transaction") {
      const step = path.steps[event.historyIndex - 1];
      requireData(step && event.stepId === step.id && event.timestamp === step.timestamp &&
        event.elapsedMs === step.elapsedMs, "盤面步驟與日誌不一致");
      recordedSteps.add(step.id);
    }
    if (event.type === "checkpoint-create" || event.type === "checkpoint-edit") {
      requireData(typeof event.title === "string" && !/[\r\n]/.test(event.title) &&
        typeof event.description === "string", "大步日誌無效");
    }
  }
  for (const path of data.paths) {
    requireData(path.steps.every(step => recordedSteps.has(step.id)), "缺少盤面步驟的操作日誌");
  }
  if (data.completedAt) {
    const path = seen.get(data.activePathId);
    const step = path.steps[path.cursor - 1];
    requireData(data.completedAt === (step?.timestamp ?? data.startedAt) &&
      data.completedElapsedMs === (step?.elapsedMs ?? 0), "完成時間與盤面步驟不一致");
  }
  // IndexedDB stores field changes once. The exchange format includes snapshots
  // so another reader can view any step or independently verify the changes.
  delete data.initialBoard;
  for (const path of data.paths) {
    for (const step of path.steps) delete step.after;
  }
  return data;
}

export function serializeSession(session) {
  const paths = session.paths.map(path => ({
    ...path,
    steps: path.steps.map((step, i) => ({ ...step, after: boardAt(session, path, i + 1) })),
  }));
  return JSON.stringify({ ...session, initialBoard: initialBoard(session.puzzle), paths }, null, 2);
}

export async function importSession(json, storage) {
  const session = deserializeSession(json);
  session.id = newId();
  await storage.save(session, true);
  return session;
}

// Imports a solve record from SDN text (packed or readable) or legacy Session JSON.
// Nothing is written unless the whole record validates.
export async function importRecord(text, storage) {
  const format = detectFormat(text);
  if (format === "sdn" || format === "sdn-packed") {
    const { session, warnings } = await decodeSdn(text);
    session.id = newId();
    await storage.save(session, true);
    return { session, format, warnings };
  }
  if (format === "json") return { session: await importSession(text, storage), format, warnings: [] };
  throw new Error(format === "puzzle" ? "這是 81 字元題目。請用「匯入題目」開始新題。"
    : "無法辨識格式。請貼上以 @SDN1 開頭的解題過程字串，或舊版 Session JSON。");
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function openStorage(factory = globalThis.indexedDB, name = "my-sudoku-editor") {
  if (!factory) throw new Error("瀏覽器未提供 IndexedDB。");
  // Close legacy connections before they can write without the history reset check.
  const request = factory.open(name, 2);
  request.onupgradeneeded = event => {
    if (event.oldVersion !== 0) return;
    request.result.createObjectStore("sessions", { keyPath: "id" });
    request.result.createObjectStore("meta");
  };
  const db = await requestResult(request);
  db.onversionchange = () => db.close();
  let pending = Promise.resolve();
  // Records held by this connection belong to the generation it first observed.
  let history;
  const observeHistory = reset => (history ??= { reset }).reset;
  const write = operation => {
    const expected = history;
    // Queue transactions in IndexedDB immediately so rapid edits aren't waiting in JavaScript on reload.
    const result = new Promise((resolve, reject) => {
      const tx = db.transaction(["sessions", "meta"], "readwrite");
      const meta = tx.objectStore("meta");
      const current = meta.get("historyReset");
      let stale = false;
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(stale ? new Error("題目歷史已清除，請重新整理此分頁。") : tx.error ?? new Error("儲存交易中斷。"));
      current.onsuccess = () => {
        // A tab with an older board must not save it back after another tab clears the library.
        if ((expected ? expected.reset : observeHistory(current.result)) !== current.result) {
          stale = true;
          tx.abort();
        } else operation(tx.objectStore("sessions"), meta);
      };
    });
    pending = result.catch(() => {});
    return result;
  };
  return {
    close() { db.close(); },
    async load() {
      await pending;
      const tx = db.transaction(["sessions", "meta"]);
      const meta = tx.objectStore("meta");
      const [sessions, activeId, reset] = await Promise.all([
        requestResult(tx.objectStore("sessions").getAll()),
        requestResult(meta.get("active")),
        requestResult(meta.get("historyReset")),
      ]);
      observeHistory(reset);
      return { sessions: sessions.map(migrateSession), activeId, historyCleared: reset !== undefined };
    },
    save(session, makeActive = false) {
      const snapshot = structuredClone(session);
      return write((sessions, meta) => {
        sessions.put(snapshot);
        if (makeActive) meta.put(snapshot.id, "active");
      });
    },
    remove(id, fallbackId) {
      return write((sessions, meta) => {
        sessions.delete(id);
        const active = meta.get("active");
        active.onsuccess = () => {
          if (active.result !== id) return;
          if (fallbackId) meta.put(fallbackId, "active");
          else meta.delete("active");
        };
      });
    },
    async clearAll() {
      const reset = newId();
      await write((sessions, meta) => {
        sessions.clear();
        meta.delete("active");
        meta.put(reset, "historyReset");
      });
      history = { reset };
    },
  };
}

export function sessionSummary(session) {
  return {
    givens: [...session.puzzle].filter(d => d !== "0").length,
    steps: activePath(session).cursor,
    checkpoints: activePath(session).checkpoints.length,
  };
}
