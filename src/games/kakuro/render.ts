/**
 * kakuro/render — DOM patch 渲染层（契约 §5.3 / §6）。
 *
 * 与 logic 的边界：一切「这步是否合法 / 是否赢了 / 哪些格冲突」的判断只调 logic.ts
 * 导出函数；本文件仅持有纯 UI 状态（选中格、笔记模式、计时、Check 标错）并做最小脏区 patch。
 *
 * 组件选型：沿用 sudoku 的裁决——@marcomattes/epaper-components@2.0.0 任何入口都会
 * 引入 ES2021 .replaceAll / .append / .closest，与 build-games.mjs 的 ES2016+ API 黑名单
 * 结构性冲突，故 UI 全部自绘 vanilla DOM（--ink-* token、3px 粗线、1-bit 反转、无动画无 hover）。
 *
 * 交互口径（任务书钉死项 3/4）：
 *   - 点格选中 → 数字键盘 1-9 填入；Notes 铅笔标记；Erase 清除；Undo 撤销；
 *   - Check 按钮才标错（默认不实时标错）：标出的冲突格在任意改盘后自动清除；
 *   - 提示格（斜线格）右上 = 横向和、左下 = 纵向和，SVG 斜线保证任意宽高比都落在对角线上；
 *   - 计时与 game_start 同触发点：首次「填入数字」才起表、才报 game_start（笔记不算）。
 *
 * 本地化：bundle 全语言共享，页面 SSG 把 ui-words.json 对应语言节写进 #game-root 的
 * data-egames-words，mount 时与 words.en.ts 浅合并（缺键英文兜底）；难度词走 diffLabel。
 * 导流 CTA 走既有 DOM 通道（页面 promo 位 <a data-egames-cta>）。
 */
import {
  CELL_CLUE,
  CELL_PLAY,
  DIFFICULTIES,
  applyMove,
  checkErrors,
  clearCell,
  deserialize,
  isSolved,
  newGame,
  serialize,
  toggleNote,
  type Difficulty,
  type GameState,
} from "./logic";
import { diffLabel, mergeWords, readWords } from "../_engine/i18n";
import { createState } from "../_engine/state";
import { load, remove, save } from "../_engine/storage";
import { createGameSession } from "../../lib/track";
import { EN_WORDS } from "./words.en";

/** 与 index.ts 的 SLUG 保持一致 */
const SLUG = "kakuro";

/** 存档载荷（契约 §5.2：{ s: logic 序列化串, sec: render 计时 }，不含 solution/undo 栈） */
interface SavePayload {
  s: string;
  sec: number;
}

/** CTA 英文兜底（页面模板 promo 位有 data-egames-cta 时被 content 文案覆盖） */
const FALLBACK_CTA = {
  href: "https://e-ink.me",
  label: "Enjoying the game? Turn any web article into an EPUB for your Kindle — e-ink.me",
};

/** 游戏内文案（本地化：mount 时以 data-egames-words 注入词覆盖，见文件头） */
let WORDS: Record<string, string> = EN_WORDS;

/**
 * 提示格斜线：SVG data URI（viewBox 100×100 + preserveAspectRatio=none），
 * 无论格子宽高比如何都严格落在左上→右下对角线上。
 * 前一条 linear-gradient 是老浏览器不支持 data URI 时的近似兜底（后声明覆盖前声明）。
 */
const DIAG =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100' preserveAspectRatio='none'%3E%3Cline x1='0' y1='0' x2='100' y2='100' stroke='%23000' stroke-width='3'/%3E%3C/svg%3E\")";

// 私有 CSS（契约决策④）：运行时一次性注入；无 animation/transition/hover（§10.2），
// 1-bit 状态：选中=inset 3px 粗框、错误=黑底白字反转（§10.5）；颜色只用 --ink-* token。
// 细线=grid gap 露底色；盘面外框 3px；黑格=实心反色；min 文件后 ≤2KB（§3.4）。
const CSS = [
  ".kk-wrap{max-width:28rem;margin:0 auto}",
  ".kk-seg{display:grid;grid-template-columns:repeat(2,1fr);gap:1px;background:var(--ink-fg,#000);border:1px solid var(--ink-fg,#000);margin:0 0 .75rem}",
  ".kk-btn{min-height:44px;padding:.25rem .5rem;font:inherit;font-size:.875rem;border:0;background:var(--ink-bg,#fff);color:var(--ink-fg,#000);cursor:pointer;-webkit-appearance:none;appearance:none}",
  ".kk-btn.is-on{background:var(--ink-fg,#000);color:var(--ink-bg,#fff);font-weight:700}",
  ".kk-status{display:flex;justify-content:space-between;gap:1rem;font-family:var(--ink-mono,ui-monospace,monospace);font-size:.875rem;border-bottom:1px solid var(--ink-fg,#000);padding:.125rem 0 .375rem;margin-bottom:.75rem}",
  ".kk-board{display:grid;gap:1px;background:var(--ink-fg,#000);border:3px solid var(--ink-fg,#000);margin-bottom:1px}",
  ".kk-cell{box-sizing:border-box;min-height:44px;padding:0;font:inherit;border:0;background:var(--ink-bg,#fff);color:var(--ink-fg,#000)}",
  ".kk-board--6 .kk-cell{min-height:64px}",
  ".kk-board--8 .kk-cell{min-height:52px}",
  ".kk-block{background:var(--ink-fg,#000)}",
  ".kk-clue{position:relative;background-image:linear-gradient(to top right,transparent calc(50% - 1px),var(--ink-fg,#000) calc(50% - 1px),var(--ink-fg,#000) calc(50% + 1px),transparent calc(50% + 1px));background-image:" +
    DIAG +
    ";background-size:100% 100%;background-repeat:no-repeat;font-family:var(--ink-mono,ui-monospace,monospace);font-size:.875rem;font-weight:700;line-height:1}",
  ".kk-clue-a{position:absolute;top:2px;right:3px}",
  ".kk-clue-d{position:absolute;bottom:2px;left:3px}",
  ".kk-play{font-size:1.25rem;line-height:1;cursor:pointer;-webkit-appearance:none;appearance:none}",
  ".kk-play.is-note{font-family:var(--ink-mono,ui-monospace,monospace);font-size:.625rem;letter-spacing:.08em}",
  ".kk-play.is-sel{box-shadow:inset 0 0 0 3px var(--ink-fg,#000)}",
  ".kk-play.is-error{background:var(--ink-fg,#000);color:var(--ink-bg,#fff)}",
  ".kk-play.is-sel.is-error{box-shadow:inset 0 0 0 3px var(--ink-bg,#fff)}",
  ".kk-msg{display:none;margin:.5rem 0 0;padding:.375rem .5rem;border:1px solid var(--ink-fg,#000);font-size:.8125rem}",
  ".kk-msg.is-on{display:block}",
  ".kk-pad{display:grid;grid-template-columns:repeat(9,1fr);gap:1px;background:var(--ink-fg,#000);border:1px solid var(--ink-fg,#000);margin-top:.75rem}",
  ".kk-pad--trio{grid-template-columns:repeat(3,1fr);margin-top:1px}",
  ".kk-key{min-height:48px;padding:.25rem;font:inherit;font-size:1.25rem;border:0;background:var(--ink-bg,#fff);color:var(--ink-fg,#000);cursor:pointer;-webkit-appearance:none;appearance:none}",
  ".kk-pad--trio .kk-key{font-size:.875rem}",
  ".kk-key.is-on{background:var(--ink-fg,#000);color:var(--ink-bg,#fff);font-weight:700}",
  ".kk-key[disabled],.kk-btn[disabled]{border-style:dashed;cursor:default}",
  ".kk-actions{display:grid;grid-template-columns:repeat(2,1fr);gap:.75rem;margin-top:.75rem}",
  ".kk-act{min-height:48px;padding:.25rem .5rem;font:inherit;font-size:.875rem;border:1px solid var(--ink-fg,#000);background:var(--ink-bg,#fff);color:var(--ink-fg,#000);cursor:pointer;-webkit-appearance:none;appearance:none}",
  ".kk-confirm{display:none;border:3px solid var(--ink-fg,#000);padding:.75rem;margin-top:.75rem}",
  ".kk-confirm.is-open{display:block}",
  ".kk-confirm p{margin:0;font-size:.875rem;color:var(--site-prose-fg,#333)}",
  ".kk-confirm__row{display:grid;grid-template-columns:repeat(2,1fr);gap:.75rem;margin-top:.625rem}",
  ".kk-cbtn{min-height:44px;font:inherit;font-size:.875rem;border:1px solid var(--ink-fg,#000);background:var(--ink-bg,#fff);color:var(--ink-fg,#000);cursor:pointer;-webkit-appearance:none;appearance:none}",
  ".kk-result{display:none;border:3px solid var(--ink-fg,#000);margin-top:.75rem}",
  ".kk-result.is-open{display:block}",
  ".kk-result__title{background:var(--ink-fg,#000);color:var(--ink-bg,#fff);font-weight:700;padding:.5rem .75rem;font-size:1.125rem}",
  ".kk-result__stats{padding:.5rem .75rem;margin:0;font-family:var(--ink-mono,ui-monospace,monospace);font-size:.875rem;border-bottom:1px solid var(--ink-fg,#000);color:var(--site-prose-fg,#333)}",
  ".kk-result__cta{display:block;padding:.625rem .75rem;color:var(--ink-fg,#000)}",
  ".kk-hint{margin:.625rem 0 0;font-size:.75rem;color:var(--site-prose-fg,#333)}",
].join("");

function injectCss(): void {
  if (document.getElementById("game-" + SLUG + "-css")) return;
  const style = document.createElement("style");
  style.id = "game-" + SLUG + "-css";
  style.textContent = CSS;
  document.head.appendChild(style);
}

function pad2(n: number): string {
  return n < 10 ? "0" + n : "" + n;
}

/** 秒 → mm:ss（≥1h 为 h:mm:ss） */
function fmtTime(total: number): string {
  const h = (total / 3600) | 0;
  const m = ((total % 3600) / 60) | 0;
  const s = total % 60;
  return h > 0 ? h + ":" + pad2(m) + ":" + pad2(s) : pad2(m) + ":" + pad2(s);
}

/** notes bitmask → 升序数字串（"1 4 7"）；0 → "" */
function noteText(mask: number): string {
  let out = "";
  for (let v = 1; v <= 9; v++) {
    if ((mask & (1 << (v - 1))) !== 0) out += (out ? " " : "") + v;
  }
  return out;
}

function cellLabel(r: number, c: number): string {
  return WORDS.row + " " + (r + 1) + " " + WORDS.column + " " + (c + 1);
}

// 模块级可清理资源：幂等重挂载（契约 §3.3.3）时先释放上一份。
let activeTimer: ReturnType<typeof setInterval> | null = null;
let activeVisHandler: (() => void) | null = null;
let activeKeyHandler: ((ev: KeyboardEvent) => void) | null = null;

function teardownPrevious(): void {
  if (activeTimer !== null) {
    clearInterval(activeTimer);
    activeTimer = null;
  }
  if (activeVisHandler !== null) {
    document.removeEventListener("visibilitychange", activeVisHandler);
    activeVisHandler = null;
  }
  if (activeKeyHandler !== null) {
    document.removeEventListener("keydown", activeKeyHandler);
    activeKeyHandler = null;
  }
}

/**
 * 挂载入口（index.ts 注册到 window.EGames 后调用；幂等，契约 §3.3.3）。
 *
 * opts.seed 为外部注入种子（MountOpts 预留位，契约 §3.3.5）：仅用于**首次组局**
 * （无存档可恢复时）；玩家点「New Game」后一律随机新题——每日一题入口若将来接入，
 * 同一天首次进页拿到当日题，重开则换题。本游戏当前页面路径不传 opts。
 */
export function mount(root: HTMLElement, opts?: { seed?: number }): void {
  teardownPrevious();

  if (root.dataset.mounted === "1") {
    root.textContent = ""; // 清掉旧 UI，全量重建（挂载是一次性动作，非渲染路径）
  }
  root.dataset.mounted = "1";
  root.textContent = ""; // 清掉壳层占位/降级段落
  WORDS = mergeWords(EN_WORDS, readWords(root)); // 本地化词表（缺键英文兜底）

  injectCss();

  // 埋点单局会话（同一局 start/complete 只报一次；restart 重置标记）
  const session = createGameSession(SLUG);

  // ── UI 状态 ──
  let difficulty: Difficulty = "easy";
  let seconds = 0;
  let solved = false;
  let started = false; // 本局是否已填过数字（计时 / game_start 的触发点）
  let selected = -1; // 填数格 idx 或 -1
  let notesMode = false;
  let pendingDiff: Difficulty | null = null; // 待确认的换局难度
  let errorSet: Record<number, boolean> = {}; // Check 标出的冲突格
  let errorCount = 0;
  let checkShown = false;
  let lastMovesShown = -1;
  let lastMsgShown = "";
  let lastCheckShown = false;
  let cellEls: HTMLElement[] = [];
  let machine: ReturnType<typeof createState<GameState>>;

  // ── 一次性建 DOM（render 全权创建与持有交互 DOM，§6；禁 innerHTML，§10.4）──
  const wrap = document.createElement("div");
  wrap.className = "kk-wrap";

  // 难度段选（e-segmented 语义等价：单选行，选中态黑底反转）
  const seg = document.createElement("div");
  seg.className = "kk-seg";
  seg.setAttribute("role", "group");
  const segKeys: HTMLButtonElement[] = [];
  for (let i = 0; i < DIFFICULTIES.length; i++) {
    const d = DIFFICULTIES[i];
    const key = document.createElement("button");
    key.type = "button";
    key.className = "kk-btn";
    key.setAttribute("data-diff", d);
    key.textContent = diffLabel(WORDS, d);
    seg.appendChild(key);
    segKeys.push(key);
  }

  // 状态行（e-meter 等价：等宽文本计时 + 步数）
  const statusTime = document.createElement("span");
  const statusMoves = document.createElement("span");
  const status = document.createElement("div");
  status.className = "kk-status";
  status.appendChild(statusTime);
  status.appendChild(statusMoves);

  // 盘面（每局按 size 重建：6×6 / 8×8 网格列数不同）
  const board = document.createElement("div");
  board.className = "kk-board";
  board.setAttribute("role", "grid");

  // Check 结果行（默认不显示；按下 Check 后出现，任意改盘即清）
  const msg = document.createElement("p");
  msg.className = "kk-msg";
  msg.setAttribute("role", "status");

  // 数字键盘（e-keypad 语义等价）：1-9 横排
  const pad = document.createElement("div");
  pad.className = "kk-pad";
  for (let v = 1; v <= 9; v++) {
    const key = document.createElement("button");
    key.type = "button";
    key.className = "kk-key";
    key.setAttribute("data-key", String(v));
    key.textContent = String(v);
    pad.appendChild(key);
  }

  // 功能键行：Notes（开关）| Erase | Undo
  const trio = document.createElement("div");
  trio.className = "kk-pad kk-pad--trio";
  const notesKey = document.createElement("button");
  notesKey.type = "button";
  notesKey.className = "kk-key";
  notesKey.setAttribute("data-key", "notes");
  notesKey.setAttribute("aria-pressed", "false");
  notesKey.textContent = WORDS.notes;
  const eraseKey = document.createElement("button");
  eraseKey.type = "button";
  eraseKey.className = "kk-key";
  eraseKey.setAttribute("data-key", "erase");
  eraseKey.textContent = WORDS.erase;
  const undoBtn = document.createElement("button");
  undoBtn.type = "button";
  undoBtn.className = "kk-key";
  undoBtn.setAttribute("data-key", "undo");
  undoBtn.textContent = WORDS.undo;
  trio.appendChild(notesKey);
  trio.appendChild(eraseKey);
  trio.appendChild(undoBtn);

  // 动作行：Check（按需标错）| New Game
  const actions = document.createElement("div");
  actions.className = "kk-actions";
  const checkBtn = document.createElement("button");
  checkBtn.type = "button";
  checkBtn.className = "kk-act";
  checkBtn.setAttribute("data-key", "check");
  checkBtn.textContent = WORDS.check;
  const newBtn = document.createElement("button");
  newBtn.type = "button";
  newBtn.className = "kk-act";
  newBtn.textContent = WORDS.newGame;
  actions.appendChild(checkBtn);
  actions.appendChild(newBtn);

  // 新游戏（内联确认替代 e-dialog：无 showModal 依赖，老 WebKit 安全）
  const confirmBox = document.createElement("div");
  confirmBox.className = "kk-confirm";
  const confirmText = document.createElement("p");
  confirmText.textContent = WORDS.confirm;
  const confirmRow = document.createElement("div");
  confirmRow.className = "kk-confirm__row";
  const confirmOk = document.createElement("button");
  confirmOk.type = "button";
  confirmOk.className = "kk-cbtn";
  confirmOk.textContent = WORDS.ok;
  const confirmCancel = document.createElement("button");
  confirmCancel.type = "button";
  confirmCancel.className = "kk-cbtn";
  confirmCancel.textContent = WORDS.cancel;
  confirmRow.appendChild(confirmOk);
  confirmRow.appendChild(confirmCancel);
  confirmBox.appendChild(confirmText);
  confirmBox.appendChild(confirmRow);

  // 终局面板（e-result 语义等价：title + stats + 导流 CTA）
  const resultTitle = document.createElement("div");
  resultTitle.className = "kk-result__title";
  resultTitle.textContent = WORDS.solved;
  const resultStats = document.createElement("p");
  resultStats.className = "kk-result__stats";
  const resultCta = document.createElement("a");
  resultCta.className = "kk-result__cta";
  resultCta.setAttribute("rel", "noopener");
  const resultBox = document.createElement("div");
  resultBox.className = "kk-result";
  resultBox.setAttribute("role", "status");
  resultBox.appendChild(resultTitle);
  resultBox.appendChild(resultStats);
  resultBox.appendChild(resultCta);

  const legend = document.createElement("p");
  legend.className = "kk-hint";
  legend.textContent = WORDS.legend;
  const hint = document.createElement("p");
  hint.className = "kk-hint";
  hint.textContent = WORDS.progressSaved;

  wrap.appendChild(seg);
  wrap.appendChild(status);
  wrap.appendChild(board);
  wrap.appendChild(msg);
  wrap.appendChild(pad);
  wrap.appendChild(trio);
  wrap.appendChild(actions);
  wrap.appendChild(confirmBox);
  wrap.appendChild(resultBox);
  wrap.appendChild(legend);
  wrap.appendChild(hint);
  root.appendChild(wrap);

  // ── 计时（§6：setInterval 自持、visibilitychange 对齐、不写入 logic state）──
  let startedAt = Date.now() - seconds * 1000;
  let lastSavedSec = seconds;
  let lastTimeShown = -1;

  function renderTime(): void {
    if (seconds !== lastTimeShown) {
      statusTime.textContent = WORDS.timeLabel + " " + fmtTime(seconds);
      lastTimeShown = seconds;
    }
  }

  function startTimer(): void {
    if (activeTimer !== null) return;
    startedAt = Date.now() - seconds * 1000;
    activeTimer = setInterval(() => {
      seconds = ((Date.now() - startedAt) / 1000) | 0;
      renderTime();
      if (seconds - lastSavedSec >= 15) {
        // 计时不入 logic state，随存档存 sec（§5.2）；tick 侧 15s 节流落盘
        lastSavedSec = seconds;
        persist();
      }
    }, 1000);
  }

  function stopTimer(): void {
    if (activeTimer !== null) {
      clearInterval(activeTimer);
      activeTimer = null;
    }
    seconds = ((Date.now() - startedAt) / 1000) | 0;
    renderTime();
  }

  function onVisibility(): void {
    if (document.hidden) {
      stopTimer(); // 后台不计入用时（墨水屏设备省电 + 用时公平）
    } else if (started && !solved) {
      startTimer();
    }
  }
  document.addEventListener("visibilitychange", onVisibility);
  activeVisHandler = onVisibility;

  // ── 存档（§5.2 组装归 render/index 层）──
  function persist(): void {
    if (solved) return;
    save<SavePayload>(SLUG, "save1", { s: serialize(machine.get()), sec: seconds });
  }

  function persistOnChange(): void {
    lastSavedSec = seconds;
    persist();
  }

  // ── 盘面构建（每局一次；非渲染路径）──
  function buildBoard(s: GameState): void {
    board.textContent = "";
    board.className = "kk-board kk-board--" + s.size;
    board.style.gridTemplateColumns = "repeat(" + s.size + ",1fr)";
    cellEls = [];
    for (let idx = 0; idx < s.size * s.size; idx++) {
      const kind = s.layout[idx];
      const r = (idx / s.size) | 0;
      const c = idx % s.size;
      let el: HTMLElement;
      if (kind === CELL_PLAY) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "kk-cell kk-play";
        b.setAttribute("data-idx", String(idx));
        el = b;
      } else if (kind === CELL_CLUE) {
        const d = document.createElement("div");
        d.className = "kk-cell kk-clue";
        const a = s.across[idx];
        const dn = s.down[idx];
        const parts: string[] = [];
        if (a > 0) {
          const sp = document.createElement("span");
          sp.className = "kk-clue-a";
          sp.textContent = String(a);
          d.appendChild(sp);
          parts.push(WORDS.across + " " + a);
        }
        if (dn > 0) {
          const sp = document.createElement("span");
          sp.className = "kk-clue-d";
          sp.textContent = String(dn);
          d.appendChild(sp);
          parts.push(WORDS.down + " " + dn);
        }
        d.setAttribute("aria-label", cellLabel(r, c) + ": " + parts.join(", "));
        el = d;
      } else {
        // 黑格（logic 已保证 layout 取值域）
        const d = document.createElement("div");
        d.className = "kk-cell kk-block";
        d.setAttribute("aria-hidden", "true");
        el = d;
      }
      board.appendChild(el);
      cellEls.push(el);
    }
  }

  // ── 最小脏区 patch（§6：只改 textContent/classList，禁 innerHTML 全量重绘）──
  function patchCell(el: HTMLElement, s: GameState, idx: number): void {
    const v = s.values[idx];
    const n = s.notes[idx];
    const isNote = v === 0 && n !== 0;
    const text = v !== 0 ? String(v) : isNote ? noteText(n) : "";
    if (el.textContent !== text) el.textContent = text; // 仅变更格落盘（EPDC 局部刷新）
    el.classList.toggle("is-note", isNote);
    el.classList.toggle("is-error", errorSet[idx] === true);
    el.classList.toggle("is-sel", idx === selected);
    const label = cellLabel((idx / s.size) | 0, idx % s.size) + (v !== 0 ? ": " + v : "");
    if (el.getAttribute("aria-label") !== label) el.setAttribute("aria-label", label);
  }

  function patch(s: GameState): void {
    for (let idx = 0; idx < cellEls.length; idx++) {
      if (s.layout[idx] === CELL_PLAY) patchCell(cellEls[idx], s, idx);
    }
    for (let i = 0; i < segKeys.length; i++) {
      segKeys[i].classList.toggle("is-on", DIFFICULTIES[i] === difficulty);
    }
    notesKey.classList.toggle("is-on", notesMode);
    notesKey.setAttribute("aria-pressed", notesMode ? "true" : "false");
    undoBtn.disabled = !machine.canUndo();
    confirmBox.classList.toggle("is-open", pendingDiff !== null);

    if (s.moves !== lastMovesShown) {
      statusMoves.textContent = WORDS.movesLabel + " " + s.moves;
      lastMovesShown = s.moves;
    }

    const msgText = !checkShown ? "" : errorCount === 0 ? WORDS.checkOk : WORDS.errLabel + " " + errorCount;
    if (msgText !== lastMsgShown || checkShown !== lastCheckShown) {
      msg.textContent = msgText;
      msg.classList.toggle("is-on", checkShown);
      lastMsgShown = msgText;
      lastCheckShown = checkShown;
    }
    renderTime();

    // 终局判定只走 logic（§5.3）；面板在 finishGame() 展开
    if (!solved && isSolved(s)) finishGame(s);
  }

  /** 选中格变化：只 patch 前后两格 */
  function moveSelection(idx: number): void {
    if (idx === selected) return;
    const prev = selected;
    selected = idx;
    const s = machine.get();
    if (prev >= 0 && cellEls[prev]) patchCell(cellEls[prev], s, prev);
    if (idx >= 0 && cellEls[idx]) patchCell(cellEls[idx], s, idx);
  }

  function focusCell(idx: number): void {
    const el = cellEls[idx];
    if (el && typeof el.focus === "function") el.focus();
  }

  /** 方向键移动：跳过黑格/提示格，到盘面边缘即停（不环绕） */
  function moveBy(dr: number, dc: number): void {
    const s = machine.get();
    const size = s.size;
    if (selected < 0) {
      for (let i = 0; i < s.layout.length; i++) {
        if (s.layout[i] === CELL_PLAY) {
          moveSelection(i);
          focusCell(i);
          return;
        }
      }
      return;
    }
    let r = (selected / size) | 0;
    let c = selected % size;
    for (;;) {
      r += dr;
      c += dc;
      if (r < 0 || r >= size || c < 0 || c >= size) return;
      const idx = r * size + c;
      if (s.layout[idx] === CELL_PLAY) {
        moveSelection(idx);
        focusCell(idx);
        return;
      }
    }
  }

  /** 清除 Check 标错（任何改盘后旧标记即失效） */
  function clearMarks(): void {
    errorSet = {};
    errorCount = 0;
    checkShown = false;
  }

  /** Check：按规则冲突标出错误格（不对照答案，存档天然防翻答案） */
  function runCheck(): void {
    if (solved) return;
    const s = machine.get();
    const errs = checkErrors(s);
    const set: Record<number, boolean> = {};
    for (let i = 0; i < errs.length; i++) set[errs[i]] = true;
    errorSet = set;
    errorCount = errs.length;
    checkShown = true;
    patch(s);
  }

  // ── 终局（成绩 + 导流 CTA；文案取自页面 content JSON 的 DOM 通道，见文件头）──
  function resolveCta(): { href: string; label: string } {
    const el = document.querySelector("a[data-egames-cta]");
    if (el) {
      const href = el.getAttribute("href");
      if (href) return { href: href, label: el.textContent || FALLBACK_CTA.label };
    }
    return FALLBACK_CTA;
  }

  function showResult(s: GameState): void {
    resultStats.textContent =
      diffLabel(WORDS, s.difficulty) + " · " + fmtTime(seconds) + " · " + WORDS.movesLabel + " " + s.moves;
    const cta = resolveCta();
    resultCta.setAttribute("href", cta.href);
    resultCta.textContent = cta.label;
    resultBox.classList.add("is-open");
  }

  function finishGame(s: GameState): void {
    solved = true;
    stopTimer();
    session.complete("win", { difficulty: s.difficulty, duration_s: seconds, moves: s.moves });
    remove(SLUG, "save1"); // 完局清档（下次进入开新局）
    showResult(s);
  }

  // ── 换局（新游戏/切难度共用；有进度先确认，防误触丢局）──
  function hasProgress(s: GameState): boolean {
    if (machine.canUndo()) return true;
    for (let i = 0; i < s.values.length; i++) {
      if (s.values[i] !== 0 || s.notes[i] !== 0) return true;
    }
    return false;
  }

  function hasDigit(s: GameState): boolean {
    for (let i = 0; i < s.values.length; i++) {
      if (s.values[i] !== 0) return true;
    }
    return false;
  }

  function startNew(d: Difficulty): void {
    stopTimer();
    difficulty = d;
    session.restart({ difficulty: d }); // 局内重开/换难度：报 restart 并重置单局标记
    machine = createState<GameState>(newGame({ difficulty: d }).state);
    seconds = 0;
    lastSavedSec = 0;
    solved = false;
    started = false;
    selected = -1;
    notesMode = false;
    pendingDiff = null;
    clearMarks();
    resultBox.classList.remove("is-open");
    machine.onChange(patch);
    machine.onChange(persistOnChange);
    buildBoard(machine.get());
    patch(machine.get());
    persist();
  }

  function requestNew(d: Difficulty): void {
    // 「有进度」= undo 栈非空或盘面有玩家痕迹（恢复的存档 undo 栈为空，靠盘面判定）
    if (hasProgress(machine.get())) {
      pendingDiff = d;
      patch(machine.get());
    } else {
      startNew(d);
    }
  }

  // ── 输入：一律先过 logic，no-op（原引用）不入 undo 栈（§5.3 / logic 契约）──
  function inputDigit(v: number): void {
    if (solved || selected < 0) return;
    const s = machine.get();
    const r = (selected / s.size) | 0;
    const c = selected % s.size;
    if (notesMode) {
      const next = toggleNote(s, r, c, v);
      if (next !== s) machine.commit(next); // 笔记不算开局、不清 Check 标记
      return;
    }
    const next = applyMove(s, r, c, v);
    if (next === s) return;
    clearMarks();
    if (!started) {
      started = true;
      session.start({ difficulty: difficulty }); // 首次填入数字 = 开局（同一局只报一次）
      startTimer();
    }
    machine.commit(next);
  }

  function eraseSelected(): void {
    if (solved || selected < 0) return;
    const s = machine.get();
    const next = clearCell(s, (selected / s.size) | 0, selected % s.size);
    if (next === s) return;
    clearMarks();
    machine.commit(next);
  }

  function toggleNotes(): void {
    notesMode = !notesMode;
    patch(machine.get());
  }

  function doUndo(): void {
    if (solved || !machine.canUndo()) return;
    clearMarks();
    machine.undo();
  }

  // ── 交互绑定（click + keydown；禁 Pointer Events，§6）──
  board.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const idxStr = target.getAttribute("data-idx");
    if (idxStr === null) return;
    moveSelection(parseInt(idxStr, 10));
  });

  seg.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const d = target.getAttribute("data-diff") as Difficulty | null;
    if (!d || d === difficulty) return;
    requestNew(d);
  });

  pad.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const key = target.getAttribute("data-key");
    if (key === null) return;
    inputDigit(parseInt(key, 10));
  });

  trio.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const key = target.getAttribute("data-key");
    if (key === "notes") {
      toggleNotes();
    } else if (key === "erase") {
      eraseSelected();
    } else if (key === "undo") {
      doUndo();
    }
  });

  checkBtn.addEventListener("click", () => {
    runCheck();
  });

  newBtn.addEventListener("click", () => {
    requestNew(difficulty);
  });

  confirmOk.addEventListener("click", () => {
    if (pendingDiff !== null) startNew(pendingDiff);
  });
  confirmCancel.addEventListener("click", () => {
    pendingDiff = null;
    patch(machine.get());
  });

  // 物理键盘（§6：howToPlay 承诺了方向键/数字键/退格/N/U/C）
  function onKeyDown(ev: KeyboardEvent): void {
    if (solved || pendingDiff !== null) return;
    const k = ev.key;
    if (k >= "1" && k <= "9") {
      inputDigit(parseInt(k, 10));
      return;
    }
    if (k === "Backspace" || k === "Delete") {
      eraseSelected();
      return;
    }
    if (k === "n" || k === "N") {
      toggleNotes();
      return;
    }
    if (k === "u" || k === "U") {
      doUndo();
      return;
    }
    if (k === "c" || k === "C") {
      runCheck();
      return;
    }
    const dr = k === "ArrowUp" ? -1 : k === "ArrowDown" ? 1 : 0;
    const dc = k === "ArrowLeft" ? -1 : k === "ArrowRight" ? 1 : 0;
    if (dr === 0 && dc === 0) return;
    ev.preventDefault();
    moveBy(dr, dc);
  }
  document.addEventListener("keydown", onKeyDown);
  activeKeyHandler = onKeyDown;

  // ── 状态：先恢复存档（契约 §4.1 key：save1），无档才生成新局 ──
  const saved = load<SavePayload>(SLUG, "save1");
  let restored: GameState | null = null;
  let savedSec = 0;
  if (
    saved &&
    typeof saved.s === "string" &&
    typeof saved.sec === "number" &&
    isFinite(saved.sec) &&
    saved.sec >= 0
  ) {
    const parsed = deserialize(saved.s);
    if (parsed) {
      restored = parsed;
      savedSec = Math.floor(saved.sec);
    }
  }

  if (restored) {
    // §4.4：载入存档用 replace 语义——直接以 restored 重建 machine（尚未挂订阅）；
    // undo 栈不随存档恢复（契约决策⑤）
    machine = createState<GameState>(restored);
    difficulty = restored.difficulty;
    seconds = savedSec;
    if (isSolved(restored)) {
      // 恢复即终局：只展示成绩，不重复上报 complete（session 未 start），并清档
      solved = true;
      remove(SLUG, "save1");
      showResult(restored);
    } else if (hasDigit(restored)) {
      // 本局在先前会话已开过局：置标记、不再重复上报 game_start，完局仍可报 complete
      started = true;
      session.resume();
    }
  } else {
    const seed = opts && typeof opts.seed === "number" ? opts.seed : undefined;
    machine = createState<GameState>(newGame({ difficulty: difficulty, seed: seed }).state);
  }

  // ── 订阅（onChange：render patch + 存档两条独立订阅）──
  machine.onChange(patch);
  machine.onChange(persistOnChange);

  buildBoard(machine.get());
  patch(machine.get());
  persist();
  if (started && !solved) startTimer(); // 恢复的进行中局从原秒数继续计时
}
