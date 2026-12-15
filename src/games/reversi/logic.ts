/**
 * reversi/logic — 黑白棋（Reversi）纯函数逻辑层（契约见仓库根《开发规约-游戏扩展框架.md》§5）。
 *
 * - 零 DOM、零 React、零第三方依赖；唯一 import 为 `_engine/rng`（注入随机源，§5.1）。
 * - 所有状态转移不可变：返回新 state、不改入参；no-op 时返回**原引用**（render diff 依据）。
 * - 参数非法（越界 idx、非法 difficulty、结构损坏的 state）属编程错误：throw 让开发期暴露；
 *   唯一例外 `deserialize`：存档可能来自外部/旧版本，损坏一律返回 null，绝不抛。
 * - 随机全部来自 `_engine/rng`（§10.6 禁裸 Math.random）；`bestMove` 的 rand 参数缺省时
 *   内部以 Date.now() 做种子（与 tic-tac-toe / solitaire 同语义）。
 * - 语法 ES2015 以内，API 仅用 ES2015 白名单（打包 target es2015，不补 polyfill）。
 *
 * 规则口径（标准 Reversi，8×8）：
 * - 初始四子交叉居中：黑 e4/d5、白 d4/e5；黑先。
 * - 落子须夹住对方至少一子：八方向任一方向上「连续对方子 + 末端己方子」即合法，
 *   落子后这些对方子全部翻成己方。
 * - 落子后对方无合法步而己方有 → 对方自动跳过（state.passed 记被跳过方，render 据此出提示）。
 * - 双方均无合法步 → 终局，子多者胜，持平为平局。
 *
 * AI 三档（纯前端，单步同步计算）：
 * - easy   = 一半概率随机合法步，否则贪心（翻子最多，同数随机）。
 * - medium = 位置权重：每个合法步落子后按静态权重表估值（角 +120、X/C 位负分），取最高。
 * - hard   = 位置权重 + 行动力估值，3 层 minimax（自身一手 → 玩家应手 → 自身再一手）alpha-beta 剪枝，
 *            按权重排序走法以加强剪枝；节点预算 NODE_BUDGET 封顶，超出即退化为静态估值，
 *            保证老 Kindle 上单步也不超过预算（确定性上界，不依赖计时器）。
 */

import { createRng } from '../_engine/rng';

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

/** 1 = 黑（玩家，先手），2 = 白（电脑） */
export type Player = 1 | 2;

/** 长度 64，行优先：idx = r*8 + c；0=空 1=黑 2=白 */
export type Board = number[];

export type Difficulty = 'easy' | 'medium' | 'hard';

export type GameStatus = 'playing' | 'won' | 'draw';

export interface GameState {
  difficulty: Difficulty;
  board: Board;
  /** 即将落子的一方；终局后保留「最后落子方」 */
  turn: Player;
  status: GameStatus;
  /** status='won' 时为赢方（1|2）；其余恒 0 */
  winner: 0 | Player;
  /** 上一次落子后因无合法步被跳过的一方（0 = 无人被跳过）；仅 playing 有意义 */
  passed: 0 | Player;
  /** 最近一次落子的格 idx；开局为 -1 */
  last: number;
  /** 玩家（黑方）已落子数，随撤销回退 */
  moves: number;
}

export const SIZE = 8;
export const CELLS = SIZE * SIZE;
export const DIFFICULTIES: Difficulty[] = ['easy', 'medium', 'hard'];

// ── AI 调参 ──
/** easy：走随机合法步的概率（其余走贪心） */
const EASY_RANDOM_RATE = 0.5;
/** hard：minimax 搜索层数（AI 一手 + 玩家一手 + AI 一手） */
const HARD_DEPTH = 3;
/** hard：搜索节点预算（确定性时间上界；超出后剩余节点只做静态估值） */
const NODE_BUDGET = 4000;
/** 估值里每个合法步的分值（行动力权重） */
const MOBILITY_WEIGHT = 6;
/** 终局胜负分基准（远大于位置权重，保证能赢就赢） */
const WIN_SCORE = 100000;

/**
 * 静态位置权重（行优先 64 项）：角 +120，角邻 X 位 −40、C 位 −20，边 +20/+5，
 * 中心区 +3/+15。翻子会改变已有子的位置分，medium/hard 都按落子后的整盘估值。
 */
const WEIGHTS: number[] = [
  120, -20, 20, 5, 5, 20, -20, 120,
  -20, -40, -5, -5, -5, -5, -40, -20,
  20, -5, 15, 3, 3, 15, -5, 20,
  5, -5, 3, 3, 3, 3, -5, 5,
  5, -5, 3, 3, 3, 3, -5, 5,
  20, -5, 15, 3, 3, 15, -5, 20,
  -20, -40, -5, -5, -5, -5, -40, -20,
  120, -20, 20, 5, 5, 20, -20, 120,
];

// ---------------------------------------------------------------------------
// 方向射线表（模块加载时预计算：每格 × 8 方向 → 沿该方向到边界的格序列）
// ---------------------------------------------------------------------------

const DIRS: number[][] = [
  [-1, -1], [-1, 0], [-1, 1],
  [0, -1], [0, 1],
  [1, -1], [1, 0], [1, 1],
];

const RAYS: number[][] = [];
for (let i = 0; i < CELLS; i++) {
  const r = (i / SIZE) | 0;
  const c = i % SIZE;
  for (let d = 0; d < 8; d++) {
    const ray: number[] = [];
    let rr = r + DIRS[d][0];
    let cc = c + DIRS[d][1];
    while (rr >= 0 && rr < SIZE && cc >= 0 && cc < SIZE) {
      ray.push(rr * SIZE + cc);
      rr += DIRS[d][0];
      cc += DIRS[d][1];
    }
    RAYS.push(ray);
  }
}

/**
 * scan 的输出缓冲：被翻格 idx 栈式存放，flipTop 为栈顶。
 * 搜索每层落子（doMove）后把栈顶推高，子树（含子节点自己的 movesFor 扫描）只在栈顶之上写，
 * 回溯（undoMove）按层弹出——故子节点不会踩到父节点待撤销的翻子记录。
 * 搜索深度 ≤ 4 层、每层至多翻 63 子，8×64 足够。
 */
const FLIP: number[] = [];
for (let i = 0; i < CELLS * 8; i++) FLIP.push(0);
let flipTop = 0;

/** 最近一次 bestMove 的搜索节点数（hard 才有意义；测试用，确定性） */
let nodes = 0;

// ---------------------------------------------------------------------------
// 内部校验（编程错误 throw；deserialize 才负责宽容）
// ---------------------------------------------------------------------------

function assertBoard(board: Board): void {
  if (!Array.isArray(board) || board.length !== CELLS) {
    throw new Error('reversi: board must be an array of 64 cells');
  }
  for (let i = 0; i < CELLS; i++) {
    const v = board[i];
    if (v !== 0 && v !== 1 && v !== 2) {
      throw new Error('reversi: board cell must be 0/1/2, got ' + v + ' at ' + i);
    }
  }
}

function assertCell(idx: number): void {
  if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= CELLS) {
    throw new RangeError('reversi: cell index out of range: ' + idx);
  }
}

function assertPlayer(p: Player): void {
  if (p !== 1 && p !== 2) {
    throw new Error('reversi: player must be 1 or 2, got ' + String(p));
  }
}

function assertState(s: GameState): void {
  if (s === null || typeof s !== 'object') {
    throw new Error('reversi: state must be an object');
  }
  if (DIFFICULTIES.indexOf(s.difficulty) === -1) {
    throw new Error('reversi: unknown difficulty "' + String(s.difficulty) + '"');
  }
  assertBoard(s.board);
  if (s.turn !== 1 && s.turn !== 2) {
    throw new Error('reversi: turn must be 1 or 2, got ' + String(s.turn));
  }
  if (s.status !== 'playing' && s.status !== 'won' && s.status !== 'draw') {
    throw new Error('reversi: unknown status "' + String(s.status) + '"');
  }
  if ((s.status === 'won') !== (s.winner !== 0)) {
    throw new Error('reversi: winner ' + s.winner + ' inconsistent with status ' + s.status);
  }
  if (s.passed !== 0 && s.passed !== 1 && s.passed !== 2) {
    throw new Error('reversi: passed must be 0/1/2, got ' + String(s.passed));
  }
  if (typeof s.last !== 'number' || !Number.isInteger(s.last) || s.last < -1 || s.last >= CELLS) {
    throw new Error('reversi: last must be -1 or a cell index, got ' + String(s.last));
  }
  if (typeof s.moves !== 'number' || !Number.isInteger(s.moves) || s.moves < 0) {
    throw new Error('reversi: invalid moves counter');
  }
}

// ---------------------------------------------------------------------------
// 盘面工具
// ---------------------------------------------------------------------------

/** 另一方 */
export function other(p: Player): Player {
  return p === 1 ? 2 : 1;
}

/**
 * 扫描「p 方在 idx 落子」能翻的子：写入 FLIP[flipTop..flipTop+n)，返回 n（0 = 不合法）。
 * 不改 flipTop——调用方（doMove / flipsFor）自行推高或丢弃。
 * 合法性口径：格为空，且至少一个方向上「连续对方子 + 末端己方子」。
 */
function scan(board: Board, idx: number, p: Player): number {
  if (board[idx] !== 0) return 0;
  const opp = 3 - p;
  const top = flipTop;
  const r0 = idx * 8;
  let n = 0;
  for (let d = 0; d < 8; d++) {
    const ray = RAYS[r0 + d];
    const len = ray.length;
    let k = 0;
    while (k < len && board[ray[k]] === opp) k++;
    if (k > 0 && k < len && board[ray[k]] === p) {
      for (let j = 0; j < k; j++) FLIP[top + n++] = ray[j];
    }
  }
  return n;
}

/** p 方在 idx 落子能翻的子 idx 列表（空数组 = 不合法）。不改动盘面、不动搜索栈。 */
export function flipsFor(board: Board, idx: number, p: Player): number[] {
  assertBoard(board);
  assertCell(idx);
  assertPlayer(p);
  const saved = flipTop;
  flipTop = 0;
  const n = scan(board, idx, p);
  const out = FLIP.slice(0, n);
  flipTop = saved;
  return out;
}

/** p 方的全部合法落点（idx 升序） */
export function movesFor(board: Board, p: Player): number[] {
  assertPlayer(p);
  const out: number[] = [];
  for (let i = 0; i < CELLS; i++) {
    if (scan(board, i, p) > 0) out.push(i);
  }
  return out;
}

/** 盘面上 p 方的子数 */
export function discCount(board: Board, p: Player): number {
  assertPlayer(p);
  let n = 0;
  for (let i = 0; i < CELLS; i++) {
    if (board[i] === p) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// 对局推进
// ---------------------------------------------------------------------------

/**
 * 开新局：标准初始四子（黑 e4/d5、白 d4/e5），黑先。
 * difficulty 非法属编程错误：throw。
 */
export function newGame(opts: { difficulty: Difficulty }): GameState {
  if (!opts || DIFFICULTIES.indexOf(opts.difficulty) === -1) {
    throw new Error('reversi: unknown difficulty "' + String(opts && opts.difficulty) + '"');
  }
  const board: Board = [];
  for (let i = 0; i < CELLS; i++) board.push(0);
  board[27] = 2; // d4 白
  board[28] = 1; // e4 黑
  board[35] = 1; // d5 黑
  board[36] = 2; // e5 白
  return {
    difficulty: opts.difficulty,
    board: board,
    turn: 1,
    status: 'playing',
    winner: 0,
    passed: 0,
    last: -1,
    moves: 0,
  };
}

/** 当前回合方的合法落点（idx 升序）；终局返回空数组 */
export function legalMoves(state: GameState): number[] {
  assertState(state);
  if (state.status !== 'playing') return [];
  return movesFor(state.board, state.turn);
}

/** 这一格对当前回合方是否合法（规则判断的唯一入口；越界 idx 属编程错误 throw） */
export function isLegalMove(state: GameState, idx: number): boolean {
  assertCell(idx);
  assertState(state);
  if (state.status !== 'playing') return false;
  return scan(state.board, idx, state.turn) > 0;
}

/**
 * 落子后的回合结算：对方有步 → 轮对方；对方无步而己方有 → 对方被跳过（passed）；
 * 双方无步 → 终局，子多者胜 / 持平为平局。
 */
function settle(
  difficulty: Difficulty,
  board: Board,
  mover: Player,
  last: number,
  moves: number,
): GameState {
  const opp = other(mover);
  if (movesFor(board, opp).length > 0) {
    return {
      difficulty: difficulty,
      board: board,
      turn: opp,
      status: 'playing',
      winner: 0,
      passed: 0,
      last: last,
      moves: moves,
    };
  }
  if (movesFor(board, mover).length > 0) {
    return {
      difficulty: difficulty,
      board: board,
      turn: mover,
      status: 'playing',
      winner: 0,
      passed: opp,
      last: last,
      moves: moves,
    };
  }
  const mine = discCount(board, mover);
  const theirs = discCount(board, opp);
  const status: GameStatus = mine === theirs ? 'draw' : 'won';
  return {
    difficulty: difficulty,
    board: board,
    turn: mover,
    status: status,
    winner: mine > theirs ? mover : mine < theirs ? opp : 0,
    passed: 0,
    last: last,
    moves: moves,
  };
}

/**
 * 当前回合方在 idx 落子。
 * - 不合法（占格 / 夹不住子）/ 已终局：no-op，返回**原引用**（render 依此不入 undo 栈）。
 * - 越界或非整数 idx：throw（编程错误，§5.1）。
 * 落子后自动结算回合：对方无步则跳过（state.passed 记被跳过方），双方无步则终局。
 */
export function applyMove(state: GameState, idx: number): GameState {
  assertCell(idx);
  assertState(state);
  if (state.status !== 'playing') return state;
  const p = state.turn;
  const n = scan(state.board, idx, p);
  if (n === 0) return state;

  const board = state.board.slice();
  board[idx] = p;
  for (let i = 0; i < n; i++) board[FLIP[flipTop + i]] = p;

  return settle(state.difficulty, board, p, idx, state.moves + (p === 1 ? 1 : 0));
}

// ---------------------------------------------------------------------------
// AI
// ---------------------------------------------------------------------------

/** 落子并返回翻子数（调用方保证合法）；搜索用，原地改盘面，翻子记录压入 FLIP 栈 */
function doMove(board: Board, idx: number, p: Player): number {
  const base = flipTop;
  const n = scan(board, idx, p);
  board[idx] = p;
  for (let i = 0; i < n; i++) board[FLIP[base + i]] = p;
  flipTop = base + n;
  return n;
}

/** 撤销 doMove：翻子记录仍在 FLIP 栈顶那一段（子树只写栈顶之上，未踩到），弹出并翻回 */
function undoMove(board: Board, idx: number, p: Player, n: number): void {
  const base = flipTop - n;
  board[idx] = 0;
  for (let i = 0; i < n; i++) board[FLIP[base + i]] = 3 - p;
  flipTop = base;
}

/** 走法排序：按静态权重降序（角优先、X/C 位靠后），加强 alpha-beta 剪枝 */
function order(moves: number[]): void {
  for (let i = 1; i < moves.length; i++) {
    const m = moves[i];
    const w = WEIGHTS[m];
    let j = i - 1;
    while (j >= 0 && WEIGHTS[moves[j]] < w) {
      moves[j + 1] = moves[j];
      j--;
    }
    moves[j + 1] = m;
  }
}

/** 位置权重差（me 视角） */
function positional(board: Board, me: Player): number {
  const opp = 3 - me;
  let s = 0;
  for (let i = 0; i < CELLS; i++) {
    const v = board[i];
    if (v === me) s += WEIGHTS[i];
    else if (v === opp) s -= WEIGHTS[i];
  }
  return s;
}

/**
 * 叶子估值：位置权重 + 行动力差（恒为 me 视角）。
 * turnMoves / oppMoves 按「turn 方 / turn 方的对手」给出，这里换算成「me / me 的对手」——
 * 深度 3 的叶子恒为对手回合，若直接把 turnMoves 当成自己的行动力，符号就反了。
 */
function evaluate(
  board: Board,
  me: Player,
  turn: Player,
  turnMoves: number,
  oppMoves: number,
): number {
  const mine = turn === me ? turnMoves : oppMoves;
  const theirs = turn === me ? oppMoves : turnMoves;
  return positional(board, me) + MOBILITY_WEIGHT * (mine - theirs);
}

/** 终局估值：胜负远大于一切位置分，赢得多更好、输得少更好 */
function terminalScore(board: Board, me: Player): number {
  const d = discCount(board, me) - discCount(board, other(me));
  return d > 0 ? WIN_SCORE + d : d < 0 ? -WIN_SCORE + d : 0;
}

/**
 * minimax + alpha-beta（me 视角）。turn 方无步时让子（不消耗深度），双方无步即终局。
 * 节点预算用尽后剩余节点只做静态估值——结果是「已搜到的最好走法」，仍然合法。
 */
function search(
  board: Board,
  me: Player,
  turn: Player,
  depth: number,
  alpha: number,
  beta: number,
): number {
  nodes++;
  const opp = other(turn);
  const moves = movesFor(board, turn);
  if (moves.length === 0) {
    const oppMoves = movesFor(board, opp).length;
    if (oppMoves === 0) return terminalScore(board, me);
    if (depth > 0 && nodes <= NODE_BUDGET) return search(board, me, opp, depth, alpha, beta);
    return evaluate(board, me, turn, 0, oppMoves);
  }
  if (depth === 0 || nodes > NODE_BUDGET) {
    return evaluate(board, me, turn, moves.length, movesFor(board, opp).length);
  }

  order(moves);
  if (turn === me) {
    let best = -Infinity;
    for (let i = 0; i < moves.length; i++) {
      const n = doMove(board, moves[i], turn);
      const v = search(board, me, opp, depth - 1, alpha, beta);
      undoMove(board, moves[i], turn, n);
      if (v > best) best = v;
      if (best > alpha) alpha = best;
      if (alpha >= beta) break;
    }
    return best;
  }
  let best = Infinity;
  for (let i = 0; i < moves.length; i++) {
    const n = doMove(board, moves[i], turn);
    const v = search(board, me, opp, depth - 1, alpha, beta);
    undoMove(board, moves[i], turn, n);
    if (v < best) best = v;
    if (best < beta) beta = best;
    if (alpha >= beta) break;
  }
  return best;
}

/** hard：3 层 alpha-beta 搜索；同分走法随机取一（rnd 注入，保持可测） */
function hardMove(board: Board, me: Player, rnd: () => number): number {
  const moves = movesFor(board, me);
  order(moves);
  let alpha = -Infinity;
  let choice = moves[0];
  let ties = 1;
  for (let i = 0; i < moves.length; i++) {
    const n = doMove(board, moves[i], me);
    const v = search(board, me, other(me), HARD_DEPTH - 1, alpha, Infinity);
    undoMove(board, moves[i], me, n);
    if (v > alpha) {
      alpha = v;
      choice = moves[i];
      ties = 1;
    } else if (v === alpha) {
      ties++;
      if (Math.floor(rnd() * ties) === 0) choice = moves[i];
    }
  }
  return choice;
}

/** medium：落子后按位置权重整盘估值（1 层），取最高；同分随机 */
function mediumMove(board: Board, me: Player, rnd: () => number): number {
  const moves = movesFor(board, me);
  let best = -Infinity;
  let choice = moves[0];
  let ties = 1;
  for (let i = 0; i < moves.length; i++) {
    const n = doMove(board, moves[i], me);
    const v = positional(board, me);
    undoMove(board, moves[i], me, n);
    if (v > best) {
      best = v;
      choice = moves[i];
      ties = 1;
    } else if (v === best) {
      ties++;
      if (Math.floor(rnd() * ties) === 0) choice = moves[i];
    }
  }
  return choice;
}

/** easy：一半概率随机合法步，否则贪心翻子最多（并列随机） */
function easyMove(board: Board, me: Player, rnd: () => number): number {
  const moves = movesFor(board, me);
  if (rnd() < EASY_RANDOM_RATE) return moves[Math.floor(rnd() * moves.length) % moves.length];
  let most = -1;
  let choice = moves[0];
  let ties = 1;
  for (let i = 0; i < moves.length; i++) {
    const n = scan(board, moves[i], me);
    if (n > most) {
      most = n;
      choice = moves[i];
      ties = 1;
    } else if (n === most) {
      ties++;
      if (Math.floor(rnd() * ties) === 0) choice = moves[i];
    }
  }
  return choice;
}

/**
 * AI 走子（纯函数）：以 state.board + state.turn 为准，difficulty 参数显式生效。
 * 返回落子 idx；无棋可走（终局 / 当前方无合法步）返回 -1。
 * rand 为 [0,1) 随机源（可测注入），缺省内部用 Date.now() 种子；hard/medium 仅在同分时消费。
 */
export function bestMove(state: GameState, difficulty: Difficulty, rand?: () => number): number {
  assertState(state);
  if (DIFFICULTIES.indexOf(difficulty) === -1) {
    throw new Error('reversi: bestMove unknown difficulty "' + String(difficulty) + '"');
  }
  nodes = 0;
  flipTop = 0;
  if (state.status !== 'playing') return -1;
  const board = state.board.slice();
  const p = state.turn;
  if (movesFor(board, p).length === 0) return -1;
  let rnd: () => number = rand as () => number;
  if (typeof rnd !== 'function') rnd = createRng(Date.now() >>> 0).next;
  if (difficulty === 'hard') return hardMove(board, p, rnd);
  if (difficulty === 'medium') return mediumMove(board, p, rnd);
  return easyMove(board, p, rnd);
}

/** 最近一次 bestMove 实际展开的搜索节点数（easy/medium 恒 0；测试断言 hard 不超预算用） */
export function lastSearchNodes(): number {
  return nodes;
}

// ---------------------------------------------------------------------------
// 存档序列化（紧凑分号串；二次 JSON 化无引号膨胀，cookie 层 3.5KB 上限友好）
// ---------------------------------------------------------------------------

/**
 * 格式：`rev1;{difficulty};{board};{turn};{moves};{last}`
 * - board：64 个字符 '0'/'1'/'2'（行优先）。
 * - status/winner/passed 不存——全部可由 board + turn 重算（deserialize 时重建）。
 */
export function serialize(state: GameState): string {
  assertState(state);
  let b = '';
  for (let i = 0; i < CELLS; i++) b += String(state.board[i]);
  return 'rev1;' + state.difficulty + ';' + b + ';' + state.turn + ';' + state.moves + ';' + state.last;
}

/**
 * 解析 serialize 产物；任何非法/损坏/缺字段输入 → null（绝不抛）。
 * 严格校验：段数、版本、difficulty 词表、board 字符与长度、turn 值域、moves/last 值域，
 * 以及局面自洽性——
 *   - 子数 ≥ 4，且玩家步数不超过已落子总数（子数 − 4）；
 *   - last=-1 ⇔ 开局四子且 moves=0；否则 last 必须指向有子的格；
 *   - 轮到的一方必须有合法步（否则只能是双方无步的终局）。
 */
export function deserialize(raw: string): GameState | null {
  try {
    if (typeof raw !== 'string') return null;
    const segs = raw.split(';');
    if (segs.length !== 6 || segs[0] !== 'rev1') return null;

    const difficulty = segs[1] as Difficulty;
    if (DIFFICULTIES.indexOf(difficulty) === -1) return null;

    const boardStr = segs[2];
    if (boardStr.length !== CELLS) return null;
    const board: Board = [];
    let discs = 0;
    for (let i = 0; i < CELLS; i++) {
      const code = boardStr.charCodeAt(i);
      if (code < 48 || code > 50) return null; // '0'-'2'
      board.push(code - 48);
      if (code !== 48) discs++;
    }
    if (discs < 4) return null;

    if (segs[3] !== '1' && segs[3] !== '2') return null;
    const turn = (segs[3] === '1' ? 1 : 2) as Player;

    if (!/^\d{1,3}$/.test(segs[4])) return null;
    const moves = Number(segs[4]);
    if (moves > discs - 4) return null;

    if (!/^-?\d{1,2}$/.test(segs[5])) return null;
    const last = Number(segs[5]);
    if (last === -1) {
      if (discs !== 4 || moves !== 0) return null;
    } else if (last < 0 || last >= CELLS || board[last] === 0) {
      return null;
    }

    const opp = other(turn);
    const myMoves = movesFor(board, turn).length;
    const oppMoves = movesFor(board, opp).length;
    if (myMoves > 0) {
      return {
        difficulty: difficulty,
        board: board,
        turn: turn,
        status: 'playing',
        winner: 0,
        passed: oppMoves === 0 ? opp : 0,
        last: last,
        moves: moves,
      };
    }
    if (oppMoves > 0) return null; // 轮到的一方无步而对方有步：不可能出现的局面

    const mine = discCount(board, turn);
    return {
      difficulty: difficulty,
      board: board,
      turn: turn,
      status: mine === discCount(board, opp) ? 'draw' : 'won',
      winner: mine > discCount(board, opp) ? turn : mine < discCount(board, opp) ? opp : 0,
      passed: 0,
      last: last,
      moves: moves,
    };
  } catch (e) {
    return null;
  }
}
