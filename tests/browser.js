import { EMPTY_PUZZLE, EXAMPLE, fieldEqual, findConflicts } from "../src/board.js";
import { activePath, boardAt, reviewIndex } from "../src/history.js";
import { deserializeSession, importRecord, importSession, openStorage, serializeSession } from "../src/storage.js";
import { decodeSdn, encodeSdn, SDN_LIMITS } from "../src/sdn.js";
import { completedFixture, withBranches } from "./fixtures.js";

const frame = document.querySelector("#app");
const result = document.querySelector("#result");
const run = document.querySelector("#run");
const appUrl = new URL("../index.html", location.href);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let appMarkup;
let testDb;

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

async function exerciseLegacyStorageUpgrade() {
  const name = "sudoku-legacy-storage-" + crypto.randomUUID();
  const request = indexedDB.open(name, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("sessions", { keyPath: "id" });
    request.result.createObjectStore("meta");
  };
  const legacy = await new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  let legacyClosed = false;
  legacy.onversionchange = () => { legacyClosed = true; legacy.close(); };
  let storage;
  try {
    const source = withBranches();
    await new Promise((resolve, reject) => {
      const tx = legacy.transaction(["sessions", "meta"], "readwrite");
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
      tx.objectStore("sessions").put(source);
      tx.objectStore("meta").put(source.id, "active");
    });
    storage = await openStorage(indexedDB, name);
    assert(legacyClosed, "升級讓不支援清空檢查的舊連線關閉");
    const upgraded = await storage.load();
    eq(upgraded.activeId, source.id, "升級保留目前題目");
    eq(upgraded.historyCleared, false, "升級本身不會清空歷史");
    checkRoundTrip(source, upgraded.sessions[0]);
  } finally {
    legacy.close();
    storage?.close();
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
  appMarkup ??= await (await fetch(appUrl)).text();
  // Run even the destructive UI tests against a separate database on the current origin.
  const useTestDatabase = `<base href="${appUrl.href}"><script>
    const openIdb = indexedDB.open.bind(indexedDB);
    indexedDB.open = (name, ...args) => openIdb(name === "my-sudoku-editor" ? ${JSON.stringify(testDb)} : name, ...args);
  </script>`;
  const loaded = new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
  frame.srcdoc = appMarkup.replace("<head>", "<head>" + useTestDatabase);
  await loaded;
  await until(() => get("#step-count")?.textContent.includes("小步"), "遊戲載入");
}

async function openPuzzle(value, name = "") {
  click(action("import"));
  get("#puzzle-input").value = value;
  get("#puzzle-name-input").value = name;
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
  click("#heading");
  eq(selected(), [], "點棋盤外取消選取");
  assert(!pressed(digit(7)), "點棋盤外清除數字高亮");
  eq(stepCount(), before, "取消選取不新增歷史");
  click(digit(7));
  assert(pressed(digit(7)), "可在無選取時高亮");
  click("#heading");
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

async function exerciseCandidatePruning() {
  await loadFrame();
  await openPuzzle(EXAMPLE);
  click('[data-display="notes"]');
  click(tool("corner"));
  click(cell(2));
  pressDigit(5);
  click(tool("center"));
  pressDigit(5);
  pressDigit(2);
  click(cell(3));
  pressDigit(7);
  assert(hasLabel(2, "候選 2、5，角落 5") && hasLabel(3, "候選 7"), "清理前有兩格包含不合法候選");
  const steps = Number(stepCount().split(" /")[0]);
  click(action("prune-candidates"));
  assert(hasLabel(2, "候選 2，角落 5"), "保留合法中央候選及角落筆記");
  assert(!hasLabel(3, "候選") && !hasLabel(5, "候選"), "跨格移除，原本空白的中央候選仍留空");
  const total = steps + 1;
  eq(stepCount(), `${total} / ${total} 小步`, "全盤清理只算一個小步");
  click(action("prune-candidates"));
  eq(stepCount(), `${total} / ${total} 小步`, "沒有需要清理的候選時不新增小步");
  assert(text("#feedback").includes("沒有需要刪除"), "無變更時提供提示");
  click(action("undo"));
  assert(hasLabel(2, "候選 2、5，角落 5") && hasLabel(3, "候選 7"), "一次復原所有消去");
  click(action("redo"));
  const storage = await openStorage(indexedDB, testDb);
  try {
    const snapshot = await storage.load();
    const saved = snapshot.sessions.find(item => item.id === snapshot.activeId);
    eq(activePath(saved).cursor, total, "清理與重做已寫入資料庫");
  } finally { storage.close(); }
  await loadFrame();
  eq(stepCount(), `${total} / ${total} 小步`, "重新整理仍保留清理步驟");
  assert(hasLabel(2, "候選 2，角落 5") && !hasLabel(3, "候選"), "重新整理後還原清理後的盤面");
}

async function exerciseColorShortcuts() {
  await loadFrame();
  await openPuzzle(EMPTY_PUZZLE);
  click(cell(2));
  click(tool("color"));
  const swatches = [...doc().querySelectorAll("#palette button")];
  eq(swatches.map(node => node.querySelector("kbd").textContent), ["1", "2", "3", "4", "5", "6", "7", "8", "9"], "九色色票標示數字鍵");
  pressDigit(7);
  key("8", "Numpad8");
  click('[data-color="gray"]');
  assert(hasLabel(2, "整格染色 粉紅、青綠、灰"), "數字鍵、小鍵盤和色票都能染色");
  pressDigit(7);
  assert(hasLabel(2, "整格染色 青綠、灰"), "再按同一個數字移除該色");
  assert(!get(`${cell(2)} .value`), "染色數字鍵不會填入大數字");

  click(tool("center"));
  pressDigit(2);
  click('[data-display="grid"]');
  click(tool("color"));
  click('[data-color-target="candidate"]');
  assert(get("#digits").hidden, "個別候選染色使用數字色票");
  key("2", "Digit2", { altKey: true });
  pressDigit(9);
  assert(hasLabel(2, "候選 2 染色 灰"), "Alt / Option 選取候選，數字鍵套用色票");
  assert(hasLabel(2, "整格染色 青綠、灰"), "個別候選色獨立於整格色");
  click(action("undo"));
  assert(!hasLabel(2, "候選 2 染色"), "鍵盤染色可復原");
}

async function puzzleImage(puzzle, { dark = false, grid = true, format = "image/png" } = {}) {
  const canvas = document.createElement("canvas");
  canvas.width = 555;
  canvas.height = 633;
  const ctx = canvas.getContext("2d");
  const background = ctx.createLinearGradient(0, 0, 555, 633);
  background.addColorStop(0, dark ? "#181b25" : "#ffffff");
  background.addColorStop(1, dark ? "#363849" : "#c7bbab");
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, 555, 633);
  ctx.fillStyle = dark ? "#f7f7ff" : "#202223";
  ctx.font = dark ? "600 34px 'Gill Sans', sans-serif" : "32px 'Palatino', serif";
  ctx.fillText("Sudoku No. 42", 46, 57);
  const x = 55, y = 104, size = 48;
  if (grid) {
    ctx.strokeStyle = ctx.fillStyle;
    for (let i = 0; i <= 9; i++) {
      ctx.lineWidth = i % 3 ? 1 : 4;
      ctx.beginPath();
      ctx.moveTo(x + i * size, y);
      ctx.lineTo(x + i * size, y + 9 * size);
      ctx.moveTo(x, y + i * size);
      ctx.lineTo(x + 9 * size, y + i * size);
      ctx.stroke();
    }
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  Array.from(puzzle).forEach((digit, i) => {
    if (digit !== "0") ctx.fillText(digit, x + ((i % 9) + 0.5) * size, y + (Math.floor(i / 9) + 0.5) * size);
  });
  return new Promise(resolve => canvas.toBlob(resolve, format, 0.82));
}

async function exerciseImageImport() {
  await loadFrame();
  await openPuzzle(EMPTY_PUZZLE);
  click(cell(0));
  pressDigit(1);
  const previous = stepCount();
  const win = frame.contentWindow;
  let readClipboard;
  Object.defineProperty(win.navigator, "clipboard", { configurable: true, value: { read: () => readClipboard() } });
  const transfer = blob => {
    const data = new win.DataTransfer();
    data.items.add(new win.File([blob], "test-puzzle", { type: blob.type }));
    return data;
  };
  click(action("import"));
  const importButton = [...get("#dialog-body").querySelectorAll("button")].find(node => node.textContent === "從圖片匯入");
  importButton.click();
  const file = get('#dialog-body input[type="file"]');
  async function choose(blob) {
    file.files = transfer(blob).files;
    file.dispatchEvent(new win.Event("change", { bubbles: true }));
  }
  await choose(await puzzleImage(EXAMPLE, { grid: false }));
  await until(() => !get("#dialog-error").hidden, "缺少格線的圖片可重新選檔");
  assert(text("#dialog-error").includes("找不到完整"), "拒絕缺少格線的圖片");
  assert(get("#dialog-actions [type=submit]").disabled, "辨識失敗無法送出");
  eq(stepCount(), previous, "辨識失敗保留目前的解題進度");

  const wrong = "6" + EXAMPLE.slice(1);
  await choose(await puzzleImage(wrong, { format: "image/jpeg" }));
  const fields = () => [...doc().querySelectorAll(".image-import-grid input")];
  await until(() => fields().length === 81, "JPEG 棋盤轉成可編輯的 81 格");
  const digits = () => fields().map(input => input.value || "0").join("");
  eq(digits(), wrong, "辨識有頁邊、漸層背景及粗細格線的 JPEG");
  assert(get("#dialog").scrollWidth <= get("#dialog").clientWidth + 1, "390px 的圖片校對視窗不橫向捲動");
  assert(fields()[0].getAttribute("aria-invalid") === "true", "重複給定數字在校對時標記");
  assert(get(".image-import-review canvas").width >= 400, "同時顯示裁好的原圖");
  formSubmit();
  await until(() => !get("#dialog-error").hidden, "校對未修正的衝突不能開題");
  eq(stepCount(), previous, "校對時不改動舊盤面和歷史");
  fields()[0].value = "5";
  fields()[0].dispatchEvent(new win.Event("input", { bubbles: true }));
  assert(fields()[0].getAttribute("aria-invalid") === "false", "修正後更新衝突提示");
  formSubmit();
  await until(() => !get("#dialog").open, "確認校對後開啟新題");
  eq(stepCount(), "0 / 0 小步", "圖片匯入建立獨立的新題");
  const boardDigits = () => Array.from({ length: 81 }, (_, i) => get(`${cell(i)} .value`)?.textContent ?? "0").join("");
  eq(boardDigits(), EXAMPLE, "只匯入校對後的給定數字");

  click(action("import"));
  const textClipboard = new win.DataTransfer();
  textClipboard.setData("text/plain", EXAMPLE);
  const pasteText = () => new win.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: textClipboard });
  assert(get("#puzzle-input").dispatchEvent(pasteText()), "一般題目字串仍可用瀏覽器預設貼上");
  const dark = await puzzleImage(EXAMPLE, { dark: true });
  get("#puzzle-input").dispatchEvent(new win.ClipboardEvent("paste", {
    bubbles: true, cancelable: true, clipboardData: transfer(dark),
  }));
  await until(() => fields().length === 81, "直接貼上圖片進入校對");
  eq(digits(), EXAMPLE, "辨識深色 PNG 圖片");

  const empty = await puzzleImage(EMPTY_PUZZLE, { format: "image/webp" });
  const back = get("#dialog-actions button[type=button]");
  const pasteFromItems = new win.ClipboardEvent("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(pasteFromItems, "clipboardData", {
    value: { files: [], items: transfer(empty).items },
  });
  back.focus();
  assert(!back.dispatchEvent(pasteFromItems), "焦點在對話框按鈕時也接收僅有 items 的圖片");
  await until(() => fields().length === 81 && digits() === EMPTY_PUZZLE, "全空白圖片保留為 81 個空格");
  assert(fields()[0].dispatchEvent(pasteText()), "校對欄位仍可正常貼上文字");
  assert(!get("#puzzle-image-paste").dispatchEvent(pasteText()), "圖片貼上欄不會插入文字");
  assert(text("#dialog-error").includes("沒有可辨識的圖片"), "剪貼簿沒有圖片時提供提示");

  const pasteButton = [...get("#dialog-body").querySelectorAll("button")].find(node => node.textContent === "貼上剪貼簿圖片");
  readClipboard = async () => { throw new win.DOMException("clipboard denied", "NotAllowedError"); };
  pasteButton.click();
  await until(() => text("#dialog-error").includes("瀏覽器無法讀取"), "瀏覽器拒絕讀取時仍提示其他貼上方式");
  readClipboard = async () => [{ types: ["text/plain", "image/png"], getType: async type => {
    eq(type, "image/png", "只讀取剪貼簿的圖片格式");
    return dark;
  } }];
  pasteButton.click();
  await until(() => fields().length === 81 && digits() === EXAMPLE, "透過剪貼簿按鈕取得圖片並辨識");
  const pasteFromFiles = new win.ClipboardEvent("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(pasteFromFiles, "clipboardData", { value: { files: transfer(empty).files } });
  get("#puzzle-image-paste").dispatchEvent(pasteFromFiles);
  await until(() => fields().length === 81 && digits() === EMPTY_PUZZLE, "只有 files 的剪貼簿圖片也能匯入");
  click(`#dialog ${action("close-dialog")}`);
  eq(boardDigits(), EXAMPLE, "取消校對保留目前題目");
  await loadFrame();
  eq(boardDigits(), EXAMPLE, "重新整理可還原圖片匯入的題目");
}

async function exerciseClearHistory() {
  const stale = await openStorage(indexedDB, testDb);
  try {
    await importSession(serializeSession(completedFixture()), stale);
    const ongoing = await importSession(serializeSession(withBranches()), stale);
    await loadFrame();
    const list = () => doc().querySelectorAll(".library-item");
    const before = await stale.load();
    eq(before.activeId, ongoing.id, "測試使用有封存分支的目前題目");
    assert(before.sessions.some(item => item.completedAt), "測試涵蓋已完成紀錄");

    click(action("library"));
    eq(list().length, before.sessions.length, "題目歷史顯示所有紀錄");
    click(action("delete-all-records"));
    assert(text("#dialog-body").includes(`${before.sessions.length} 筆`), "提示將清除的紀錄數");
    assert(text("#dialog-body").includes("目前題目"), "提示目前題目也會刪除");
    eq(doc().activeElement.textContent, "取消", "確認視窗預設聚焦取消");
    click(`#dialog ${action("library")}`);
    eq(list().length, before.sessions.length, "取消後保留所有紀錄");
    click(action("delete-all-records"));
    formSubmit();
    await until(() => !get("#dialog").open && text("#heading") === "編輯題目", "確認後回到空白建題");
    eq(text("#draft-string"), EMPTY_PUZZLE, "空白建題沒有沿用剛刪除的 givens");
    const cleared = await stale.load();
    eq(cleared.sessions, [], "磁碟上已清空所有紀錄");
    eq(cleared.activeId, undefined, "目前題目的指標一併清除");
    assert(cleared.historyCleared, "留下空歷史狀態，避免重新載入時自動建立示範紀錄");

    let staleError;
    try { await stale.save(ongoing, true); } catch (error) { staleError = error; }
    assert(staleError?.message.includes("重新整理"), "其他分頁的自動儲存無法復活已刪除的題目");
    await loadFrame();
    eq(text("#heading"), "編輯題目", "重新整理後仍顯示空白建題");
    click(action("library"));
    eq(list().length, 0, "重新整理後題目歷史仍空白");
    assert(!get(action("delete-all-records")), "空資料庫沒有刪除全部按鈕");
    click(`#dialog ${action("close-dialog")}`);
    await openPuzzle(EXAMPLE);
    click(action("library"));
    eq(list().length, 1, "清空後可正常建立新的題目紀錄");
    click(`#dialog ${action("close-dialog")}`);
    const current = await openStorage(indexedDB, testDb);
    try {
      const saved = await current.load();
      assert(saved.sessions.length === 1 && saved.sessions[0].id === saved.activeId, "新題已寫入清空後的資料庫");
    } finally { current.close(); }
    await loadFrame();
    eq(text("#heading"), "解題盤面", "清空後的新紀錄仍可保存並載入");
  } finally { stale.close(); }
}

async function exerciseReviewEditing() {
  const storage = await openStorage(indexedDB, testDb);
  try {
    const ongoing = await importSession(serializeSession(withBranches()), storage);
    await loadFrame();
    click(`#history-panel ${action("review")}`);
    const win = frame.contentWindow;
    const path = get("#review-path");
    path.value = ongoing.paths[0].id;
    path.dispatchEvent(new win.Event("change", { bubbles: true }));
    const slider = get("#timeline");
    slider.value = 8;
    slider.dispatchEvent(new win.Event("input", { bubbles: true }));
    const labels = () => [...doc().querySelectorAll("#board [data-cell]")].map(node => node.getAttribute("aria-label"));
    const original = labels();
    const saved = async item => (await storage.load()).sessions.find(record => record.id === item.id);
    const before = await saved(ongoing);
    const elapsed = text("#elapsed");

    assert(hasLabel(1, "候選 4、7，角落 7"), "封存路徑在暫編前保留原候選");
    click(cell(0));
    pressDigit(7);
    eq(labels(), original, "普通覆盤中的數字還是只操作高亮");

    click("#review-edit");
    eq(text("#heading"), "覆盤暫編", "可從封存路徑開啟暫編");
    assert(get("#review-navigation").hidden && get("#history-panel").hidden && get("#export-action").hidden,
      "暫編不顯示原紀錄的導航、修改和匯出操作");
    pressDigit(7);
    assert(hasLabel(0, "填入 7") && hasLabel(1, "候選 4") && !hasLabel(1, "角落"), "暫編填數沿用同儕自動消去");
    click("#review-undo");
    eq(labels(), original, "復原暫編可還原整盤");
    key("z", "KeyZ", { metaKey: true, shiftKey: true });
    assert(hasLabel(0, "填入 7"), "鍵盤可重做暫編");

    key("ArrowRight", "ArrowRight");
    assert(pressed(cell(1)), "暫編的方向鍵移動選格");
    eq(text("#review-position"), "小步 8 / 10", "暫編保留起始的覆盤步驟");
    click('[data-display="grid"]');
    click(tool("color"));
    click('[data-color-target="candidate"]');
    get(`${cell(1)} [data-candidate="4"]`).click();
    pressDigit(7);
    assert(hasLabel(1, "候選 4 染色 粉紅"), "暫編可對個別候選染色");
    click("#review-undo");
    click(tool("center"));
    click(cell(1));
    pressDigit(3);
    assert(hasLabel(1, "候選 3、4") && get("#review-redo").disabled, "復原後的新暫編會取代暫編重做");
    eq(text("#elapsed"), elapsed, "暫編不增加有效時間");
    eq(await saved(ongoing), before, "暫編期間不改動儲存的歷史、分支、設定或計時");

    click("#review-edit");
    eq(labels(), original, "結束暫編還原完整覆盤盤面");
    eq(text("#review-position"), "小步 8 / 10", "結束暫編停在原步驟");
    eq(path.value, ongoing.paths[0].id, "結束暫編停在原分支");
    assert(pressed('[data-display="notes"]'), "暫編的顯示切換不影響原覆盤");
    click('[data-nav="next"]');
    eq(text("#review-position"), "小步 9 / 10", "可繼續覆盤導航");
    click(action("leave-review"));
    assert(!get("#redo").disabled, "暫編不影響原本的重做紀錄");

    const completed = await importSession(serializeSession(completedFixture()), storage);
    await loadFrame();
    click(`#completion ${action("review")}`);
    click("#review-edit");
    click(cell(1));
    key("Backspace", "Backspace");
    assert(hasLabel(1, "給定 3"), "已完成題目的給定數字維持鎖定");
    click(cell(0));
    key("Backspace", "Backspace");
    assert(!hasLabel(0, "填入 5"), "已完成題目可在暫編清除玩家填寫的大數字");
    click(action("leave-review"));
    eq(text("#board-status"), "已完成", "直接返回解題也捨棄暫編");
    assert(hasLabel(0, "填入 5"), "返回解題後還原完成盤面");
    eq(await saved(completed), completed, "暫編不改動已完成紀錄");
  } finally { storage.close(); }
}

async function exerciseCheckpointManagement() {
  const storage = await openStorage(indexedDB, testDb);
  try {
    const ongoing = await importSession(serializeSession(withBranches()), storage);
    await loadFrame();
    const previousSteps = stepCount();
    click(`#history-panel ${action("review")}`);
    const path = get("#review-path");
    path.value = ongoing.paths[0].id;
    const change = type => new frame.contentWindow.Event(type, { bubbles: true });
    path.dispatchEvent(change("change"));
    get("#timeline").value = 4;
    get("#timeline").dispatchEvent(change("input"));
    const elapsed = text("#elapsed");
    key("m", "KeyM");
    assert(text("#dialog-title").includes("第 4 步"), "M 在封存覆盤選中的步驟新增大步");
    await editCheckpoint("封存註記", "第一行\n第二行");
    eq(text("#review-checkpoint-label"), "編輯大步", "已有大步的覆盤步驟可再編輯");
    click("#review-edit");
    click("#review-checkpoint-action");
    assert(text("#dialog-body").includes("原覆盤盤面"), "暫編的大步附在原步驟");
    await editCheckpoint("更改標題", "兩行\n新內文");
    click("#review-edit");
    eq(text("#review-checkpoint"), "大步 4 · 更改標題", "結束暫編後仍看得到修改過的大步");

    get("#review-notes").open = true;
    click('#review-note-list [data-checkpoint-index="1"]');
    click('#dialog-actions [data-remove-checkpoint="1"]');
    eq(text("#review-position"), "小步 4 / 10", "刪除舊大步不用切換目前盤面");
    eq(text("#elapsed"), elapsed, "覆盤管理大步不增加計時");
    click(action("leave-review"));
    eq(stepCount(), previousSteps, "管理大步不新增盤面小步");
    assert(!get("#redo").disabled, "管理封存大步保留原解題重做");
    const restored = (await storage.load()).sessions.find(item => item.id === ongoing.id);
    assert(restored.paths[1].checkpoints.some(point => point.historyIndex === 1), "刪除封存大步不會刪掉另一分支的標記");
    const changed = restored.paths[0].checkpoints.find(point => point.historyIndex === 4);
    eq(changed.description, "兩行\n新內文", "更新後的大步內文已保存");
    eq(changed.boardElapsedMs, restored.paths[0].steps[3].elapsedMs, "大步保留原盤面時間");

    const completed = await importSession(serializeSession(completedFixture()), storage);
    await loadFrame();
    click(`#completion ${action("review")}`);
    click("#review-checkpoint-action");
    await editCheckpoint("完成後補記", "最後一步");
    const final = (await storage.load()).sessions.find(item => item.id === completed.id);
    assert(activePath(final).checkpoints.some(point => point.title === "完成後補記"), "完成後也能新增並保存大步");
    eq(final.completedElapsedMs, completed.completedElapsedMs, "補記不影響完成時間");
  } finally { storage.close(); }
}

async function exercisePuzzleNaming() {
  await loadFrame();
  await openPuzzle(EXAMPLE, "  十二月題目 🧩  ");
  eq(text("#puzzle-name"), "十二月題目 🧩", "匯入新題時設定整題名稱");
  click("#rename-puzzle");
  get("#puzzle-name-input").value = "本週第一題";
  formSubmit();
  await until(() => !get("#dialog").open, "透過盤面更名");
  eq(text("#puzzle-name"), "本週第一題", "新版名稱顯示在盤面");
  eq(stepCount(), "0 / 0 小步", "題目名稱不算小步");

  const storage = await openStorage(indexedDB, testDb);
  try {
    const original = (await storage.load()).sessions.find(item => item.name === "本週第一題");
    await openPuzzle(EMPTY_PUZZLE, "第二題");
    const row = `[data-session-id="${original.id}"]`;
    click(action("library"));
    click(`${row}[data-library="rename"]`);
    get("#puzzle-name-input").value = "題庫 A {第 1 題}";
    formSubmit();
    await until(() => text("#dialog-title") === "題目歷史", "更名後回到題目歷史");
    eq(text("#puzzle-name"), "第二題", "可以更名別筆紀錄而不切換目前題目");
    click(`${row}[data-library="solve"]`);
    eq(text("#puzzle-name"), "題庫 A {第 1 題}", "開啟題目保留在歷史中設定的名稱");
    await storage.load();
    await loadFrame();
    eq(text("#puzzle-name"), "題庫 A {第 1 題}", "重新整理保留題目名稱");
    click("#rename-puzzle");
    get("#puzzle-name-input").value = "";
    formSubmit();
    await until(() => !get("#dialog").open, "可以清空名稱");
    eq(text("#puzzle-name"), "未命名題目", "清空後以未命名顯示");
  } finally { storage.close(); }
}

async function exerciseSolutionCheck() {
  await loadFrame();
  const win = frame.contentWindow;
  const Worker = win.Worker;
  let workerStarted = false;
  let workerError = false;
  win.Worker = class extends Worker {
    constructor(url, options) {
      super(url, options);
      workerStarted = true;
      this.addEventListener("error", () => { workerError = true; });
    }
  };
  const result = () => text("#solution-result");
  const start = () => click(action("check-solutions"));
  const check = async label => { start(); await until(() => result() === label, `檢查結果顯示${label}`); };
  await openPuzzle(EMPTY_PUZZLE);
  await check("多解");
  assert(workerStarted && !workerError, "瀏覽器透過背景執行緒檢查");
  eq(stepCount(), "0 / 0 小步", "空白盤面的檢查不新增歷史");

  await openPuzzle(EXAMPLE);
  eq(result(), "", "換題時清除上一個結果");
  await check("唯一解");
  click(cell(2));
  click(tool("center"));
  pressDigit(7);
  click(tool("corner"));
  pressDigit(8);
  click(tool("color"));
  pressDigit(7);
  eq(result(), "唯一解", "候選、角落及染色不使檢查結果失效");
  const markedSteps = stepCount();
  await check("唯一解");
  eq(stepCount(), markedSteps, "檢查不新增盤面歷史");

  start();
  click(tool("normal"));
  pressDigit(2);
  eq(result(), "", "大數字改變時取消正在進行的舊檢查");
  assert(!text("#board-status").includes("衝突"), "錯誤大數字未造成直接重複");
  await check("無解");
  click(`#history-panel ${action("review")}`);
  click('[data-nav="first"]');
  eq(result(), "", "覆盤換步不沿用另一盤面的結果");
  await check("唯一解");
  click("#review-edit");
  click(cell(2));
  pressDigit(2);
  await check("無解");
  click("#review-edit");
  await check("唯一解");
  click(action("leave-review"));
  await check("無解");
}

async function exerciseCompletionConfetti() {
  await loadFrame();
  const win = frame.contentWindow;
  const layer = () => get("#completion-confetti");
  const fixture = completedFixture();
  const reducedMotion = win.matchMedia("(prefers-reduced-motion: reduce)").matches;
  await openPuzzle(fixture.puzzle);
  click(cell(0));
  pressDigit(2);
  assert(text("#board-status").includes("衝突") && !layer().childElementCount, "填滿但有衝突時不播放彩紙");
  pressDigit(5);
  eq(text("#board-status"), "已完成", "正確完成題目");
  if (!reducedMotion) {
    const piece = layer().firstElementChild;
    assert(piece && layer().clientWidth > 0, "完成時在棋盤內生成彩紙");
    eq(win.getComputedStyle(piece).animationName, "completion-confetti", "彩紙有動畫");
    eq(win.getComputedStyle(layer()).pointerEvents, "none", "彩紙不攔截棋盤操作");
    click(cell(0));
    assert(layer().firstElementChild === piece, "再次渲染不重播當次彩紙");
    await until(() => !layer().childElementCount, "動畫播完後清除彩紙", 2400);
  } else assert(!layer().childElementCount, "系統已啟用減少動態效果，直接顯示完成狀態");
  click(`#completion ${action("review")}`);
  click(action("leave-review"));
  assert(!layer().childElementCount, "返回已完成盤面不重播");

  const matchMedia = win.matchMedia.bind(win);
  try {
    win.matchMedia = query => query === "(prefers-reduced-motion: reduce)" ? { matches: true } : matchMedia(query);
    await openPuzzle(fixture.puzzle);
    click(cell(0));
    pressDigit(5);
    eq(text("#board-status"), "已完成", "減少動態效果仍正常顯示完成");
    assert(!layer().childElementCount, "減少動態效果時不新增彩紙");
  } finally { win.matchMedia = matchMedia; }

  const storage = await openStorage(indexedDB, testDb);
  try { await importSession(serializeSession(fixture), storage); }
  finally { storage.close(); }
  await loadFrame();
  eq(text("#board-status"), "已完成", "重新開啟已完成紀錄");
  assert(!layer().childElementCount, "載入已完成紀錄時不重播彩紙");
}

async function exerciseActivePathExport() {
  const originalStorage = await openStorage(indexedDB, testDb);
  const name = `sudoku-main-only-${crypto.randomUUID()}`;
  const newStorage = await openStorage(indexedDB, name);
  try {
    const fixture = withBranches();
    fixture.name = "主幹分享測試";
    const source = await importSession(serializeSession(fixture), originalStorage);
    const main = activePath(source);
    await loadFrame();
    click(`#history-panel ${action("review")}`);
    const win = frame.contentWindow;
    const select = get("#review-path");
    select.value = source.paths[0].id;
    select.dispatchEvent(new win.Event("change", { bubbles: true }));
    assert(select.value !== main.id, "在封存路徑覆盤時測試匯出");

    let textCopy;
    let file;
    Object.defineProperty(win.navigator, "clipboard", { configurable: true, value: { writeText: async value => { textCopy = value; } } });
    const createURL = win.URL.createObjectURL;
    win.URL.createObjectURL = blob => { file = blob; return createURL.call(win.URL, blob); };
    doc().addEventListener("click", event => {
      if (event.target.matches("a[download]")) event.preventDefault();
    });
    for (const [id, format] of [
      ["copy-sdn", "sdn-packed"], ["copy-sdn-text", "sdn"], ["download-sdn", "sdn-packed"],
      ["copy-session-json", "json"], ["download-session-json", "json"],
    ]) {
      textCopy = undefined;
      file = undefined;
      click(action("exports"));
      const option = get("#export-active-path-only");
      assert(!option.checked, "預設保留所有分支");
      click("#export-active-path-only");
      click(action(id));
      await until(() => (textCopy || file) && !get("#dialog").open, `完成主幹匯出 ${id}`);
      const record = await importRecord(textCopy ?? await file.text(), newStorage);
      eq(record.format, format, `保留匯出格式 ${id}`);
      const restored = record.session;
      eq(restored.paths.length, 1, `回匯只有一條路徑 ${id}`);
      eq(restored.name, source.name, "匯入保留題名");
      const path = activePath(restored);
      eq(path.cursor, main.cursor, "保留目前解題進度");
      eq(path.steps.length, main.steps.length, "保留同一路徑的重做步驟");
      eq(path.checkpoints.map(point => point.title), main.checkpoints.map(point => point.title), "匯入保留主幹大步");
      for (let index = 0; index <= main.steps.length; index++) {
        eq(boardAt(restored, path, index), boardAt(source, main, index), `比對主幹第 ${index} 步`);
      }
    }

    textCopy = undefined;
    click(action("exports"));
    click(action("copy-session-json"));
    await until(() => textCopy && !get("#dialog").open, "預設仍可匯出完整紀錄");
    eq(deserializeSession(textCopy), source, "完整匯出仍保有封存路徑與原始歷史");
    const saved = await originalStorage.load();
    eq(saved.sessions.find(item => item.id === source.id), source, "兩種匯出範圍都不會改動本機紀錄");
  } finally {
    originalStorage.close();
    newStorage.close();
    indexedDB.deleteDatabase(name);
  }
}

async function exerciseInterface() {
  await loadFrame();
  click(action("import"));
  get("#puzzle-input").value = EXAMPLE.slice(1);
  key("a", "KeyA", { ctrlKey: true });
  assert(!pressed("#select-all"), "題目輸入框不觸發棋盤全選");
  formSubmit();
  assert(!get("#dialog-error").hidden, "錯誤題目有提示");
  click(`#dialog ${action("close-dialog")}`);
  await openPuzzle(EMPTY_PUZZLE);
  click('[data-display="notes"]');

  try {
    for (const [width, height] of [[320, 568], [390, 667]]) {
      frame.style.width = `${width}px`;
      frame.style.height = `${height}px`;
      assert(doc().documentElement.scrollWidth <= frame.clientWidth + 1, `${width}px 不出現橫向捲動`);
      const keys = [...doc().querySelectorAll("#digits button")].map(node => node.getBoundingClientRect());
      const first = keys[0];
      const board = get("#board").getBoundingClientRect();
      const display = get("#display-panel").getBoundingClientRect();
      assert(keys.length === 9 && keys.every(key => key.top === first.top && key.height >= 44), `${width}px 數字鍵排成一列且方便觸控`);
      assert(board.bottom < first.top && first.bottom <= height, `${width}px 棋盤和數字鍵同時出現在首屏`);
      assert(first.bottom < display.top, `${width}px 數字鍵在候選顯示設定之前`);
    }
  } finally {
    frame.style.removeProperty("width");
    frame.style.removeProperty("height");
  }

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
  click("#review-edit");
  click(cell(2));
  pressDigit(5);
  assert(hasLabel(2, "填入 5") && text("#elapsed") === paused, "解題中的歷史預覽也能暫編而且繼續暫停計時");
  click("#review-edit");
  assert(hasLabel(2, "候選 5 染色 綠"), "結束暫編還原歷史預覽");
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
  if (testDb) indexedDB.deleteDatabase(testDb);
  testDb = `sudoku-browser-${crypto.randomUUID()}`;
  const lines = [];
  for (const [name, test] of [
    ["空白 IndexedDB 完整往返｜逐路徑、逐盤面與逐步比較", exerciseEmptyDatabase],
    ["IndexedDB 升級｜關閉舊版連線並保留歷史", exerciseLegacyStorageUpgrade],
    ["滑鼠與觸控｜沿路徑選取、Shift 加選與點空白清除高亮", exerciseSelection],
    ["補齊未填候選｜中央空白、角落筆記、復原與快捷鍵", exerciseCandidateFill],
    ["刪除不合法候選｜全盤一小步、復原重做與保存", exerciseCandidatePruning],
    ["九色色票｜數字鍵、整格與個別候選染色", exerciseColorShortcuts],
    ["圖片匯入｜JPEG、深色 PNG、空白格、貼上、校對、拒絕錯誤與保存", exerciseImageImport],
    ["覆盤暫編｜封存分支、復原重做、計時與已完成紀錄", exerciseReviewEditing],
    ["大步管理｜覆盤新增、在暫編更改、刪除與保存", exerciseCheckpointManagement],
    ["題目名稱｜匯入新題、盤面更名、題目歷史與重新載入", exercisePuzzleNaming],
    ["解數檢查｜無解、唯一解、多解與覆盤", exerciseSolutionCheck],
    ["解題完成彩紙｜無衝突才播放、減少動態效果與清理", exerciseCompletionConfetti],
    ["只匯出主幹｜五種匯出方式、回匯與原始分支保留", exerciseActivePathExport],
    ["手機寬度互動｜輸入、染色、高亮、方向鍵、大步、預覽與 SDN 匯入匯出", exerciseInterface],
    ["刪除全部解題紀錄｜取消、清空、阻擋舊分頁與重新開題", exerciseClearHistory],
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
