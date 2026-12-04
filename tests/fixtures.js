import { EMPTY_PUZZLE } from "../src/board.js";
import { activePath, changeCheckpoint, commit, createSession, moveCursor } from "../src/history.js";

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
