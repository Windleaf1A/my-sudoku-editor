import assert from "node:assert/strict";
import { boardString, candidateText, COLOR_IDS, EMPTY_PUZZLE, EXAMPLE, findConflicts, getPeers, initialBoard, isSolved,
  legalCandidates, parsePuzzle, transact } from "../src/board.js";
import { activePath, audit, boardAt, changeCheckpoint, commit, createClock, createSession, moveCursor, reviewIndex,
  SCHEMA_VERSION, sessionOnActivePath } from "../src/history.js";
import { deserializeSession, importRecord, importSession, serializeSession } from "../src/storage.js";
import { canonicalize, crc32, decodeSdn, detectFormat, encodeSdn, encodeSdnText, SDN_LIMITS } from "../src/sdn.js";
import { countSolutions } from "../src/solution-check.js";
import { cellsAlongSegment, digitFromKey, effectiveTool, fillColors, highlightEdges, highlightGroups, moveIndex, normalDigitIntent, selectAll,
  selectCell, viewFor } from "../src/view.js";
import { completedFixture, longSolve, SOLVED, START, withBranches } from "./fixtures.js";

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const cp = (title = "", description = "") => ({ title, description });
const cellColor = (cells, color) => ({ kind: "color", target: "cell", cells, color });
const markColor = (i, digit, color) => ({ kind: "color", target: "candidate", candidates: [{ i, digit }], color });

test("solution counts distinguish conflicts, impossible guesses, unique and multiple solutions", () => {
  assert.equal(countSolutions(EMPTY_PUZZLE), 2);
  assert.equal(countSolutions(EXAMPLE), 1);
  assert.equal(countSolutions(SOLVED), 1);
  assert.equal(countSolutions("5" + "5" + EXAMPLE.slice(2)), 0);

  const wrongGuess = EXAMPLE.slice(0, 2) + "2" + EXAMPLE.slice(3);
  assert.equal(findConflicts(initialBoard(wrongGuess)).size, 0, "a locally legal guess can still make the puzzle unsolvable");
  assert.equal(countSolutions(wrongGuess), 0);
  assert.throws(() => countSolutions(EXAMPLE.slice(1)), /81 格/);
});

test("validates puzzle length, characters, and conflicting givens", () => {
  assert.equal(parsePuzzle(EXAMPLE.replaceAll("0", ".").replace(/(.{9})/g, "$1\n")), EXAMPLE);
  for (const bad of [EXAMPLE.slice(1), EXAMPLE + "0", "x" + EXAMPLE.slice(1)]) {
    assert.throws(() => parsePuzzle(bad), /81|0–9/);
  }
  assert.throws(() => parsePuzzle("550" + EMPTY_PUZZLE.slice(3)), /r1c1、r1c2/);
});

test("each of 81 cells has 20 distinct peers and immutable givens", () => {
  for (let i = 0; i < 81; i++) {
    assert.equal(new Set(getPeers(i)).size, 20);
    assert.ok(!getPeers(i).includes(i));
    for (const peer of getPeers(i)) assert.ok(getPeers(peer).includes(i));
  }
  const board = initialBoard(EXAMPLE);
  assert.equal(boardString(board), EXAMPLE);
  assert.deepEqual(legalCandidates(board, 2), [1, 2, 4]);
  assert.equal(transact(board, { kind: "place", cells: [0], digit: 1 }).board, board);
  assert.equal(transact(board, { kind: "clear-value", cells: [0] }).board, board);
});

test("fills empty central candidates, preserves corner marks, and keeps compatible colors on reset", () => {
  const session = createSession(EXAMPLE);
  commit(session, { kind: "corner", cells: [2], digit: 7 }, 100);
  commit(session, { kind: "corner", cells: [3], digit: 8 }, 100);
  commit(session, { kind: "candidate", cells: [3], digit: 5 }, 100);
  commit(session, { kind: "clear-candidate", cells: [3] }, 100);
  commit(session, { kind: "clear-corner", cells: [3] }, 100);
  commit(session, { kind: "candidate", cells: [5], digit: 2 }, 100);
  commit(session, markColor(5, 2, "blue"), 100);
  const beforeFill = boardAt(session);
  commit(session, { kind: "auto-fill" }, 100);
  const filled = boardAt(session);
  assert.deepEqual(filled[2].cornerMarks, [7]);
  assert.deepEqual(filled[2].candidates, [1, 2, 4]);
  assert.deepEqual(filled[3].candidates, legalCandidates(beforeFill, 3));
  assert.deepEqual(filled[3].cornerMarks, []);
  assert.ok(filled[3].candidatesInitialized);
  assert.equal(filled[5], beforeFill[5]);
  assert.equal(filled[0], beforeFill[0]);
  assert.equal(filled[40].value, null);
  assert.equal(filled[40].candidates.length, 1);
  moveCursor(session, -1, 100);
  assert.deepEqual(boardAt(session), beforeFill);
  moveCursor(session, 1, 100);
  commit(session, markColor(2, 1, "red"), 100);
  commit(session, { kind: "candidate", cells: [2], digit: 9 }, 100);
  commit(session, markColor(2, 9, "green"), 100);
  const before = boardAt(session);
  commit(session, { kind: "auto-fill", all: true }, 100);
  assert.deepEqual(boardAt(session)[2].candidateColors, { 1: ["red"] });
  assert.ok(boardAt(session)[3].candidates.length);
  moveCursor(session, -1, 200);
  assert.deepEqual(boardAt(session), before);
});

test("peer elimination clears marks and colors in the same reversible transaction", () => {
  const session = createSession(EMPTY_PUZZLE);
  commit(session, { kind: "corner", cells: [0, 1, 40], digit: 7 }, 100);
  commit(session, { kind: "candidate", cells: [0, 1, 40], digit: 7 }, 100);
  commit(session, markColor(1, 7, "blue"), 100);
  commit(session, cellColor([0], "red"), 100);
  const before = boardAt(session);
  commit(session, { kind: "place", cells: [0], digit: 7 }, 100);
  const after = boardAt(session);
  assert.deepEqual(after[0].cellColors, ["red"]);
  assert.deepEqual(after[0].cornerMarks, []);
  assert.deepEqual(after[1].candidates, []);
  assert.deepEqual(after[1].candidateColors, {});
  assert.deepEqual(after[40], before[40]);
  assert.ok(activePath(session).steps.slice(-1)[0].changes.some(change => change.source === "auto-elimination"));
  moveCursor(session, -1, 200);
  assert.deepEqual(boardAt(session), before);
  moveCursor(session, 1, 300);
  commit(session, { kind: "clear-value", cells: [0] }, 400);
  assert.deepEqual(boardAt(session)[1].candidates, []);
  assert.equal(boardAt(session)[0].candidatesInitialized, false);
});

test("pruning removes only illegal central candidates and round-trips the single step", async () => {
  const source = createSession("5" + EMPTY_PUZZLE.slice(1), { autoEliminate: false }, START);
  let ms = 0;
  const time = () => new Date(Date.parse(START) + (ms += 100)).toISOString();
  const act = action => { const timestamp = time(); return commit(source, action, ms, timestamp); };
  const move = dir => { const timestamp = time(); return moveCursor(source, dir, ms, timestamp); };
  const prune = { kind: "prune-candidates" };
  act({ kind: "candidate", cells: [3, 10, 36, 40], digit: 5 });
  act({ kind: "candidate", cells: [3], digit: 2 });
  act({ kind: "candidate", cells: [36], digit: 7 });
  act({ kind: "place", cells: [27], digit: 7 });
  act({ kind: "corner", cells: [3, 10], digit: 5 });
  act(markColor(3, 5, "blue"));
  act(markColor(3, 2, "red"));
  act(cellColor([3], "green"));
  const before = boardAt(source);
  const index = activePath(source).cursor;
  assert.deepEqual(before[36].candidates, [5, 7]);
  assert.ok(act(prune));
  assert.equal(activePath(source).cursor, index + 1);
  const after = boardAt(source);
  assert.deepEqual(after[3], { ...before[3], candidates: [2], candidateColors: { 2: ["red"] } });
  assert.deepEqual(after[10], { ...before[10], candidates: [] });
  assert.deepEqual(after[36], { ...before[36], candidates: [] });
  assert.deepEqual(after[40], before[40]);
  assert.deepEqual(after[8], before[8]);
  assert.deepEqual(after[27], before[27]);
  assert.equal(act(prune), false);
  assert.equal(activePath(source).cursor, index + 1);
  assert.ok(move(-1));
  assert.deepEqual(boardAt(source), before);
  assert.ok(move(1));
  assert.deepEqual(boardAt(source), after);
  assert.ok(move(-1));
  act({ kind: "candidate", cells: [40], digit: 4 });
  assert.equal(source.paths.length, 2);
  assert.deepEqual(boardAt(source, source.paths[0], index + 1), after);

  const text = encodeSdnText(source);
  assert.match(text, /rv=4/);
  assert.match(text, / FP\n/);
  assertSameSolve((await decodeSdn(text)).session, source);
  assertSameSolve((await decodeSdn(await encodeSdn(source, { packed: true }))).session, source);
  assert.deepEqual(deserializeSession(serializeSession(source)), source);
  await assert.rejects(decodeSdn(resign(text, body => body.replace("rv=4", "rv=3"))), /需要規則版本 4/);
});

test("multicell removal requires every selected editable cell to have the mark", () => {
  const session = createSession(EXAMPLE);
  commit(session, { kind: "candidate", cells: [2], digit: 2 }, 10);
  commit(session, { kind: "candidate", cells: [0, 2, 3], digit: 2 }, 20);
  assert.deepEqual(boardAt(session).slice(2, 4).map(cell => cell.candidates), [[2], [2]]);
  commit(session, markColor(2, 2, "orange"), 30);
  commit(session, { kind: "candidate", cells: [0, 2, 3], digit: 2 }, 40);
  assert.deepEqual(boardAt(session).slice(2, 4).map(cell => cell.candidates), [[], []]);
  assert.deepEqual(boardAt(session)[2].candidateColors, {});
  moveCursor(session, -1, 50);
  assert.deepEqual(boardAt(session)[2].candidateColors, { 2: ["orange"] });
});

test("independent color layers, four-color limit, atomic multiselection and full clear", () => {
  const session = createSession(EMPTY_PUZZLE);
  const view = viewFor();
  selectAll(view);
  assert.equal(view.selected.size, 81);
  for (const color of ["red", "blue", "green", "yellow"]) commit(session, cellColor([0], color), 10);
  const beforeLimit = boardAt(session);
  assert.throws(() => commit(session, cellColor([0, 1], "orange"), 10), /四種/);
  assert.equal(boardAt(session), beforeLimit);
  commit(session, cellColor([0], "red"), 20);
  commit(session, { kind: "corner", cells: [0], digit: 5 }, 20);
  commit(session, { kind: "candidate", cells: [0], digit: 2 }, 20);
  commit(session, markColor(0, 2, "purple"), 20);
  assert.equal(commit(session, markColor(0, 7, "green"), 20), false);
  const beforeClear = boardAt(session);
  assert.deepEqual(beforeClear[0].cellColors, ["blue", "green", "yellow"]);
  assert.match(fillColors(beforeClear[0].cellColors), /33\.333.+66\.666/);
  const beforeIndex = activePath(session).cursor;
  commit(session, { kind: "clear-all-colors" }, 30);
  assert.equal(activePath(session).cursor, beforeIndex + 1);
  assert.deepEqual(boardAt(session)[0].candidates, [2]);
  assert.deepEqual(boardAt(session)[0].cornerMarks, [5]);
  assert.deepEqual(boardAt(session)[0].candidateColors, {});
  assert.equal(commit(session, { kind: "clear-all-colors" }, 30), false);
  moveCursor(session, -1, 40);
  assert.deepEqual(boardAt(session), beforeClear);
  moveCursor(session, 1, 50);
  assert.deepEqual(boardAt(session)[0].cellColors, []);
});

test("checkpoint ranges include all transactions and use strict navigation boundaries", () => {
  const session = createSession(EMPTY_PUZZLE);
  for (let i = 1; i <= 10; i++) {
    commit(session, cellColor([i], "green"), i * 100);
    if (i === 3 || i === 7) changeCheckpoint(session, cp(), i * 100);
  }
  const path = activePath(session);
  assert.equal(reviewIndex(path, 5, "prev-point"), 3);
  assert.equal(reviewIndex(path, 5, "next-point"), 7);
  assert.equal(reviewIndex(path, 3, "prev-point"), 0);
  assert.equal(reviewIndex(path, 7, "next-point"), 10);
  assert.equal(reviewIndex(path, 0, "prev"), 0);
  assert.equal(reviewIndex(path, 10, "next"), 10);
  assert.equal(reviewIndex(path, 7, "prev"), 6);
  assert.equal(reviewIndex(path, 3, "next"), 4);
  assert.equal(reviewIndex(path, 0, "last"), 10);
  assert.equal(reviewIndex(path, 10, "first"), 0);
});

test("editing old checkpoints preserves timestamps, cursor, redo, and sibling branch notes", () => {
  const session = withBranches();
  const path = activePath(session);
  const [archived] = session.paths;
  const step = path.steps.slice(-1)[0];
  const checkpoint = path.checkpoints[0];
  const date = checkpoint.boardTimestamp;
  const created = checkpoint.createdAt;
  const index = path.cursor;
  changeCheckpoint(session, cp("3D Medusa", "鏈的構造\n消去兩個候選"), 13000, undefined, 1);
  assert.equal(path.checkpoints[0].boardTimestamp, date);
  assert.equal(path.checkpoints[0].createdAt, created);
  assert.equal(path.checkpoints[0].title, "3D Medusa");
  assert.equal(archived.checkpoints[0].title, "染色");
  assert.equal(path.cursor, index);
  assert.equal(path.steps.slice(-1)[0], step);
  moveCursor(session, 1, 14000);
  assert.equal(path.cursor, index + 1);
  assert.equal(path.steps.slice(-1)[0].elapsedMs, 10000);
  assert.ok(session.auditLog.some(event => event.type === "fork"));
  assert.ok(session.auditLog.some(event => event.type === "undo"));
  assert.ok(session.auditLog.some(event => event.type === "redo"));
});

test("monotonic clock excludes paused duration", () => {
  let now = 0;
  const clock = createClock(() => now);
  clock.start();
  now = 224;
  const saved = clock.stop(0);
  now = 130000;
  assert.equal(clock.elapsed(saved), 224);
  clock.start();
  now += 1000;
  assert.equal(clock.elapsed(saved), 1224);
});

test("filled conflicted board is incomplete; valid completion freezes and keeps review notes", () => {
  const malformed = initialBoard("1" + SOLVED.slice(1));
  assert.ok(findConflicts(malformed).size);
  assert.ok(!isSolved(malformed));
  const finished = completedFixture();
  assert.equal(finished.completedElapsedMs, 700);
  assert.deepEqual(activePath(finished).checkpoints.map(point => [point.title, point.boardElapsedMs]), [["完成後的編輯", 500]]);
  assert.equal(boardString(boardAt(finished)), SOLVED);
  assert.equal(commit(finished, { kind: "clear-value", cells: [0] }, 800), false);
  assert.deepEqual(deserializeSession(serializeSession(finished)), finished);
});

test("Session JSON contains every snapshot and round-trips color, notes, conflict, clocks, and branches", () => {
  const session = withBranches();
  const json = serializeSession(session);
  const exported = JSON.parse(json);
  const restored = deserializeSession(json);
  assert.deepEqual(restored, session);
  assert.deepEqual(exported.initialBoard, initialBoard(session.puzzle));
  assert.equal(exported.paths[0].checkpoints.slice(-1)[0].title, "衝突盤面");
  for (const [p, path] of session.paths.entries()) {
    for (let i = 0; i <= path.steps.length; i++) {
      const oldBoard = boardAt(session, path, i);
      assert.deepEqual(boardAt(restored, restored.paths[p], i), oldBoard);
      if (i) assert.deepEqual(exported.paths[p].steps[i - 1].after, oldBoard);
    }
  }
  assert.ok(findConflicts(boardAt(restored, restored.paths[0], 10)).size);
});

test("Session JSON rejects bad snapshots, deltas, versions and audit without writing", async () => {
  const fixture = withBranches();
  const storage = { save: () => { throw new Error("unexpected write"); } };
  const corruptions = [
    data => { data.schemaVersion = 900; },
    data => { data.initialBoard[0].given = 9; },
    data => { data.paths[0].steps[0].after[0].cellColors = []; },
    data => { data.paths[0].steps[0].changes[0].cellIndex = 900; },
    data => { data.auditLog = []; },
  ];
  for (const corrupt of corruptions) {
    const data = JSON.parse(serializeSession(fixture));
    corrupt(data);
    await assert.rejects(importSession(JSON.stringify(data), storage), /紀錄格式錯誤/);
  }
  let saved;
  const copy = await importSession(serializeSession(fixture), { save: async item => { saved = item; } });
  assert.notEqual(copy.id, fixture.id);
  assert.equal(copy, saved);
  assert.deepEqual({ ...copy, id: fixture.id }, fixture);
});

test("schema version 1 checkpoint labels migrate without losing text or board timestamps", () => {
  const session = withBranches();
  const old = JSON.parse(serializeSession(session));
  old.schemaVersion = 1;
  for (const path of old.paths) {
    for (const point of path.checkpoints) {
      point.label = point.description;
      delete point.title;
      delete point.description;
    }
  }
  for (const event of old.auditLog.filter(event => typeof event.description === "string")) {
    event.label = event.description;
    delete event.title;
    delete event.description;
  }
  const restored = deserializeSession(JSON.stringify(old));
  assert.equal(restored.schemaVersion, SCHEMA_VERSION);
  assert.equal(restored.paths[0].checkpoints[0].description, "第一行\n第二行");
  assert.equal(restored.paths[0].checkpoints[0].boardTimestamp, session.paths[0].checkpoints[0].boardTimestamp);
});

test("Normal distinguishes writable cells, givens, no selection and read-only review", () => {
  const board = initialBoard(EXAMPLE);
  assert.equal(normalDigitIntent(board, new Set()), "highlight");
  assert.equal(normalDigitIntent(board, new Set([2])), "place");
  assert.equal(normalDigitIntent(board, new Set([0])), "given");
  assert.equal(normalDigitIntent(board, new Set([0, 2])), "multiple");
  assert.equal(normalDigitIntent(board, new Set([2]), true), "highlight");
});

test("temporary modifier precedence and physical shifted digits", () => {
  assert.equal(effectiveTool("color"), "color");
  assert.equal(effectiveTool("color", { shift: true }), "corner");
  assert.equal(effectiveTool("color", { center: true, shift: true }), "center");
  assert.equal(digitFromKey("&", "Digit7"), 7);
  assert.equal(digitFromKey("1", "Numpad1"), 1);
  assert.equal(digitFromKey("Backspace", "Backspace"), null);
});

test("legacy highlight mode migrates to Normal without selections", () => {
  const fixture = withBranches();
  const old = JSON.parse(serializeSession(fixture));
  old.settings.tool = "highlight";
  old.settings.selectedCells = [2, 4];
  old.viewState = { tool: "highlight", selectedCells: [2, 4] };
  const restored = deserializeSession(JSON.stringify(old));
  assert.equal(restored.settings.tool, "normal");
  assert.ok(!("selectedCells" in restored.settings));
  assert.ok(!("viewState" in restored));
});
test("plain text candidate export aligns all nine rows and palace boundaries", () => {
  const session = createSession(EXAMPLE, undefined, START);
  commit(session, { kind: "auto-fill" }, 10);
  const lines = candidateText(boardAt(session)).split("\n");
  assert.equal(lines.length, 11);
  assert.equal(new Set(lines.map(line => line.length)).size, 1);
  assert.equal(lines[3].split("+").length, 3);
});

// ---------------------------------------------------------------------------
// Arrow keys, highlight outline, checkpoint updatedAt

test("arrow keys wrap within the same row and column", () => {
  const at = (r, c) => (r - 1) * 9 + c - 1;
  assert.equal(moveIndex(at(1, 5), "ArrowUp"), at(9, 5));
  assert.equal(moveIndex(at(9, 5), "ArrowDown"), at(1, 5));
  assert.equal(moveIndex(at(4, 1), "ArrowLeft"), at(4, 9));
  assert.equal(moveIndex(at(4, 9), "ArrowRight"), at(4, 1));
  assert.equal(moveIndex(at(5, 5), "ArrowUp"), at(4, 5));
  assert.equal(moveIndex(at(5, 5), "ArrowRight"), at(5, 6));
  const view = viewFor();
  selectCell(view, at(1, 5));
  selectCell(view, moveIndex(view.focus, "ArrowUp"), { add: true });
  assert.equal(view.focus, at(9, 5));
  assert.deepEqual([...view.selected], [at(1, 5), at(9, 5)], "Shift+Up adds the wrapped destination");
});

test("drag segments select only crossed cells, including when the pointer skips cells", () => {
  const segment = (x1, y1, x2, y2) => cellsAlongSegment({ x: x1, y: y1 }, { x: x2, y: y2 });
  assert.deepEqual(segment(1.5, 1.5, 3.5, 2.5), [10, 11, 20, 21]);
  assert.deepEqual(segment(3.5, 2.5, 1.5, 1.5), [21, 20, 11, 10]);
  assert.deepEqual(segment(0.5, 0.5, 2.5, 2.5), [0, 10, 20]);
  assert.deepEqual(segment(-2, 1.5, 1.5, 1.5), [9, 10]);
  assert.deepEqual(segment(-2, -0.5, 1.5, -0.5), []);
});

test("additive and toggle selection preserve scattered cells", () => {
  const view = viewFor();
  selectCell(view, 0);
  selectCell(view, 15, { add: true });
  selectCell(view, 16, { add: true });
  assert.deepEqual([...view.selected], [0, 15, 16]);
  selectCell(view, 15, { toggle: true });
  assert.deepEqual([...view.selected], [0, 16]);
});

test("highlight groups use fills; merged outline skips edges between neighbours", () => {
  const session = createSession(EMPTY_PUZZLE);
  commit(session, { kind: "candidate", cells: [10, 11], digit: 7 }, 10);
  commit(session, { kind: "place", cells: [12], digit: 3 }, 20);
  const board = boardAt(session);
  const view = viewFor("notes");
  view.highlight = 7;
  const groups = highlightGroups(board, view);
  assert.deepEqual([groups[10], groups[11], groups[12]], ["mark", "mark", null]);
  const edges = highlightEdges(groups);
  assert.deepEqual(edges[10], ["top", "bottom", "left"], "r2c2 has no edge towards r2c3");
  assert.deepEqual(edges[11], ["top", "right", "bottom"], "r2c3 has no edge towards r2c2");
  assert.deepEqual(edges[0], []);
  view.display = "grid";
  assert.ok(highlightGroups(board, view).every(group => group === null), "grid mode highlights candidate slots only");
  view.highlight = 3;
  assert.equal(highlightGroups(board, view)[12], "value");
  const corner = Array(81).fill(null);
  corner[0] = "value";
  assert.deepEqual(highlightEdges(corner)[0], ["top", "right", "bottom", "left"], "board border counts as an outer edge");
});

test("checkpoint updatedAt follows edits; cancelled and identical edits keep it", () => {
  const session = createSession(EMPTY_PUZZLE, undefined, START);
  commit(session, cellColor([0], "red"), 100, "2026-12-04T00:00:00.100Z");
  changeCheckpoint(session, cp("XY-chain", "第一行"), 200, "2026-12-04T00:00:00.200Z");
  const [point] = activePath(session).checkpoints;
  assert.equal(point.updatedAt, point.createdAt);
  assert.equal(changeCheckpoint(session, cp("XY-chain", "第一行"), 300, "2026-12-04T00:00:00.300Z"), false);
  assert.equal(point.updatedAt, "2026-12-04T00:00:00.200Z");
  changeCheckpoint(session, cp("XY-chain", "改寫\n第二行"), 400, "2026-12-04T00:00:00.400Z");
  assert.equal(point.createdAt, "2026-12-04T00:00:00.200Z");
  assert.equal(point.updatedAt, "2026-12-04T00:00:00.400Z");
  assert.equal(activePath(session).cursor, 1);

  const old = JSON.parse(serializeSession(session));
  old.schemaVersion = 2;
  for (const path of old.paths) for (const item of path.checkpoints) delete item.updatedAt;
  const migrated = deserializeSession(JSON.stringify(old));
  assert.equal(activePath(migrated).checkpoints[0].updatedAt, "2026-12-04T00:00:00.400Z", "v2 takes the last edit time");
  const untouched = JSON.parse(serializeSession(completedFixture()));
  untouched.schemaVersion = 2;
  untouched.auditLog = untouched.auditLog.filter(event => event.type !== "checkpoint-edit");
  for (const path of untouched.paths) for (const item of path.checkpoints) delete item.updatedAt;
  const point2 = activePath(deserializeSession(JSON.stringify(untouched))).checkpoints[0];
  assert.equal(point2.updatedAt, point2.createdAt, "v2 without edits uses createdAt");
});

test("v2 checkpoint migration keeps the edit inherited at the fork", () => {
  const session = createSession(EMPTY_PUZZLE, undefined, START);
  const at = ms => new Date(Date.parse(START) + ms).toISOString();
  commit(session, cellColor([0], "red"), 100, at(100));
  changeCheckpoint(session, cp("原標題"), 200, at(200));
  changeCheckpoint(session, cp("分岔前修改"), 300, at(300));
  commit(session, cellColor([1], "red"), 400, at(400));
  moveCursor(session, -1, 500);
  commit(session, cellColor([2], "green"), 600, at(600));
  changeCheckpoint(session, cp("母分支後來的修改"), 700, at(700), 1, session.paths[0].id);

  const old = JSON.parse(serializeSession(session));
  old.schemaVersion = 2;
  for (const path of old.paths) for (const point of path.checkpoints) delete point.updatedAt;
  const restored = deserializeSession(JSON.stringify(old));
  assert.deepEqual(restored.paths.map(path => path.checkpoints[0].updatedAt), [at(700), at(300)]);
  assert.deepEqual(restored.paths.map(path => path.checkpoints[0].title), ["母分支後來的修改", "分岔前修改"]);
});

// ---------------------------------------------------------------------------
// SDN

const near = (a, b, tolerance, message) => assert.ok(Math.abs(a - b) <= tolerance, `${message}: ${a} vs ${b}`);
const nearTime = (a, b, message) => near(Date.parse(a), Date.parse(b), 50, message);

// Compares every path, every board, step times, checkpoints, cursors and the audit trail.
function assertSameSolve(restored, source) {
  assert.equal(restored.puzzle, source.puzzle);
  assert.equal(restored.name, source.name);
  assert.equal(restored.startedAt, source.startedAt);
  assert.equal(restored.paths.length, source.paths.length, "branch count");
  assert.equal(source.paths.findIndex(path => path.id === source.activePathId),
    restored.paths.findIndex(path => path.id === restored.activePathId), "active path");
  assert.deepEqual(restored.settings, source.settings);
  for (const [p, path] of source.paths.entries()) {
    const target = restored.paths[p];
    assert.equal(target.cursor, path.cursor, `cursor of path ${p}`);
    assert.equal(target.forkIndex, path.forkIndex, `fork index of path ${p}`);
    assert.equal(target.parentPathId === null, path.parentPathId === null);
    assert.equal(target.steps.length, path.steps.length, `steps of path ${p}`);
    for (let i = 0; i <= path.steps.length; i++) {
      assert.deepEqual(boardAt(restored, target, i), boardAt(source, path, i), `path ${p} board ${i}`);
    }
    for (const [i, step] of path.steps.entries()) {
      assert.equal(target.steps[i].action, step.action, `path ${p} step ${i + 1} action`);
      assert.deepEqual(target.steps[i].changes, step.changes, `path ${p} step ${i + 1} changes`);
      near(target.steps[i].elapsedMs, step.elapsedMs, 50, `path ${p} step ${i + 1} elapsed`);
      nearTime(target.steps[i].timestamp, step.timestamp, `path ${p} step ${i + 1} timestamp`);
    }
    assert.deepEqual(target.checkpoints.map(point => [point.historyIndex, point.title, point.description]),
      path.checkpoints.map(point => [point.historyIndex, point.title, point.description]), `checkpoints of path ${p}`);
    for (const [k, point] of path.checkpoints.entries()) {
      nearTime(target.checkpoints[k].createdAt, point.createdAt, "checkpoint createdAt");
      nearTime(target.checkpoints[k].updatedAt, point.updatedAt, "checkpoint updatedAt");
    }
  }
  assert.equal(Boolean(restored.completedAt), Boolean(source.completedAt));
  if (source.completedAt) {
    nearTime(restored.completedAt, source.completedAt, "completedAt");
    near(restored.completedElapsedMs, source.completedElapsedMs, 50, "completedElapsedMs");
  }
  near(restored.elapsedMs, source.elapsedMs, 50, "total elapsed");
  assert.deepEqual(restored.auditLog.map(event => [event.type, event.reason ?? null, event.historyIndex ?? null]),
    source.auditLog.map(event => [event.type, event.reason ?? null, event.historyIndex ?? null]), "audit trail");
  for (const [k, event] of source.auditLog.entries()) {
    near(restored.auditLog[k].elapsedMs, event.elapsedMs, 50, `audit ${k} elapsed`);
    nearTime(restored.auditLog[k].timestamp, event.timestamp, `audit ${k} timestamp`);
  }
  assert.equal(restored.timerRunning, false, "imports stay paused");
  // The decoded record must also satisfy the legacy JSON validator.
  deserializeSession(serializeSession(restored));
}

// Rebuilds an SDN record after editing its canonical body, with a valid checksum.
function resign(text, edit) {
  const body = canonicalize(text.trim().slice("@SDN1".length, -"@END".length)).replace(/#[0-9a-f]{8}$/, "");
  const changed = edit(body);
  return `@SDN1${changed}#${crc32(changed)}@END`;
}

test("active-path export keeps inherited steps and notes, redo, and time but omits archived branches", async () => {
  const source = withBranches();
  source.name = "只分享目前路徑";
  const root = source.paths[0];
  const parent = activePath(source);
  let ms = 12_000;
  const tick = () => new Date(Date.parse(START) + (ms += 100)).toISOString();
  const note = (path, index, text) => {
    const at = tick();
    changeCheckpoint(source, cp(text, "多行\n紀錄"), ms, at, index, path.id);
  };
  const move = direction => {
    const at = tick();
    assert.ok(moveCursor(source, direction, ms, at));
  };
  const add = action => {
    const at = tick();
    assert.ok(commit(source, action, ms, at));
  };

  note(root, 1, "封存後才修改，略過");
  note(parent, 1, "分岔前繼承的筆記");
  for (let i = parent.cursor; i > 3; i--) move(-1);
  add({ kind: "candidate", cells: [5], digit: 2 });
  note(parent, 1, "第二次封存後才修改，略過");
  const path = activePath(source);
  note(path, 4, "目前路徑的大步");
  const timerAt = tick();
  audit(source, "timer-pause", ms, { reason: "manual" }, timerAt);
  add({ kind: "place", cells: [2], digit: 5 });
  move(-1);
  const unchanged = structuredClone(source);

  const main = sessionOnActivePath(source);
  assert.equal(main.name, source.name);
  assert.equal(main.elapsedMs, source.elapsedMs);
  assert.deepEqual(main.paths, [{ ...path, parentPathId: null, forkIndex: null }]);
  assert.deepEqual(main.paths[0].checkpoints.map(point => point.title), ["分岔前繼承的筆記", "目前路徑的大步"]);
  assert.ok(main.auditLog.every(event => event.type !== "fork" && (!event.pathId || event.pathId === path.id)));
  assert.ok(main.auditLog.some(event => event.type === "timer-pause" && event.timestamp === timerAt));
  assert.equal(main.auditLog.at(-1).type, "undo");
  assert.equal(main.auditLog.at(-1).historyIndex, path.cursor);
  assert.ok(!JSON.stringify(main).includes("略過"));
  assert.deepEqual(deserializeSession(serializeSession(main)), main);
  assertSameSolve((await decodeSdn(encodeSdnText(main))).session, main);
  const packed = (await decodeSdn(await encodeSdn(main, { packed: true }))).session;
  assertSameSolve(packed, main);
  assert.ok(moveCursor(packed, 1, packed.elapsedMs), "the exported redo is still usable");
  assert.deepEqual(boardAt(packed), boardAt(source, path, path.cursor + 1));
  assert.deepEqual(source, unchanged, "the original record still has all branches");
  assert.equal(sessionOnActivePath(main), main, "a single-path session needs no transformation");
});

test("active-path export preserves completion after a fork", async () => {
  const source = createSession("0" + SOLVED.slice(1), undefined, START);
  commit(source, { kind: "place", cells: [0], digit: 2 }, 100, "2026-12-04T00:00:00.100Z");
  moveCursor(source, -1, 200, "2026-12-04T00:00:00.200Z");
  commit(source, { kind: "place", cells: [0], digit: 5 }, 300, "2026-12-04T00:00:00.300Z");
  const main = sessionOnActivePath(source);
  assert.equal(main.paths[0].steps.length, 1);
  assert.equal(main.completedAt, source.completedAt);
  assert.equal(main.completedElapsedMs, 300);
  assert.deepEqual(main.auditLog.map(event => event.type), ["transaction", "complete"]);
  assert.deepEqual(deserializeSession(serializeSession(main)), main);
  assertSameSolve((await decodeSdn(encodeSdnText(main))).session, main);
});

test("puzzle names round-trip through JSON and SDN and are optional for legacy records", async () => {
  const name = "十二月 {進階}; A=1 | 100% 🧩";
  const source = createSession(EXAMPLE, undefined, START, `  ${name}  `);
  assert.equal(source.name, name);
  const text = encodeSdnText(source);
  assert.ok(text.includes(`name=${encodeURIComponent(name)}`));
  assert.deepEqual(deserializeSession(serializeSession(source)), source);
  assertSameSolve((await decodeSdn(text)).session, source);
  assertSameSolve((await decodeSdn(await encodeSdn(source, { packed: true }))).session, source);
  const legacy = JSON.parse(serializeSession(source));
  delete legacy.name;
  assert.equal(deserializeSession(JSON.stringify(legacy)).name, "");
  const unnamed = await decodeSdn(resign(text, body => body.replace(/;name=[^}]+/, "")));
  assert.equal(unnamed.session.name, "");
  await assert.rejects(decodeSdn(resign(text, body => body.replace(/name=[^}]+/, "name=%EF"))), /題目名稱編碼無效/);
  assert.throws(() => deserializeSession(JSON.stringify({ ...legacy, name: "a\nb" })), /單行/);
  assert.throws(() => createSession(EXAMPLE, undefined, START, "字".repeat(121)), /最多 120/);
});

test("checkpoints added away from the current cursor preserve archived and completed histories", async () => {
  const branched = withBranches();
  const archived = branched.paths[0];
  const active = activePath(branched);
  const before = boardAt(branched);
  const totalSteps = active.steps.length;
  const added = "2026-12-04T00:02:00.000Z";
  assert.ok(changeCheckpoint(branched, cp("回看第三步", "封存路徑"), branched.elapsedMs, added, 3, archived.id));
  assert.ok(changeCheckpoint(branched, null, branched.elapsedMs, added, 1, archived.id));
  assert.deepEqual(archived.checkpoints.map(point => point.historyIndex), [3, 10]);
  assert.ok(active.checkpoints.some(point => point.historyIndex === 1), "deleting inherited note on one branch leaves the other intact");
  assert.equal(active.steps.length, totalSteps);
  assert.equal(boardAt(branched), before);
  assertSameSolve((await decodeSdn(encodeSdnText(branched))).session, branched);

  const completed = completedFixture();
  const elapsed = completed.completedElapsedMs;
  assert.ok(changeCheckpoint(completed, cp("完成所用技巧"), completed.elapsedMs, added, 2));
  assert.equal(completed.completedElapsedMs, elapsed);
  assert.equal(activePath(completed).checkpoints[1].boardElapsedMs, elapsed);
  assertSameSolve((await decodeSdn(encodeSdnText(completed))).session, completed);
});

function allKindsFixture() {
  const session = createSession(EXAMPLE, { display: "grid", autoEliminate: true, tool: "center" }, START);
  let ms = 0;
  const at = () => new Date(Date.parse(START) + ms).toISOString();
  const act = action => { ms += 1300; assert.ok(commit(session, action, ms, at()), JSON.stringify(action)); };
  act({ kind: "corner", cells: [2, 3], digit: 4 });
  act({ kind: "corner", cells: [2, 3], digit: 4 });
  act({ kind: "corner", cells: [2], digit: 9 });
  act({ kind: "clear-corner", cells: [2, 3] });
  act({ kind: "candidate", cells: [2], digit: 1 });
  act({ kind: "auto-fill" });
  act({ kind: "candidate", cells: [2, 20], digit: 2 });
  act(cellColor([0, 2, 40], "purple"));
  act(cellColor([0, 2, 40], "purple"));
  act(cellColor([2], "orange"));
  act(markColor(2, 1, "blue"));
  act({ kind: "color", target: "candidate", candidates: [{ i: 2, digit: 1 }, { i: 2, digit: 4 }, { i: 3, digit: 2 }], cells: [], color: "green" });
  act({ kind: "clear-color", target: "candidate", candidates: [{ i: 2, digit: 1 }, { i: 3, digit: 2 }], cells: [] });
  act({ kind: "clear-color", target: "cell", cells: [2] });
  session.settings.autoEliminate = false;
  act({ kind: "place", cells: [2], digit: 4 });
  act({ kind: "clear-value", cells: [2] });
  session.settings.autoEliminate = true;
  act({ kind: "place", cells: [2], digit: 4 });
  act({ kind: "clear-candidate", cells: [3] });
  act({ kind: "auto-fill", all: true });
  ms += 500;
  audit(session, "timer-pause", ms, { reason: "manual" }, at());
  const pauseEnd = new Date(Date.parse(START) + ms + 95000).toISOString();
  audit(session, "timer-resume", ms, { reason: "manual" }, pauseEnd);
  audit(session, "timer-pause", ms, { reason: "custom|reason{x}" }, pauseEnd);
  audit(session, "timer-resume", ms, { reason: "return" }, pauseEnd);
  ms += 95000;
  changeCheckpoint(session, cp("Medusa", "多行\n內文 | 有 {括號} 與 \\ 反斜線"), ms, at());
  act(cellColor([0], "red"));
  act({ kind: "clear-all-colors" });
  moveCursor(session, -1, ms += 400, at());
  moveCursor(session, -1, ms += 400, at());
  act({ kind: "candidate", cells: [5], digit: 6 });
  changeCheckpoint(session, cp("舊路徑的大步", ""), ms += 300, at(), 19, session.paths[0].id);
  changeCheckpoint(session, cp("改寫", "x"), ms += 300, at(), 19, session.paths[0].id);
  changeCheckpoint(session, null, ms += 300, at(), 19, session.paths[0].id);
  changeCheckpoint(session, cp("新的", ""), ms += 300, at());
  session.elapsedMs = ms + 2000;
  session.settings.autoEliminate = false;
  return session;
}

test("SDN round-trips every board, branch, time, checkpoint and audit event (readable and packed)", async () => {
  for (const source of [withBranches(), completedFixture(), allKindsFixture(), longSolve(7)]) {
    const text = encodeSdnText(source);
    assert.ok(text.startsWith("@SDN1\n") && text.endsWith("\n@END"));
    const packed = await encodeSdn(source, { packed: true });
    assert.match(packed, /^@SDN1Z[A-Za-z0-9_-]+@END$/);
    for (const record of [text, packed]) {
      const { session, warnings } = await decodeSdn(record);
      assert.deepEqual(warnings, []);
      assertSameSolve(session, source);
    }
  }
});

test("SDN replays old fills and new fills in the same solve", async () => {
  // Produced by the version-1 exporter, after clearing one central candidate.
  const old = `@SDN1
H{t=20261204T000000Z;ae=1;rv=1;dm=n;tl=normal;x=20261204T000001Z}
P${EXAMPLE}
_1 C+514
_1 C014
_1 K+713
_1 C+216
_1 F
=17d106b8
#2730468e
@END`;
  const { session } = await decodeSdn(old);
  const oldBoard = boardAt(session);
  assert.deepEqual(oldBoard[3].candidates, []);
  assert.deepEqual(oldBoard[2].cornerMarks, [7]);
  assert.match(encodeSdnText(session), /rv=1/);

  assert.ok(commit(session, { kind: "auto-fill" }, 600, "2026-12-04T00:00:00.600Z"));
  assert.deepEqual(boardAt(session)[3].candidates, legalCandidates(oldBoard, 3));
  assert.deepEqual(boardAt(session)[5].candidates, [2]);
  const text = encodeSdnText(session);
  assert.match(text, /rv=2/);
  assert.match(text, / F\n_1 FB\n/);
  assertSameSolve((await decodeSdn(text)).session, session);
  assertSameSolve((await decodeSdn(await encodeSdn(session, { packed: true }))).session, session);
  await assert.rejects(decodeSdn(resign(text, body => body.replace("rv=2", "rv=1"))), /需要規則版本 2/);
});

test("SDN preserves selection order for candidate coloring and clearing", async () => {
  const source = createSession(EMPTY_PUZZLE, undefined, START);
  const add = (action, ms) => commit(source, action, ms, new Date(Date.parse(START) + ms).toISOString());
  add({ kind: "candidate", cells: [0], digit: 7 }, 100);
  add({ kind: "candidate", cells: [0, 1], digit: 2 }, 200);
  const candidates = [{ i: 0, digit: 7 }, { i: 1, digit: 2 }, { i: 0, digit: 2 }];
  add({ kind: "color", target: "candidate", candidates, color: "green" }, 300);
  add({ kind: "clear-color", target: "candidate", candidates }, 400);

  const text = encodeSdnText(source);
  assert.match(text, /W\+g117122112/);
  assert.match(text, /W0117122112/);
  for (const record of [text, await encodeSdn(source, { packed: true })]) {
    assertSameSolve((await decodeSdn(record)).session, source);
  }
});

test("all nine colors round-trip in both SDN and Session JSON", async () => {
  const source = createSession(EMPTY_PUZZLE, undefined, START);
  let elapsedMs = 0;
  const act = action => {
    elapsedMs += 100;
    assert.ok(commit(source, action, elapsedMs, new Date(Date.parse(START) + elapsedMs).toISOString()));
  };
  assert.equal(COLOR_IDS.length, 9);
  for (const [i, color] of COLOR_IDS.entries()) {
    act({ kind: "candidate", cells: [i], digit: 5 });
    act(cellColor([i], color));
    act(markColor(i, 5, color));
  }
  const text = encodeSdnText(source);
  assert.match(text, /rv=3/);
  for (const colorCode of ["m", "t", "s"]) {
    assert.ok(text.includes("Q+" + colorCode));
    assert.ok(text.includes("W+" + colorCode));
  }
  assertSameSolve((await decodeSdn(text)).session, source);
  assertSameSolve((await decodeSdn(await encodeSdn(source, { packed: true }))).session, source);
  assert.deepEqual(deserializeSession(serializeSession(source)), source);
  await assert.rejects(decodeSdn(resign(text, body => body.replace("rv=3", "rv=2"))), /需要規則版本 3/);
});

test("SDN checks note lengths on export and Session JSON preserves long notes", async () => {
  const source = createSession(EMPTY_PUZZLE, undefined, START);
  const max = "字".repeat(SDN_LIMITS.textChars);
  changeCheckpoint(source, cp("長筆記", max), 100, "2026-12-04T00:00:00.100Z");
  assertSameSolve((await decodeSdn(await encodeSdn(source, { packed: true }))).session, source);

  changeCheckpoint(source, cp("長筆記", max + "字"), 137, "2026-12-04T00:00:00.137Z");
  assert.throws(() => encodeSdnText(source), /文字超過/);
  await assert.rejects(encodeSdn(source, { packed: true }), /文字超過/);
  assert.deepEqual(deserializeSession(serializeSession(source)), source);
});

test("SDN uses readable text when raw compression is unavailable", async () => {
  const original = globalThis.CompressionStream;
  try {
    globalThis.CompressionStream = class { constructor() { throw new TypeError("Unsupported format"); } };
    const source = withBranches();
    const readable = await encodeSdn(source, { packed: true });
    assert.ok(readable.startsWith("@SDN1\n"));
    assertSameSolve((await decodeSdn(readable)).session, source);
  } finally {
    globalThis.CompressionStream = original;
  }
});

test("SDN covers every operation kind with the documented tokens", () => {
  const text = encodeSdnText(allKindsFixture());
  for (const token of ["K+41314", "K-41314", "K013", "C+113", "F", "FA", "Q+p111355", "Q-p111355", "Q+o13", "W+b131",
    "W+g131142", "W0131142", "Q013", "V134", "V130", "S{ae=1} V134", "C014", "Zm", "Ym", "Z{custom\\|reason\\{x\\}}", "Yt",
    "QX", "U", "C-616", "M@0.19{舊路徑的大步|}", "N@0.19", "M{新的|}", "S{ae=0}"]) {
    assert.ok(text.includes(token), `missing ${token}\n${text}`);
  }
  // No placement happened before the setting changed, so the header records the first observable value.
  assert.match(text, /^H\{t=20261204T000000Z;ae=0;rv=1;dm=g;tl=center;x=\d{8}T\d{6}(\.\d{3})?Z\}$/m);
});

test("SDN decoding ignores whitespace and line wrapping outside braces", async () => {
  const source = withBranches();
  const text = encodeSdnText(source);
  const lines = text.split("\n");
  const inner = lines.slice(1, -1).join("\n").replace(/([A-Z_~=#])(?![^{]*\})/g, "\n  $1 ").replace(/P(\d{40})/, "P$1\n\t");
  const spaced = `${lines[0]}\n${inner}\n${lines.at(-1)}`;
  assertSameSolve((await decodeSdn(spaced)).session, source);
  const packed = await encodeSdn(source, { packed: true });
  const wrapped = "  " + packed.replace(/(.{60})/g, "$1\n") + "\n";
  assertSameSolve((await decodeSdn(wrapped)).session, source);
});

test("SDN rejects corrupt or invalid records atomically", async () => {
  const storage = { save: () => { throw new Error("unexpected write"); } };
  const text = encodeSdnText(allKindsFixture());
  const cases = [
    [text.replace("K+41314", "K+51314"), /校驗碼不符/],
    [text.replace("@END", ""), /結尾標記/],
    [resign(text, body => body.replace("QX", "QXJ")), /未知的操作代碼 J/],
    [resign(text, body => body.replace("QX", "QXQX")), /沒有改變盤面/],
    [resign(text, body => body.replace("K+41314", "K+4131415")), /目標與實際變更不符/],
    [resign(text, body => body.replace("K-41314", "K-41314K-41314")), /目標與實際變更不符/],
    [resign(text, body => body.replace("V134", "V115")), /沒有改變盤面/],
    [resign(text, body => body.replace(/(?<=\})=[0-9a-f]{8}/, "=00000000")), /盤面雜湊不符/],
    [resign(text, body => body.replace("rv=1", "rv=5")), /規則版本/],
    [resign(text, body => body.replace("QX", "Q+b11Q+g11Q+y11Q+o11QX")), /四種/],
    [resign(text, body => body.replace("QX", "(QX)")), /不支援合併操作/],
    [resign(text, body => body.replace(/=[0-9a-f]{8}$/, "") + "R"), /無法執行/],
    ["@SDN1Z" + "A".repeat(50) + "@END", /壓縮資料損壞|SDN/],
    ["@SDN1" + "_1".repeat(SDN_LIMITS.bodyChars) + "@END", /上限|過大/],
    ["530070000", /81 字元題目/],
  ];
  for (const [record, pattern] of cases) await assert.rejects(importRecord(record, storage), pattern);
  let saved;
  const { session, format } = await importRecord(text, { save: async item => { saved = item; } });
  assert.equal(format, "sdn");
  assert.equal(session, saved);
});

test("SDN keeps a realistic long solve small", async () => {
  const source = longSolve(7);
  const transactions = source.auditLog.filter(event => event.type === "transaction").length;
  assert.ok(transactions >= 300 && source.paths.length >= 3, `fixture has ${transactions} transactions`);
  assert.ok(source.paths.reduce((count, path) => count + path.checkpoints.length, 0) >= 3);
  const packed = await encodeSdn(source, { packed: true });
  assert.ok(packed.length <= 64 + 12 * transactions, `${packed.length} chars for ${transactions} transactions`);
  // The legacy export is at least the size of the snapshot-free session JSON.
  assert.ok(packed.length * 100 < JSON.stringify(source).length, "SDN is under 1/100 of the legacy JSON");
});

test("legacy Session JSON imports and re-exports as equivalent SDN", async () => {
  const source = withBranches();
  const legacy = await importRecord(serializeSession(source), { save: async () => {} });
  assert.equal(legacy.format, "json");
  const again = await decodeSdn(await encodeSdn(legacy.session, { packed: true }));
  assertSameSolve(again.session, source);
  assert.equal(detectFormat("  @SDN1Zabc@END"), "sdn-packed");
  assert.equal(detectFormat("@SDN1\nH{}"), "sdn");
  assert.equal(detectFormat("{\"a\":1}"), "json");
  assert.equal(detectFormat(EXAMPLE), "puzzle");
});

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log("PASS  " + name); }
  catch (error) { failed++; console.error("FAIL  " + name, error); }
}
console.log(`\n${tests.length - failed}/${tests.length} tests passed`);
if (failed) process.exitCode = 1;
