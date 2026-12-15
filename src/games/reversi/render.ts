/**
 * reversi/render — DOM patch 渲染层（契约 §5.3 / §6）。
 *
 * 与 logic 的边界：一切"这步是否合法/是否终局/轮到谁"的判断只调 logic.ts 导出函数；
 * 本文件仅持有纯 UI 状态（小点提示开关、键盘光标、跳过提示、计时、换局确认）并做最小脏区
 * patch（只改 classList / textContent / aria-label；禁 innerHTML 全量重绘）。
 *
 * 交互（纯点选，不依赖拖拽）：
 *   - 点格落子（玩家执黑先行）；合法位置显示小点提示（Hints 开关，默认开）；
 *   - 电脑回合延后 AI_DELAY_MS 再落子：玩家先看到自己的落子，期间输入一律锁定（防误点）；
 *   - 无合法步自动跳过（logic 结算），跳过提示常驻到玩家下一手；
 *   - Undo 回退一轮（玩家一手 + 电脑应手；电脑连下多手也一并回退）；
 *   - 键盘：方向键移动粗框光标，Enter/空格落子，U 悔棋，H 小点开关，N 新游戏。
 *
 * 墨水屏可读性：黑子实心、白子空心描边（不靠颜色）；当前回合徽章 3px 粗框；终局标题黑底白字；
 * 无 animation/transition/hover；棋盘 8 列等分铺满可用宽度。
 *
 * 埋点（src/lib/track.ts）：首次有效落子 game_start；终局 game_complete（result 按玩家视角
 * win/lose、平局 complete，带 difficulty、duration_s、moves）；局内重开/换难度 game_restart。
 * 存档恢复的局用 session.resume() 标记"已开局"，同局不重复报 start；恢复即终局只展示结果、
 * 不上报 complete。
 *
 * 本地化通道（2026-09 16 语言）：页面 SSG 把 ui-words.json 对应语言节写进 #game-root 的
 * data-egames-words 属性，mount 时与 words.en.ts 的 EN_WORDS 浅合并。
 */
import {
  applyMove,
  bestMove,
  deserialize,
  discCount,
  isLegalMove,
  legalMoves,
  newGame,
  serialize,
  CELLS,
  DIFFICULTIES,
  SIZE,
  type Difficulty,
  type GameState,
} from "./logic";
import { diffLabel, mergeWords, readWords } from "../_engine/i18n";
import { createState } from "../_engine/state";
import { load, remove, save } from "../_engine/storage";
import { createGameSession, type GameResult } from "../../lib/track";
import { EN_WORDS } from "./words.en";

/** 与 index.ts 的 SLUG 保持一致 */
const SLUG = "reversi";

/** 存档槽（契约 §4.1：save1 = 主存档槽） */
const SAVE_KEY = "save1";

/** 玩家落子后到电脑应手之间的停顿（ms）：让墨水屏先刷出玩家这一手；期间输入锁定 */
const AI_DELAY_MS = 250;

/**
 * 存档载荷（契约 §5.2：{ s: logic 序列化串, sec: render 计时 }；st = 本局是否已开局；
 * dots = 小点提示开关）。不含 undo 栈（契约决策⑤）。
 */
interface SavePayload {
  s: string;
  sec: number;
  st: boolean;
  dots: boolean;
}

/** CTA 英文兜底（页面模板 promo 位有 data-egames-cta 时被 content 文案覆盖） */
const FALLBACK_CTA = {
  href: "https://e-ink.me",
  label: "Enjoying the game? Turn any web article into an EPUB for your Kindle — e-ink.me",
};

/** 游戏内文案（本地化：mount 时以 data-egames-words 注入词覆盖，见文件头） */
let WORDS: Record<string, string> = EN_WORDS;

// 私有 CSS（契约决策④）：运行时一次性注入；无 animation/transition/hover（§10.2）；
// 1-bit 状态：选中/当前回合=3px 粗框、终局标题=黑底白字、禁用按钮=虚线框；
// 颜色只用 --ink-* token（在 .rev-wrap 上收成 --f/--b/--p/--m 短别名以压体积）。
// 棋盘：外层 padding-top:100% 撑出正方形（不依赖 aspect-ratio，老 WebKit 也能用），
// 内层绝对定位 grid 8×8 等分；子与提示点用绝对定位居中（不依赖 button 上的 flex）。
const CSS = [
  ".rev-wrap{--f:var(--ink-fg,#000);--b:var(--ink-bg,#fff);--p:var(--site-prose-fg,#333);--m:var(--ink-mono,ui-monospace,monospace);max-width:36rem;margin:0 auto}",
  ".rev-btn,.rev-cell{-webkit-appearance:none;appearance:none;margin:0;font:inherit;color:var(--f);background:var(--b);cursor:pointer}",
  ".rev-btn{min-height:44px;padding:.25rem;font-size:.875rem;border:1px solid var(--f)}",
  ".rev-btn.is-on{background:var(--f);color:var(--b);font-weight:700}",
  ".rev-btn[disabled]{border-style:dashed;cursor:default}",
  ".rev-seg,.rev-tools{display:grid;grid-template-columns:repeat(3,1fr);gap:.375rem}",
  ".rev-seg{margin:0 0 .75rem}",
  ".rev-tools{margin-top:.75rem}",
  ".rev-status{display:flex;justify-content:space-between;font-family:var(--m);font-size:.875rem;border-bottom:1px solid var(--f);padding:.125rem 0 .375rem;margin-bottom:.5rem}",
  ".rev-turnrow{display:flex;justify-content:space-between;align-items:center;gap:.4rem;margin-bottom:.5rem}",
  ".rev-badges{display:flex;gap:.4rem}",
  ".rev-badge{padding:.3rem .5rem;font-size:.9rem;white-space:nowrap}",
  ".rev-badge.is-turn{border:3px solid var(--f);font-weight:700}",
  ".rev-pip{display:inline-block;width:.75rem;height:.75rem;margin-right:.3rem;border:2px solid var(--f);border-radius:50%;box-sizing:border-box;vertical-align:-.06rem}",
  ".rev-pip.is-b{background:var(--f)}",
  ".rev-state{font-weight:700;text-align:right}",
  ".rev-skip{display:none;margin:0 0 .5rem;padding:.4rem .5rem;border:3px solid var(--f);font-weight:700}",
  ".rev-skip.is-open{display:block}",
  ".rev-sq{position:relative;padding-top:100%}",
  ".rev-grid{position:absolute;left:0;top:0;right:0;bottom:0;display:grid;grid-template-columns:repeat(8,1fr);grid-template-rows:repeat(8,1fr);gap:1px;background:var(--f);border:3px solid var(--f)}",
  ".rev-cell{position:relative;min-width:0;min-height:0;padding:0;border:0}",
  ".rev-cell.is-cur{box-shadow:inset 0 0 0 3px var(--f)}",
  ".rev-disc,.rev-dot{display:none;position:absolute;pointer-events:none;border-radius:50%;box-sizing:border-box}",
  ".rev-disc{left:12%;top:12%;width:76%;height:76%;border:3px solid var(--f)}",
  ".rev-cell.is-b .rev-disc,.rev-cell.is-w .rev-disc{display:block}",
  ".rev-cell.is-b .rev-disc{background:var(--f)}",
  ".rev-dot{left:38%;top:38%;width:24%;height:24%;background:var(--f)}",
  ".rev-cell.is-legal .rev-dot{display:block}",
  ".rev-cell.is-last .rev-disc::after{content:\"\";position:absolute;left:38%;top:38%;width:24%;height:24%;border-radius:50%;background:var(--b)}",
  ".rev-cell.is-w.is-last .rev-disc::after{background:var(--f)}",
  ".rev-confirm,.rev-result{display:none;border:3px solid var(--f);margin-top:.75rem}",
  ".rev-confirm.is-open,.rev-result.is-open{display:block}",
  ".rev-confirm{padding:.75rem}",
  ".rev-confirm p{margin:0;font-size:.875rem;color:var(--p)}",
  ".rev-confirm__row{display:grid;grid-template-columns:1fr 1fr;gap:.375rem;margin-top:.75rem}",
  ".rev-result__title{background:var(--f);color:var(--b);font-weight:700;padding:.5rem .75rem;font-size:1.125rem}",
  ".rev-result__stats{padding:.5rem .75rem;margin:0;font-family:var(--m);font-size:.875rem;border-bottom:1px solid var(--f);color:var(--p)}",
  ".rev-result__cta{display:block;padding:.625rem .75rem;color:var(--f)}",
  ".rev-msg{margin:.75rem 0 0;font-size:.875rem}",
  ".rev-note{margin:.375rem 0 0;font-size:.75rem;color:var(--p)}",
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

function mkButton(cls: string, text: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = cls;
  b.textContent = text;
  return b;
}

/** 徽章 = 小圆子图标 + 文字（文字节点单独持有，改数不重建图标） */
function mkBadge(pipCls: string): { badge: HTMLSpanElement; text: HTMLSpanElement } {
  const badge = document.createElement("span");
  badge.className = "rev-badge";
  const pip = document.createElement("span");
  pip.className = "rev-pip " + pipCls;
  const text = document.createElement("span");
  badge.appendChild(pip);
  badge.appendChild(text);
  return { badge: badge, text: text };
}

// 模块级可清理资源：幂等重挂载（契约 §3.3.3）时先释放上一份。
let activeTimer: ReturnType<typeof setInterval> | null = null;
let activeAiTimer: number | null = null;
let activeVisHandler: (() => void) | null = null;
let activeKeyHandler: ((ev: KeyboardEvent) => void) | null = null;

function teardownPrevious(): void {
  if (activeTimer !== null) {
    clearInterval(activeTimer);
    activeTimer = null;
  }
  if (activeAiTimer !== null) {
    clearTimeout(activeAiTimer);
    activeAiTimer = null;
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
 * opts.seed 为外部注入种子（预留每日挑战通道）；本游戏 seeded=false，不消费。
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

  // ── 状态：先恢复存档（契约 §4.1 key：save1），无档才开新局 ──
  let difficulty: Difficulty = "easy";
  let seconds = 0;
  let moved = false; // 本局是否已有有效落子（随存档 st 位持久化）
  let finished = false; // 本局是否已终局（含「恢复即终局」）
  let showDots = true; // 合法位置小点提示
  let aiPending = false; // 电脑思考窗口：锁定输入
  let notice: 0 | 1 | 2 = 0; // 跳过提示：1=玩家被跳过 2=电脑被跳过（常驻到玩家下一手）
  let selected = -1; // 键盘光标格 idx
  let pendingDiff: Difficulty | null = null; // 待确认的换局难度

  const saved = load<SavePayload>(SLUG, SAVE_KEY);
  let restored: GameState | null = null;
  let savedSec = 0;
  let savedStarted = false;
  let savedDots = true;
  if (saved && typeof saved === "object" && typeof saved.s === "string" && typeof saved.sec === "number") {
    const parsed = deserialize(saved.s); // 严格校验：损坏一律 null → 开新局
    if (parsed) {
      restored = parsed;
      savedSec = saved.sec >= 0 && isFinite(saved.sec) ? Math.floor(saved.sec) : 0;
      savedStarted = saved.st === true;
      savedDots = saved.dots !== false;
    }
  }

  let machine: ReturnType<typeof createState<GameState>>;
  if (restored) {
    // §4.4：载入存档用 replace 语义——直接以 restored 重建 machine（尚未挂订阅，无通知泄漏）；
    // undo 栈不随存档恢复（契约决策⑤）
    machine = createState<GameState>(restored);
    difficulty = restored.difficulty;
    seconds = savedSec;
    moved = savedStarted;
    showDots = savedDots;
    finished = restored.status !== "playing"; // 恢复即终局：只展示结果，不上报 complete
    if (moved) session.resume(); // 本局在先前会话已开局：同局不重复报 game_start
    if (finished) remove(SLUG, SAVE_KEY); // 终局存档不再保留（下次进入开新局）
    else notice = restored.passed;
  } else {
    machine = createState<GameState>(newGame({ difficulty: difficulty }));
  }

  // ── 一次性建 DOM（render 全权创建与持有交互 DOM，§6；禁 innerHTML，§10.4）──
  const wrap = document.createElement("div");
  wrap.className = "rev-wrap";

  // 难度段选（单选行，选中态黑底反转）
  const seg = document.createElement("div");
  seg.className = "rev-seg";
  seg.setAttribute("role", "group");
  const segKeys: HTMLButtonElement[] = [];
  for (let i = 0; i < DIFFICULTIES.length; i++) {
    const key = document.createElement("button");
    key.type = "button";
    key.className = "rev-btn";
    key.setAttribute("data-diff", DIFFICULTIES[i]);
    key.textContent = diffLabel(WORDS, DIFFICULTIES[i]);
    seg.appendChild(key);
    segKeys.push(key);
  }

  // 状态行：计时 + 步数
  const statusTime = document.createElement("span");
  const statusMoves = document.createElement("span");
  const status = document.createElement("div");
  status.className = "rev-status";
  status.appendChild(statusTime);
  status.appendChild(statusMoves);

  // 回合行：双方子数徽章（当前回合 3px 粗框）+ 状态文字
  const turnRow = document.createElement("div");
  turnRow.className = "rev-turnrow";
  const badges = document.createElement("span");
  badges.className = "rev-badges";
  const black = mkBadge("is-b");
  const white = mkBadge("is-w");
  badges.appendChild(black.badge);
  badges.appendChild(white.badge);
  const stateText = document.createElement("span");
  stateText.className = "rev-state";
  turnRow.appendChild(badges);
  turnRow.appendChild(stateText);

  // 跳过提示（无合法步自动跳过时的可见文案）
  const skipBox = document.createElement("p");
  skipBox.className = "rev-skip";
  skipBox.setAttribute("role", "status");

  // 8×8 棋盘（role=grid；每格一个 button，整格可点）
  const board = document.createElement("div");
  board.className = "rev-board";
  const square = document.createElement("div");
  square.className = "rev-sq";
  const grid = document.createElement("div");
  grid.className = "rev-grid";
  grid.setAttribute("role", "grid");
  const cells: HTMLButtonElement[] = [];
  for (let idx = 0; idx < CELLS; idx++) {
    const cell = document.createElement("button");
    cell.type = "button";
    cell.className = "rev-cell";
    cell.setAttribute("data-idx", String(idx));
    const disc = document.createElement("span");
    disc.className = "rev-disc";
    const dot = document.createElement("span");
    dot.className = "rev-dot";
    cell.appendChild(disc);
    cell.appendChild(dot);
    grid.appendChild(cell);
    cells.push(cell);
  }
  square.appendChild(grid);
  board.appendChild(square);

  // 功能键：Undo | Hints | New Game
  const tools = document.createElement("div");
  tools.className = "rev-tools";
  const undoBtn = mkButton("rev-btn", WORDS.undo);
  const hintsBtn = mkButton("rev-btn", WORDS.hintsOn);
  hintsBtn.setAttribute("aria-pressed", "true");
  const newBtn = mkButton("rev-btn", WORDS.newGame);
  tools.appendChild(undoBtn);
  tools.appendChild(hintsBtn);
  tools.appendChild(newBtn);

  // 新局确认（内联，无 showModal 依赖，老 WebKit 安全）
  const confirmBox = document.createElement("div");
  confirmBox.className = "rev-confirm";
  const confirmText = document.createElement("p");
  confirmText.textContent = WORDS.confirm;
  const confirmRow = document.createElement("div");
  confirmRow.className = "rev-confirm__row";
  const confirmOk = mkButton("rev-btn", WORDS.ok);
  const confirmCancel = mkButton("rev-btn", WORDS.cancel);
  confirmRow.appendChild(confirmOk);
  confirmRow.appendChild(confirmCancel);
  confirmBox.appendChild(confirmText);
  confirmBox.appendChild(confirmRow);

  // 终局面板（title + stats + 导流 CTA）
  const resultTitle = document.createElement("div");
  resultTitle.className = "rev-result__title";
  const resultStats = document.createElement("p");
  resultStats.className = "rev-result__stats";
  const resultCta = document.createElement("a");
  resultCta.className = "rev-result__cta";
  resultCta.setAttribute("rel", "noopener");
  const resultBox = document.createElement("div");
  resultBox.className = "rev-result";
  resultBox.setAttribute("role", "status");
  resultBox.appendChild(resultTitle);
  resultBox.appendChild(resultStats);
  resultBox.appendChild(resultCta);

  const msg = document.createElement("p");
  msg.className = "rev-msg";
  msg.textContent = WORDS.howTo;
  const note = document.createElement("p");
  note.className = "rev-note";
  note.textContent = WORDS.progressSaved;

  wrap.appendChild(seg);
  wrap.appendChild(status);
  wrap.appendChild(turnRow);
  wrap.appendChild(skipBox);
  wrap.appendChild(board);
  wrap.appendChild(tools);
  wrap.appendChild(confirmBox);
  wrap.appendChild(resultBox);
  wrap.appendChild(msg);
  wrap.appendChild(note);
  root.appendChild(wrap);

  // ── 计时（§6：setInterval 自持、visibilitychange 对齐、不写入 logic state）──
  // 首次有效落子才起表（落地读说明不计时）；恢复的进行中局从原秒数续计。
  let startedAt = 0;
  let clockOn = false;
  let lastSavedSec = seconds;
  let lastTimeShown = -1;
  let lastMovesShown = -1;
  let lastBlackShown = -1;
  let lastWhiteShown = -1;
  let lastStateShown = "";

  function renderTime(): void {
    if (seconds === lastTimeShown) return;
    statusTime.textContent = WORDS.timeLabel + " " + fmtTime(seconds);
    lastTimeShown = seconds;
  }

  function tick(): void {
    seconds = ((Date.now() - startedAt) / 1000) | 0;
    renderTime();
    if (seconds - lastSavedSec >= 15) {
      // 计时不入 logic state，随存档存 sec（§5.2）；tick 侧 15s 节流落盘
      lastSavedSec = seconds;
      persist();
    }
  }

  function startClock(): void {
    if (clockOn || finished) return;
    clockOn = true;
    startedAt = Date.now() - seconds * 1000;
    if (activeTimer === null) activeTimer = setInterval(tick, 1000);
  }

  function stopClock(): void {
    if (activeTimer !== null) {
      clearInterval(activeTimer);
      activeTimer = null;
    }
    if (!clockOn) return;
    clockOn = false;
    seconds = ((Date.now() - startedAt) / 1000) | 0;
    renderTime();
  }

  function onVisibility(): void {
    if (document.hidden) {
      if (activeTimer !== null) {
        // 后台不计入用时（墨水屏设备省电 + 用时公平）
        clearInterval(activeTimer);
        activeTimer = null;
        seconds = ((Date.now() - startedAt) / 1000) | 0;
        renderTime();
        persist();
      }
    } else if (clockOn && !finished && activeTimer === null) {
      startedAt = Date.now() - seconds * 1000;
      activeTimer = setInterval(tick, 1000);
    }
  }
  document.addEventListener("visibilitychange", onVisibility);
  activeVisHandler = onVisibility;

  // ── 存档（§5.2 组装归 render/index 层）──
  function persist(): void {
    const s = machine.get();
    if (s.status !== "playing") return; // 终局在 finishGame 清档
    lastSavedSec = seconds;
    save<SavePayload>(SLUG, SAVE_KEY, {
      s: serialize(s),
      sec: seconds,
      st: moved,
      dots: showDots,
    });
  }

  // ── 状态文字（回合/结果；判断已在 logic 完成）──
  function stateLabel(s: GameState): string {
    if (s.status === "won") return s.winner === 1 ? WORDS.youWin : WORDS.computerWins;
    if (s.status === "draw") return WORDS.draw;
    return s.turn === 1 ? WORDS.yourMove : WORDS.computerTurn;
  }

  function cellLabel(idx: number, v: number): string {
    return (
      WORDS.row +
      " " +
      (((idx / SIZE) | 0) + 1) +
      ", " +
      WORDS.column +
      " " +
      ((idx % SIZE) + 1) +
      ": " +
      (v === 1 ? WORDS.black : v === 2 ? WORDS.white : WORDS.empty)
    );
  }

  /** 跳过提示（notice 为 render 态：玩家被跳过的提示要留到玩家下一手才清） */
  function renderNotice(s: GameState): void {
    const open = notice !== 0 && s.status === "playing";
    skipBox.classList.toggle("is-open", open);
    if (open) {
      const text = notice === 1 ? WORDS.skipYou : WORDS.skipComputer;
      if (skipBox.textContent !== text) skipBox.textContent = text;
    }
  }

  // ── 最小脏区 patch（§6：只改 classList/textContent/aria-label）──
  function patch(s: GameState): void {
    const playing = s.status === "playing";
    const myTurn = playing && s.turn === 1;
    const legal: Record<number, boolean> = {};
    if (showDots && myTurn) {
      const list = legalMoves(s);
      for (let i = 0; i < list.length; i++) legal[list[i]] = true;
    }

    for (let idx = 0; idx < CELLS; idx++) {
      const el = cells[idx];
      const v = s.board[idx];
      el.classList.toggle("is-b", v === 1);
      el.classList.toggle("is-w", v === 2);
      el.classList.toggle("is-legal", legal[idx] === true);
      el.classList.toggle("is-last", idx === s.last);
      el.classList.toggle("is-cur", idx === selected);
      const label = cellLabel(idx, v);
      if (el.getAttribute("aria-label") !== label) el.setAttribute("aria-label", label);
    }

    // 双方子数 + 当前回合（终局保留胜方粗框；平局双方无框）
    const blackCount = discCount(s.board, 1);
    const whiteCount = discCount(s.board, 2);
    if (blackCount !== lastBlackShown) {
      black.text.textContent = WORDS.you + " " + blackCount;
      lastBlackShown = blackCount;
    }
    if (whiteCount !== lastWhiteShown) {
      white.text.textContent = WORDS.computer + " " + whiteCount;
      lastWhiteShown = whiteCount;
    }
    black.badge.classList.toggle("is-turn", playing ? s.turn === 1 : s.winner === 1);
    white.badge.classList.toggle("is-turn", playing ? s.turn === 2 : s.winner === 2);

    const label = stateLabel(s);
    if (label !== lastStateShown) {
      stateText.textContent = label;
      lastStateShown = label;
    }

    if (s.moves !== lastMovesShown) {
      statusMoves.textContent = WORDS.movesLabel + " " + s.moves;
      lastMovesShown = s.moves;
    }
    renderTime();

    for (let i = 0; i < segKeys.length; i++) {
      segKeys[i].classList.toggle("is-on", DIFFICULTIES[i] === s.difficulty);
    }
    undoBtn.disabled = finished || !machine.canUndo();
    hintsBtn.disabled = finished;
    const hintsText = showDots ? WORDS.hintsOn : WORDS.hintsOff;
    if (hintsBtn.textContent !== hintsText) hintsBtn.textContent = hintsText;

    confirmBox.classList.toggle("is-open", pendingDiff !== null);
    resultBox.classList.toggle("is-open", !playing);
    renderNotice(s);

    // 终局判定只走 logic（§5.3）；面板在 finishGame() 填充
    if (!finished && !playing) finishGame(s);
  }

  // ── 终局（成绩 + 导流 CTA；文案取自页面 content JSON 的 DOM 通道）──
  function resolveCta(): { href: string; label: string } {
    const el = document.querySelector("a[data-egames-cta]");
    if (el) {
      const href = el.getAttribute("href");
      if (href) return { href: href, label: el.textContent || FALLBACK_CTA.label };
    }
    return FALLBACK_CTA;
  }

  function showResult(s: GameState): void {
    resultTitle.textContent = stateLabel(s);
    resultStats.textContent =
      diffLabel(WORDS, s.difficulty) +
      " · " +
      WORDS.timeLabel +
      " " +
      fmtTime(seconds) +
      " · " +
      WORDS.movesLabel +
      " " +
      s.moves +
      " · " +
      discCount(s.board, 1) +
      "–" +
      discCount(s.board, 2);
    const cta = resolveCta();
    resultCta.setAttribute("href", cta.href);
    resultCta.textContent = cta.label;
  }

  function finishGame(s: GameState): void {
    finished = true;
    stopClock();
    // result 按玩家视角：黑多 win / 白多 lose / 持平 complete；带难度、用时与步数
    const result: GameResult = s.winner === 1 ? "win" : s.winner === 2 ? "lose" : "complete";
    session.complete(result, { difficulty: s.difficulty, duration_s: seconds, moves: s.moves });
    remove(SLUG, SAVE_KEY); // 完局清档（下次进入开新局）
    showResult(s);
    undoBtn.disabled = true;
    hintsBtn.disabled = true;
  }

  // ── 电脑回合（延后落子，期间锁定输入）──
  function scheduleAi(): void {
    if (activeAiTimer !== null) return;
    aiPending = true;
    activeAiTimer = window.setTimeout(runAi, AI_DELAY_MS);
  }

  function runAi(): void {
    activeAiTimer = null;
    aiPending = false;
    const s = machine.get();
    if (s.status !== "playing" || s.turn !== 2) {
      patch(s);
      return;
    }
    let idx = bestMove(s, s.difficulty);
    if (idx < 0 || !isLegalMove(s, idx)) {
      // 兜底：AI 异常时取首个合法步，绝不让对局卡在电脑回合
      const list = legalMoves(s);
      idx = list.length > 0 ? list[0] : -1;
    }
    if (idx < 0) {
      patch(s);
      return;
    }
    const next = applyMove(s, idx);
    if (next === s) {
      patch(s);
      return;
    }
    // 跳过提示：玩家被跳过（电脑连下）→ 提示留到玩家下一手；否则按新局面刷新
    if (next.passed !== 0) notice = next.passed;
    else if (notice !== 1) notice = 0;
    machine.commit(next);
    if (next.status === "playing" && next.turn === 2) scheduleAi(); // 玩家无步：电脑继续
  }

  // ── 玩家落子（合法性判断全走 logic；no-op 不入 undo 栈）──
  function playAt(idx: number): void {
    if (aiPending || finished || pendingDiff !== null) return;
    const s = machine.get();
    if (s.status !== "playing" || s.turn !== 1) return;
    const next = applyMove(s, idx);
    if (next === s) return;
    moved = true;
    session.start({ difficulty: s.difficulty }); // 首次有效落子 = 开局（同一局只报一次）
    startClock();
    notice = next.passed; // 0，或 2（电脑无步被跳过）
    machine.commit(next);
    if (next.status === "playing" && next.turn === 2) scheduleAi();
  }

  // ── 悔棋一轮：回退电脑应手（可能连下多手）+ 玩家那一手 ──
  function undoRound(): void {
    if (finished || aiPending || pendingDiff !== null || !machine.canUndo()) return;
    for (let guard = 0; guard < 8 && machine.canUndo(); guard++) {
      const prev = machine.undo(); // prev.turn = 刚被撤销那一手的落子方
      if (prev === null || prev.turn === 1) break;
    }
    const s = machine.get();
    notice = s.status === "playing" ? s.passed : 0;
    renderNotice(s);
    // 极端路径（栈里只有电脑的手）撤完停在电脑回合：让它补走
    if (s.status === "playing" && s.turn === 2) scheduleAi();
  }

  function toggleHints(): void {
    if (finished || pendingDiff !== null) return;
    showDots = !showDots;
    hintsBtn.setAttribute("aria-pressed", showDots ? "true" : "false");
    patch(machine.get());
    persist();
  }

  // ── 换局（新游戏/切难度共用；有进度先确认，防误触丢局）──
  function bindMachine(m: ReturnType<typeof createState<GameState>>): void {
    m.onChange(patch);
    m.onChange(persist);
  }

  function startNew(d: Difficulty): void {
    difficulty = d;
    session.restart({ difficulty: d }); // 局内重开/换难度：报 restart 并重置单局标记
    if (activeAiTimer !== null) {
      clearTimeout(activeAiTimer);
      activeAiTimer = null;
    }
    aiPending = false;
    machine = createState<GameState>(newGame({ difficulty: d }));
    stopClock();
    seconds = 0;
    lastSavedSec = 0;
    finished = false;
    moved = false;
    notice = 0;
    selected = -1;
    pendingDiff = null;
    bindMachine(machine);
    patch(machine.get());
    persist(); // 新局立即落档：刷新后回到这一局，而不是上一局
  }

  function requestNew(d: Difficulty): void {
    if (pendingDiff !== null) return;
    const s = machine.get();
    // 「有进度」= 本局已有有效落子（恢复的存档 undo 栈为空，靠 moves 判定）
    if (!finished && (machine.canUndo() || s.moves > 0)) {
      pendingDiff = d;
      patch(s);
    } else {
      startNew(d);
    }
  }

  // ── 交互绑定（click + keydown；禁 Pointer Events，§6）──
  function findCellNode(from: Node | null): HTMLElement | null {
    // 不用 Element.closest（ES2016+ 黑名单，§10.8）：手动向上找带 data-idx 的节点
    for (let n = from; n && n !== wrap; n = n.parentNode) {
      const el = n as HTMLElement;
      if (typeof el.getAttribute === "function" && el.getAttribute("data-idx") !== null) {
        return el;
      }
    }
    return null;
  }

  grid.addEventListener("click", (ev) => {
    const node = findCellNode(ev.target as Node | null);
    if (!node) return;
    playAt(parseInt(node.getAttribute("data-idx") || "-1", 10));
  });

  seg.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const d = target.getAttribute("data-diff") as Difficulty | null;
    if (!d || d === machine.get().difficulty) return;
    requestNew(d);
  });

  undoBtn.addEventListener("click", undoRound);
  hintsBtn.addEventListener("click", toggleHints);
  newBtn.addEventListener("click", () => {
    requestNew(machine.get().difficulty);
  });

  confirmOk.addEventListener("click", () => {
    if (pendingDiff !== null) startNew(pendingDiff);
  });
  confirmCancel.addEventListener("click", () => {
    pendingDiff = null;
    patch(machine.get());
  });

  // 物理键盘（可选快捷键；howToPlay 已写明方向键/Enter/空格/U/H/N）
  function onKeyDown(ev: KeyboardEvent): void {
    if (pendingDiff !== null) return;
    const k = ev.key;
    if (k === "ArrowUp" || k === "ArrowDown" || k === "ArrowLeft" || k === "ArrowRight") {
      ev.preventDefault();
      const base = selected < 0 ? 27 : selected; // 无光标时从盘心开始
      let r = (base / SIZE) | 0;
      let c = base % SIZE;
      if (k === "ArrowUp") r = r > 0 ? r - 1 : 0;
      if (k === "ArrowDown") r = r < SIZE - 1 ? r + 1 : SIZE - 1;
      if (k === "ArrowLeft") c = c > 0 ? c - 1 : 0;
      if (k === "ArrowRight") c = c < SIZE - 1 ? c + 1 : SIZE - 1;
      selected = r * SIZE + c;
      patch(machine.get());
      cells[selected].focus();
      return;
    }
    if (k === "Enter" || k === " ") {
      // 焦点在光标格上才接管；焦点在工具按钮上时交给按钮自身的 click
      if (selected >= 0 && document.activeElement === cells[selected]) {
        ev.preventDefault();
        playAt(selected);
      }
      return;
    }
    if (k === "u" || k === "U") {
      undoRound();
    } else if (k === "h" || k === "H") {
      toggleHints();
    } else if (k === "n" || k === "N") {
      requestNew(machine.get().difficulty);
    }
  }
  document.addEventListener("keydown", onKeyDown);
  activeKeyHandler = onKeyDown;

  // ── 订阅（onChange：render patch + 存档两条独立订阅）──
  bindMachine(machine);

  patch(machine.get());
  if (finished) {
    showResult(machine.get()); // 恢复即终局：只展示，不上报 complete
  } else {
    if (restored && moved) startClock(); // 恢复的进行中局：从原秒数续计
    const s = machine.get();
    // 存档停在电脑回合（刷新恰好落在思考窗口）：补走
    if (s.status === "playing" && s.turn === 2) scheduleAi();
  }
}
