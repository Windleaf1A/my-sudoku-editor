// SDN (Sudoku Delta Notation): a compact text record of a whole solve session.
//
// A record stores the givens and the stream of user actions in the order they
// happened, including undo and redo. Automatic effects (peer elimination,
// auto-filled candidates, colors dropped with removed candidates) and branches
// are recomputed by replaying the actions through the same reducer.
// See docs/sdn.md for the grammar.
import { COLORS, DIGITS, fieldEqual, transact } from "./board.js";
import { activePath, audit, boardAt, changeCheckpoint, commit, createSession, moveCursor, parsePuzzleName } from "./history.js";
import { TOOLS } from "./view.js";

export const SDN_VERSION = 1;
export const RULES_VERSION = 4;
export const SDN_LIMITS = { bodyChars: 2_000_000, tokens: 200_000, textChars: 10_000 };
const BEGIN = "@SDN1";
const BEGIN_PACKED = "@SDN1Z";
const END = "@END";
const UNIT = 100; // time tokens count tenths of a second

const LETTER = Object.fromEntries(Object.entries(COLORS).map(([id, { code }]) => [id, code]));
const COLOR_OF = Object.fromEntries(Object.entries(LETTER).map(([id, letter]) => [letter, id]));
const REASON = { manual: "m", review: "r", background: "b", editor: "e", "switch-session": "s", return: "t" };
const REASON_OF = Object.fromEntries(Object.entries(REASON).map(([reason, letter]) => [letter, reason]));
const DISPLAY = { notes: "n", grid: "g" };
const DISPLAY_OF = { n: "notes", g: "grid" };
const FILL_ACTIONS = {
  F: { kind: "auto-fill", uninitializedOnly: true },
  FA: { kind: "auto-fill", all: true },
  FB: { kind: "auto-fill" },
};
function operationVersion(op, color) {
  if (op === "FP") return 4;
  if (op === "FB") return 2;
  return COLORS[color]?.sdnVersion ?? 1;
}

const fail = message => { throw new Error(`SDN 格式錯誤：${message}。`); };
const rc = i => `${Math.floor(i / 9) + 1}${i % 9 + 1}`;
const cellOf = text => (Number(text[0]) - 1) * 9 + Number(text[1]) - 1;

// ---------------------------------------------------------------------------
// Checksums

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(text) {
  let crc = 0xffffffff;
  for (const byte of new TextEncoder().encode(text)) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

export function boardHash(board) {
  return crc32(board.map(cell => [
    `${cell.value ?? 0}${cell.candidatesInitialized ? 1 : 0}`,
    cell.candidates.join(""),
    cell.cornerMarks.join(""),
    cell.cellColors.map(color => LETTER[color]).join(""),
    Object.keys(cell.candidateColors).sort().map(digit => digit + cell.candidateColors[digit].map(color => LETTER[color]).join("")).join(","),
  ].join(".")).join("/"));
}

// ---------------------------------------------------------------------------
// Text helpers

const escapeText = text => text.replace(/[\\{}|]/g, match => "\\" + match).replace(/\n/g, "\\n");

function compactTime(iso) {
  const time = new Date(iso).toISOString();
  return time.replace(/[-:]/g, "").replace(".000Z", "Z");
}

function parseCompactTime(text) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\.\d{3})?Z$/.exec(text);
  if (!match) fail(`時間 ${text} 無效`);
  const [, y, mo, d, h, mi, s, ms = ".000"] = match;
  const iso = `${y}-${mo}-${d}T${h}:${mi}:${s}${ms}Z`;
  if (!Number.isFinite(Date.parse(iso))) fail(`時間 ${text} 無效`);
  return new Date(iso).toISOString();
}

// Removes whitespace outside braces so that wrapped or indented text decodes.
export function canonicalize(text) {
  let out = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (depth && ch === "\\") { out += ch + (text[i + 1] ?? ""); i++; continue; }
    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    if (!depth && ch !== "}" && /\s/.test(ch)) continue;
    out += ch;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Encoding

function diffDigit(before, after) {
  const added = after.filter(d => !before.includes(d));
  const removed = before.filter(d => !after.includes(d));
  if (added.length + removed.length !== 1) return null;
  return added.length ? { digit: added[0], add: true } : { digit: removed[0], add: false };
}

// Derives the SDN operation and the reducer action that reproduce a recorded step.
export function operationFor(before, step) {
  const manual = step.changes.filter(change => change.source === "manual");
  // Targets keep the order of the original action so replay reproduces the change list exactly.
  const cells = field => [...new Set(manual.filter(change => change.field === field).map(change => change.cellIndex))];
  const sole = (items, message) => { if (items.length !== 1) throw new Error(message); return items[0]; };
  switch (step.action) {
    case "place":
    case "clear-value": {
      const i = sole(cells("value"), "填數步驟應只改變一格");
      const digit = step.action === "place" ? manual.find(change => change.cellIndex === i && change.field === "value").after : 0;
      return { op: `V${rc(i)}${digit}`, action: digit ? { kind: "place", cells: [i], digit } : { kind: "clear-value", cells: [i] } };
    }
    case "candidate":
    case "corner": {
      const field = step.action === "corner" ? "cornerMarks" : "candidates";
      const list = cells(field);
      const change = manual.find(item => item.field === field);
      const delta = change && diffDigit(change.before, change.after);
      if (!delta) throw new Error("標記步驟應只改變一個數字");
      const code = step.action === "corner" ? "K" : "C";
      return {
        op: `${code}${delta.add ? "+" : "-"}${delta.digit}${list.map(rc).join("")}`,
        action: { kind: step.action, cells: list, digit: delta.digit },
      };
    }
    case "clear-candidate":
    case "clear-corner": {
      const field = step.action === "clear-corner" ? "cornerMarks" : "candidates";
      const list = cells(field);
      return { op: `${field === "cornerMarks" ? "K" : "C"}0${list.map(rc).join("")}`, action: { kind: step.action, cells: list } };
    }
    case "auto-fill": {
      // Legacy and current steps can coexist after an older solve is reopened.
      for (const [op, action] of Object.entries(FILL_ACTIONS)) {
        if (fieldEqual(transact(before, action).changes, step.changes)) return { op, action };
      }
      throw new Error("填候選步驟無法重現");
    }
    case "prune-candidates":
      return { op: "FP", action: { kind: "prune-candidates" } };
    case "clear-all-colors":
      return { op: "QX", action: { kind: "clear-all-colors" } };
    case "color":
    case "clear-color": {
      const clear = step.action === "clear-color";
      const cellChanges = manual.filter(change => change.field === "cellColors");
      if (cellChanges.length) {
        const list = cellChanges.map(change => change.cellIndex);
        if (clear) return { op: `Q0${list.map(rc).join("")}`, action: { kind: "clear-color", target: "cell", cells: list } };
        const delta = diffDigit(cellChanges[0].before, cellChanges[0].after);
        return {
          op: `Q${delta.add ? "+" : "-"}${LETTER[delta.digit]}${list.map(rc).join("")}`,
          action: { kind: "color", target: "cell", cells: list, color: delta.digit },
        };
      }
      const targets = [];
      let delta;
      for (const change of manual.filter(item => item.field === "candidateColors")) {
        for (const digit of DIGITS) {
          const was = change.before[digit] ?? [];
          const now = change.after[digit] ?? [];
          if (fieldEqual(was, now)) continue;
          targets.push({ i: change.cellIndex, digit });
          delta ??= diffDigit(was, now);
        }
      }
      const list = targets.map(({ i, digit }) => rc(i) + digit).join("");
      if (clear) return { op: `W0${list}`, action: { kind: "clear-color", target: "candidate", candidates: targets, cells: [] } };
      return {
        op: `W${delta.add ? "+" : "-"}${LETTER[delta.digit]}${list}`,
        action: { kind: "color", target: "candidate", candidates: targets, cells: [], color: delta.digit },
      };
    }
    default:
      throw new Error(`不支援的步驟種類 ${step.action}`);
  }
}

/**
 * Encodes a session as SDN lines (readable form without the begin/end markers).
 * Returns the lines and the canonical body including the trailing checksum.
 */
export function encodeSdnLines(session, { exportedAt = new Date().toISOString(), elapsedMs = session.elapsedMs } = {}) {
  const start = Date.parse(session.startedAt);
  const lines = [];
  let line = [];
  const flush = () => { if (line.length) lines.push(line.join(" ")); line = []; };
  let e = 0;
  let w = 0;
  const timeTo = (elapsed, timestamp) => {
    const targetE = Math.max(e, Math.round(elapsed / UNIT));
    const targetW = Math.round((Date.parse(timestamp) - start) / UNIT);
    const dE = targetE - e;
    if (dE) line.push(`_${dE}`);
    e = targetE;
    w += dE;
    if (targetW !== w) line.push(`~${targetW - w}`);
    w = targetW;
  };
  const pathIndex = new Map(session.paths.map((path, i) => [path.id, i]));
  const cursors = session.paths.map(() => 0);
  let active = 0;
  let ae;
  let initialAe;
  let rulesVersion = 1;
  const body = [];
  const opFor = (path, index) => {
    const before = boardAt(session, path, index - 1);
    const step = path.steps[index - 1];
    const { op, action } = operationFor(before, step);
    const expected = boardAt(session, path, index);
    const matches = flag => fieldEqual(transact(before, action, flag).board, expected);
    let flip = false;
    if (action.kind === "place") {
      const on = matches(true);
      const off = matches(false);
      if (!on && !off) throw new Error(`第 ${index} 步無法由操作重現`);
      if (ae === undefined) ae = initialAe = on && off ? undefined : on;
      else if (!(ae ? on : off)) flip = true;
    } else if (!matches(true)) throw new Error(`第 ${index} 步無法由操作重現`);
    return { op, flip, version: operationVersion(op, action.color) };
  };

  for (const event of session.auditLog) {
    const p = pathIndex.get(event.pathId);
    switch (event.type) {
      case "fork": {
        active = pathIndex.get(event.to);
        cursors[active] = event.historyIndex;
        continue;
      }
      case "complete":
        continue;
      case "transaction": {
        if (p !== active || event.historyIndex !== cursors[p] + 1) throw new Error("操作日誌與目前路徑不一致，無法編碼");
        const { op, flip, version } = opFor(session.paths[p], event.historyIndex);
        timeTo(event.elapsedMs, event.timestamp);
        if (flip) { ae = !ae; line.push(`S{ae=${ae ? 1 : 0}}`); }
        rulesVersion = Math.max(rulesVersion, version);
        line.push(op);
        cursors[p] = event.historyIndex;
        break;
      }
      case "undo":
      case "redo": {
        if (p !== active) throw new Error("復原／重做不在目前路徑，無法編碼");
        timeTo(event.elapsedMs, event.timestamp);
        line.push(event.type === "undo" ? "U" : "R");
        cursors[p] = event.historyIndex;
        break;
      }
      case "checkpoint-create":
      case "checkpoint-edit":
      case "checkpoint-remove": {
        if (lines.length) lines.push("");
        timeTo(event.elapsedMs, event.timestamp);
        const here = p === active && event.historyIndex === cursors[p];
        const where = here ? "" : `@${p}.${event.historyIndex}`;
        line.push(event.type === "checkpoint-remove" ? `N${where}`
          : `M${where}{${escapeText(event.title)}|${escapeText(event.description)}}`);
        const path = session.paths[active];
        line.push(`=${boardHash(boardAt(session, path, cursors[active]))}`);
        break;
      }
      case "timer-pause":
      case "timer-resume": {
        timeTo(event.elapsedMs, event.timestamp);
        const code = REASON[event.reason] ?? `{${escapeText(String(event.reason ?? ""))}}`;
        line.push((event.type === "timer-pause" ? "Z" : "Y") + code);
        break;
      }
      default:
        throw new Error(`不支援的日誌事件 ${event.type}`);
    }
    flush();
  }
  const finalE = Math.round(elapsedMs / UNIT);
  if (finalE > e) { line.push(`_${finalE - e}`); w += finalE - e; e = finalE; }
  if (ae !== undefined && ae !== session.settings.autoEliminate) line.push(`S{ae=${session.settings.autoEliminate ? 1 : 0}}`);
  if (session.activePathId !== session.paths[active].id) throw new Error("目前路徑與操作日誌不一致，無法編碼");
  const finalHash = `=${boardHash(boardAt(session))}`;
  if (line.length || !lines.at(-1)?.endsWith(finalHash)) line.push(finalHash);
  flush();

  const header = [
    `t=${compactTime(session.startedAt)}`,
    `ae=${(initialAe ?? session.settings.autoEliminate) ? 1 : 0}`,
    `rv=${rulesVersion}`,
    `dm=${DISPLAY[session.settings.display] ?? "n"}`,
    `tl=${session.settings.tool}`,
    `x=${compactTime(exportedAt)}`,
  ];
  const name = parsePuzzleName(session.name ?? "");
  if (name) header.push(`name=${encodeURIComponent(name)}`);
  body.push(`H{${header.join(";")}}`, `P${session.puzzle}`, ...lines);
  const canonical = canonicalize(body.join("\n"));
  const checksum = `#${crc32(canonical)}`;
  const payload = canonical + checksum;
  if (payload.length > SDN_LIMITS.bodyChars) fail(`超過 ${SDN_LIMITS.bodyChars} 字元上限`);
  // Check the same token and note limits that will apply when importing this file.
  tokenize(payload);
  return { lines: [...body, checksum], canonical: payload };
}

export function encodeSdnText(session, options) {
  const { lines } = encodeSdnLines(session, options);
  return [BEGIN, ...lines, END].join("\n");
}

export async function encodeSdn(session, options = {}) {
  if (!options.packed) return encodeSdnText(session, options);
  const { lines, canonical } = encodeSdnLines(session, options);
  const bytes = new TextEncoder().encode(canonical);
  const compressor = rawCompression(globalThis.CompressionStream);
  if (!compressor || bytes.length > SDN_LIMITS.bodyChars) return [BEGIN, ...lines, END].join("\n");
  const stream = new Blob([bytes]).stream().pipeThrough(compressor);
  const packed = new Uint8Array(await new Response(stream).arrayBuffer());
  return `${BEGIN_PACKED}${toBase64Url(packed)}${END}`;
}

// ---------------------------------------------------------------------------
// Compression (native CompressionStream, no dependencies)

function rawCompression(Stream) {
  if (typeof Stream !== "function") return null;
  try { return new Stream("deflate-raw"); } catch { return null; }
}

async function inflate(bytes, limit) {
  const decompressor = rawCompression(globalThis.DecompressionStream);
  if (!decompressor) fail("瀏覽器無法解壓縮這份紀錄，請使用可讀版 SDN 或 Session JSON");
  const reader = new Blob([bytes]).stream().pipeThrough(decompressor).getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) {
        await reader.cancel();
        fail(`解壓後超過 ${limit} 位元組上限`);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error.message.startsWith("SDN")) throw error;
    fail("壓縮資料損壞");
  }
  const out = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
  return out;
}

function toBase64Url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) fail("壓縮內容含有無效字元");
  const padded = text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4);
  let binary;
  try { binary = atob(padded); } catch { fail("壓縮內容無法解碼"); }
  return Uint8Array.from(binary, ch => ch.charCodeAt(0));
}

// ---------------------------------------------------------------------------
// Decoding

export function detectFormat(text) {
  const trimmed = text.trim();
  const head = trimmed.slice(0, 32).replace(/\s+/g, "");
  if (head.startsWith(BEGIN_PACKED)) return "sdn-packed";
  if (head.startsWith(BEGIN)) return "sdn";
  if (trimmed.startsWith("{")) return "json";
  if (/^[0-9.\s]+$/.test(trimmed)) return "puzzle";
  return "unknown";
}

function tokenize(body) {
  const tokens = [];
  let pos = 0;
  const peek = () => body[pos];
  const digits = () => {
    const begin = pos;
    while (pos < body.length && body[pos] >= "0" && body[pos] <= "9") pos++;
    return body.slice(begin, pos);
  };
  const braced = () => {
    if (body[pos] !== "{") fail(`位置 ${pos} 需要 {`);
    pos++;
    const parts = [""];
    for (;;) {
      if (pos >= body.length) fail("大括號未關閉");
      const ch = body[pos++];
      if (ch === "}") break;
      if (ch === "|") { parts.push(""); continue; }
      if (ch === "\\") {
        const next = body[pos++];
        if (next === undefined) fail("跳脫字元不完整");
        parts[parts.length - 1] += next === "n" ? "\n" : next;
        continue;
      }
      parts[parts.length - 1] += ch;
    }
    for (const part of parts) if (part.length > SDN_LIMITS.textChars) fail(`文字超過 ${SDN_LIMITS.textChars} 字元上限`);
    return parts;
  };
  const target = () => {
    if (body[pos] !== "@") return null;
    pos++;
    const p = digits();
    if (!p || body[pos] !== ".") fail(`位置 ${pos} 的大步位置無效`);
    pos++;
    const i = digits();
    if (!i) fail(`位置 ${pos} 的大步位置無效`);
    return { path: Number(p), index: Number(i) };
  };
  const cellsOf = (run, width) => {
    if (!run || run.length % width) fail(`位置 ${pos} 的格子清單無效`);
    const list = [];
    for (let k = 0; k < run.length; k += width) {
      const part = run.slice(k, k + width);
      if (/0/.test(part)) fail(`位置 ${pos} 的格子 ${part} 無效`);
      list.push(width === 2 ? cellOf(part) : { i: cellOf(part), digit: Number(part[2]) });
    }
    return list;
  };
  const color = () => {
    const letter = body[pos++];
    if (!COLOR_OF[letter]) fail(`未知的色票代碼 ${letter}`);
    return COLOR_OF[letter];
  };
  const keyValues = () => Object.fromEntries(braced()[0].split(";").filter(Boolean).map(pair => {
    const at = pair.indexOf("=");
    if (at < 1) fail(`設定 ${pair} 無效`);
    return [pair.slice(0, at), pair.slice(at + 1)];
  }));

  while (pos < body.length) {
    if (tokens.length >= SDN_LIMITS.tokens) fail(`超過 ${SDN_LIMITS.tokens} 個操作上限`);
    const begin = pos;
    const code = body[pos++];
    let token;
    switch (code) {
      case "H": token = { type: "header", values: keyValues() }; break;
      case "P": {
        const puzzle = body.slice(pos, pos + 81);
        if (!/^[0-9]{81}$/.test(puzzle)) fail("題目必須是 81 個數字");
        pos += 81;
        token = { type: "puzzle", puzzle };
        break;
      }
      case "_": {
        const n = digits();
        if (!n) fail(`位置 ${begin} 的時間無效`);
        token = { type: "time", elapsed: Number(n) };
        break;
      }
      case "~": {
        const negative = peek() === "-";
        if (negative) pos++;
        const n = digits();
        if (!n) fail(`位置 ${begin} 的時間無效`);
        token = { type: "wall", amount: (negative ? -1 : 1) * Number(n) };
        break;
      }
      case "V": {
        const run = body.slice(pos, pos + 3);
        if (!/^[1-9]{2}[0-9]$/.test(run)) fail(`位置 ${begin} 的填數無效`);
        pos += 3;
        token = { type: "op", op: "V", i: cellOf(run), digit: Number(run[2]) };
        break;
      }
      case "C":
      case "K": {
        const mode = body[pos++];
        if (mode === "0") token = { type: "op", op: code, mode, cells: cellsOf(digits(), 2) };
        else if (mode === "+" || mode === "-") {
          const digit = Number(body[pos++]);
          if (!(digit >= 1 && digit <= 9)) fail(`位置 ${begin} 的數字無效`);
          token = { type: "op", op: code, mode, digit, cells: cellsOf(digits(), 2) };
        } else fail(`位置 ${begin} 的標記操作無效`);
        break;
      }
      case "F": {
        const suffix = ["A", "B", "P"].includes(peek()) ? body[pos++] : "";
        token = { type: "op", op: "F" + suffix };
        break;
      }
      case "Q":
      case "W": {
        const mode = body[pos++];
        const width = code === "Q" ? 2 : 3;
        if (code === "Q" && mode === "X") token = { type: "op", op: "QX" };
        else if (mode === "0") token = { type: "op", op: code, mode, targets: cellsOf(digits(), width) };
        else if (mode === "+" || mode === "-") token = { type: "op", op: code, mode, color: color(), targets: cellsOf(digits(), width) };
        else fail(`位置 ${begin} 的染色操作無效`);
        break;
      }
      case "U":
      case "R": {
        const n = digits();
        token = { type: code === "U" ? "undo" : "redo", count: n ? Number(n) : 1 };
        if (token.count < 1) fail(`位置 ${begin} 的次數無效`);
        break;
      }
      case "M": {
        const where = target();
        const [title = "", description = "", ...rest] = braced();
        if (rest.length) fail(`位置 ${begin} 的大步文字有多餘的 |`);
        token = { type: "checkpoint", where, title, description };
        break;
      }
      case "N": token = { type: "checkpoint-remove", where: target() }; break;
      case "Z":
      case "Y": {
        const reason = peek() === "{" ? braced().join("|") : REASON_OF[body[pos++]];
        if (reason === undefined) fail(`位置 ${begin} 的計時原因無效`);
        token = { type: code === "Z" ? "pause" : "resume", reason };
        break;
      }
      case "S": token = { type: "settings", values: keyValues() }; break;
      case "=":
      case "#": {
        const hex = body.slice(pos, pos + 8);
        if (!/^[0-9a-f]{8}$/.test(hex)) fail(`位置 ${begin} 的校驗碼無效`);
        pos += 8;
        token = { type: code === "=" ? "hash" : "checksum", hex };
        break;
      }
      case "(":
        fail("此版本不支援合併操作 ( … )");
        break;
      default:
        fail(`位置 ${begin} 出現未知的操作代碼 ${code}`);
    }
    token.at = begin;
    token.text = body.slice(begin, pos);
    tokens.push(token);
  }
  return tokens;
}

function actionFor(token) {
  switch (token.op) {
    case "V": return token.digit ? { kind: "place", cells: [token.i], digit: token.digit } : { kind: "clear-value", cells: [token.i] };
    case "C":
    case "K": {
      const kind = token.op === "K" ? "corner" : "candidate";
      return token.mode === "0" ? { kind: `clear-${kind}`, cells: token.cells } : { kind, cells: token.cells, digit: token.digit };
    }
    case "F":
    case "FB":
    case "FA": return FILL_ACTIONS[token.op];
    case "FP": return { kind: "prune-candidates" };
    case "QX": return { kind: "clear-all-colors" };
    case "Q": return token.mode === "0" ? { kind: "clear-color", target: "cell", cells: token.targets }
      : { kind: "color", target: "cell", cells: token.targets, color: token.color };
    case "W": return token.mode === "0" ? { kind: "clear-color", target: "candidate", candidates: token.targets, cells: [] }
      : { kind: "color", target: "candidate", candidates: token.targets, cells: [], color: token.color };
    default: return fail(`未知的操作 ${token.op}`);
  }
}

// Canonical spelling of an operation token: targets in the listed order, without duplicates.
function canonicalOp(token) {
  const cells = list => [...new Set(list)].map(rc).join("");
  const marks = list => [...new Set(list.map(({ i, digit }) => rc(i) + digit))].join("");
  switch (token.op) {
    case "V": return `V${rc(token.i)}${token.digit}`;
    case "C":
    case "K": return token.mode === "0" ? `${token.op}0${cells(token.cells)}` : `${token.op}${token.mode}${token.digit}${cells(token.cells)}`;
    case "FP": return "FP";
    case "QX": return "QX";
    case "Q": return token.mode === "0" ? `Q0${cells(token.targets)}` : `Q${token.mode}${LETTER[token.color]}${cells(token.targets)}`;
    case "W": return token.mode === "0" ? `W0${marks(token.targets)}` : `W${token.mode}${LETTER[token.color]}${marks(token.targets)}`;
    default: return "";
  }
}

// Line wrapping may split the markers too, so whitespace is removed before they are checked.
function splitEnvelope(text) {
  const packed = text.replace(/\s+/g, "").startsWith(BEGIN_PACKED);
  const compact = packed ? text.replace(/\s+/g, "") : canonicalize(text);
  if (!compact.startsWith(BEGIN)) fail(`缺少開頭標記 ${BEGIN}`);
  if (!compact.endsWith(END)) fail(`缺少結尾標記 ${END}`);
  return { packed, inner: compact.slice(packed ? BEGIN_PACKED.length : BEGIN.length, compact.length - END.length) };
}

export async function sdnBody(text) {
  if (text.length > SDN_LIMITS.bodyChars * 2) fail("內容過大");
  const { packed, inner } = splitEnvelope(text);
  if (!packed) return inner;
  const bytes = await inflate(fromBase64Url(inner), SDN_LIMITS.bodyChars);
  return canonicalize(new TextDecoder("utf-8", { fatal: false }).decode(bytes));
}

/**
 * Decodes SDN text into a session. Each operation is replayed through the
 * reducer and must change exactly the targets it lists. Throws on any error.
 * Returns { session, warnings }.
 */
export async function decodeSdn(text) {
  const body = await sdnBody(text);
  if (body.length > SDN_LIMITS.bodyChars) fail(`超過 ${SDN_LIMITS.bodyChars} 字元上限`);
  return decodeSdnBody(body);
}

export function decodeSdnBody(body) {
  const tokens = tokenize(body);
  const warnings = [];
  const last = tokens[tokens.length - 1];
  if (last?.type !== "checksum") fail("缺少結尾校驗碼 #");
  if (crc32(body.slice(0, last.at)) !== last.hex) fail("校驗碼不符，內容可能在傳輸中損壞");
  const [header, puzzleToken] = tokens;
  if (header?.type !== "header") fail("第一個項目必須是標頭 H{…}");
  if (puzzleToken?.type !== "puzzle") fail("標頭後必須是題目 P");
  const values = header.values;
  for (const key of Object.keys(values)) {
    if (!["t", "ae", "rv", "dm", "tl", "x", "name", "app", "id", "pal"].includes(key)) warnings.push(`略過未知的標頭欄位 ${key}`);
  }
  if (values.pal !== undefined) warnings.push("此版本使用內建色票，略過 pal");
  if (!values.t) fail("標頭缺少開始時間 t");
  const rulesVersion = Number(values.rv ?? 1);
  if (!Number.isInteger(rulesVersion) || rulesVersion < 1 || rulesVersion > RULES_VERSION) {
    fail(`不支援規則版本 rv=${values.rv}`);
  }
  if (!["0", "1", undefined].includes(values.ae)) fail("標頭 ae 必須是 0 或 1");
  const startedAt = parseCompactTime(values.t);
  const display = DISPLAY_OF[values.dm ?? "n"];
  if (!display) fail("標頭 dm 無效");
  const tool = values.tl ?? "normal";
  if (!TOOLS.includes(tool)) fail("標頭 tl 無效");
  let session;
  try {
    session = createSession(puzzleToken.puzzle, { display, autoEliminate: values.ae !== "0", tool },
      startedAt, decodeURIComponent(values.name ?? ""));
  } catch (error) { fail(error instanceof URIError ? "標頭的題目名稱編碼無效" : error.message); }
  const start = Date.parse(startedAt);
  let e = 0;
  let w = 0;
  const timestamp = () => new Date(start + w * UNIT).toISOString();
  const at = token => `位置 ${token.at}（${token.text.slice(0, 24)}）`;
  const pathAt = where => {
    const path = session.paths[where.path];
    if (!path || where.index > path.steps.length) fail(`${where.path}.${where.index} 不是有效的盤面`);
    return path;
  };

  for (const token of tokens.slice(2, -1)) {
    switch (token.type) {
      case "time": e += token.elapsed; w += token.elapsed; break;
      case "wall": w += token.amount; break;
      case "op": {
        const requiredVersion = operationVersion(token.op, token.color);
        if (requiredVersion > rulesVersion) fail(`${at(token)} 需要規則版本 ${requiredVersion}`);
        const path = activePath(session);
        const before = boardAt(session, path);
        let changed;
        try { changed = commit(session, actionFor(token), e * UNIT, timestamp()); }
        catch (error) { fail(`${at(token)}：${error.message}`); }
        if (!changed) fail(`${at(token)} 沒有改變盤面`);
        if (FILL_ACTIONS[token.op]) break;
        const now = activePath(session);
        const step = now.steps[now.cursor - 1];
        let actual;
        try { actual = operationFor(before, step).op; } catch { actual = ""; }
        if (actual !== canonicalOp(token)) fail(`${at(token)} 列出的目標與實際變更不符（實際為 ${actual || "無法表示"}）`);
        break;
      }
      case "undo":
      case "redo":
        for (let k = 0; k < token.count; k++) {
          if (!moveCursor(session, token.type === "undo" ? -1 : 1, e * UNIT, timestamp())) fail(`${at(token)} 無法執行`);
        }
        break;
      case "checkpoint":
      case "checkpoint-remove": {
        const path = token.where ? pathAt(token.where) : activePath(session);
        const index = token.where ? token.where.index : path.cursor;
        const notes = token.type === "checkpoint" ? { title: token.title, description: token.description } : null;
        if (!changeCheckpoint(session, notes, e * UNIT, timestamp(), index, path.id)) fail(`${at(token)} 沒有改變大步`);
        break;
      }
      case "pause":
      case "resume":
        session.elapsedMs = e * UNIT;
        audit(session, token.type === "pause" ? "timer-pause" : "timer-resume", e * UNIT, { reason: token.reason }, timestamp());
        break;
      case "settings":
        for (const [key, value] of Object.entries(token.values)) {
          if (key === "ae" && (value === "0" || value === "1")) session.settings.autoEliminate = value === "1";
          else fail(`${at(token)} 的設定 ${key}=${value} 無效`);
        }
        break;
      case "hash": {
        const actual = boardHash(boardAt(session));
        if (actual !== token.hex) fail(`${at(token)} 的盤面雜湊不符（重播結果 ${actual}），可能是規則版本不同`);
        break;
      }
      default:
        fail(`${at(token)} 不能出現在這裡`);
    }
  }
  session.elapsedMs = Math.max(session.elapsedMs, e * UNIT);
  session.timerRunning = false;
  session.autoPaused = false;
  return { session, warnings };
}
