import assert from "node:assert/strict";
import { boardString, candidateText, EMPTY_PUZZLE, EXAMPLE, findConflicts, getPeers, initialBoard, isSolved,
  legalCandidates, parsePuzzle, transact } from "../src/board.js";
import { activePath, boardAt, changeCheckpoint, commit, createClock, createSession, moveCursor, reviewIndex } from "../src/history.js";
import { deserializeSession, importSession, serializeSession } from "../src/storage.js";
import { digitFromKey, effectiveTool, fillColors, normalDigitIntent, selectAll, viewFor } from "../src/view.js";
import { completedFixture, SOLVED, START, withBranches } from "./fixtures.js";

const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const cp = (title = "", description = "") => ({ title, description });
const cellColor = (cells, color) => ({ kind: "color", target: "cell", cells, color });
const markColor = (i, digit, color) => ({ kind: "color", target: "candidate", candidates: [{ i, digit }], color });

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

test("fills only uninitialized candidates by default and retains compatible colors on reset", () => {
  const session = createSession(EXAMPLE);
  commit(session, { kind: "corner", cells: [2], digit: 7 }, 100);
  commit(session, { kind: "candidate", cells: [3], digit: 5 }, 100);
  commit(session, { kind: "candidate", cells: [3], digit: 5 }, 100);
  commit(session, { kind: "auto-fill" }, 100);
  const filled = boardAt(session);
  assert.deepEqual(filled[2].cornerMarks, [7]);
  assert.deepEqual(filled[2].candidates, [1, 2, 4]);
  assert.deepEqual(filled[3].candidates, []);
  assert.ok(filled[3].candidatesInitialized);
  assert.equal(filled[40].value, null);
  assert.equal(filled[40].candidates.length, 1);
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
  assert.equal(restored.schemaVersion, 2);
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

let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); console.log("PASS  " + name); }
  catch (error) { failed++; console.error("FAIL  " + name, error); }
}
console.log(`\n${tests.length - failed}/${tests.length} tests passed`);
if (failed) process.exitCode = 1;
