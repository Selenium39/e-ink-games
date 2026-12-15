/**
 * solitaire/logic — Klondike 纸牌纯函数逻辑层（契约见仓库根《开发规约-游戏扩展框架.md》§5）。
 *
 * - 零 DOM、零 React、零第三方依赖；唯一 import 为 `_engine/rng`（注入随机源，§5.1）。
 * - 所有状态转移不可变：返回新 state、不改入参；no-op 时返回**原引用**（render diff 依据）。
 * - 参数非法（非法难度、状态结构不符）属编程错误：throw 让开发期暴露；
 *   唯一例外 `deserialize`：存档可能来自外部/旧版本，损坏一律返回 null，绝不抛。
 * - 随机全部来自 createRng（禁裸 Math.random，§10.6）：同 seed 必产出同一副牌。
 * - 语法 ES2020 以内，API 仅用 ES2015 白名单（打包 target es2015，不补 polyfill）。
 *
 * 规则口径（标准 Klondike）：
 * - 发牌：7 列，第 i 列 i 张（i=1..7），每列只有顶牌明牌；余 24 张作翻牌堆（stock）。
 * - 翻牌堆：draw-1 每次翻 1 张、draw-3 每次翻 3 张（不足 3 张则翻完剩余）；翻完可把
 *   废牌堆（waste）整堆翻回翻牌堆，顺序不变（原先最先翻出的牌仍在最上面），循环次数不限。
 * - 桌面列：红黑交替、点数降序叠放；空列只能放 K（可带其上整串明牌）。
 * - 回收堆（foundation）：按花色从 A 到 K 升序，四堆各 13 张即胜。
 * - 整串移动：选中某列某张明牌时，其上所有牌（必为明牌）一起移动。
 * - 移动后源列新露出的暗牌自动翻开。
 * - 无路可走不判负（玩家可撤销或开新局）。
 */

import { createRng } from '../_engine/rng';

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

export type Difficulty = 'draw-1' | 'draw-3';

/**
 * 牌编码：牌面 id = suit * 13 + (rank - 1)（0-51）；再加 FACE_UP(52) 表示正面朝上。
 * suit：0=黑桃 1=红桃 2=梅花 3=方块（奇数花色为红）。
 */
export type Card = number;

/** 移动来源：'w' 废牌堆顶牌 / 't' 桌面列 / 'f' 回收堆顶牌 */
export type SourceKind = 'w' | 't' | 'f';
/** 移动目标：'t' 桌面列 / 'f' 回收堆 */
export type TargetKind = 't' | 'f';

export interface Move {
  from: SourceKind;
  to: TargetKind;
  /** 源堆号：'t' 列号 0-6 / 'f' 回收堆号 0-3；'w' 恒 -1 */
  fromIndex: number;
  /** 't' 源列内要移动的起始牌下标（其上整串一起移动）；其余恒 -1 */
  cardIndex: number;
  /** 目标堆号：'t' 列号 0-6 / 'f' 回收堆号（= 被移动牌的花色） */
  toIndex: number;
}

/** 提示：一条可走的移动 / 该翻牌了 / 无路可走 */
export type Hint = Move | 'draw' | null;

export interface GameState {
  difficulty: Difficulty;
  /** 翻牌堆：全暗牌，末位为堆顶 */
  stock: Card[];
  /** 废牌堆：全明牌，末位为堆顶 */
  waste: Card[];
  /** 四个回收堆，下标 = 花色；全明牌，末位为堆顶 */
  foundations: Card[][];
  /** 七列桌面牌，末位为列顶；明牌恒为列尾的连续后缀 */
  tableau: Card[][];
  /** 已生效的步数（随撤销回退） */
  moves: number;
}

export const FACE_UP = 52;
export const SUIT_COUNT = 4;
export const RANK_COUNT = 13;
export const DECK_SIZE = 52;
export const COLUMN_COUNT = 7;
export const DIFFICULTIES: Difficulty[] = ['draw-1', 'draw-3'];

const RANK_LABELS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

// ---------------------------------------------------------------------------
// 牌面工具（纯函数）
// ---------------------------------------------------------------------------

/** 牌面 id（0-51），去掉明暗位 */
export function cardId(c: Card): number {
  return c >= FACE_UP ? c - FACE_UP : c;
}

export function isFaceUp(c: Card): boolean {
  return c >= FACE_UP;
}

export function suitOf(c: Card): number {
  return (cardId(c) / RANK_COUNT) | 0;
}

/** 点数 1-13（A=1，J=11，Q=12，K=13） */
export function rankOf(c: Card): number {
  return (cardId(c) % RANK_COUNT) + 1;
}

/** 红桃(1) / 方块(3) 为红 */
export function isRed(c: Card): boolean {
  return (suitOf(c) & 1) === 1;
}

export function rankLabel(rank: number): string {
  return RANK_LABELS[rank - 1] || '';
}

// ---------------------------------------------------------------------------
// 内部辅助
// ---------------------------------------------------------------------------

function assertState(s: GameState): void {
  if (s === null || typeof s !== 'object') {
    throw new Error('solitaire: state must be a GameState object');
  }
  if (DIFFICULTIES.indexOf(s.difficulty) === -1) {
    throw new Error('solitaire: unknown difficulty "' + String(s.difficulty) + '"');
  }
  if (
    !Array.isArray(s.stock) ||
    !Array.isArray(s.waste) ||
    !Array.isArray(s.foundations) ||
    s.foundations.length !== SUIT_COUNT ||
    !Array.isArray(s.tableau) ||
    s.tableau.length !== COLUMN_COUNT
  ) {
    throw new Error('solitaire: state fields are inconsistent');
  }
  if (typeof s.moves !== 'number' || !isFinite(s.moves) || s.moves < 0) {
    throw new Error('solitaire: invalid moves counter');
  }
}

/** 堆顶牌；空堆返回 -1 */
function top(pile: Card[]): Card {
  return pile.length > 0 ? pile[pile.length - 1] : -1;
}

/** 合法下标：整数且落在 [0, n) */
function isIdx(v: number, n: number): boolean {
  return typeof v === 'number' && v >= 0 && v < n && (v | 0) === v;
}

/** 列内第一张明牌的下标；全暗/空列返回 col.length */
function firstFaceUp(col: Card[]): number {
  for (let i = 0; i < col.length; i++) {
    if (isFaceUp(col[i])) return i;
  }
  return col.length;
}

/** 取出 move 要移动的牌（整串）；不合法返回 null */
function movingCards(s: GameState, m: Move): Card[] | null {
  if (m.from === 'w') {
    return s.waste.length > 0 ? [top(s.waste)] : null;
  }
  if (m.from === 'f') {
    if (!isIdx(m.fromIndex, SUIT_COUNT)) return null;
    const pile = s.foundations[m.fromIndex];
    return pile.length > 0 ? [top(pile)] : null;
  }
  if (m.from === 't') {
    if (!isIdx(m.fromIndex, COLUMN_COUNT)) return null;
    const col = s.tableau[m.fromIndex];
    if (!isIdx(m.cardIndex, col.length)) return null;
    if (!isFaceUp(col[m.cardIndex])) return null;
    return col.slice(m.cardIndex);
  }
  return null;
}

// ---------------------------------------------------------------------------
// newGame
// ---------------------------------------------------------------------------

/**
 * 开新局：洗一副 52 张，按 1..7 发成 7 列（每列只有顶牌明牌），余 24 张作翻牌堆。
 * 随机源唯一入口 createRng；同 seed 必得同一牌局。不保证可解（标准 Klondike 本就可能无解）。
 */
export function newGame(opts: { difficulty: Difficulty; seed?: number }): GameState {
  if (!opts || DIFFICULTIES.indexOf(opts.difficulty) === -1) {
    throw new Error('solitaire: unknown difficulty "' + String(opts && opts.difficulty) + '"');
  }
  const seed = typeof opts.seed === 'number' && isFinite(opts.seed) ? opts.seed >>> 0 : Date.now() >>> 0;
  const rng = createRng(seed);

  const deck: number[] = [];
  for (let i = 0; i < DECK_SIZE; i++) deck.push(i);
  const shuffled = rng.shuffle(deck);

  const tableau: Card[][] = [];
  let p = 0;
  for (let c = 0; c < COLUMN_COUNT; c++) {
    const col: Card[] = [];
    for (let i = 0; i <= c; i++) {
      const id = shuffled[p++];
      col.push(i === c ? id + FACE_UP : id);
    }
    tableau.push(col);
  }
  const stock: Card[] = [];
  for (; p < DECK_SIZE; p++) stock.push(shuffled[p]);

  return {
    difficulty: opts.difficulty,
    stock: stock,
    waste: [],
    foundations: [[], [], [], []],
    tableau: tableau,
    moves: 0,
  };
}

// ---------------------------------------------------------------------------
// 翻牌堆
// ---------------------------------------------------------------------------

/**
 * 翻牌：翻牌堆有牌则按难度翻 1 / 3 张（不足则翻完剩余）到废牌堆顶；
 * 翻牌堆空了则把废牌堆整堆翻回翻牌堆（顺序不变，循环不限次数）；两堆都空为 no-op。
 */
export function drawFromStock(s: GameState): GameState {
  assertState(s);
  const count = s.difficulty === 'draw-3' ? 3 : 1;

  if (s.stock.length > 0) {
    const n = count < s.stock.length ? count : s.stock.length;
    const drawn: Card[] = [];
    for (let i = 0; i < n; i++) {
      drawn.push(s.stock[s.stock.length - 1 - i] + FACE_UP);
    }
    return {
      difficulty: s.difficulty,
      stock: s.stock.slice(0, s.stock.length - n),
      waste: s.waste.concat(drawn),
      foundations: s.foundations,
      tableau: s.tableau,
      moves: s.moves + 1,
    };
  }

  if (s.waste.length === 0) return s;

  // 整堆翻回：废牌堆底（最先翻出的牌）回到翻牌堆顶 → 下一轮顺序与上一轮一致
  const stock: Card[] = [];
  for (let i = s.waste.length - 1; i >= 0; i--) stock.push(cardId(s.waste[i]));
  return {
    difficulty: s.difficulty,
    stock: stock,
    waste: [],
    foundations: s.foundations,
    tableau: s.tableau,
    moves: s.moves + 1,
  };
}

// ---------------------------------------------------------------------------
// 移动
// ---------------------------------------------------------------------------

/** 这步移动是否合法（规则判断的唯一入口；下标越界/类型不符一律 false，不抛） */
export function canMove(s: GameState, m: Move): boolean {
  assertState(s);
  if (!m || typeof m !== 'object') return false;
  if (m.from !== 'w' && m.from !== 't' && m.from !== 'f') return false;
  if (m.to !== 't' && m.to !== 'f') return false;

  const moving = movingCards(s, m);
  if (moving === null) return false;
  const head = moving[0];

  if (m.to === 'f') {
    if (m.from === 'f') return false; // 回收堆之间不互挪
    if (moving.length !== 1) return false; // 只有顶牌能送回收堆
    if (m.toIndex !== suitOf(head)) return false; // 回收堆按花色固定槽位
    if (!isIdx(m.toIndex, SUIT_COUNT)) return false;
    const pile = s.foundations[m.toIndex];
    return rankOf(head) === pile.length + 1; // A 起按花色升序
  }

  if (!isIdx(m.toIndex, COLUMN_COUNT)) return false;
  if (m.from === 't' && m.fromIndex === m.toIndex) return false;
  const dest = s.tableau[m.toIndex];
  if (dest.length === 0) return rankOf(head) === RANK_COUNT; // 空列只收 K
  const t = top(dest);
  return isFaceUp(t) && isRed(t) !== isRed(head) && rankOf(t) === rankOf(head) + 1;
}

/**
 * 执行移动：合法则返回新 state（moves+1，源列新露出的暗牌自动翻开），
 * 不合法返回**原引用**（no-op，不入 undo 栈）。
 */
export function applyMove(s: GameState, m: Move): GameState {
  assertState(s);
  if (!canMove(s, m)) return s;
  const moving = movingCards(s, m);
  if (moving === null) return s;

  let waste = s.waste;
  let foundations = s.foundations;
  let tableau = s.tableau;

  if (m.from === 'w') {
    waste = s.waste.slice(0, s.waste.length - 1);
  } else if (m.from === 'f') {
    foundations = s.foundations.slice();
    const src = s.foundations[m.fromIndex].slice();
    src.pop();
    foundations[m.fromIndex] = src;
  } else {
    tableau = s.tableau.slice();
    const src = s.tableau[m.fromIndex].slice(0, m.cardIndex);
    const last = src.length - 1;
    if (last >= 0 && !isFaceUp(src[last])) src[last] = src[last] + FACE_UP;
    tableau[m.fromIndex] = src;
  }

  if (m.to === 'f') {
    foundations = foundations.slice();
    foundations[m.toIndex] = s.foundations[m.toIndex].concat(moving);
  } else {
    if (tableau === s.tableau) tableau = s.tableau.slice();
    tableau[m.toIndex] = s.tableau[m.toIndex].concat(moving);
  }

  return {
    difficulty: s.difficulty,
    stock: s.stock,
    waste: waste,
    foundations: foundations,
    tableau: tableau,
    moves: s.moves + 1,
  };
}

/**
 * 「自动送回收堆」：给出来源（废牌堆顶牌 / 桌面列某张牌），返回合法移动或 null。
 * 只有列顶牌可送；目标回收堆由花色决定（render 不自算规则）。
 */
export function foundationMove(
  s: GameState,
  from: 'w' | 't',
  fromIndex: number,
  cardIndex: number,
): Move | null {
  assertState(s);
  const src = from === 'w' ? s.waste : isIdx(fromIndex, COLUMN_COUNT) ? s.tableau[fromIndex] : null;
  if (!src || src.length === 0) return null;
  if (from === 't' && cardIndex !== src.length - 1) return null;
  const m: Move = {
    from: from,
    to: 'f',
    fromIndex: from === 't' ? fromIndex : -1,
    cardIndex: from === 't' ? cardIndex : -1,
    toIndex: suitOf(top(src)),
  };
  return canMove(s, m) ? m : null;
}

// ---------------------------------------------------------------------------
// 提示与胜负
// ---------------------------------------------------------------------------

/**
 * 提示：按「送回收堆 → 翻开暗牌 → 废牌上桌 → 整列腾空 → 翻牌」优先级给一步。
 * 不提示无意义的挪动（K 串在空列之间互挪、已在位的整串来回搬）。
 * 返回 'draw' 表示该翻牌了；null 表示当前无路可走（不判负）。
 */
export function findHint(s: GameState): Hint {
  assertState(s);

  // 1. 顶牌送回收堆（废牌堆优先，再看各列）
  let m = foundationMove(s, 'w', -1, -1);
  if (m) return m;
  for (let c = 0; c < COLUMN_COUNT; c++) {
    const col = s.tableau[c];
    if (col.length > 0) {
      m = foundationMove(s, 't', c, col.length - 1);
      if (m) return m;
    }
  }

  // 2. 把整串明牌移走以翻开下面的暗牌
  for (let c = 0; c < COLUMN_COUNT; c++) {
    const col = s.tableau[c];
    const firstUp = firstFaceUp(col);
    if (firstUp <= 0) continue; // 没有暗牌可翻
    for (let d = 0; d < COLUMN_COUNT; d++) {
      if (d === c) continue;
      const mv: Move = { from: 't', to: 't', fromIndex: c, cardIndex: firstUp, toIndex: d };
      if (canMove(s, mv)) return mv;
    }
  }

  // 3. 废牌堆顶牌上桌
  if (s.waste.length > 0) {
    for (let d = 0; d < COLUMN_COUNT; d++) {
      const mv: Move = { from: 'w', to: 't', fromIndex: -1, cardIndex: -1, toIndex: d };
      if (canMove(s, mv)) return mv;
    }
  }

  // 4. 整列腾空：源列全明且移走整列（起点必须是列底），目标列非空
  for (let c = 0; c < COLUMN_COUNT; c++) {
    const col = s.tableau[c];
    if (col.length === 0 || !isFaceUp(col[0])) continue;
    for (let d = 0; d < COLUMN_COUNT; d++) {
      if (d === c || s.tableau[d].length === 0) continue;
      const mv: Move = { from: 't', to: 't', fromIndex: c, cardIndex: 0, toIndex: d };
      if (canMove(s, mv)) return mv;
    }
  }

  // 5. 翻牌堆（还有牌可翻，或废牌堆可翻回）
  if (s.stock.length > 0 || s.waste.length > 0) return 'draw';
  return null;
}

/** 四回收堆各 13 张（A→K）即胜 */
export function isWon(s: GameState): boolean {
  assertState(s);
  for (let f = 0; f < SUIT_COUNT; f++) {
    if (s.foundations[f].length !== RANK_COUNT) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 存档序列化
// ---------------------------------------------------------------------------

const B36 = '0123456789abcdefghijklmnopqrstuvwxyz';

function tok(v: number): string {
  return B36.charAt((v / 36) | 0) + B36.charAt(v % 36);
}

/** plain=true 只存牌面 id（朝向由堆类型决定）；桌面列需保留明暗位 */
function encPile(pile: Card[], plain: boolean): string {
  let out = '';
  for (let i = 0; i < pile.length; i++) out += tok(plain ? cardId(pile[i]) : pile[i]);
  return out;
}

/**
 * 存档串：`solitaire1;<difficulty>;<moves>;<13 堆，每张 2 位 base36，堆间 '.'>`
 * 堆序：stock . waste . f0 . f1 . f2 . f3 . t0 … t6。不含 undo 栈（契约决策⑤）。
 */
export function serialize(s: GameState): string {
  assertState(s);
  const parts: string[] = [];
  parts.push(encPile(s.stock, true));
  parts.push(encPile(s.waste, true));
  for (let f = 0; f < SUIT_COUNT; f++) parts.push(encPile(s.foundations[f], true));
  for (let c = 0; c < COLUMN_COUNT; c++) parts.push(encPile(s.tableau[c], false));
  return 'solitaire1;' + s.difficulty + ';' + s.moves + ';' + parts.join('.');
}

/**
 * 解析 serialize 产物；任何非法/损坏/缺字段输入 → null（绝不抛）。
 * 严格校验：段数、难度、moves、堆数与牌数、52 张不重不漏、回收堆花色槽位与 A 起连续、
 * 桌面列明暗顺序（非空列顶牌必为明牌）。
 */
export function deserialize(raw: string): GameState | null {
  try {
    if (typeof raw !== 'string') return null;
    const segs = raw.split(';');
    if (segs.length !== 4 || segs[0] !== 'solitaire1') return null;

    const difficulty = segs[1] as Difficulty;
    if (DIFFICULTIES.indexOf(difficulty) === -1) return null;
    if (!/^\d{1,9}$/.test(segs[2])) return null;
    const moves = Number(segs[2]);

    const parts = segs[3].split('.');
    const pileCount = 2 + SUIT_COUNT + COLUMN_COUNT;
    if (parts.length !== pileCount) return null;

    const seen = new Array<boolean>(DECK_SIZE);
    const piles: Card[][] = [];
    for (let p = 0; p < parts.length; p++) {
      const str = parts[p];
      if (str.length % 2 !== 0) return null;
      if (!/^[0-9a-z]*$/.test(str)) return null;
      const isTableau = p >= 2 + SUIT_COUNT;
      const max = isTableau ? DECK_SIZE * 2 : DECK_SIZE;
      const pile: Card[] = [];
      for (let i = 0; i < str.length; i += 2) {
        const v = parseInt(str.slice(i, i + 2), 36);
        if (!(v >= 0 && v < max)) return null;
        const id = v >= FACE_UP ? v - FACE_UP : v;
        if (seen[id]) return null;
        seen[id] = true;
        pile.push(v);
      }
      piles.push(pile);
    }
    for (let i = 0; i < DECK_SIZE; i++) {
      if (!seen[i]) return null;
    }

    // 朝向规范化：翻牌堆恒暗，废牌堆与回收堆恒明
    const stock: Card[] = [];
    for (let i = 0; i < piles[0].length; i++) stock.push(cardId(piles[0][i]));
    const waste: Card[] = [];
    for (let i = 0; i < piles[1].length; i++) waste.push(piles[1][i] + FACE_UP);
    const foundations: Card[][] = [];
    for (let f = 0; f < SUIT_COUNT; f++) {
      const pile: Card[] = [];
      for (let i = 0; i < piles[2 + f].length; i++) {
        const v = piles[2 + f][i] + FACE_UP;
        if (suitOf(v) !== f || rankOf(v) !== i + 1) return null; // 花色须与槽位一致、点数 A 起连续
        pile.push(v);
      }
      foundations.push(pile);
    }
    const tableau: Card[][] = [];
    for (let c = 0; c < COLUMN_COUNT; c++) {
      const col = piles[2 + SUIT_COUNT + c];
      let seenUp = false;
      for (let i = 0; i < col.length; i++) {
        if (isFaceUp(col[i])) {
          seenUp = true;
        } else if (seenUp) {
          return null; // 暗牌不能压在明牌下面
        }
      }
      if (col.length > 0 && !isFaceUp(col[col.length - 1])) return null;
      tableau.push(col);
    }

    return {
      difficulty: difficulty,
      stock: stock,
      waste: waste,
      foundations: foundations,
      tableau: tableau,
      moves: moves,
    };
  } catch (e) {
    return null;
  }
}
