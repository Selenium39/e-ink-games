/**
 * solitaire/render — DOM patch 渲染层（契约 §5.3 / §6）。
 *
 * 与 logic 的边界：一切"这步是否合法/是否赢了"的判断只调 logic.ts 导出函数；
 * 本文件仅持有纯 UI 状态（选中、提示高亮、计时、换局确认）并做最小脏区 patch
 * （按牌堆签名对比，只有内容变了的牌堆才重建子节点；禁 innerHTML 全量重绘）。
 *
 * 交互（纯点选，不依赖拖拽）：
 *   - 点明牌选中：牌与压在它上面的整串一起反色（黑底白字）；再点目标列/回收堆移动；
 *   - 点已选中的同一张牌 = 取消选中；点非法目标 = 改选被点的牌（若是可选中的明牌）；
 *   - 同一张牌 450ms 内连点两次 = 自动送回收堆（不依赖 dblclick 事件，触屏/老 WebKit 通用）；
 *   - 点翻牌堆 = 翻牌（draw-1 / draw-3）；翻完再点 = 废牌堆整堆翻回（循环不限次数）；
 *   - 键盘（可选）：U 撤销 / H 提示 / D 翻牌 / N 新游戏。
 *
 * 墨水屏可读性：牌面点数大字号 + 内联 SVG 花色（不依赖字体是否含 ♠♥♣♦）；
 * 红黑不靠颜色——黑桃/梅花实心、红桃/方块空心描边；选中/提示 = 黑底白字反转；
 * 明牌每张露出 44px 可点区域，暗牌只露一条；牌背为黑底白色虚线框。
 *
 * 埋点（src/lib/track.ts）：首次有效操作 game_start；四堆集满 game_complete
 * （result=win，带 duration_s 与 moves）；局内重开/换档 game_restart。
 * 存档恢复的局用 session.resume() 标记"已开局"，同局不重复报 start。
 *
 * 本地化通道（2026-09 16 语言）：页面 SSG 把 ui-words.json 对应语言节写进
 * #game-root 的 data-egames-words 属性，mount 时与 words.en.ts 的 EN_WORDS 浅合并。
 */
import {
  applyMove,
  deserialize,
  drawFromStock,
  findHint,
  foundationMove,
  isFaceUp,
  isWon,
  newGame,
  rankLabel,
  rankOf,
  serialize,
  suitOf,
  COLUMN_COUNT,
  DIFFICULTIES,
  type Card,
  type Difficulty,
  type GameState,
  type Hint,
  type SourceKind,
} from "./logic";
import { diffLabel, mergeWords, readWords } from "../_engine/i18n";
import { createState } from "../_engine/state";
import { load, remove, save } from "../_engine/storage";
import { createGameSession } from "../../lib/track";
import { EN_WORDS } from "./words.en";

/** 与 index.ts 的 SLUG 保持一致 */
const SLUG = "solitaire";

/** 存档槽（契约 §4.1：save1 = 主存档槽） */
const SAVE_KEY = "save1";

/** 连点两次判定窗口（ms）——自实现双击，不依赖 dblclick 事件 */
const DOUBLE_TAP_MS = 450;

/** 存档载荷（契约 §5.2：{ s: logic 序列化串, sec: render 计时 }；st = 本局是否已开局） */
interface SavePayload {
  s: string;
  sec: number;
  st: boolean;
}

type PileKind = "stock" | "waste" | "foundation" | "tableau";

interface Slot {
  kind: PileKind;
  index: number;
  el: HTMLElement;
  /** 上次渲染的牌堆签名；相同则不重建（最小脏区） */
  sig: string;
  cards: HTMLButtonElement[];
}

interface Sel {
  from: SourceKind;
  fromIndex: number;
  cardIndex: number;
}

/** CTA 英文兜底（页面模板 promo 位有 data-egames-cta 时被 content 文案覆盖） */
const FALLBACK_CTA = {
  href: "https://e-ink.me",
  label: "Enjoying the game? Turn any web article into an EPUB for your Kindle — e-ink.me",
};

/** 游戏内文案（本地化：mount 时以 data-egames-words 注入词覆盖，见文件头） */
let WORDS: Record<string, string> = EN_WORDS;

// 花色图形：24×24 viewBox 内联 SVG 路径（0=黑桃 1=红桃 2=梅花 3=方块）。
// 红花色（奇数下标）渲染为空心描边，黑花色实心——墨水屏上不靠颜色也能区分。
const SVG_NS = "http://www.w3.org/2000/svg";
const SUIT_PATHS = [
  "M12 2C12 2 3 9 3 14.2C3 17 5.2 19 7.8 19C9.5 19 11 18.1 11.7 16.8L10.3 22H13.7L12.3 16.8C13 18.1 14.5 19 16.2 19C18.8 19 21 17 21 14.2C21 9 12 2 12 2Z",
  "M12 21C12 21 3 15 3 8.6C3 5.6 5.3 3.5 8 3.5C9.9 3.5 11.4 4.5 12 6C12.6 4.5 14.1 3.5 16 3.5C18.7 3.5 21 5.6 21 8.6C21 15 12 21 12 21Z",
  "M8 6.5A4 4 0 1 0 16 6.5A4 4 0 1 0 8 6.5ZM2.8 13.5A4 4 0 1 0 10.8 13.5A4 4 0 1 0 2.8 13.5ZM13.2 13.5A4 4 0 1 0 21.2 13.5A4 4 0 1 0 13.2 13.5ZM12 10L9.4 22H14.6Z",
  "M12 2L21 12L12 22L3 12Z",
];
/** aria-label 用的花色字符（红花色与牌面一致用空心符号） */
const SUIT_CHARS = ["♠", "♡", "♣", "♢"];

// 私有 CSS（契约决策④）：运行时一次性注入；无 animation/transition/hover（§10.2）；
// 1-bit 状态：选中/提示=黑底白字反转；颜色只用 --ink-* token（带字面量回退，
// 在 .sol-wrap 上收成 --f/--b/--p/--m 短别名以压体积）。
// 叠放：明牌后一张压住前一张、露出 2.75rem（44px 可点区），暗牌只露 1rem。
const CSS = [
  ".sol-wrap{--f:var(--ink-fg,#000);--b:var(--ink-bg,#fff);--p:var(--site-prose-fg,#333);--m:var(--ink-mono,ui-monospace,monospace);max-width:36rem;margin:0 auto}",
  ".sol-btn,.sol-card,.sol-slot{margin:0;font:inherit;color:var(--f);background:var(--b);cursor:pointer;-webkit-appearance:none;appearance:none}",
  ".sol-btn{min-height:44px;padding:.25rem;font-size:.875rem;border:1px solid var(--f)}",
  ".sol-btn.is-on{background:var(--f);color:var(--b);font-weight:700}",
  ".sol-btn[disabled]{border-style:dashed;cursor:default}",
  ".sol-seg{display:grid;grid-template-columns:1fr 1fr;gap:.375rem;margin:0 0 .75rem}",
  ".sol-tools,.sol-confirm__row{display:grid;gap:.375rem;margin-top:.75rem}",
  ".sol-tools{grid-template-columns:repeat(3,1fr)}",
  ".sol-confirm__row{grid-template-columns:1fr 1fr}",
  ".sol-status{display:flex;justify-content:space-between;font-family:var(--m);font-size:.875rem;border-bottom:1px solid var(--f);padding:.125rem 0 .375rem;margin-bottom:.75rem}",
  ".sol-top,.sol-tableau{display:grid;grid-template-columns:repeat(7,1fr);gap:.375rem;align-items:start}",
  ".sol-top{margin-bottom:.75rem}",
  ".sol-pile{position:relative;min-height:4.5rem}",
  ".sol-pile.is-target{outline:3px solid var(--f)}",
  ".sol-slot{position:absolute;left:0;right:0;top:0;height:4.5rem;box-sizing:border-box;padding:0;border:2px dashed var(--f);font-size:1rem;font-weight:700;display:flex;align-items:center;justify-content:center}",
  ".sol-slot--word{font-size:.75rem}",
  ".sol-card{position:relative;display:block;width:100%;height:4.5rem;box-sizing:border-box;padding:.125rem .25rem;border:2px solid var(--f);text-align:left;overflow:hidden}",
  ".sol-card.is-down + .sol-card{margin-top:-3.5rem}",
  ".sol-card.is-up + .sol-card{margin-top:-1.75rem}",
  ".sol-card.is-down{background:var(--f);cursor:default}",
  ".sol-card.is-sel,.sol-card.is-hint{background:var(--f);color:var(--b)}",
  ".sol-back{position:absolute;left:3px;right:3px;top:3px;bottom:3px;border:2px dashed var(--b)}",
  ".sol-count{position:absolute;left:0;right:0;top:1.5rem;text-align:center;font-size:1.125rem;font-weight:700;color:var(--b)}",
  ".sol-face{display:flex;align-items:center;gap:.25rem;font-size:1.25rem;font-weight:700;line-height:1.1}",
  ".sol-suit{width:1.125rem;height:1.125rem;flex:none;fill:currentColor}",
  ".sol-suit.is-red{fill:none;stroke:currentColor;stroke-width:2}",
  ".sol-suit--big{position:absolute;right:.375rem;bottom:.25rem;width:1.5rem;height:1.5rem}",
  ".sol-confirm,.sol-result{display:none;border:3px solid var(--f);margin-top:.75rem}",
  ".sol-confirm.is-open,.sol-result.is-open{display:block}",
  ".sol-confirm{padding:.75rem}",
  ".sol-confirm p{margin:0;font-size:.875rem;color:var(--p)}",
  ".sol-result__title{background:var(--f);color:var(--b);font-weight:700;padding:.5rem .75rem;font-size:1.125rem}",
  ".sol-result__stats{padding:.5rem .75rem;margin:0;font-family:var(--m);font-size:.875rem;border-bottom:1px solid var(--f);color:var(--p)}",
  ".sol-result__cta{display:block;padding:.625rem .75rem;color:var(--f)}",
  ".sol-msg{margin:.75rem 0 0;font-size:.875rem}",
  ".sol-note{margin:.375rem 0 0;font-size:.75rem;color:var(--p)}",
  "@media (max-width:420px){.sol-face{font-size:1rem}.sol-suit{width:.875rem;height:.875rem}}",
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

/** 花色 SVG（内联，零外部请求；红花色空心描边） */
function suitSvg(suit: number, cls: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", cls + (suit % 2 === 1 ? " is-red" : ""));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", SUIT_PATHS[suit]);
  svg.appendChild(path);
  return svg;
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
 * opts.seed 为外部注入种子（预留每日挑战通道）；缺省不传——newGame 内部用 Date.now() 洗牌。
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

  // ── 状态：先恢复存档（契约 §4.1 key：save1），无档才发新牌 ──
  let difficulty: Difficulty = "draw-1";
  let seconds = 0;
  let won = false;
  let moved = false; // 本局是否已有有效操作（随存档 st 位持久化）
  let sel: Sel | null = null;
  let hint: Hint = null;
  let msgText = "";
  let pendingDiff: Difficulty | null = null; // 待确认的换局难度
  let lastKey = "";
  let lastAt = 0;

  const saved = load<SavePayload>(SLUG, SAVE_KEY);
  let restored: GameState | null = null;
  let savedSec = 0;
  let savedStarted = false;
  if (saved && typeof saved.s === "string" && typeof saved.sec === "number") {
    const parsed = deserialize(saved.s);
    if (parsed) {
      restored = parsed;
      savedSec = saved.sec >= 0 && isFinite(saved.sec) ? Math.floor(saved.sec) : 0;
      savedStarted = saved.st === true;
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
    if (moved) session.resume(); // 本局在先前会话已开局：同局不重复报 game_start
    won = isWon(restored); // 恢复即终局：只展示结果，不上报 complete
  } else {
    machine = createState<GameState>(
      newGame({ difficulty: difficulty, seed: opts ? opts.seed : undefined }),
    );
  }

  // ── 一次性建 DOM（render 全权创建与持有交互 DOM，§6；禁 innerHTML，§10.4）──
  const wrap = document.createElement("div");
  wrap.className = "sol-wrap";

  // 难度段选（单选行，选中态黑底反转）
  const seg = document.createElement("div");
  seg.className = "sol-seg";
  seg.setAttribute("role", "group");
  const segKeys: HTMLButtonElement[] = [];
  for (let i = 0; i < DIFFICULTIES.length; i++) {
    const key = document.createElement("button");
    key.type = "button";
    key.className = "sol-btn";
    key.setAttribute("data-diff", DIFFICULTIES[i]);
    key.textContent = diffLabel(WORDS, DIFFICULTIES[i]);
    seg.appendChild(key);
    segKeys.push(key);
  }

  // 状态行：计时 + 步数
  const statusTime = document.createElement("span");
  const statusMoves = document.createElement("span");
  const status = document.createElement("div");
  status.className = "sol-status";
  status.appendChild(statusTime);
  status.appendChild(statusMoves);

  // 牌堆槽位：0=stock 1=waste 2-5=foundation 6-12=tableau
  const topRow = document.createElement("div");
  topRow.className = "sol-top";
  const tableauRow = document.createElement("div");
  tableauRow.className = "sol-tableau";
  const slots: Slot[] = [];
  function addSlot(kind: PileKind, index: number, parent: HTMLElement): void {
    const el = document.createElement("div");
    el.className = "sol-pile";
    parent.appendChild(el);
    slots.push({ kind: kind, index: index, el: el, sig: "", cards: [] });
  }
  addSlot("stock", 0, topRow);
  addSlot("waste", 0, topRow);
  topRow.appendChild(document.createElement("div")); // 翻牌堆与回收堆之间的空位
  for (let f = 0; f < 4; f++) addSlot("foundation", f, topRow);
  for (let c = 0; c < COLUMN_COUNT; c++) addSlot("tableau", c, tableauRow);

  function slotIndexOf(kind: string, index: number): number {
    if (kind === "stock") return 0;
    if (kind === "waste") return 1;
    if (kind === "foundation") return 2 + index;
    return 6 + index;
  }

  // 功能键：Undo | Hint | New Game
  const tools = document.createElement("div");
  tools.className = "sol-tools";
  const undoBtn = mkButton("sol-btn", WORDS.undo);
  const hintBtn = mkButton("sol-btn", WORDS.hint);
  const newBtn = mkButton("sol-btn", WORDS.newGame);
  tools.appendChild(undoBtn);
  tools.appendChild(hintBtn);
  tools.appendChild(newBtn);

  // 新局确认（内联，无 showModal 依赖，老 WebKit 安全）
  const confirmBox = document.createElement("div");
  confirmBox.className = "sol-confirm";
  const confirmText = document.createElement("p");
  confirmText.textContent = WORDS.confirm;
  const confirmRow = document.createElement("div");
  confirmRow.className = "sol-confirm__row";
  const confirmOk = mkButton("sol-btn", WORDS.ok);
  const confirmCancel = mkButton("sol-btn", WORDS.cancel);
  confirmRow.appendChild(confirmOk);
  confirmRow.appendChild(confirmCancel);
  confirmBox.appendChild(confirmText);
  confirmBox.appendChild(confirmRow);

  // 终局面板（title + stats + 导流 CTA）
  const resultTitle = document.createElement("div");
  resultTitle.className = "sol-result__title";
  resultTitle.textContent = WORDS.won;
  const resultStats = document.createElement("p");
  resultStats.className = "sol-result__stats";
  const resultCta = document.createElement("a");
  resultCta.className = "sol-result__cta";
  resultCta.setAttribute("rel", "noopener");
  const resultBox = document.createElement("div");
  resultBox.className = "sol-result";
  resultBox.setAttribute("role", "status");
  resultBox.appendChild(resultTitle);
  resultBox.appendChild(resultStats);
  resultBox.appendChild(resultCta);

  const msg = document.createElement("p");
  msg.className = "sol-msg";
  msg.setAttribute("role", "status");
  const note = document.createElement("p");
  note.className = "sol-note";
  note.textContent = WORDS.progressSaved;

  wrap.appendChild(seg);
  wrap.appendChild(status);
  wrap.appendChild(topRow);
  wrap.appendChild(tableauRow);
  wrap.appendChild(tools);
  wrap.appendChild(confirmBox);
  wrap.appendChild(resultBox);
  wrap.appendChild(msg);
  wrap.appendChild(note);
  root.appendChild(wrap);

  // ── 计时（§6：setInterval 自持、visibilitychange 对齐、不写入 logic state）──
  // 首次有效操作才起表（落地读说明不计时）；恢复的进行中局从原秒数续计。
  let startedAt = 0;
  let clockOn = false;
  let lastSavedSec = seconds;
  let lastTimeShown = -1;
  let lastMovesShown = -1;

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
    if (clockOn || won) return;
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
    } else if (clockOn && !won && activeTimer === null) {
      startedAt = Date.now() - seconds * 1000;
      activeTimer = setInterval(tick, 1000);
    }
  }
  document.addEventListener("visibilitychange", onVisibility);
  activeVisHandler = onVisibility;

  // ── 存档（§5.2 组装归 render/index 层）──
  function persist(): void {
    if (won) return;
    lastSavedSec = seconds;
    save<SavePayload>(SLUG, SAVE_KEY, {
      s: serialize(machine.get()),
      sec: seconds,
      st: moved,
    });
  }

  function persistOnChange(): void {
    persist();
  }

  // ── 牌堆渲染（按签名最小脏区：只有内容变了的牌堆才重建子节点）──
  function createCard(
    slot: Slot,
    c: Card,
    cardIndex: number,
    stockCount: number,
  ): HTMLButtonElement {
    const el = document.createElement("button");
    el.type = "button";
    const up = isFaceUp(c);
    el.className = "sol-card " + (up ? "is-up" : "is-down");
    el.setAttribute("data-pile", slot.kind);
    el.setAttribute("data-index", String(slot.index));
    el.setAttribute("data-card", String(cardIndex));
    if (!up) {
      const back = document.createElement("span");
      back.className = "sol-back";
      el.appendChild(back);
      if (slot.kind === "stock") {
        const n = document.createElement("span");
        n.className = "sol-count";
        n.textContent = String(stockCount);
        el.appendChild(n);
      }
      el.setAttribute(
        "aria-label",
        slot.kind === "stock" ? WORDS.stock + " " + stockCount : WORDS.faceDown,
      );
      return el;
    }
    const face = document.createElement("span");
    face.className = "sol-face";
    const rank = document.createElement("span");
    rank.textContent = rankLabel(rankOf(c));
    face.appendChild(rank);
    face.appendChild(suitSvg(suitOf(c), "sol-suit"));
    el.appendChild(face);
    el.appendChild(suitSvg(suitOf(c), "sol-suit sol-suit--big"));
    el.setAttribute("aria-label", rankLabel(rankOf(c)) + " " + SUIT_CHARS[suitOf(c)]);
    return el;
  }

  /** 空堆占位：桌面列标 K（提示空列只收 K），回收堆标花色，翻牌堆空则提示可翻回 */
  function createSlot(slot: Slot): HTMLButtonElement {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "sol-slot";
    el.setAttribute("data-pile", slot.kind);
    el.setAttribute("data-index", String(slot.index));
    el.setAttribute("data-card", "-1");
    if (slot.kind === "tableau") {
      el.textContent = "K";
      el.setAttribute("aria-label", WORDS.column + " " + (slot.index + 1));
    } else if (slot.kind === "foundation") {
      el.appendChild(suitSvg(slot.index, "sol-suit"));
      el.setAttribute("aria-label", WORDS.foundation + " " + SUIT_CHARS[slot.index]);
    } else if (slot.kind === "waste") {
      el.setAttribute("aria-label", WORDS.waste);
    } else {
      if (machine.get().waste.length > 0) {
        el.className = "sol-slot sol-slot--word";
        el.textContent = WORDS.redeal;
      }
      el.setAttribute("aria-label", WORDS.stock);
    }
    return el;
  }

  function renderSlot(slot: Slot, s: GameState): void {
    let cards: Card[];
    let sig: string;
    let firstIndex = 0;
    if (slot.kind === "tableau") {
      cards = s.tableau[slot.index];
      sig = cards.join(",");
    } else {
      const pile =
        slot.kind === "stock" ? s.stock : slot.kind === "waste" ? s.waste : s.foundations[slot.index];
      const t = pile.length > 0 ? pile[pile.length - 1] : -1;
      cards = t >= 0 ? [t] : [];
      firstIndex = pile.length - 1;
      // 翻牌堆牌背显示剩余张数；空翻牌堆的占位文案取决于废牌堆是否有牌
      sig =
        slot.kind === "stock"
          ? "s" + pile.length + (s.waste.length > 0 ? "w" : "")
          : String(t);
    }
    if (sig === slot.sig) return;
    slot.sig = sig;

    while (slot.el.firstChild) slot.el.removeChild(slot.el.firstChild);
    slot.cards = [];
    if (cards.length === 0) {
      slot.el.appendChild(createSlot(slot));
      return;
    }
    for (let i = 0; i < cards.length; i++) {
      const el = createCard(
        slot,
        cards[i],
        slot.kind === "tableau" ? i : firstIndex,
        slot.kind === "stock" ? s.stock.length : 0,
      );
      slot.el.appendChild(el);
      slot.cards.push(el);
    }
  }

  function markSource(from: SourceKind, fromIndex: number, cardIndex: number, cls: string): void {
    const kind = from === "w" ? "waste" : from === "f" ? "foundation" : "tableau";
    const slot = slots[slotIndexOf(kind, fromIndex)];
    if (from === "t") {
      for (let i = cardIndex; i < slot.cards.length; i++) slot.cards[i].classList.add(cls);
    } else if (slot.cards.length > 0) {
      slot.cards[0].classList.add(cls);
    }
  }

  /** 选中 / 提示标记（每次 patch 重算：先清后加，牌堆重建后也不会丢） */
  function applyMarks(): void {
    for (let k = 0; k < slots.length; k++) {
      const slot = slots[k];
      slot.el.classList.remove("is-target");
      for (let i = 0; i < slot.cards.length; i++) {
        slot.cards[i].classList.remove("is-sel");
        slot.cards[i].classList.remove("is-hint");
      }
    }
    if (sel) markSource(sel.from, sel.fromIndex, sel.cardIndex, "is-sel");
    if (hint === "draw") {
      slots[0].el.classList.add("is-target");
    } else if (hint) {
      markSource(hint.from, hint.fromIndex, hint.cardIndex, "is-hint");
      slots[slotIndexOf(hint.to, hint.toIndex)].el.classList.add("is-target");
    }
  }

  // ── 最小脏区 patch（§6：只改 textContent/classList/子节点，禁 innerHTML 全量重绘）──
  function patch(s: GameState): void {
    for (let k = 0; k < slots.length; k++) renderSlot(slots[k], s);
    applyMarks();

    for (let i = 0; i < segKeys.length; i++) {
      segKeys[i].classList.toggle("is-on", DIFFICULTIES[i] === difficulty);
    }
    if (s.moves !== lastMovesShown) {
      statusMoves.textContent = WORDS.movesLabel + " " + s.moves;
      lastMovesShown = s.moves;
    }
    renderTime();
    undoBtn.disabled = won || !machine.canUndo();
    confirmBox.classList.toggle("is-open", pendingDiff !== null);
    const text = msgText || WORDS.howTo;
    if (msg.textContent !== text) msg.textContent = text;

    // 终局判定只走 logic（§5.3）；面板在 finishGame() 展开
    if (!won && isWon(s)) finishGame(s);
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
    resultStats.textContent =
      diffLabel(WORDS, s.difficulty) +
      " · " +
      WORDS.timeLabel +
      " " +
      fmtTime(seconds) +
      " · " +
      WORDS.movesLabel +
      " " +
      s.moves;
    const cta = resolveCta();
    resultCta.setAttribute("href", cta.href);
    resultCta.textContent = cta.label;
    resultBox.classList.add("is-open");
  }

  function finishGame(s: GameState): void {
    won = true;
    stopClock();
    // 只报 win（无路可走不判负）；带用时与步数
    session.complete("win", { difficulty: s.difficulty, duration_s: seconds, moves: s.moves });
    remove(SLUG, SAVE_KEY); // 完局清档（下次进入开新局）
    showResult(s);
    undoBtn.disabled = true;
  }

  // ── 换局（新游戏/切难度共用；有进度先确认，防误触丢局）──
  function startNew(d: Difficulty): void {
    difficulty = d;
    session.restart({ difficulty: d }); // 局内重开/换难度：报 restart 并重置单局标记
    machine = createState<GameState>(
      newGame({ difficulty: d, seed: opts ? opts.seed : undefined }),
    );
    stopClock();
    seconds = 0;
    lastSavedSec = 0;
    won = false;
    moved = false;
    sel = null;
    hint = null;
    msgText = "";
    pendingDiff = null;
    resultBox.classList.remove("is-open");
    machine.onChange(patch);
    machine.onChange(persistOnChange);
    patch(machine.get());
    persist(); // 新局立即落档：刷新后回到这一局，而不是上一局
  }

  function requestNew(d: Difficulty): void {
    if (pendingDiff !== null) return;
    const s = machine.get();
    // 「有进度」= 本局已有有效操作（恢复的存档 undo 栈为空，靠 moves 判定）
    if (!won && (machine.canUndo() || s.moves > 0)) {
      pendingDiff = d;
      patch(s);
    } else {
      startNew(d);
    }
  }

  // ── 输入：一律先过 logic，no-op（原引用）不入 undo 栈（§5.3）──
  function commit(next: GameState): void {
    if (next === machine.get()) return;
    moved = true;
    session.start({ difficulty: difficulty }); // 首次有效操作 = 开局（同一局只报一次）
    sel = null;
    hint = null;
    startClock();
    machine.commit(next);
  }

  function doUndo(): void {
    if (won || pendingDiff !== null || !machine.canUndo()) return;
    sel = null;
    hint = null;
    msgText = "";
    machine.undo();
  }

  function showHint(): void {
    if (won || pendingDiff !== null) return;
    const h = findHint(machine.get());
    hint = h;
    sel = null;
    msgText = h === null ? WORDS.noMoves : h === "draw" ? WORDS.hintDraw : WORDS.hintMove;
    patch(machine.get());
  }

  function topIndexOf(s: GameState, kind: string, index: number): number {
    if (kind === "tableau") {
      const col = s.tableau[index];
      return col ? col.length - 1 : -1;
    }
    const pile =
      kind === "waste" ? s.waste : kind === "foundation" ? s.foundations[index] : s.stock;
    return pile && pile.length > 0 ? pile.length - 1 : -1;
  }

  function findPileNode(from: Node | null): HTMLElement | null {
    // 不用 Element.closest（ES2016+ 黑名单，§10.8）：手动向上找带 data-pile 的节点
    for (let n = from; n && n !== wrap; n = n.parentNode) {
      const el = n as HTMLElement;
      if (typeof el.getAttribute === "function" && el.getAttribute("data-pile") !== null) {
        return el;
      }
    }
    return null;
  }

  function onPileClick(kind: string, index: number, cardIndex: number): void {
    if (won || pendingDiff !== null) return;
    const s = machine.get();
    const key = kind + ":" + index + ":" + cardIndex;
    const now = Date.now();
    const isDouble = key === lastKey && now - lastAt < DOUBLE_TAP_MS;
    lastKey = key;
    lastAt = now;
    msgText = "";

    if (kind === "stock") {
      commit(drawFromStock(s));
      return;
    }

    const srcKind: SourceKind = kind === "waste" ? "w" : kind === "foundation" ? "f" : "t";
    const topIndex = topIndexOf(s, kind, index);

    // 连点两次：自动送回收堆（仅废牌堆顶牌 / 桌面列顶牌；不合法则按普通点击处理）
    if (isDouble && srcKind !== "f") {
      const auto = foundationMove(
        s,
        srcKind === "w" ? "w" : "t",
        srcKind === "t" ? index : -1,
        srcKind === "t" ? cardIndex : -1,
      );
      if (auto) {
        commit(applyMove(s, auto));
        return;
      }
    }

    // 已有选中：尝试把选中的牌移到被点的堆（规则判断全在 logic）
    if (sel && !(sel.from === srcKind && sel.fromIndex === index && sel.cardIndex === cardIndex)) {
      if (kind === "tableau") {
        const next = applyMove(s, {
          from: sel.from,
          to: "t",
          fromIndex: sel.fromIndex,
          cardIndex: sel.cardIndex,
          toIndex: index,
        });
        if (next !== s) {
          commit(next);
          return;
        }
      } else if (kind === "foundation" && sel.from !== "f") {
        const auto = foundationMove(s, sel.from, sel.fromIndex, sel.cardIndex);
        if (auto) {
          commit(applyMove(s, auto));
          return;
        }
      }
    }

    // 选中 / 切换选中 / 取消选中（桌面列任意明牌可选中，整串一起移动；废牌/回收堆只选顶牌）
    const selectable =
      cardIndex >= 0 &&
      (srcKind === "t"
        ? cardIndex < s.tableau[index].length && isFaceUp(s.tableau[index][cardIndex])
        : cardIndex === topIndex);
    if (selectable) {
      if (sel && sel.from === srcKind && sel.fromIndex === index && sel.cardIndex === cardIndex) {
        sel = null; // 再点同一张 = 取消选中
      } else {
        sel = {
          from: srcKind,
          fromIndex: srcKind === "t" ? index : -1,
          cardIndex: srcKind === "t" ? cardIndex : -1,
        };
      }
    } else {
      sel = null; // 点暗牌/空位且无法移动：取消选中
    }
    hint = null;
    patch(machine.get());
  }

  // ── 交互绑定（click + keydown；禁 Pointer Events，§6）──
  wrap.addEventListener("click", (ev) => {
    const node = findPileNode(ev.target as Node | null);
    if (!node) return;
    onPileClick(
      node.getAttribute("data-pile") || "",
      parseInt(node.getAttribute("data-index") || "0", 10),
      parseInt(node.getAttribute("data-card") || "-1", 10),
    );
  });

  seg.addEventListener("click", (ev) => {
    const target = ev.target as HTMLElement | null;
    if (!target) return;
    const d = target.getAttribute("data-diff") as Difficulty | null;
    if (!d || d === difficulty) return;
    requestNew(d);
  });

  undoBtn.addEventListener("click", doUndo);
  hintBtn.addEventListener("click", showHint);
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

  // 物理键盘（可选快捷键；howToPlay 已写明 U/H/D/N）
  function onKeyDown(ev: KeyboardEvent): void {
    if (won || pendingDiff !== null) return;
    const k = ev.key;
    if (k === "u" || k === "U") {
      doUndo();
    } else if (k === "h" || k === "H") {
      showHint();
    } else if (k === "d" || k === "D") {
      msgText = "";
      commit(drawFromStock(machine.get()));
    } else if (k === "n" || k === "N") {
      requestNew(difficulty);
    }
  }
  document.addEventListener("keydown", onKeyDown);
  activeKeyHandler = onKeyDown;

  // ── 订阅（onChange：render patch + 存档两条独立订阅）──
  machine.onChange(patch);
  machine.onChange(persistOnChange);

  patch(machine.get());
  if (won) {
    showResult(machine.get()); // 恢复即终局：只展示，不上报 complete
  } else if (restored) {
    startClock(); // 恢复的进行中局：从原秒数续计
  }
}
