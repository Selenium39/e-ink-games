/**
 * kakuro/logic — 数和（Kakuro）纯函数逻辑层（契约见仓库根《开发规约-游戏扩展框架.md》§5）。
 *
 * - 零 DOM、零 React、零第三方依赖；唯一 import 为 `_engine/rng`（注入随机源，§5.1）。
 * - 所有状态转移不可变：返回新 state、不改入参；no-op 时返回**原引用**（render diff 依据）。
 * - 参数非法（越界 r/c、非法难度/值、结构损坏的 state）属编程错误：throw 让开发期暴露；
 *   唯一例外 `deserialize` / `decodePuzzle`：存档可能来自外部/旧版本，损坏一律返回 null，绝不抛。
 * - 随机全部来自注入的 createRng：同 seed 必产出同谜题（每日挑战正确性基础）。
 * - 语法 ES2020 以内，API 仅用 ES2015 白名单（打包 target es2015，不补 polyfill）。
 *
 * 盘面模型（size = 6 easy / 8 hard，n = size*size，idx = r*size + c）：
 *   layout[i]：CELL_BLOCK=黑格（不可填）/ CELL_PLAY=填数格 / CELL_CLUE=提示格（斜线格）
 *   across[i] / down[i]：提示格右上（横向和）/ 左下（纵向和），0 = 该方向无提示
 *   规则：每段（横向或纵向连续的填数格）内数字 1-9 不重复，且和等于提示数。
 *
 * 生成方案（任务书二选一中的「前端生成器 + 求解器验证唯一性」，开局同步完成）：
 *   模板布局（低亏格）→ 随机填数（段内不重复）→ 由填数反推提示和 → 求解器数解；
 *   唯一解不成立时**爬山修复**：每次改一格数字（改了两段的提示和），解数变少或持平即接受，
 *   直到解数恰为 1。尝试次数 / 爬山步数 / 求解节点数都有**确定性上限**（不用计时器做决策，
 *   老 Kindle 也不会卡死），预算耗尽即回退到内置兜底题（常量，测试断言其唯一解）。
 *
 * 为什么需要爬山（实测结论，详见交付说明）：
 *   Kakuro 的线性约束恒欠定（每个连通块的段和方程秩 = 段数 - 1 < 填数格数），唯一解只能靠
 *   「段内不重复 + 1-9 值域」这些离散约束钉死。实测随机填数的唯一解命中率为 0%
 *   （6×6 抽 200 局、8×8 抽 78 局全部多解），所以必须按解数做局部搜索；
 *   而布局的「亏格」d = 填数格数 - 段数 + 连通块数 决定难度：d ≤ 6 的模板爬山命中率高。
 */

import { createRng } from '../_engine/rng';
import type { Rng } from '../_engine/rng';

// ---------------------------------------------------------------------------
// 类型与常量
// ---------------------------------------------------------------------------

export type Difficulty = 'easy' | 'hard';

export const DIFFICULTIES: Difficulty[] = ['easy', 'hard'];

/** 棋盘边长（含提示格/黑格）：easy 6×6 / hard 8×8（任务书钉死） */
export const SIZES: Record<Difficulty, number> = { easy: 6, hard: 8 };

/** layout 取值 */
export const CELL_BLOCK = 0;
export const CELL_PLAY = 1;
export const CELL_CLUE = 2;

/** 题面（layout + 提示和）；GameState 在其上叠加玩家进度 */
export interface Puzzle {
  size: number;
  /** n；CELL_BLOCK / CELL_PLAY / CELL_CLUE */
  layout: number[];
  /** n；提示格的横向和（右上），0 = 无 */
  across: number[];
  /** n；提示格的纵向和（左下），0 = 无 */
  down: number[];
}

export interface GameState extends Puzzle {
  difficulty: Difficulty;
  /** null = 随机组局（非每日/非固定种子） */
  seed: number | null;
  /** n；当前盘面：填数格 0-9，其余恒 0 */
  values: number[];
  /** n；铅笔标记 bitmask，bit(v-1)=1 表示标了数字 v */
  notes: number[];
  /** 玩家有效操作数（填数 + 清除；笔记不计），随撤销回退 */
  moves: number;
}

export interface NewGameResult {
  /** 初始 state（含题面，全空 values/notes） */
  state: GameState;
  /** 唯一解（仅生成/测试用；不进 state、不进存档，存档天然防翻答案） */
  solution: number[];
  /** true = 生成预算耗尽，用了内置兜底题 */
  fallback: boolean;
}

const ALL = 0x1ff; // 9 bit 全 1：数字 1-9 集合
const MAX_CLUE = 45; // 单段和上限（1..9 全用）

// ── 生成预算（确定性上界：不用计时器，老 Kindle 也不会卡死） ──
/** 生成尝试上限（一次尝试 = 模板布局 + 随机填数 + 爬山修复） */
const GEN_ATTEMPTS = 6;
/** 爬山步数上限 */
const CLIMB_ITERS = 600;
/** 爬山连续无改进步数上限（超出即放弃本布局） */
const CLIMB_STAG = 200;
/** 爬山目标函数的解计数上限（数到这么多就停，粒度足够区分「更接近唯一」） */
const CLIMB_LIMIT = 30;
/** 单次解计数的求解节点上限（超出视为「解很多」，该步不接受） */
const CALL_NODES = 8000;
/** 整局生成的求解节点总预算（超出 → 兜底题） */
const GEN_NODES = 60000;
/** 单次随机填数的回溯节点上限 */
const FILL_NODES = 1500;

// ---------------------------------------------------------------------------
// 查找表
// ---------------------------------------------------------------------------

const POPCOUNT = new Array<number>(ALL + 1);
const BIT_VAL = new Array<number>(ALL + 1); // 单 bit → 数字 1-9
/** SUM_MIN[k*512+mask] = 从 mask 里取 k 个不同数字的最小和（不可行 = Infinity） */
const SUM_MIN = new Array<number>(10 * 512);
const SUM_MAX = new Array<number>(10 * 512);

for (let m = 0; m <= ALL; m++) {
  let n = 0;
  for (let t = m; t !== 0; t >>= 1) n += t & 1;
  POPCOUNT[m] = n;
}
for (let v = 1; v <= 9; v++) BIT_VAL[1 << (v - 1)] = v;
for (let mask = 0; mask < 512; mask++) {
  const digits: number[] = [];
  for (let v = 1; v <= 9; v++) {
    if ((mask & (1 << (v - 1))) !== 0) digits.push(v);
  }
  for (let k = 0; k <= 9; k++) {
    if (k > digits.length) {
      SUM_MIN[k * 512 + mask] = Infinity;
      SUM_MAX[k * 512 + mask] = -Infinity;
    } else {
      let mn = 0;
      let mx = 0;
      for (let i = 0; i < k; i++) {
        mn += digits[i];
        mx += digits[digits.length - 1 - i];
      }
      SUM_MIN[k * 512 + mask] = mn;
      SUM_MAX[k * 512 + mask] = mx;
    }
  }
}

/** 长度 len 的段，最小可能和（1..len） */
function minSumFor(len: number): number {
  return (len * (len + 1)) / 2;
}

/** 长度 len 的段，最大可能和（9..9-len+1） */
function maxSumFor(len: number): number {
  return (len * (19 - len)) / 2;
}

// ---------------------------------------------------------------------------
// 段结构（由 layout 推导；提示和另行校验）
// ---------------------------------------------------------------------------

interface Runs {
  n: number;
  size: number;
  /** 全部填数格 idx（行优先升序） */
  play: number[];
  /** 段 idx → 段内格 idx 列表 */
  runCells: number[][];
  /** cell*2 → 所在横向段 idx；cell*2+1 → 所在纵向段 idx（填数格恒 ≥0） */
  runOf: number[];
}

interface Struct extends Runs {
  /** 段 idx → 提示和 */
  runSum: number[];
}

/**
 * 扫描 layout 推导全部段。layout 非法（非 0/1/2、首行首列出现填数格、存在长度 <2 的段）
 * 返回 null。提示格（2）按「非填数格」处理。
 */
function scanRuns(size: number, layout: number[]): Runs | null {
  if (size !== 6 && size !== 8) return null;
  const n = size * size;
  if (!Array.isArray(layout) || layout.length !== n) return null;
  for (let i = 0; i < n; i++) {
    const k = layout[i];
    if (k !== CELL_BLOCK && k !== CELL_PLAY && k !== CELL_CLUE) return null;
  }
  const play: number[] = [];
  const runCells: number[][] = [];
  const runOf = new Array<number>(n * 2).fill(-1);
  for (let i = 0; i < n; i++) {
    if (layout[i] === CELL_PLAY) {
      if (i < size || i % size === 0) return null; // 首行/首列不得为填数格
      play.push(i);
    }
  }
  // 横向段
  for (let r = 0; r < size; r++) {
    let c = 1;
    while (c < size) {
      if (layout[r * size + c] !== CELL_PLAY) {
        c++;
        continue;
      }
      const cells: number[] = [];
      let k = c;
      while (k < size && layout[r * size + k] === CELL_PLAY) {
        cells.push(r * size + k);
        k++;
      }
      if (cells.length < 2) return null;
      const ri = runCells.length;
      runCells.push(cells);
      for (let j = 0; j < cells.length; j++) runOf[cells[j] * 2] = ri;
      c = k;
    }
  }
  // 纵向段
  for (let c = 1; c < size; c++) {
    let r = 1;
    while (r < size) {
      if (layout[r * size + c] !== CELL_PLAY) {
        r++;
        continue;
      }
      const cells: number[] = [];
      let k = r;
      while (k < size && layout[k * size + c] === CELL_PLAY) {
        cells.push(k * size + c);
        k++;
      }
      if (cells.length < 2) return null;
      const ri = runCells.length;
      runCells.push(cells);
      for (let j = 0; j < cells.length; j++) runOf[cells[j] * 2 + 1] = ri;
      r = k;
    }
  }
  for (let i = 0; i < play.length; i++) {
    if (runOf[play[i] * 2] < 0 || runOf[play[i] * 2 + 1] < 0) return null;
  }
  return { n: n, size: size, play: play, runCells: runCells, runOf: runOf };
}

/**
 * 完整题面校验 + 段结构。任一不满足返回 null（不抛）：
 *  - 数组长度/取值域；提示和只能是提示格上的 3..45 整数；提示格至少一个提示；
 *  - 每个提示和必须恰好对应「右邻/下邻起头的段」，且落在该段长度的可行和区间内。
 */
function buildStruct(p: Puzzle): Struct | null {
  if (p === null || typeof p !== 'object') return null;
  const runs = scanRuns(p.size, p.layout);
  if (!runs) return null;
  const n = runs.n;
  if (!Array.isArray(p.across) || p.across.length !== n) return null;
  if (!Array.isArray(p.down) || p.down.length !== n) return null;
  for (let i = 0; i < n; i++) {
    const a = p.across[i];
    const d = p.down[i];
    if (typeof a !== 'number' || !Number.isInteger(a) || a < 0 || a > MAX_CLUE) return null;
    if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > MAX_CLUE) return null;
    if (p.layout[i] !== CELL_CLUE) {
      if (a !== 0 || d !== 0) return null; // 非提示格不得带提示和
    } else if (a === 0 && d === 0) {
      return null; // 提示格至少要有一个方向的提示
    }
  }
  const runSum: number[] = [];
  const wantAcross = new Array<boolean>(n).fill(false);
  const wantDown = new Array<boolean>(n).fill(false);
  for (let ri = 0; ri < runs.runCells.length; ri++) {
    const cells = runs.runCells[ri];
    const first = cells[0];
    const isAcross = runs.runOf[first * 2] === ri;
    const clue = isAcross ? first - 1 : first - runs.size;
    const sum = isAcross ? p.across[clue] : p.down[clue];
    if (p.layout[clue] !== CELL_CLUE) return null;
    if (sum < minSumFor(cells.length) || sum > maxSumFor(cells.length)) return null;
    if (isAcross) wantAcross[clue] = true;
    else wantDown[clue] = true;
    runSum.push(sum);
  }
  for (let i = 0; i < n; i++) {
    if ((p.across[i] !== 0) !== wantAcross[i]) return null; // 悬空提示
    if ((p.down[i] !== 0) !== wantDown[i]) return null;
  }
  return {
    n: n,
    size: runs.size,
    play: runs.play,
    runCells: runs.runCells,
    runOf: runs.runOf,
    runSum: runSum,
  };
}

function assertPuzzle(p: Puzzle): Struct {
  const st = buildStruct(p);
  if (!st) throw new Error('kakuro: invalid puzzle');
  return st;
}

function assertCell(size: number, r: number, c: number): number {
  if (
    typeof r !== 'number' ||
    typeof c !== 'number' ||
    !Number.isInteger(r) ||
    !Number.isInteger(c) ||
    r < 0 ||
    r >= size ||
    c < 0 ||
    c >= size
  ) {
    throw new RangeError('kakuro: cell out of range: r=' + r + ' c=' + c);
  }
  return r * size + c;
}

function assertDigit(v: number): void {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 9) {
    throw new Error('kakuro: digit must be an integer 1-9, got ' + String(v));
  }
}

function assertState(s: GameState): Struct {
  if (s === null || typeof s !== 'object') throw new Error('kakuro: state must be an object');
  if (DIFFICULTIES.indexOf(s.difficulty) === -1) {
    throw new Error('kakuro: unknown difficulty "' + String(s.difficulty) + '"');
  }
  if (s.size !== SIZES[s.difficulty]) {
    throw new Error('kakuro: size ' + String(s.size) + ' does not match difficulty ' + s.difficulty);
  }
  if (
    s.seed !== null &&
    (typeof s.seed !== 'number' || !Number.isInteger(s.seed) || s.seed < 0 || s.seed > 0xffffffff)
  ) {
    throw new Error('kakuro: seed must be null or a uint32, got ' + String(s.seed));
  }
  const st = assertPuzzle(s);
  const n = st.n;
  if (!Array.isArray(s.values) || s.values.length !== n) {
    throw new Error('kakuro: values must be an array of ' + n + ' cells');
  }
  if (!Array.isArray(s.notes) || s.notes.length !== n) {
    throw new Error('kakuro: notes must be an array of ' + n + ' cells');
  }
  for (let i = 0; i < n; i++) {
    const v = s.values[i];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 9) {
      throw new Error('kakuro: cell value must be 0-9, got ' + String(v) + ' at ' + i);
    }
    if (v !== 0 && s.layout[i] !== CELL_PLAY) {
      throw new Error('kakuro: value on a non-play cell at ' + i);
    }
    const m = s.notes[i];
    if (typeof m !== 'number' || !Number.isInteger(m) || m < 0 || m > ALL) {
      throw new Error('kakuro: note mask must be 0-511, got ' + String(m) + ' at ' + i);
    }
    if (m !== 0 && (s.layout[i] !== CELL_PLAY || v !== 0)) {
      throw new Error('kakuro: note on a filled or non-play cell at ' + i);
    }
  }
  if (typeof s.moves !== 'number' || !Number.isInteger(s.moves) || s.moves < 0) {
    throw new Error('kakuro: invalid moves counter');
  }
  return st;
}

function withState(s: GameState, values: number[], notes: number[], moves: number): GameState {
  return {
    difficulty: s.difficulty,
    seed: s.seed,
    size: s.size,
    layout: s.layout,
    across: s.across,
    down: s.down,
    values: values,
    notes: notes,
    moves: moves,
  };
}

// ---------------------------------------------------------------------------
// 求解器（位掩码 + 段和可行性剪枝 + MRV 回溯，解计数上限剪枝）
// ---------------------------------------------------------------------------

interface Ctx {
  st: Struct;
  vals: number[];
  /** 段 idx → 已用数字 bitmask */
  used: number[];
  /** 段 idx → 剩余待凑的和 */
  rem: number[];
  /** 段 idx → 剩余未填格数 */
  left: number[];
}

function newCtx(st: Struct): Ctx {
  const used: number[] = [];
  const rem: number[] = [];
  const left: number[] = [];
  for (let i = 0; i < st.runCells.length; i++) {
    used.push(0);
    rem.push(st.runSum[i]);
    left.push(st.runCells[i].length);
  }
  return { st: st, vals: new Array<number>(st.n).fill(0), used: used, rem: rem, left: left };
}

/** 以当前盘面装载求解上下文（玩家已填数字当给定格；重复数字不影响装载自洽） */
function ctxFromValues(st: Struct, values: number[]): Ctx {
  const ctx = newCtx(st);
  for (let k = 0; k < st.play.length; k++) {
    const cell = st.play[k];
    const v = values[cell];
    if (v === 0) continue;
    const bit = 1 << (v - 1);
    const ra = st.runOf[cell * 2];
    const rd = st.runOf[cell * 2 + 1];
    ctx.vals[cell] = v;
    ctx.used[ra] |= bit;
    ctx.used[rd] |= bit;
    ctx.rem[ra] -= v;
    ctx.rem[rd] -= v;
    ctx.left[ra]--;
    ctx.left[rd]--;
  }
  return ctx;
}

/** 该格当前可填的数字 bitmask（段内不重复 + 填入后两段仍可能凑够和） */
function candidatesOf(ctx: Ctx, cell: number): number {
  const st = ctx.st;
  const ra = st.runOf[cell * 2];
  const rd = st.runOf[cell * 2 + 1];
  const availA = ALL & ~ctx.used[ra];
  const availD = ALL & ~ctx.used[rd];
  const leftA = ctx.left[ra] - 1;
  const leftD = ctx.left[rd] - 1;
  const remA = ctx.rem[ra];
  const remD = ctx.rem[rd];
  let mask = availA & availD;
  let out = 0;
  while (mask !== 0) {
    const bit = mask & -mask;
    mask ^= bit;
    const v = BIT_VAL[bit];
    const a = availA & ~bit;
    const d = availD & ~bit;
    if (remA - v < SUM_MIN[leftA * 512 + a] || remA - v > SUM_MAX[leftA * 512 + a]) continue;
    if (remD - v < SUM_MIN[leftD * 512 + d] || remD - v > SUM_MAX[leftD * 512 + d]) continue;
    out |= bit;
  }
  return out;
}

let searchNodes = 0;
let searchAborted = false;

/**
 * 回溯数解（达到 limit 即剪枝停止）；found 非空时捕获各解。改写 ctx.vals。
 * budget >= 0 时超出节点预算即中止（searchAborted=true），返回已找到的解数。
 */
function search(ctx: Ctx, limit: number, budget: number, found: number[][] | null): number {
  const st = ctx.st;
  let best = -1;
  let bestMask = 0;
  let bestCount = 10;
  for (let k = 0; k < st.play.length; k++) {
    const cell = st.play[k];
    if (ctx.vals[cell] !== 0) continue;
    const mask = candidatesOf(ctx, cell);
    if (mask === 0) return 0; // 死路剪枝
    const cnt = POPCOUNT[mask];
    if (cnt < bestCount) {
      bestCount = cnt;
      best = cell;
      bestMask = mask;
      if (cnt === 1) break;
    }
  }
  if (best === -1) {
    if (found) found.push(ctx.vals.slice());
    return 1;
  }
  searchNodes++;
  if (budget >= 0 && searchNodes > budget) {
    searchAborted = true;
    return 0;
  }
  const ra = st.runOf[best * 2];
  const rd = st.runOf[best * 2 + 1];
  let total = 0;
  let mask = bestMask;
  while (mask !== 0 && total < limit && !searchAborted) {
    const bit = mask & -mask;
    mask ^= bit;
    const v = BIT_VAL[bit];
    ctx.vals[best] = v;
    ctx.used[ra] |= bit;
    ctx.used[rd] |= bit;
    ctx.rem[ra] -= v;
    ctx.rem[rd] -= v;
    ctx.left[ra]--;
    ctx.left[rd]--;
    total += search(ctx, limit - total, budget, found);
    ctx.vals[best] = 0;
    ctx.used[ra] ^= bit;
    ctx.used[rd] ^= bit;
    ctx.rem[ra] += v;
    ctx.rem[rd] += v;
    ctx.left[ra]++;
    ctx.left[rd]++;
  }
  return total;
}

/** 内部：带节点预算的数解；预算耗尽返回 -1 */
function countWithBudget(st: Struct, limit: number, budget: number): number {
  searchNodes = 0;
  searchAborted = false;
  const total = search(newCtx(st), limit, budget, null);
  return searchAborted ? -1 : total;
}

/**
 * 题面解计数（达到 limit 即停止）。默认 limit=2——唯一性校验只关心「恰 1 个」。
 * 只看题面（layout + 提示和），忽略玩家已填数字：唯一性是题面的性质。
 * nodeBudget 省略 = 不限；预算耗尽时返回 -1（未能证明；生成器据此重试）。
 */
export function countSolutions(puzzle: Puzzle, limit?: number, nodeBudget?: number): number {
  const lim = limit === undefined ? 2 : limit;
  if (typeof lim !== 'number' || !Number.isInteger(lim) || lim < 1) {
    throw new Error('kakuro: countSolutions limit must be a positive integer');
  }
  const st = assertPuzzle(puzzle);
  if (nodeBudget === undefined) return countWithBudget(st, lim, -1);
  if (typeof nodeBudget !== 'number' || !Number.isInteger(nodeBudget) || nodeBudget < 0) {
    throw new Error('kakuro: countSolutions nodeBudget must be a non-negative integer');
  }
  return countWithBudget(st, lim, nodeBudget);
}

/**
 * 求解题面（空盘），返回完整盘面（填数格为解，其余 0）；无解 → null。
 * 多解题面返回其中第一个（不保证特定顺序）。
 */
export function solve(puzzle: Puzzle): number[] | null {
  const st = assertPuzzle(puzzle);
  searchNodes = 0;
  searchAborted = false;
  const found: number[][] = [];
  search(newCtx(st), 1, -1, found);
  return found.length > 0 ? found[0] : null;
}

/** 最近一次 solve/countSolutions 实际展开的搜索节点数（测试断言预算用） */
export function lastSearchNodes(): number {
  return searchNodes;
}

// ---------------------------------------------------------------------------
// 生成：模板布局 → 随机填数 → 反推提示和 → 爬山修复到唯一解
// ---------------------------------------------------------------------------

/**
 * 布局模板（内区掩码，'.'=填数格 '#'=黑格；外框首行首列恒为黑格）。
 * 由穷举搜索筛出：段长 2-3、内区无整行/整列全黑、亏格 d = 填数格 - 段数 + 连通块 ≤ 5(easy)/6(hard)。
 * 生成时再叠加 8 种对称变换（翻转/转置），同一模板可产出 8 种版面。
 */
const TEMPLATES: Record<Difficulty, string[]> = {
  easy: [
    '...##/...##/##.../..#../..#..',
    '..###/...##/##.../..#../..#..',
    '..###/...##/##..#/..#../..#..',
    '..###/...##/##.../..#../..###',
  ],
  hard: [
    '##..###/##..#../...#.../..#..##/##..#../...#.../..##..#',
    '..#####/...##../##..#../..#..##/..##..#/#...#../##..#..',
    '..#####/...##../##..#../###...#/##...##/...#.../..###..',
    '##..###/##..###/..#..##/...#.../##..#../###...#/###..##',
  ],
};

/** 模板 + 对称变换（t 的 3 个 bit = 水平翻转 / 垂直翻转 / 转置，共 8 种）→ 完整 layout */
function templateLayout(size: number, tpl: string, t: number): number[] {
  const w = size - 1;
  const rows = tpl.split('/');
  const out = new Array<number>(size * size).fill(CELL_BLOCK);
  for (let r = 0; r < w; r++) {
    for (let c = 0; c < w; c++) {
      let rr = r;
      let cc = c;
      if ((t & 1) !== 0) cc = w - 1 - cc;
      if ((t & 2) !== 0) rr = w - 1 - rr;
      if ((t & 4) !== 0) {
        const tmp = rr;
        rr = cc;
        cc = tmp;
      }
      if (rows[rr].charAt(cc) === '.') out[(r + 1) * size + (c + 1)] = CELL_PLAY;
    }
  }
  return out;
}

/** 随机填数（段内不重复），返回完整盘面；超出回溯预算返回 null */
function randomFill(rng: Rng, runs: Runs): number[] | null {
  const vals = new Array<number>(runs.n).fill(0);
  const used: number[] = [];
  for (let i = 0; i < runs.runCells.length; i++) used.push(0);
  let nodes = 0;
  const rec = (k: number): boolean => {
    if (k === runs.play.length) return true;
    if (++nodes > FILL_NODES) return false;
    const cell = runs.play[k];
    const ra = runs.runOf[cell * 2];
    const rd = runs.runOf[cell * 2 + 1];
    let mask = ALL & ~(used[ra] | used[rd]);
    if (mask === 0) return false;
    const order: number[] = [];
    while (mask !== 0) {
      const bit = mask & -mask;
      mask ^= bit;
      order.push(BIT_VAL[bit]);
    }
    const shuffled = rng.shuffle(order);
    for (let i = 0; i < shuffled.length; i++) {
      const v = shuffled[i];
      const bit = 1 << (v - 1);
      vals[cell] = v;
      used[ra] |= bit;
      used[rd] |= bit;
      if (rec(k + 1)) return true;
      vals[cell] = 0;
      used[ra] ^= bit;
      used[rd] ^= bit;
    }
    return false;
  };
  return rec(0) ? vals : null;
}

/** 由布局 + 填数反推提示和，产出完整题面（layout 中非填数格按需升级为提示格） */
function buildPuzzle(size: number, layout: number[], fill: number[]): Puzzle {
  const n = size * size;
  const out = layout.slice();
  const across = new Array<number>(n).fill(0);
  const down = new Array<number>(n).fill(0);
  for (let r = 0; r < size; r++) {
    let c = 1;
    while (c < size) {
      if (out[r * size + c] !== CELL_PLAY) {
        c++;
        continue;
      }
      let sum = 0;
      let k = c;
      while (k < size && out[r * size + k] === CELL_PLAY) {
        sum += fill[r * size + k];
        k++;
      }
      across[r * size + c - 1] = sum;
      out[r * size + c - 1] = CELL_CLUE;
      c = k;
    }
  }
  for (let c = 1; c < size; c++) {
    let r = 1;
    while (r < size) {
      if (out[r * size + c] !== CELL_PLAY) {
        r++;
        continue;
      }
      let sum = 0;
      let k = r;
      while (k < size && out[k * size + c] === CELL_PLAY) {
        sum += fill[k * size + c];
        k++;
      }
      down[(r - 1) * size + c] = sum;
      out[(r - 1) * size + c] = CELL_CLUE;
      r = k;
    }
  }
  return { size: size, layout: out, across: across, down: down };
}

/**
 * 爬山修复：反复改一格数字（同时改掉它所在两段的提示和），让题面解数下降，
 * 直到恰为 1。解数持平的步以 1/2 概率接受（跳出平台）。返回唯一解盘面或 null。
 * 每次解计数都带节点上限，整局预算由 budget.left 扣减。
 */
function climbToUnique(
  rng: Rng,
  size: number,
  layout: number[],
  runs: Runs,
  fill: number[],
  budget: { left: number },
): number[] | null {
  let cur = fill;
  let st = buildStruct(buildPuzzle(size, layout, cur));
  if (!st) return null;
  let raw = countWithBudget(st, CLIMB_LIMIT, CALL_NODES);
  budget.left -= searchNodes;
  // 预算耗尽（-1）按「比任何实数解数都差」处理
  let count = raw === -1 ? CLIMB_LIMIT + 1 : raw;
  let stagnant = 0;
  for (let it = 0; it < CLIMB_ITERS && count !== 1 && stagnant < CLIMB_STAG && budget.left > 0; it++) {
    const cell = runs.play[rng.int(runs.play.length)];
    const ra = runs.runOf[cell * 2];
    const rd = runs.runOf[cell * 2 + 1];
    let usedMask = 0;
    for (let j = 0; j < runs.runCells[ra].length; j++) {
      const v = cur[runs.runCells[ra][j]];
      if (v !== 0) usedMask |= 1 << (v - 1);
    }
    for (let j = 0; j < runs.runCells[rd].length; j++) {
      const v = cur[runs.runCells[rd][j]];
      if (v !== 0) usedMask |= 1 << (v - 1);
    }
    const opts: number[] = [];
    for (let v = 1; v <= 9; v++) {
      if ((usedMask & (1 << (v - 1))) === 0 && v !== cur[cell]) opts.push(v);
    }
    if (opts.length === 0) {
      stagnant++;
      continue;
    }
    const next = cur.slice();
    next[cell] = opts[rng.int(opts.length)];
    const st2 = buildStruct(buildPuzzle(size, layout, next));
    if (!st2) {
      stagnant++;
      continue;
    }
    const c = countWithBudget(st2, CLIMB_LIMIT, CALL_NODES);
    budget.left -= searchNodes;
    const eff = c === -1 ? CLIMB_LIMIT + 1 : c;
    if (eff < count) {
      cur = next;
      count = eff;
      stagnant = 0;
    } else if (eff === count && rng.next() < 0.5) {
      cur = next;
      stagnant++;
    } else {
      stagnant++;
    }
  }
  if (count !== 1) return null;
  // 终检：不带预算再数一次，确保交付的题面确实唯一（多解/无解一律作废）
  const final = buildStruct(buildPuzzle(size, layout, cur));
  if (!final) return null;
  const verify = countWithBudget(final, 2, CALL_NODES);
  budget.left -= searchNodes;
  return verify === 1 ? cur : null;
}

/** 最近一次 newGame 的生成统计（测试断言预算上界用；确定性，与机器速度无关） */
let genAttempts = 0;
let genNodes = 0;

/** 最近一次 newGame 的尝试次数与累计求解节点数 */
export function lastGenStats(): { attempts: number; nodes: number } {
  return { attempts: genAttempts, nodes: genNodes };
}

/**
 * 内置兜底题（encodePuzzle 格式；测试断言其可解析且唯一解）。
 * 由本生成器产出后固化：生成预算耗尽（极慢设备 / 未来参数调整）时兜底，保证「绝不卡死、
 * 绝不给出多解题」。兜底题与 seed 无关，但生成过程本身是确定性的（同 seed → 同结果，
 * 含是否走到兜底）。
 */
export const FALLBACK_PUZZLES: Record<Difficulty, string> = {
  easy: 'xxxd0ed08xxxa06..xxxb0e0e..xxb050h..d0ed0da0h..a0b..a0b..a0g..',
  hard: 'xxxxd07d0exxxxxa0c..d0fxxxxb0f0b...d0dxd03b0b0d..b0e09..a0a...b0a0j...a08..b0b0c..xxxxa08..xxxxxa0h..xxx',
};

function makeResult(
  difficulty: Difficulty,
  seed: number | null,
  p: Puzzle,
  solution: number[],
  fallback: boolean,
): NewGameResult {
  const n = p.size * p.size;
  return {
    state: {
      difficulty: difficulty,
      seed: seed,
      size: p.size,
      layout: p.layout.slice(),
      across: p.across.slice(),
      down: p.down.slice(),
      values: new Array<number>(n).fill(0),
      notes: new Array<number>(n).fill(0),
      moves: 0,
    },
    solution: solution,
    fallback: fallback,
  };
}

/**
 * 开新局：生成一个**唯一解**题面。
 * - seed 缺省 → 内部用 Date.now() 做种子（随机组局），state.seed 记 null；
 * - 同 seed 必产出同题面（每日挑战基础）。
 * - 生成预算耗尽时回退到内置兜底题（fallback=true），绝不抛错、绝不返回多解题。
 */
export function newGame(opts: { difficulty: Difficulty; seed?: number }): NewGameResult {
  if (!opts || DIFFICULTIES.indexOf(opts.difficulty) === -1) {
    throw new Error('kakuro: unknown difficulty "' + String(opts && opts.difficulty) + '"');
  }
  if (
    opts.seed !== undefined &&
    (typeof opts.seed !== 'number' ||
      !Number.isInteger(opts.seed) ||
      opts.seed < 0 ||
      opts.seed > 0xffffffff)
  ) {
    throw new Error('kakuro: seed must be a uint32, got ' + String(opts.seed));
  }
  const difficulty = opts.difficulty;
  const size = SIZES[difficulty];
  const seed = opts.seed === undefined ? null : opts.seed;
  const rng = createRng(seed === null ? Date.now() >>> 0 : seed);
  const tpls = TEMPLATES[difficulty];
  const budget = { left: GEN_NODES };
  genAttempts = 0;
  genNodes = 0;

  for (let attempt = 0; attempt < GEN_ATTEMPTS && budget.left > 0; attempt++) {
    const layout = templateLayout(size, tpls[rng.int(tpls.length)], rng.int(8));
    const runs = scanRuns(size, layout);
    if (!runs) continue;
    const fill = randomFill(rng, runs);
    if (!fill) continue;
    genAttempts++;
    const sol = climbToUnique(rng, size, layout, runs, fill, budget);
    if (sol) {
      genNodes = GEN_NODES - budget.left;
      return makeResult(difficulty, seed, buildPuzzle(size, layout, sol), sol, false);
    }
  }
  genNodes = GEN_NODES - budget.left;

  const fb = decodePuzzle(FALLBACK_PUZZLES[difficulty], size);
  if (!fb) throw new Error('kakuro: built-in fallback puzzle is corrupt (' + difficulty + ')');
  const sol = solve(fb);
  return makeResult(difficulty, seed, fb, sol || [], true);
}

// ---------------------------------------------------------------------------
// 对局推进
// ---------------------------------------------------------------------------

/**
 * 在 (r,c) 填入数字 v。
 * - 非填数格 / 同值重填：no-op，返回**原引用**（render 依此不入 undo 栈、不计步数）；
 * - 否则写入并清除该格笔记，moves+1。
 * - 越界 r/c 或非法 v：throw（编程错误）。
 */
export function applyMove(state: GameState, r: number, c: number, v: number): GameState {
  const st = assertState(state);
  const idx = assertCell(state.size, r, c);
  assertDigit(v);
  if (state.layout[idx] !== CELL_PLAY) return state;
  if (state.values[idx] === v) return state;
  const values = state.values.slice();
  values[idx] = v;
  const notes = state.notes.slice();
  notes[idx] = 0;
  return withState(state, values, notes, state.moves + 1);
}

/** 清空 (r,c) 的数字与笔记；非填数格或本就是空格：no-op 返回原引用。 */
export function clearCell(state: GameState, r: number, c: number): GameState {
  const st = assertState(state);
  const idx = assertCell(state.size, r, c);
  if (state.layout[idx] !== CELL_PLAY) return state;
  if (state.values[idx] === 0 && state.notes[idx] === 0) return state;
  const values = state.values.slice();
  values[idx] = 0;
  const notes = state.notes.slice();
  notes[idx] = 0;
  return withState(state, values, notes, state.moves + 1);
}

/**
 * 翻转 (r,c) 的铅笔标记 v。非填数格或该格已有数字：no-op 返回原引用。
 * 笔记不改盘面，不计步数。
 */
export function toggleNote(state: GameState, r: number, c: number, v: number): GameState {
  const st = assertState(state);
  const idx = assertCell(state.size, r, c);
  assertDigit(v);
  if (state.layout[idx] !== CELL_PLAY) return state;
  if (state.values[idx] !== 0) return state;
  const notes = state.notes.slice();
  notes[idx] ^= 1 << (v - 1);
  return withState(state, state.values, notes, state.moves);
}

/**
 * 该空格按当前盘面可填的数字（升序 1-9）：段内不重复，且填入后两段剩余和仍落在可行区间。
 * 这是**必要条件**筛选（与求解器剪枝同源）：结果可能包含最终凑不成的数字，
 * 但一定包含全部可行数字。该格已填或非填数格时返回 []。
 */
export function getCandidates(state: GameState, r: number, c: number): number[] {
  const st = assertState(state);
  const idx = assertCell(state.size, r, c);
  if (state.layout[idx] !== CELL_PLAY || state.values[idx] !== 0) return [];
  const mask = candidatesOf(ctxFromValues(st, state.values), idx);
  const out: number[] = [];
  for (let v = 1; v <= 9; v++) {
    if ((mask & (1 << (v - 1))) !== 0) out.push(v);
  }
  return out;
}

/**
 * 规则冲突格（升序 idx），供 Check 按钮标错；不含 notes、不对照 solution（存档天然防翻答案）：
 *  1. 段内重复：同一段里出现 ≥2 次的数字，其全部所在格；
 *  2. 段已填满但和 ≠ 提示数：整段；
 *  3. 段未填满但已不可能凑出提示和（剩余和落在「剩余格数 × 可用数字」的可取区间外）：
 *     该段已填的格。
 */
export function checkErrors(state: GameState): number[] {
  const st = assertState(state);
  const flagged = new Array<boolean>(st.n).fill(false);
  for (let ri = 0; ri < st.runCells.length; ri++) {
    const cells = st.runCells[ri];
    let filled = 0;
    let total = 0;
    let used = 0;
    let dup = 0;
    for (let j = 0; j < cells.length; j++) {
      const v = state.values[cells[j]];
      if (v === 0) continue;
      const bit = 1 << (v - 1);
      filled++;
      total += v;
      if ((used & bit) !== 0) dup |= bit;
      used |= bit;
    }
    if (dup !== 0) {
      for (let j = 0; j < cells.length; j++) {
        const v = state.values[cells[j]];
        if (v !== 0 && (dup & (1 << (v - 1))) !== 0) flagged[cells[j]] = true;
      }
    }
    const left = cells.length - filled;
    if (left === 0) {
      if (total !== st.runSum[ri]) {
        for (let j = 0; j < cells.length; j++) flagged[cells[j]] = true;
      }
    } else if (filled > 0) {
      const avail = ALL & ~used;
      const rem = st.runSum[ri] - total;
      if (rem < SUM_MIN[left * 512 + avail] || rem > SUM_MAX[left * 512 + avail]) {
        for (let j = 0; j < cells.length; j++) {
          if (state.values[cells[j]] !== 0) flagged[cells[j]] = true;
        }
      }
    }
  }
  const out: number[] = [];
  for (let i = 0; i < st.n; i++) {
    if (flagged[i]) out.push(i);
  }
  return out;
}

/** 全部填数格非空，且每段数字不重复、和等于提示数 → 完成。 */
export function isSolved(state: GameState): boolean {
  const st = assertState(state);
  for (let k = 0; k < st.play.length; k++) {
    if (state.values[st.play[k]] === 0) return false;
  }
  for (let ri = 0; ri < st.runCells.length; ri++) {
    const cells = st.runCells[ri];
    let total = 0;
    let used = 0;
    for (let j = 0; j < cells.length; j++) {
      const v = state.values[cells[j]];
      if (v === 0) return false;
      const bit = 1 << (v - 1);
      if ((used & bit) !== 0) return false; // 段内重复
      used |= bit;
      total += v;
    }
    if (total !== st.runSum[ri]) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 题面编码（存档 layout 段与内置兜底题共用）
// ---------------------------------------------------------------------------

function b36x2(v: number): string {
  const s = v.toString(36);
  return s.length >= 2 ? s : '0' + s;
}

function parseB36x2(raw: string, pos: number): number {
  let v = 0;
  for (let i = 0; i < 2; i++) {
    const code = raw.charCodeAt(pos + i);
    let d = -1;
    if (code >= 48 && code <= 57) d = code - 48; // 0-9
    else if (code >= 97 && code <= 122) d = code - 87; // a-z
    if (d < 0) return -1;
    v = v * 36 + d;
  }
  return v;
}

/**
 * 题面 → 紧凑串（行优先逐格）：
 *   `x` 黑格、`.` 填数格、`a`+`AA` 仅横向提示、`d`+`DD` 仅纵向提示、`b`+`AA`+`DD` 双向提示
 * （提示和为 2 位小写 base36，3..45 → `03`..`19`）。
 */
export function encodePuzzle(p: Puzzle): string {
  assertPuzzle(p);
  const n = p.size * p.size;
  let out = '';
  for (let i = 0; i < n; i++) {
    if (p.layout[i] === CELL_BLOCK) {
      out += 'x';
    } else if (p.layout[i] === CELL_PLAY) {
      out += '.';
    } else {
      const a = p.across[i];
      const d = p.down[i];
      if (a > 0 && d > 0) out += 'b' + b36x2(a) + b36x2(d);
      else if (a > 0) out += 'a' + b36x2(a);
      else out += 'd' + b36x2(d);
    }
  }
  return out;
}

/**
 * encodePuzzle 的逆；任何非法/损坏/结构不自洽的输入 → null（绝不抛）。
 * 严格校验：字符集、提示和范围、恰好 n 格、无尾随字符、提示和与段一一对应。
 */
export function decodePuzzle(raw: string, size: number): Puzzle | null {
  try {
    if (typeof raw !== 'string') return null;
    if (size !== 6 && size !== 8) return null;
    const n = size * size;
    const layout = new Array<number>(n).fill(CELL_BLOCK);
    const across = new Array<number>(n).fill(0);
    const down = new Array<number>(n).fill(0);
    let i = 0;
    let pos = 0;
    while (i < n) {
      if (pos >= raw.length) return null;
      const ch = raw.charAt(pos);
      pos++;
      if (ch === 'x') {
        layout[i] = CELL_BLOCK;
        i++;
      } else if (ch === '.') {
        layout[i] = CELL_PLAY;
        i++;
      } else if (ch === 'a' || ch === 'd' || ch === 'b') {
        const need = ch === 'b' ? 4 : 2;
        if (pos + need > raw.length) return null;
        const first = parseB36x2(raw, pos);
        if (first < 1 || first > MAX_CLUE) return null;
        pos += 2;
        let second = 0;
        if (ch === 'b') {
          second = parseB36x2(raw, pos);
          if (second < 1 || second > MAX_CLUE) return null;
          pos += 2;
        }
        layout[i] = CELL_CLUE;
        if (ch === 'a') across[i] = first;
        else if (ch === 'd') down[i] = first;
        else {
          across[i] = first;
          down[i] = second;
        }
        i++;
      } else {
        return null;
      }
    }
    if (pos !== raw.length) return null; // 尾随字符
    const p: Puzzle = { size: size, layout: layout, across: across, down: down };
    return buildStruct(p) ? p : null;
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 存档序列化
// ---------------------------------------------------------------------------

/**
 * 紧凑存档字符串（题面+进度+笔记+步数；不含 solution，契约决策⑤）。
 *
 * 格式（`;` 分 7 段）：
 *   `kak1;<difficulty>;<seed|->;<layout>;<values>;<notes|->;<moves>`
 *
 * - layout：encodePuzzle 产物（题面自包含，生成算法演进不影响旧档）。
 * - values：n 个十进制数字字符（0-9；非填数格恒 0）。
 * - notes：非零格条目 `<idx base36>.<mask base36>` 逗号分隔；全零时为 `-`。
 * - moves：十进制步数。
 *
 * 不用 JSON：存档会被 storage 载荷二次 JSON.stringify，无引号转义膨胀，
 * cookie 层 3.5KB 上限更安全。
 * 抛错条件同 assertState（编程错误）；deserialize 才负责宽容。
 */
export function serialize(state: GameState): string {
  assertState(state);
  const n = state.size * state.size;
  let valuesStr = '';
  for (let i = 0; i < n; i++) valuesStr += String(state.values[i]);
  const noteParts: string[] = [];
  for (let i = 0; i < n; i++) {
    const m = state.notes[i];
    if (m !== 0) noteParts.push(i.toString(36) + '.' + m.toString(36));
  }
  const seedStr = state.seed === null ? '-' : String(state.seed >>> 0);
  return (
    'kak1;' +
    state.difficulty +
    ';' +
    seedStr +
    ';' +
    encodePuzzle(state) +
    ';' +
    valuesStr +
    ';' +
    (noteParts.length > 0 ? noteParts.join(',') : '-') +
    ';' +
    state.moves
  );
}

/**
 * 解析 serialize 产物；任何非法/损坏/缺字段输入 → null（绝不抛）。
 * 严格校验：段数、版本、难度词表、seed 范围、题面结构（decodePuzzle）、值域与落位、
 * notes 条目（落位/去重/不得落在已填格）、步数范围。
 * 盘面可玩性（段和/重复）不在校验范围：玩家本就可以填出错误数字。
 */
export function deserialize(raw: string): GameState | null {
  try {
    if (typeof raw !== 'string') return null;
    const segs = raw.split(';');
    if (segs.length !== 7 || segs[0] !== 'kak1') return null;

    const difficulty = segs[1] as Difficulty;
    if (DIFFICULTIES.indexOf(difficulty) === -1) return null;
    const size = SIZES[difficulty];
    const n = size * size;

    let seed: number | null;
    if (segs[2] === '-') {
      seed = null;
    } else {
      if (!/^\d{1,10}$/.test(segs[2])) return null;
      seed = Number(segs[2]);
      if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) return null;
    }

    const puzzle = decodePuzzle(segs[3], size);
    if (!puzzle) return null;

    const valuesStr = segs[4];
    if (valuesStr.length !== n) return null;
    const values = new Array<number>(n);
    for (let i = 0; i < n; i++) {
      const code = valuesStr.charCodeAt(i);
      if (code < 48 || code > 57) return null;
      const v = code - 48;
      if (v !== 0 && puzzle.layout[i] !== CELL_PLAY) return null;
      values[i] = v;
    }

    const notes = new Array<number>(n).fill(0);
    if (segs[5] !== '-') {
      const parts = segs[5].split(',');
      for (let p = 0; p < parts.length; p++) {
        const dot = parts[p].indexOf('.');
        if (dot <= 0) return null;
        const idxStr = parts[p].slice(0, dot);
        const maskStr = parts[p].slice(dot + 1);
        if (!/^[0-9a-z]{1,2}$/.test(idxStr) || !/^[0-9a-z]{1,3}$/.test(maskStr)) return null;
        const idx = parseInt(idxStr, 36);
        const mask = parseInt(maskStr, 36);
        if (!(idx >= 0 && idx < n) || !(mask >= 1 && mask <= ALL)) return null;
        if (notes[idx] !== 0) return null; // 重复条目
        if (puzzle.layout[idx] !== CELL_PLAY || values[idx] !== 0) return null;
        notes[idx] = mask;
      }
    }

    if (!/^\d{1,5}$/.test(segs[6])) return null;
    const moves = Number(segs[6]);

    return {
      difficulty: difficulty,
      seed: seed,
      size: size,
      layout: puzzle.layout,
      across: puzzle.across,
      down: puzzle.down,
      values: values,
      notes: notes,
      moves: moves,
    };
  } catch (e) {
    return null;
  }
}
