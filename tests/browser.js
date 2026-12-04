import { EMPTY_PUZZLE, EXAMPLE, fieldEqual, findConflicts } from "../src/board.js";
import { activePath, boardAt, reviewIndex } from "../src/history.js";
import { deserializeSession, importRecord, importSession, openStorage, serializeSession } from "../src/storage.js";
import { decodeSdn, encodeSdn, SDN_LIMITS } from "../src/sdn.js";
import { completedFixture, withBranches } from "./fixtures.js";

const frame = document.querySelector("#app");
const result = document.querySelector("#result");
const run = document.querySelector("#run");
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function until(predicate, message, timeout = 5000) {
  const end = performance.now() + timeout;
  while (!predicate() && performance.now() < end) await sleep(25);
  assert(predicate(), message);
}

function eq(actual, expected, message) {
  assert(fieldEqual(actual, expected), `${message}: ${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`);
}

function checkRoundTrip(source, restored) {
  eq({ ...restored, id: source.id }, source, "完整時間、操作日誌、進度、設定與大步");
  for (const [p, path] of source.paths.entries()) {
    const target = restored.paths[p];
    for (let i = 0; i <= path.steps.length; i++) {
      eq(boardAt(restored, target, i), boardAt(source, path, i), `路徑 ${p} 的盤面 ${i}`);
      for (const direction of ["first", "prev-point", "prev", "next", "next-point", "last"]) {
        eq(reviewIndex(target, i, direction), reviewIndex(path, i, direction), `路徑 ${p} 的導航 ${direction}`);
      }
    }
  }
}

// SDN keeps times to 0.1 s and gives steps new IDs; boards, branches, notes and navigation must match exactly.
function checkSdnRoundTrip(source, restored) {
  eq(restored.paths.length, source.paths.length, "分支數");
  eq(restored.paths.findIndex(path => path.id === restored.activePathId),
    source.paths.findIndex(path => path.id === source.activePathId), "目前路徑");
  eq(Boolean(restored.completedAt), Boolean(source.completedAt), "完成狀態");
  for (const [p, path] of source.paths.entries()) {
    const target = restored.paths[p];
    eq(target.cursor, path.cursor, `路徑 ${p} 的進度`);
    eq(target.checkpoints.map(point => [point.historyIndex, point.title, point.description]),
      path.checkpoints.map(point => [point.historyIndex, point.title, point.description]), `路徑 ${p} 的大步`);
    for (let i = 0; i <= path.steps.length; i++) {
      eq(boardAt(restored, target, i), boardAt(source, path, i), `路徑 ${p} 的盤面 ${i}`);
      if (i) {
        eq(target.steps[i - 1].changes, path.steps[i - 1].changes, `路徑 ${p} 第 ${i} 步的變更`);
        assert(Math.abs(target.steps[i - 1].elapsedMs - path.steps[i - 1].elapsedMs) <= 50, `路徑 ${p} 第 ${i} 步的時間`);
      }
      for (const direction of ["first", "prev-point", "prev", "next", "next-point", "last"]) {
        eq(reviewIndex(target, i, direction), reviewIndex(path, i, direction), `路徑 ${p} 的導航 ${direction}`);
      }
    }
  }
}

async function exerciseEmptyDatabase() {
  const name = "sudoku-round-trip-" + crypto.randomUUID();
  let storage = await openStorage(indexedDB, name);
  try {
    eq((await storage.load()).sessions, [], "起始資料庫為空");
    const source = withBranches();
    const restored = await importSession(serializeSession(source), storage);
    assert(source.id !== restored.id, "匯入須有獨立 ID");
    storage.close();
    storage = await openStorage(indexedDB, name);
    const load = await storage.load();
    eq(load.activeId, restored.id, "本機資料庫恢復匯入的進度");
    checkRoundTrip(source, load.sessions[0]);
    assert(findConflicts(boardAt(load.sessions[0], source.paths[0], 10)).size > 0, "保留歷史中的衝突");
    const done = completedFixture();
    const savedDone = await importSession(serializeSession(done), storage);
    checkRoundTrip(done, savedDone);
    const sdn = await importRecord(await encodeSdn(source, { packed: true }), storage);
    eq(sdn.format, "sdn-packed", "辨識壓縮 SDN");
    checkSdnRoundTrip(source, sdn.session);
    const readable = await importRecord(await encodeSdn(done), storage);
    checkSdnRoundTrip(done, readable.session);
    const broken = JSON.parse(serializeSession(source));
    broken.paths[0].steps[0].after[0].cellColors = [];
    let rejected = false;
    try { await importSession(JSON.stringify(broken), storage); } catch { rejected = true; }
    assert(rejected, "拒絕損壞的盤面快照");
    let rejectedSdn = false;
    try { await importRecord((await encodeSdn(source)).replace("V117", "V118"), storage); } catch { rejectedSdn = true; }
    assert(rejectedSdn, "拒絕校驗碼錯誤的 SDN");
    const after = await storage.load();
    eq(after.sessions.length, 4, "失敗匯入保留資料庫");
    eq(after.activeId, readable.session.id, "失敗匯入保留進度");
  } finally {
    storage.close();
    indexedDB.deleteDatabase(name);
  }
}

const doc = () => frame.contentDocument;
const get = selector => doc().querySelector(selector);
function click(selector) {
  const node = get(selector);
  assert(node && !node.disabled && node.getClientRects().length > 0, "控制項可用 " + selector);
  node.click();
}
function key(key, code, modifiers = {}, type = "keydown") {
  // Chrome can leave focus on a field inside a dialog that was closed programmatically;
  // real keystrokes would not reach it, so send them to the page instead.
  const active = doc().activeElement;
  const target = active && !active.closest("dialog:not([open])") ? active : doc().body;
  target.dispatchEvent(new frame.contentWindow.KeyboardEvent(type, { key, code, ...modifiers, bubbles: true, cancelable: true }));
}
const cell = i => `[data-cell="${i}"]`;
const digit = n => `[data-digit="${n}"]`;
const action = id => `[data-action="${id}"]`;
const tool = name => `[data-tool="${name}"]`;
const pressed = selector => get(selector).getAttribute("aria-pressed") === "true";
const text = selector => get(selector).textContent.trim();
const pressDigit = digit => key(String(digit), "Digit" + digit);
const stepCount = () => text("#step-count");
const formSubmit = () => get("#dialog-form").requestSubmit(get("#dialog-form [type=submit]"));
const hasLabel = (i, label) => get(cell(i)).getAttribute("aria-label").includes(label);

async function loadFrame() {
  const loaded = new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
  frame.src = "../index.html";
  await loaded;
  await until(() => get("#step-count")?.textContent.includes("小步"), "遊戲載入");
}

async function openPuzzle(value) {
  click(action("import"));
  get("#puzzle-input").value = value;
  formSubmit();
  await until(() => !get("#dialog").open, "匯入題目");
}

async function editCheckpoint(title, description) {
  get("#checkpoint-title").value = title;
  get("#checkpoint-description").value = description;
  formSubmit();
  await Promise.resolve();
}

function dragCells(path, pointerType, { clickAfter = true, ctrlKey = false, metaKey = false } = {}) {
  const win = frame.contentWindow;
  function send(type, i) {
    const node = get(cell(i));
    const rect = node.getBoundingClientRect();
    node.dispatchEvent(new win.PointerEvent(type, {
      bubbles: true, pointerId: 19, pointerType, isPrimary: true,
      clientX: rect.x + rect.width / 2, clientY: rect.y + rect.height / 2,
      detail: type === "click" ? 1 : 0, ctrlKey, metaKey,
    }));
  }
  const [from, ...moves] = path;
  const to = moves.at(-1);
  send("pointerdown", from);
  for (const i of moves) send("pointermove", i);
  send("pointerup", to);
  if (clickAfter) send("click", to);
}

async function exerciseSelection() {
  await loadFrame();
  await openPuzzle(EMPTY_PUZZLE);
  click(cell(0));
  click(digit(7));
  assert(pressed(cell(0)), "點數字面板保留選取");
  click(cell(80));
  click(digit(3));
  click(cell(0));
  const before = stepCount();
  const selected = () => [...doc().querySelectorAll("#board [aria-pressed='true']")].map(node => Number(node.dataset.cell));
  click("#board-meta");
  eq(selected(), [], "點棋盤外取消選取");
  assert(!pressed(digit(7)), "點棋盤外清除數字高亮");
  eq(stepCount(), before, "取消選取不新增歷史");
  click(digit(7));
  assert(pressed(digit(7)), "可在無選取時高亮");
  click("#board-meta");
  assert(!pressed(digit(7)), "無選取時點棋盤外仍清除高亮");

  const cmdClick = i => get(cell(i)).dispatchEvent(new frame.contentWindow.MouseEvent("click", { bubbles: true, metaKey: true }));
  click(cell(0));
  cmdClick(80);
  cmdClick(0);
  eq(selected(), [80], "Cmd 點選取消個別格子的選取");
  assert(pressed(digit(3)), "Cmd 取消另一個大數字的選取時維持原高亮");
  click(action("unselect"));
  eq(selected(), [], "取消選取按鈕清除選取");
  assert(pressed(digit(3)), "取消選取按鈕保留高亮");

  click(cell(0));
  get(cell(15)).dispatchEvent(new frame.contentWindow.MouseEvent("click", { bubbles: true, shiftKey: true }));
  eq(selected(), [0, 15], "Shift 點選只加選目標格");
  key("ArrowRight", "ArrowRight", { shiftKey: true });
  eq(selected(), [0, 15, 16], "Shift 方向鍵只加入移到的格子");
  key("Shift", "ShiftLeft", {}, "keyup");

  dragCells([10, 12, 21], "mouse");
  eq(selected(), [10, 11, 12, 21], "滑鼠拖曳沿折線加選格子");
  dragCells([11, 14, 11], "mouse", { metaKey: true });
  eq(selected(), [10, 13, 14, 21], "Cmd 拖曳切換路徑內的格子，每個格子只切換一次");
  dragCells([14, 11], "mouse", { ctrlKey: true });
  eq(selected(), [10, 11, 12, 21], "Ctrl 拖曳也可切換路徑內的格子");
  eq(stepCount(), before, "拖曳加選不新增歷史");
  click(tool("center"));
  click(digit(4));
  for (const i of selected()) assert(hasLabel(i, "候選 4"), "數字面板可對所選格子操作");
  assert(!hasLabel(19, "候選 4"), "未經過的格子維持原狀");

  click(action("exports"));
  click("#dialog-title");
  eq(selected(), [10, 11, 12, 21], "操作對話框時保留選取");
  click(`#dialog ${action("close-dialog")}`);
  const tapOutside = () => get(".board-frame").dispatchEvent(new frame.contentWindow.PointerEvent("click", {
    bubbles: true, isPrimary: true, pointerType: "touch", detail: 1,
  }));
  tapOutside();
  eq(selected(), [], "觸控棋盤外時取消選取");
  assert(!pressed(digit(7)), "觸控棋盤外時清除高亮");
  dragCells([27, 29, 38], "touch", { clickAfter: false });
  eq(selected(), [], "未啟用多選時可在手機上滑動");
  click(action("multi"));
  dragCells([27, 29, 38], "touch");
  eq(selected(), [27, 28, 29, 38], "觸控多選時沿拖曳路徑選取");
}

async function exerciseCandidateFill() {
  await loadFrame();
  await openPuzzle(EXAMPLE);
  click('[data-display="notes"]');
  click(tool("corner"));
  click(cell(2));
  click(digit(7));
  click(cell(3));
  click(digit(8));
  click(tool("center"));
  click(digit(5));
  click("#clear-entry");
  click(tool("corner"));
  click("#clear-entry");
  click(tool("center"));
  click(cell(5));
  click(digit(2));

  click(action("fill"));
  assert(hasLabel(2, "候選 1、2、4，角落 7"), "補齊只有角落筆記的格子");
  assert(hasLabel(3, "候選 2、6") && !hasLabel(3, "角落"), "中央清空且刪除角落後仍可補齊");
  assert(get(`${cell(5)} .center-line`).textContent === "2", "保留手動輸入的中央候選");
  click(action("undo"));
  assert(!hasLabel(3, "候選"), "復原回到中央候選為空的狀態");
  key("a", "KeyA");
  assert(hasLabel(3, "候選 2、6"), "A 快捷鍵使用相同的補齊規則");
}

async function exerciseInterface() {
  await loadFrame();
  assert(doc().documentElement.scrollWidth <= frame.clientWidth + 1, "390px 不出現橫向捲動");
  click(action("import"));
  get("#puzzle-input").value = EXAMPLE.slice(1);
  key("a", "KeyA", { ctrlKey: true });
  assert(!pressed("#select-all"), "題目輸入框不觸發棋盤全選");
  formSubmit();
  assert(!get("#dialog-error").hidden, "錯誤題目有提示");
  click(`#dialog ${action("close-dialog")}`);
  await openPuzzle(EMPTY_PUZZLE);
  click('[data-display="notes"]');

  eq(get("#solve-panel").querySelectorAll("[data-tool]").length, 4, "四個主工具");
  click(digit(7));
  assert(pressed(digit(7)), "未選格時數字面板顯示高亮");
  click(digit(7));
  assert(!pressed(digit(7)), "同數字再次輸入清除高亮");
  click(digit(7));
  click(cell(2));
  assert(pressed(digit(7)), "選空格保留高亮");
  key("Shift", "ShiftLeft", { shiftKey: true });
  assert(pressed(tool("corner")), "Shift 即時暫用角落");
  key("&", "Digit7", { shiftKey: true });
  assert(hasLabel(2, "角落 7"), "從實體 Shift+7 辨識數字");
  key("2", "Digit2", { ctrlKey: true, shiftKey: true });
  assert(hasLabel(2, "候選 2"), "同時按住修飾鍵時中央優先");
  key("Shift", "ShiftLeft", {}, "keyup");
  assert(pressed(tool("normal")) && pressed(digit(7)), "放開修飾鍵恢復工具，保留高亮");
  get(digit(5)).dispatchEvent(new frame.contentWindow.MouseEvent("click", { ctrlKey: true, bubbles: true }));
  assert(hasLabel(2, "候選 2、5"), "Ctrl 加滑鼠數字面板暫用候選");
  key("Backspace", "Backspace", { shiftKey: true });
  assert(!hasLabel(2, "角落") && hasLabel(2, "候選 2、5"), "Shift+Backspace 只清角落");
  key("Shift", "ShiftLeft", {}, "keyup");
  click('[data-display="grid"]');
  const beforeShift = stepCount();
  key("&", "Digit7", { shiftKey: true });
  eq(stepCount(), beforeShift, "九宮格 Shift+數字不改盤面");
  key("Shift", "ShiftLeft", { shiftKey: true });
  frame.contentWindow.dispatchEvent(new frame.contentWindow.Event("blur"));
  assert(pressed(tool("normal")), "失焦重置暫時工具");

  click(tool("color"));
  click('[data-color="red"]');
  click('[data-color-target="candidate"]');
  get(`${cell(2)} [data-candidate="5"]`).click();
  click('[data-color="green"]');
  click('[data-color="blue"]');
  const applied = stepCount();
  assert(hasLabel(2, "候選 5 染色 藍、綠"), "候選保留獨立的兩種顏色");
  click(action("checkpoint"));
  await editCheckpoint("3D Medusa", "第一行\n第二行");
  eq(stepCount(), applied, "大步文字不增加步數");

  get("#live-history > summary").click();
  await until(() => text("#live-entries").includes("第二行"), "即時歷史顯示多行內文");
  const beforeReading = text("#elapsed");
  await until(() => text("#elapsed") !== beforeReading, "閱讀解題過程繼續計時", 2300);
  assert(text("#live-entries").includes("7 小步"), "大步區段包含每筆染色");
  get("#live-entries details > summary").click();
  click('#live-entries [data-preview="6"]');
  eq(text("#heading"), "覆盤盤面", "開啟歷史預覽");
  eq(text("#review-position"), "小步 6 / 7", "小步預覽定位");
  assert(hasLabel(2, "候選 5 染色 綠"), "覆盤顯示純染色步驟");
  const paused = text("#elapsed");
  await sleep(1150);
  eq(text("#elapsed"), paused, "歷史預覽期間不計時");
  pressDigit(5);
  assert(pressed(digit(5)) && get(`${cell(2)} [data-candidate="5"]`).classList.contains("highlight-mark"), "覆盤數字鍵只高亮小格");
  const mark = () => get(`${cell(2)} [data-candidate="5"]`);
  const candidateStyle = () => frame.contentWindow.getComputedStyle(mark());
  assert(candidateStyle().backgroundImage.includes("255, 221, 87"), "已有手動染色的候選仍顯示琥珀色高亮");
  click('[data-nav="next"]');
  assert(hasLabel(2, "候選 5 染色 藍、綠"), "下一小步不跳過染色");
  eq(candidateStyle().backgroundImage.match(/linear-gradient/g)?.length, 2, "高亮保留候選的多色底圖");
  click(action("leave-review"));
  eq(stepCount(), applied, "離開覆盤保留解題進度");
  assert(hasLabel(2, "候選 5 染色 藍、綠"), "離開覆盤恢復原盤面");

  click('[data-display="notes"]');
  click(tool("color"));
  key("a", "KeyA", { ctrlKey: true });
  assert(pressed("#select-all"), "Ctrl+A 選取 81 格");
  key("Delete", "Delete");
  // Releasing Ctrl before Delete is part of the keyboard sequence.
  assert(!hasLabel(2, "整格染色") && hasLabel(2, "候選 2、5"), "全盤清色保留候選");
  key("z", "KeyZ", { ctrlKey: true });
  assert(hasLabel(2, "整格染色 紅"), "Undo 還原整格色");
  click('[data-display="grid"]');
  assert(hasLabel(2, "候選 5 染色 藍、綠"), "Undo 還原先前隱藏的候選色");
  click('#live-entries [data-checkpoint-index="7"]');
  await editCheckpoint("修訂標題", "改過的\n大步內文");
  assert(!get("#redo").disabled, "改寫舊大步不截斷 Redo");
  key("z", "KeyZ", { ctrlKey: true, shiftKey: true });
  assert(!hasLabel(2, "整格染色") && get("#redo").disabled, "快捷鍵重做清色");

  click(tool("normal"));
  click(cell(2));
  click(digit(3));
  assert(hasLabel(2, "填入 3") && get(cell(2)).classList.contains("highlight-value"), "填數和同步高亮");
  assert(frame.contentWindow.getComputedStyle(get(cell(2))).backgroundImage.includes("255, 189, 49"), "大數字使用較深的琥珀底色");
  click(cell(1));
  assert(pressed(digit(3)), "點擊空格仍高亮前一數字");
  get(cell(1)).focus();
  key("ArrowRight", "ArrowRight");
  assert(pressed(digit(3)), "方向鍵選到大數字會高亮");
  click(action("unselect"));
  assert(get(cell(2)).getAttribute("aria-pressed") === "false", "獨立取消選取");

  click(cell(0));
  key("ArrowLeft", "ArrowLeft");
  eq(get(cell(8)).getAttribute("aria-pressed"), "true", "左方向鍵從 c1 環繞到 c9");
  key("ArrowRight", "ArrowRight");
  key("ArrowUp", "ArrowUp");
  eq(get(cell(72)).getAttribute("aria-pressed"), "true", "上方向鍵從 r1 環繞到 r9");
  key("ArrowDown", "ArrowDown");
  eq(get(cell(0)).getAttribute("aria-pressed"), "true", "下方向鍵從 r9 環繞到 r1");

  click('[data-display="notes"]');
  for (const i of [10, 11]) {
    click(cell(i));
    get(digit(9)).dispatchEvent(new frame.contentWindow.MouseEvent("click", { ctrlKey: true, bubbles: true }));
  }
  click(action("unselect"));
  click(digit(9));
  const after = i => frame.contentWindow.getComputedStyle(get(cell(i)), "::after");
  assert(get(cell(10)).classList.contains("highlight-mark") && get(cell(11)).classList.contains("highlight-mark"), "相鄰兩格高亮");
  assert(!after(10).boxShadow.includes("inset") && !after(11).boxShadow.includes("inset"), "預設高亮不畫外框");
  click(action("settings"));
  get("#highlight-outline").value = "merged";
  formSubmit();
  await until(() => !get("#dialog").open, "儲存高亮外框設定");
  const outline = i => get(cell(i)).style.getPropertyValue("--hl-outline");
  assert(outline(10).includes("inset 0 2px") && !outline(10).includes("inset -2px"), "r2c2 不畫靠 r2c3 的邊");
  assert(outline(11).includes("inset -2px") && !outline(11).includes("inset 2px 0"), "r2c3 不畫靠 r2c2 的邊");
  assert(after(10).boxShadow.includes("inset"), "合併外框沿外緣顯示");
  click(action("settings"));
  get("#highlight-outline").value = "none";
  formSubmit();
  await until(() => !get("#dialog").open, "恢復無外框");
  click(action("clear-highlight"));
  assert(!pressed(digit(9)) && get(action("clear-highlight")).disabled, "清除高亮按鈕");
  const wasOpen = get("#live-history").open;
  key("l", "KeyL");
  assert(get("#live-history").open !== wasOpen, "L 切換解題過程");
  key("l", "KeyL");
  assert(get("#live-history").open === wasOpen, "再按 L 恢復解題過程");

  click(action("import"));
  const beforeImport = text("#elapsed");
  get("#puzzle-input").value = "@SDN1 H{t=x} @END";
  formSubmit();
  await until(() => !get("#dialog-error").hidden, "匯入題目框顯示 SDN 錯誤");
  await sleep(1150);
  eq(text("#elapsed"), beforeImport, "從匯入題目貼上時暫停計時");
  click(`#dialog ${action("import-session")}`);
  get("#session-input").value = "@SDN1 H{t=x} @END";
  formSubmit();
  await until(() => !get("#dialog-error").hidden, "損壞的 SDN 顯示錯誤");
  assert(get("#dialog").open, "損壞的 SDN 留在對話框");
  await sleep(1150);
  eq(text("#elapsed"), beforeImport, "匯入期間停止有效解題計時");
  assert(hasLabel(2, "填入 3"), "不合法的匯入保留現有盤面");

  const finished = completedFixture();
  const win = frame.contentWindow;
  const transfer = new win.DataTransfer();
  transfer.items.add(new win.File([await encodeSdn(finished, { packed: true })], "finished.sdn", { type: "text/plain" }));
  get("#session-file").files = transfer.files;
  formSubmit();
  await until(() => !get("#dialog").open && text("#board-status") === "已完成", "從檔案完整匯入已完成紀錄");
  click(`#completion ${action("review")}`);
  click('[data-nav="first"]');
  click("#review-notes > summary");
  click('#review-note-list [data-checkpoint-index="1"]');
  await editCheckpoint("覆盤修訂", "完成後可直接編輯\n不用移動盤面");
  eq(text("#review-position"), "小步 0 / 2", "在初始盤面編輯其他步的 checkpoint");

  let copied;
  Object.defineProperty(win.navigator, "clipboard", { configurable: true, value: { writeText: async value => { copied = value; } } });
  click(action("exports"));
  click(action("copy-sdn"));
  await until(() => copied && !get("#dialog").open, "解題過程字串匯出");
  assert(/^@SDN1Z[A-Za-z0-9_-]+@END$/.test(copied), "複製壓縮的解題過程字串");
  const exported = (await decodeSdn(copied)).session;
  eq(activePath(exported).checkpoints[0].title, "覆盤修訂", "匯出編輯後標題");
  eq(activePath(exported).checkpoints[0].description, "完成後可直接編輯\n不用移動盤面", "匯出多行內文");
  eq(activePath(exported).cursor, 2, "從覆盤第 0 步匯出仍保留完成進度");
  eq(exported.completedAt, finished.completedAt, "保留第一次完成時間");

  let file;
  let fileName;
  const createURL = win.URL.createObjectURL;
  win.URL.createObjectURL = blob => { file = blob; return createURL.call(win.URL, blob); };
  doc().addEventListener("click", event => {
    if (!event.target.matches("a[download]")) return;
    fileName = event.target.download;
    event.preventDefault();
  });
  click(action("exports"));
  click(action("download-sdn"));
  await until(() => file, "下載解題過程檔");
  // Each export stamps its own export time, so compare the decoded records.
  checkSdnRoundTrip(exported, (await decodeSdn(await file.text())).session);
  copied = undefined;
  click(action("exports"));
  click(action("copy-sdn-text"));
  await until(() => copied, "複製可讀版");
  assert(copied.startsWith("@SDN1\n") && copied.includes("{覆盤修訂|完成後可直接編輯\\n不用移動盤面}"), "可讀版含大步文字");
  checkSdnRoundTrip(exported, (await decodeSdn(copied)).session);

  const longNote = "長".repeat(SDN_LIMITS.textChars + 1);
  click('#review-note-list [data-checkpoint-index="1"]');
  await editCheckpoint("長筆記", longNote);
  click(action("exports"));
  click(action("copy-sdn"));
  await until(() => !get("#dialog-error").hidden, "SDN 匯出提早提示字數上限");
  assert(get("#dialog").open && text("#dialog-error").includes("Session JSON"), "匯出對話框提供備份方式");
  copied = undefined;
  click(action("copy-session-json"));
  await until(() => copied && !get("#dialog").open, "從覆盤複製 Session JSON");
  const exactBackup = deserializeSession(copied);
  eq(activePath(exactBackup).checkpoints[0].description, longNote, "Session JSON 保留長筆記全文");
  eq(activePath(exactBackup).cursor, 2, "Session JSON 保留完整解題進度");
  file = undefined;
  click(action("exports"));
  click(action("download-session-json"));
  await until(() => file && fileName?.endsWith(".json"), "下載 Session JSON 檔");
  eq(deserializeSession(await file.text()), exactBackup, "下載與複製的 JSON 保留相同資料");

  click(action("import"));
  get("#puzzle-input").value = await encodeSdn(withBranches(), { packed: true });
  formSubmit();
  await until(() => !get("#dialog").open && text("#heading") === "解題盤面", "匯入題目框可貼上解題過程字串");
  click(action("import"));
  click(`#dialog ${action("import-session")}`);
  get("#session-input").value = serializeSession(withBranches());
  formSubmit();
  await until(() => !get("#dialog").open && text("#heading") === "解題盤面", "從貼上文字匯入未完成紀錄");
  assert(!get("#redo").disabled, "保留匯入前的 Redo 進度");
  click(`#history-panel ${action("review")}`);
  const select = get("#review-path");
  eq(select.options.length, 2, "可切換至封存路徑");
  select.selectedIndex = 0;
  select.dispatchEvent(new win.Event("change", { bubbles: true }));
  click('[data-nav="first"]');
  click('[data-nav="last"]');
  assert(text("#board-status").includes("衝突"), "覆盤保留中途錯誤填數");
  click(action("leave-review"));
  const restoredSteps = stepCount();
  await loadFrame();
  eq(stepCount(), restoredSteps, "重新整理可恢復歷史進度");
  assert(!get("#redo").disabled, "重新整理可恢復 Redo");
}

async function runTests() {
  run.disabled = true;
  result.textContent = "執行中…";
  const lines = [];
  for (const [name, test] of [
    ["空白 IndexedDB 完整往返｜逐路徑、逐盤面與逐步比較", exerciseEmptyDatabase],
    ["滑鼠與觸控｜沿路徑選取、Shift 加選與點空白清除高亮", exerciseSelection],
    ["補齊未填候選｜中央空白、角落筆記、復原與快捷鍵", exerciseCandidateFill],
    ["手機寬度互動｜輸入、染色、高亮、方向鍵、大步、預覽與 SDN 匯入匯出", exerciseInterface],
  ]) {
    try { await test(); lines.push("PASS  " + name); }
    catch (error) { lines.push("FAIL  " + name + "\n" + (error.stack ?? error.message)); }
    result.textContent = lines.join("\n");
  }
  result.dataset.outcome = lines.every(line => line.startsWith("PASS")) ? "pass" : "fail";
  run.disabled = false;
}
run.addEventListener("click", runTests);
if (new URL(location.href).searchParams.has("run")) runTests();
