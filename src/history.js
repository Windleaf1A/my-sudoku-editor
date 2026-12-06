import { initialBoard, isSolved, parsePuzzle, transact } from "./board.js";

export const SCHEMA_VERSION = 3;
export const DEFAULT_SETTINGS = { display: "notes", autoEliminate: true, tool: "normal" };
export const PUZZLE_NAME_LIMIT = 120;
export const newId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
export const now = () => new Date().toISOString();

export function parsePuzzleName(value) {
  if (typeof value !== "string" || /[\r\n\u2028\u2029\uD800-\uDFFF]/u.test(value)) {
    throw new Error("題目名稱必須是單行文字。");
  }
  const name = value.trim();
  if (name.length > PUZZLE_NAME_LIMIT) throw new Error(`題目名稱最多 ${PUZZLE_NAME_LIMIT} 字元。`);
  return name;
}

export function createSession(input, settings = DEFAULT_SETTINGS, startedAt = now(), name = "") {
  const puzzle = parsePuzzle(input);
  const board = initialBoard(puzzle);
  const path = { id: newId(), parentPathId: null, forkIndex: null, steps: [], checkpoints: [], cursor: 0 };
  const completedAt = isSolved(board) ? startedAt : null;
  return {
    schemaVersion: SCHEMA_VERSION,
    id: newId(),
    puzzle,
    name: parsePuzzleName(name),
    paths: [path],
    activePathId: path.id,
    startedAt,
    updatedAt: startedAt,
    completedAt,
    completedElapsedMs: completedAt ? 0 : null,
    elapsedMs: 0,
    timerRunning: false,
    autoPaused: false,
    settings: { ...DEFAULT_SETTINGS, ...settings },
    auditLog: [],
  };
}

export const activePath = session => session.paths.find(path => path.id === session.activePathId);

export function sessionOnActivePath(session) {
  if (session.paths.length === 1) return session;
  const path = activePath(session);
  const pathsById = new Map(session.paths.map(item => [item.id, item]));
  const keptUntil = new Map();
  let limit = path.steps.length;
  for (let branch = path; branch; branch = pathsById.get(branch.parentPathId)) {
    keptUntil.set(branch.id, limit);
    if (branch.parentPathId !== null) limit = Math.min(limit, branch.forkIndex);
  }

  const auditLog = [];
  let cursor = 0;
  let lastStep = 0;
  for (const event of session.auditLog) {
    const { type, pathId, historyIndex } = event;
    if (type === "fork") {
      // Notes on a parent only carry over as they were when its kept child forked.
      if (keptUntil.has(event.to)) keptUntil.delete(event.from);
      continue;
    }
    if (type === "timer-pause" || type === "timer-resume") {
      auditLog.push(event);
      continue;
    }
    if (!keptUntil.has(pathId) || historyIndex > keptUntil.get(pathId)) continue;
    if (type === "transaction") {
      if (path.steps[historyIndex - 1]?.id !== event.stepId) continue;
      cursor = lastStep = historyIndex;
    } else if (type === "undo" || type === "redo") {
      // Moving between omitted steps does not move the cursor on the exported path.
      if (historyIndex !== cursor + (type === "undo" ? -1 : 1) || historyIndex > lastStep) continue;
      cursor = historyIndex;
    }
    auditLog.push({ ...event, pathId: path.id });
  }

  return { ...session, paths: [{ ...path, parentPathId: null, forkIndex: null }], auditLog };
}

export function applyChanges(board, changes) {
  const next = board.slice();
  for (const { cellIndex, field, after } of changes) {
    next[cellIndex] = { ...next[cellIndex], [field]: after };
  }
  return next;
}

const boardsByStep = new WeakMap();

export function boardAt(session, path = activePath(session), index = path.cursor) {
  let board;
  let cursor = index;
  for (; cursor > 0; cursor--) {
    board = boardsByStep.get(path.steps[cursor - 1]);
    if (board) break;
  }
  board ??= initialBoard(session.puzzle);
  for (; cursor < index; cursor++) {
    const step = path.steps[cursor];
    board = applyChanges(board, step.changes);
    boardsByStep.set(step, board);
  }
  return board;
}

export function audit(session, type, elapsedMs, detail = {}, timestamp = now()) {
  session.auditLog.push({ type, timestamp, elapsedMs, ...detail });
  session.updatedAt = timestamp;
}

export function commit(session, action, elapsedMs, timestamp = now()) {
  if (session.completedAt) return false;
  let path = activePath(session);
  const result = transact(boardAt(session, path), action, session.settings.autoEliminate);
  if (!result.changes.length) return false;
  if (path.cursor < path.steps.length) {
    const fork = {
      ...path,
      id: newId(),
      parentPathId: path.id,
      forkIndex: path.cursor,
      steps: path.steps.slice(0, path.cursor),
      checkpoints: path.checkpoints.filter(point => point.historyIndex <= path.cursor).map(point => ({ ...point })),
    };
    session.paths.push(fork);
    session.activePathId = fork.id;
    audit(session, "fork", elapsedMs, { from: path.id, to: fork.id, historyIndex: path.cursor }, timestamp);
    path = fork;
  }
  const step = {
    id: newId(),
    action: action.kind,
    timestamp,
    elapsedMs,
    changes: result.changes,
  };
  path.steps.push(step);
  path.cursor++;
  boardsByStep.set(step, result.board);
  session.elapsedMs = elapsedMs;
  audit(session, "transaction", elapsedMs, { pathId: path.id, stepId: step.id, historyIndex: path.cursor }, timestamp);
  if (isSolved(result.board)) {
    session.completedAt = timestamp;
    session.completedElapsedMs = elapsedMs;
    session.timerRunning = false;
    session.autoPaused = false;
    audit(session, "complete", elapsedMs, { pathId: path.id, historyIndex: path.cursor }, timestamp);
  }
  return true;
}

export function moveCursor(session, dir, elapsedMs, timestamp = now()) {
  if (session.completedAt) return false;
  const path = activePath(session);
  const target = path.cursor + dir;
  if (target < 0 || target > path.steps.length) return false;
  path.cursor = target;
  session.elapsedMs = elapsedMs;
  audit(session, dir < 0 ? "undo" : "redo", elapsedMs, { pathId: path.id, historyIndex: target }, timestamp);
  return true;
}

export function changeCheckpoint(session, notes, elapsedMs, timestamp = now(),
  historyIndex = activePath(session).cursor, pathId = session.activePathId) {
  const path = session.paths.find(item => item.id === pathId);
  const index = path.checkpoints.findIndex(point => point.historyIndex === historyIndex);
  const existing = path.checkpoints[index];
  if (notes === null && !existing) return false;
  const title = notes?.title.replace(/[\r\n]+/g, " ").trim();
  const description = notes?.description.replace(/\r\n?/g, "\n");
  if (existing && notes && existing.title === title && existing.description === description) return false;
  if (notes === null) path.checkpoints.splice(index, 1);
  else if (existing) Object.assign(existing, { title, description, updatedAt: timestamp });
  else {
    const step = path.steps[historyIndex - 1];
    path.checkpoints.push({
      id: newId(),
      historyIndex,
      title,
      description,
      createdAt: timestamp,
      updatedAt: timestamp,
      boardTimestamp: step?.timestamp ?? session.startedAt,
      boardElapsedMs: step?.elapsedMs ?? 0,
    });
    path.checkpoints.sort((a, b) => a.historyIndex - b.historyIndex);
  }
  session.elapsedMs = elapsedMs;
  const type = notes === null ? "checkpoint-remove" : existing ? "checkpoint-edit" : "checkpoint-create";
  audit(session, type, elapsedMs, { pathId, historyIndex, ...(notes && { title, description }) }, timestamp);
  return true;
}

export function reviewIndex(path, index, direction) {
  const last = path.steps.length;
  if (direction === "first") return 0;
  if (direction === "last") return last;
  if (direction === "prev") return Math.max(0, index - 1);
  if (direction === "next") return Math.min(last, index + 1);
  const points = path.checkpoints.map(point => point.historyIndex).sort((a, b) => a - b);
  if (direction === "prev-point") return points.reverse().find(point => point < index) ?? 0;
  return points.find(point => point > index) ?? last;
}

export function createClock(read = () => performance.now()) {
  let since = null;
  return {
    start() { since ??= read(); },
    elapsed(base) { return base + (since === null ? 0 : Math.max(0, Math.floor(read() - since))); },
    stop(base) {
      const elapsed = this.elapsed(base);
      since = null;
      return elapsed;
    },
    reset() { since = null; },
  };
}
