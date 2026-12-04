import { EMPTY_PUZZLE, getPeers } from "../src/board.js";
import { activePath, boardAt, changeCheckpoint, commit, createSession, moveCursor } from "../src/history.js";

export const START = "2026-12-04T00:00:00.000Z";
export const SOLVED = "534678912672195348198342567859761423426853791713924856961537284287419635345286179";

export function withBranches() {
  const session = createSession(EMPTY_PUZZLE, { display: "notes", autoEliminate: true }, START);
  const add = (kind, args, ms) => commit(session, { kind, ...args }, ms, new Date(Date.parse(START) + ms).toISOString());
  add("color", { target: "cell", cells: [0], color: "red" }, 1000);
  changeCheckpoint(session, { title: "染色", description: "第一行\n第二行" }, 1200, "2026-12-04T00:00:01.200Z");
  add("corner", { cells: [1], digit: 7 }, 2000);
  add("candidate", { cells: [1], digit: 7 }, 3000);
  for (const [i, color] of ["blue", "green", "yellow", "purple"].entries()) {
    add("color", { target: "candidate", candidates: [{ i: 1, digit: 7 }], color }, 4000 + i * 100);
  }
  add("candidate", { cells: [1], digit: 4 }, 5000);
  add("place", { cells: [0], digit: 7 }, 6000);
  add("place", { cells: [2], digit: 7 }, 7000);
  changeCheckpoint(session, { title: "衝突盤面", description: "錯誤填數仍屬於有效歷史。" }, 7500);
  moveCursor(session, -1, 8000);
  moveCursor(session, 1, 8100);
  moveCursor(session, -1, 8200);
  moveCursor(session, -1, 8300);
  add("clear-all-colors", {}, 9000);
  changeCheckpoint(session, { title: "清色", description: "保留所有數字標記。" }, 9200);
  add("place", { cells: [2], digit: 4 }, 10000);
  moveCursor(session, -1, 11000);
  changeCheckpoint(session, { title: "分支內清色", description: "新描述\n保留 Redo。" }, 12000);
  return session;
}

export function completedFixture() {
  const session = createSession("0" + SOLVED.slice(1), undefined, START);
  commit(session, { kind: "color", target: "cell", cells: [0], color: "orange" }, 500, "2026-12-04T00:00:00.500Z");
  changeCheckpoint(session, { title: "", description: "" }, 550, "2026-12-04T00:00:00.550Z");
  commit(session, { kind: "place", cells: [0], digit: 5 }, 700, "2026-12-04T00:00:00.700Z");
  changeCheckpoint(session, { title: "完成後的編輯", description: "回頭補上\n推理筆記。" }, 700,
    "2026-12-04T00:01:00.000Z", 1, activePath(session).id);
  return session;
}

const HARD = "800000000003600000070090200050007000000045700000100030001000068008500010090000400";

function solve(puzzle) {
  const grid = [...puzzle].map(Number);
  const fits = (i, d) => getPeers(i).every(j => grid[j] !== d);
  const search = () => {
    const i = grid.indexOf(0);
    if (i < 0) return true;
    for (let d = 1; d <= 9; d++) {
      if (!fits(i, d)) continue;
      grid[i] = d;
      if (search()) return true;
    }
    grid[i] = 0;
    return false;
  };
  search();
  return grid;
}

// A deterministic, realistic full solve: manual eliminations, colors, clears,
// undo/redo branches, pauses and multi-line checkpoints. Used for size and
// round-trip tests of the SDN format.
export function longSolve(seed = 7) {
  const solution = solve(HARD);
  let state = seed;
  const random = () => (state = (state * 1103515245 + 12345) % 2147483648) / 2147483648;
  const pick = list => list[Math.floor(random() * list.length)];
  const session = createSession(HARD, { display: "notes", autoEliminate: true }, START);
  let ms = 0;
  const time = () => new Date(Date.parse(START) + ms).toISOString();
  const tick = () => { ms += Math.round((random() < 0.2 ? 20 + random() * 120 : 1 + random() * 15) * 10) * 100; };
  const act = action => { tick(); return commit(session, action, ms, time()); };
  act({ kind: "auto-fill" });
  let notes = 0;
  for (let n = 0; !session.completedAt && n < 5000; n++) {
    const board = boardAt(session);
    const empties = board.flatMap((cell, i) => cell.value === null ? [i] : []);
    const singles = empties.filter(i => board[i].candidates.length === 1);
    const roll = random();
    if (singles.length && roll < 0.08) {
      const i = pick(singles);
      act({ kind: "place", cells: [i], digit: board[i].candidates[0] });
    } else if (roll < 0.75) {
      const wrong = empties.filter(i => board[i].candidates.some(d => d !== solution[i]));
      if (!wrong.length) continue;
      const i = pick(wrong);
      const digit = pick(board[i].candidates.filter(d => d !== solution[i]));
      const row = getPeers(i).filter(j => Math.floor(j / 9) === Math.floor(i / 9) && board[j].value === null &&
        board[j].candidates.includes(digit) && solution[j] !== digit);
      act({ kind: "candidate", cells: [i, ...row.slice(0, Math.floor(random() * 3))], digit });
    } else if (roll < 0.93) {
      const color = pick(["red", "blue", "green", "yellow"]);
      const i = pick(empties);
      if (random() < 0.5) {
        if (board[i].cellColors.length < 4 || board[i].cellColors.includes(color)) act({ kind: "color", target: "cell", cells: [i], color });
      } else {
        const digit = pick(board[i].candidates);
        const colors = board[i].candidateColors[digit] ?? [];
        if (digit && (colors.length < 4 || colors.includes(color))) {
          act({ kind: "color", target: "candidate", candidates: [{ i, digit }], cells: [], color });
        }
      }
    } else if (roll < 0.95) {
      act({ kind: "clear-all-colors" });
    } else if (activePath(session).cursor > 3) {
      tick(); moveCursor(session, -1, ms, time());
      tick(); moveCursor(session, -1, ms, time());
      if (random() < 0.5) { tick(); moveCursor(session, 1, ms, time()); }
    }
    const path = activePath(session);
    if (path.cursor > 0 && path.cursor % 40 === 0 && !path.checkpoints.some(point => point.historyIndex === path.cursor)) {
      notes++;
      changeCheckpoint(session, { title: `第 ${notes} 段：XY-chain`, description: "r4c9 → r4c4 → r9c4 → r9c1\n兩端必有一個 2，消去 r5c9、r4c3 的 2。" }, ms, time());
    }
  }
  return session;
}
