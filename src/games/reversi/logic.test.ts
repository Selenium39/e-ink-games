/**
 * reversi/logic 单测（契约 §5 + 任务书验收标准）。
 * 纯 Node 环境（vitest），无 DOM。悔棋一轮的语义经 _engine/state 状态机验证。
 */

import { describe, it, expect } from 'vitest';
import {
  newGame,
  applyMove,
  legalMoves,
  movesFor,
  flipsFor,
  isLegalMove,
  discCount,
  bestMove,
  lastSearchNodes,
  serialize,
  deserialize,
  other,
  CELLS,
  SIZE,
  DIFFICULTIES,
  type Board,
  type Difficulty,
  type GameState,
  type Player,
} from './logic';
import { createState } from '../_engine/state';
import { createRng } from '../_engine/rng';

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

/** 8 行字符串 → 盘面：'B' 黑 / 'W' 白 / '.' 空 */
function fromRows(rows: string[]): Board {
  if (rows.length !== SIZE) throw new Error('need 8 rows');
  const b: Board = [];
  for (let r = 0; r < SIZE; r++) {
    if (rows[r].length !== SIZE) throw new Error('need 8 cols in row ' + r);
    for (let c = 0; c < SIZE; c++) {
      const ch = rows[r].charAt(c);
      b.push(ch === 'B' ? 1 : ch === 'W' ? 2 : 0);
    }
  }
  return b;
}

function boardStr(board: Board): string {
  let s = '';
  for (let i = 0; i < CELLS; i++) s += String(board[i]);
  return s;
}

function at(r: number, c: number): number {
  return r * SIZE + c;
}

/** 手摆局面（默认 easy 难度、进行中） */
function stateOf(board: Board, turn: Player, extra?: Partial<GameState>): GameState {
  const base: GameState = {
    difficulty: 'easy',
    board: board,
    turn: turn,
    status: 'playing',
    winner: 0,
    passed: 0,
    last: -1,
    moves: 0,
  };
  return extra ? Object.assign(base, extra) : base;
}

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k in v as Record<string, unknown>) {
      deepFreeze((v as Record<string, unknown>)[k]);
    }
  }
  return v;
}

function emptyBoard(): Board {
  const b: Board = [];
  for (let i = 0; i < CELLS; i++) b.push(0);
  return b;
}

/** 随机对局（双方随机合法步），返回走过的全部局面 */
function randomGame(seed: number): GameState[] {
  const rng = createRng(seed);
  const out: GameState[] = [];
  let s = newGame({ difficulty: 'easy' });
  out.push(s);
  while (s.status === 'playing') {
    const moves = legalMoves(s);
    const next = applyMove(s, moves[rng.int(moves.length)]);
    if (next === s) throw new Error('random game stuck');
    s = next;
    out.push(s);
  }
  return out;
}

/** 两档 AI 对弈一局（黑先），返回终局 */
function playMatch(black: Difficulty, white: Difficulty, seed: number): GameState {
  const rnd = createRng(seed).next;
  let s = newGame({ difficulty: 'easy' });
  let plies = 0;
  while (s.status === 'playing') {
    const idx = bestMove(s, s.turn === 1 ? black : white, rnd);
    expect(idx).toBeGreaterThanOrEqual(0);
    const next = applyMove(s, idx);
    expect(next).not.toBe(s);
    s = next;
    plies++;
  }
  expect(plies).toBeLessThanOrEqual(60); // 60 个空格，每手必落一子
  return s;
}

/** 与 render.undoRound 同语义：回退到「玩家上一手之前」 */
function undoRound(m: ReturnType<typeof createState<GameState>>): number {
  let steps = 0;
  while (m.canUndo() && steps < 8) {
    const prev = m.undo();
    steps++;
    if (prev === null || prev.turn === 1) break;
  }
  return steps;
}

// ---------------------------------------------------------------------------
// 初始局面
// ---------------------------------------------------------------------------

describe('初始局面', () => {
  it('标准开局：黑 e4/d5、白 d4/e5，黑先，子数 2:2', () => {
    const s = newGame({ difficulty: 'easy' });
    expect(s.board.length).toBe(CELLS);
    let discs = 0;
    for (let i = 0; i < CELLS; i++) {
      if (s.board[i] !== 0) discs++;
      else expect(s.board[i]).toBe(0);
    }
    expect(discs).toBe(4);
    expect(s.board[at(3, 4)]).toBe(1); // e4 黑
    expect(s.board[at(4, 3)]).toBe(1); // d5 黑
    expect(s.board[at(3, 3)]).toBe(2); // d4 白
    expect(s.board[at(4, 4)]).toBe(2); // e5 白
    expect(discCount(s.board, 1)).toBe(2);
    expect(discCount(s.board, 2)).toBe(2);
    expect(s.turn).toBe(1);
    expect(s.status).toBe('playing');
    expect(s.winner).toBe(0);
    expect(s.passed).toBe(0);
    expect(s.last).toBe(-1);
    expect(s.moves).toBe(0);
  });

  it('初始合法步恰为 d3 / c4 / f5 / e6 四格', () => {
    const s = newGame({ difficulty: 'medium' });
    expect(legalMoves(s)).toEqual([at(2, 3), at(3, 2), at(4, 5), at(5, 4)]);
    expect(s.difficulty).toBe('medium');
  });

  it('三档难度都能开局；非法难度 throw', () => {
    for (const d of DIFFICULTIES) {
      expect(newGame({ difficulty: d }).difficulty).toBe(d);
    }
    expect(() => newGame({ difficulty: 'expert' as Difficulty })).toThrow();
    expect(() => newGame(undefined as unknown as { difficulty: Difficulty })).toThrow();
  });

  it('other 互为对方', () => {
    expect(other(1)).toBe(2);
    expect(other(2)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 合法步生成
// ---------------------------------------------------------------------------

describe('合法步生成', () => {
  it('空盘与满盘都没有合法步', () => {
    const empty = emptyBoard();
    expect(movesFor(empty, 1)).toEqual([]);
    expect(movesFor(empty, 2)).toEqual([]);
    const full = emptyBoard();
    for (let i = 0; i < CELLS; i++) full[i] = i % 2 === 0 ? 1 : 2;
    expect(movesFor(full, 1)).toEqual([]);
    expect(movesFor(full, 2)).toEqual([]);
  });

  it('占格与夹不住子的空格不合法，落子为 no-op（返回原引用）', () => {
    const s = newGame({ difficulty: 'easy' });
    expect(isLegalMove(s, at(3, 3))).toBe(false); // 已有子
    expect(isLegalMove(s, at(0, 0))).toBe(false); // 空但夹不住
    expect(applyMove(s, at(3, 3))).toBe(s);
    expect(applyMove(s, at(0, 0))).toBe(s);
    expect(isLegalMove(s, at(2, 3))).toBe(true);
  });

  it('flipsFor 返回被翻的子，且不改动盘面', () => {
    const s = newGame({ difficulty: 'easy' });
    const before = boardStr(s.board);
    expect(flipsFor(s.board, at(2, 3), 1)).toEqual([at(3, 3)]);
    expect(flipsFor(s.board, at(3, 2), 1)).toEqual([at(3, 3)]);
    expect(flipsFor(s.board, at(4, 5), 1)).toEqual([at(4, 4)]);
    expect(flipsFor(s.board, at(5, 4), 1)).toEqual([at(4, 4)]);
    expect(flipsFor(s.board, at(0, 0), 1)).toEqual([]);
    expect(flipsFor(s.board, at(3, 3), 1)).toEqual([]); // 占格
    expect(boardStr(s.board)).toBe(before);
  });

  it('夹子必须以己方子收尾：对方子顶到边界不算', () => {
    const b = fromRows([
      'WWW.....',
      'BWW.....',
      '........',
      '........',
      '........',
      '........',
      '........',
      '........',
    ]);
    // 第 0 行白子顶到左边界，没有黑子收尾 → (0,3) 不合法
    expect(flipsFor(b, at(0, 3), 1)).toEqual([]);
    // 第 1 行黑子收尾 → (1,3) 合法，翻两子
    expect(flipsFor(b, at(1, 3), 1).sort((x, y) => x - y)).toEqual([at(1, 1), at(1, 2)]);
  });

  it('越界或非整数 idx 属编程错误：throw', () => {
    const s = newGame({ difficulty: 'easy' });
    expect(() => applyMove(s, -1)).toThrow(RangeError);
    expect(() => applyMove(s, CELLS)).toThrow(RangeError);
    expect(() => applyMove(s, 1.5)).toThrow(RangeError);
    expect(() => isLegalMove(s, 64)).toThrow(RangeError);
    expect(() => flipsFor(s.board, -1, 1)).toThrow(RangeError);
    expect(() => flipsFor(s.board, 0, 3 as Player)).toThrow();
    expect(() => movesFor(s.board, 0 as Player)).toThrow();
  });

  it('isLegalMove 与 legalMoves 在随机对局各局面一致', () => {
    for (const seed of [11, 29]) {
      const states = randomGame(seed);
      for (const s of states) {
        const list = legalMoves(s);
        for (let i = 0; i < CELLS; i++) {
          expect(isLegalMove(s, i)).toBe(list.indexOf(i) !== -1);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 落子与翻子
// ---------------------------------------------------------------------------

describe('多方向翻子', () => {
  it('一次落子同时在四个方向翻子，夹不住的方向不动', () => {
    const b = fromRows([
      '........',
      '...B.B..',
      '...WW...',
      '.BW.....',
      '...WW...',
      '.....B..',
      '........',
      '........',
    ]);
    const s = stateOf(b, 1);
    expect(flipsFor(b, at(3, 3), 1).sort((x, y) => x - y)).toEqual(
      [at(2, 3), at(2, 4), at(3, 2), at(4, 4)].sort((x, y) => x - y),
    );
    const next = applyMove(s, at(3, 3));
    expect(next).not.toBe(s);
    expect(next.board[at(3, 3)]).toBe(1);
    expect(next.board[at(2, 3)]).toBe(1); // 上
    expect(next.board[at(2, 4)]).toBe(1); // 右上
    expect(next.board[at(3, 2)]).toBe(1); // 左
    expect(next.board[at(4, 4)]).toBe(1); // 右下
    expect(next.board[at(4, 3)]).toBe(2); // 下方白子后无黑子收尾 → 不翻
    expect(discCount(next.board, 1)).toBe(9);
    expect(discCount(next.board, 2)).toBe(1);
    expect(next.last).toBe(at(3, 3));
    expect(next.moves).toBe(1);
  });

  it('连续同色串整串翻转：横 / 竖 / 斜各三子，方向不对的不翻', () => {
    const b = fromRows([
      'BWW.....',
      'BWWW....',
      'W..WW...',
      'W.W.W...',
      '.W..W...',
      'B...B...',
      '........',
      '........',
    ]);
    const s = stateOf(b, 1);
    // (1,4) 向左夹 (1,1)(1,2)(1,3)；向下夹 (2,4)(3,4)(4,4)；向左下夹 (2,3)(3,2)(4,1)
    expect(flipsFor(b, at(1, 4), 1).sort((x, y) => x - y)).toEqual(
      [at(1, 1), at(1, 2), at(1, 3), at(2, 4), at(3, 4), at(4, 4), at(2, 3), at(3, 2), at(4, 1)].sort(
        (x, y) => x - y,
      ),
    );
    const next = applyMove(s, at(1, 4));
    expect(next).not.toBe(s);
    expect(next.board[at(1, 1)]).toBe(1);
    expect(next.board[at(1, 2)]).toBe(1);
    expect(next.board[at(1, 3)]).toBe(1);
    expect(next.board[at(2, 4)]).toBe(1);
    expect(next.board[at(3, 4)]).toBe(1);
    expect(next.board[at(4, 4)]).toBe(1);
    expect(next.board[at(2, 3)]).toBe(1);
    expect(next.board[at(3, 2)]).toBe(1);
    expect(next.board[at(4, 1)]).toBe(1);
    // 顶行 (0,1)(0,2) 的白子不在任何被夹方向上：保持白
    expect(next.board[at(0, 1)]).toBe(2);
    expect(next.board[at(0, 2)]).toBe(2);
    expect(discCount(next.board, 1)).toBe(14);
    expect(discCount(next.board, 2)).toBe(4);
  });

  it('落子不改动入参（深冻结后仍可落子）', () => {
    const s = deepFreeze(newGame({ difficulty: 'hard' }));
    const next = applyMove(s, at(2, 3));
    expect(next.board[at(2, 3)]).toBe(1);
    expect(next.board[at(3, 3)]).toBe(1);
    expect(next.board[at(3, 4)]).toBe(1);
    expect(next.board[at(4, 3)]).toBe(1);
    expect(next.board[at(4, 4)]).toBe(2);
    expect(next.turn).toBe(2);
    expect(next.passed).toBe(0);
    expect(s.board[at(2, 3)]).toBe(0);
    expect(s.moves).toBe(0);
  });

  it('白方落子同样按规则翻黑子，且不计入玩家步数', () => {
    const s0 = applyMove(newGame({ difficulty: 'easy' }), at(2, 3));
    expect(s0.turn).toBe(2);
    const s1 = applyMove(s0, at(2, 2)); // 白夹住 (3,3)
    expect(s1).not.toBe(s0);
    expect(s1.board[at(2, 2)]).toBe(2);
    expect(s1.board[at(3, 3)]).toBe(2);
    expect(s1.last).toBe(at(2, 2));
    expect(s1.moves).toBe(1); // 只有黑方那一手计入
  });
});

// ---------------------------------------------------------------------------
// 跳过回合
// ---------------------------------------------------------------------------

describe('跳过回合', () => {
  // 黑走 (0,2) 翻掉顶行三白后：白无合法步、黑仍有 (7,1) 一手
  const board = [
    '...WWWB.',
    '........',
    '........',
    '........',
    '........',
    '........',
    '........',
    '..WWWBBB',
  ];
  // 颜色互换的镜像局面：白走 (0,2) 后黑无合法步、白仍有 (7,1) 一手
  const mirrored = [
    '...BBBW.',
    '........',
    '........',
    '........',
    '........',
    '........',
    '........',
    '..BBBWWW',
  ];

  it('电脑无合法步 → 玩家连走，passed=2，turn 仍为黑', () => {
    const s = stateOf(fromRows(board), 1);
    expect(legalMoves(s)).toEqual([at(0, 2), at(7, 1)]);
    const next = applyMove(s, at(0, 2));
    expect(next.status).toBe('playing');
    expect(next.turn).toBe(1);
    expect(next.passed).toBe(2);
    expect(movesFor(next.board, 2)).toEqual([]);
    expect(legalMoves(next)).toEqual([at(7, 1)]);
    expect(next.moves).toBe(1);
  });

  it('玩家无合法步 → 电脑连走，passed=1，turn 仍为白', () => {
    const s = stateOf(fromRows(mirrored), 2);
    expect(legalMoves(s)).toEqual([at(0, 2), at(7, 1)]);
    const next = applyMove(s, at(0, 2));
    expect(next.status).toBe('playing');
    expect(next.turn).toBe(2);
    expect(next.passed).toBe(1);
    expect(movesFor(next.board, 1)).toEqual([]);
    expect(legalMoves(next)).toEqual([at(7, 1)]);
    expect(next.moves).toBe(0); // 白方落子不计入玩家步数
  });

  it('双方都有步时不跳过（passed=0）', () => {
    const next = applyMove(newGame({ difficulty: 'easy' }), at(2, 3));
    expect(next.turn).toBe(2);
    expect(next.passed).toBe(0);
  });

  it('随机对局中：每一步的 passed 都与盘面自洽', () => {
    for (const seed of [3, 17, 42]) {
      for (const s of randomGame(seed)) {
        if (s.status !== 'playing') {
          expect(s.passed).toBe(0);
          continue;
        }
        // 轮到的一方必定有棋可走（settle 只把回合交给有步的一方）
        expect(movesFor(s.board, s.turn).length).toBeGreaterThan(0);
        // passed 非 0 ⇒ 被跳过方必是当前回合方的对手且确实无棋可走。
        // 反向不成立：passed=0 时「刚走完的那一方」可能恰好无步，但回合已正常交出。
        if (s.passed !== 0) {
          expect(s.passed).toBe(other(s.turn));
          expect(movesFor(s.board, s.passed)).toEqual([]);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 终局判定与平局
// ---------------------------------------------------------------------------

describe('终局判定', () => {
  it('双方无步即终局：子多者胜', () => {
    const s0 = stateOf(
      fromRows([
        '...WWWB.',
        '........',
        '........',
        '........',
        '........',
        '........',
        '........',
        '..WWWBBB',
      ]),
      1,
    );
    const s1 = applyMove(s0, at(0, 2)); // 电脑被跳过
    const s2 = applyMove(s1, at(7, 1)); // 玩家再走一子 → 双方无步
    expect(s2.status).toBe('won');
    expect(s2.winner).toBe(1);
    expect(s2.passed).toBe(0);
    expect(discCount(s2.board, 1)).toBe(12);
    expect(discCount(s2.board, 2)).toBe(0);
    expect(legalMoves(s2)).toEqual([]);
  });

  it('白多则 winner=2（玩家视角 lose）', () => {
    const s0 = stateOf(
      fromRows([
        '...BBBW.',
        '........',
        '........',
        '........',
        '........',
        '........',
        '........',
        '..BBBWWW',
      ]),
      2,
    );
    const s1 = applyMove(s0, at(0, 2)); // 玩家被跳过
    expect(s1.passed).toBe(1);
    const s2 = applyMove(s1, at(7, 1));
    expect(s2.status).toBe('won');
    expect(s2.winner).toBe(2);
    expect(discCount(s2.board, 2)).toBe(12);
  });

  it('终局后落子为 no-op', () => {
    const s0 = stateOf(
      fromRows([
        '...WWWB.',
        '........',
        '........',
        '........',
        '........',
        '........',
        '........',
        '..WWWBBB',
      ]),
      1,
    );
    const over = applyMove(applyMove(s0, at(0, 2)), at(7, 1));
    expect(applyMove(over, at(0, 0))).toBe(over);
    expect(isLegalMove(over, at(0, 0))).toBe(false);
  });

  it('随机对局终局时：双方无步，且胜负与子数一致', () => {
    for (const seed of [5, 23, 77]) {
      const states = randomGame(seed);
      const end = states[states.length - 1];
      expect(end.status === 'won' || end.status === 'draw').toBe(true);
      expect(movesFor(end.board, 1)).toEqual([]);
      expect(movesFor(end.board, 2)).toEqual([]);
      const b = discCount(end.board, 1);
      const w = discCount(end.board, 2);
      if (b === w) {
        expect(end.status).toBe('draw');
        expect(end.winner).toBe(0);
      } else {
        expect(end.status).toBe('won');
        expect(end.winner).toBe(b > w ? 1 : 2);
      }
      expect(b + w).toBeLessThanOrEqual(CELLS);
    }
  });
});

describe('平局', () => {
  it('双方无步且子数相等 → draw，winner=0', () => {
    const s = stateOf(
      fromRows([
        'BW.....B',
        '........',
        '........',
        '........',
        '........',
        '........',
        '........',
        '....WWWW',
      ]),
      1,
    );
    expect(legalMoves(s)).toEqual([at(0, 2)]); // 唯一合法步
    const next = applyMove(s, at(0, 2));
    expect(next.status).toBe('draw');
    expect(next.winner).toBe(0);
    expect(next.passed).toBe(0);
    expect(discCount(next.board, 1)).toBe(4);
    expect(discCount(next.board, 2)).toBe(4);
  });
});

// ---------------------------------------------------------------------------
// AI 三档
// ---------------------------------------------------------------------------

describe('AI 三档', () => {
  it('三档在随机对局的每个局面都给出合法步', () => {
    for (const seed of [101, 202]) {
      const states = randomGame(seed);
      for (let i = 0; i < states.length - 1; i++) {
        const s = deepFreeze(states[i]);
        const legal = legalMoves(s);
        for (const d of DIFFICULTIES) {
          const idx = bestMove(s, d, createRng(seed + i).next);
          expect(legal.indexOf(idx)).not.toBe(-1);
          const next = applyMove(s, idx);
          expect(next).not.toBe(s);
          expect(next.last).toBe(idx);
        }
      }
    }
  });

  it('无棋可走返回 -1；非法难度 throw', () => {
    const s = newGame({ difficulty: 'easy' });
    expect(bestMove(s, 'easy')).toBeGreaterThanOrEqual(0);
    const over: GameState = Object.assign({}, s, { status: 'won' as const, winner: 1 as const });
    expect(bestMove(over, 'hard')).toBe(-1);
    const stuck = stateOf(emptyBoard(), 1);
    expect(bestMove(stuck, 'medium')).toBe(-1);
    expect(() => bestMove(s, 'expert' as Difficulty)).toThrow();
  });

  it('easy 贪心分支：选翻子最多的一步', () => {
    // (0,2) 翻 3 子，(7,1) 只翻 2 子；rand 恒 ≥0.5 → 不走随机分支
    const s = stateOf(
      fromRows([
        '...WWWB.',
        '........',
        '........',
        '........',
        '........',
        '........',
        '........',
        '..WWBBBB',
      ]),
      1,
    );
    expect(legalMoves(s)).toEqual([at(0, 2), at(7, 1)]);
    expect(bestMove(s, 'easy', () => 0.9)).toBe(at(0, 2));
    // rand 恒 <0.5 → 必走随机分支，仍是合法步
    expect(legalMoves(s).indexOf(bestMove(s, 'easy', () => 0.1))).not.toBe(-1);
  });

  it('easy 有随机性：同局面不同种子会走出不同的步', () => {
    // 开局四个合法步都只翻 1 子 → 随机分支与贪心并列分支都会换步
    const s = newGame({ difficulty: 'easy' });
    expect(legalMoves(s).length).toBe(4);
    const seen: Record<number, boolean> = {};
    for (let seed = 1; seed <= 40; seed++) {
      seen[bestMove(s, 'easy', createRng(seed).next)] = true;
    }
    expect(Object.keys(seen).length).toBeGreaterThan(1);
    for (const k in seen) expect(legalMoves(s).indexOf(Number(k))).not.toBe(-1);
  });

  it('medium 位置权重：角优先于 X 位', () => {
    // 黑可下角 (0,0) 或 X 位 (1,1)；角 +120，X 位 −40
    const s = stateOf(
      fromRows([
        '.WB.....',
        '........',
        '..W.....',
        '...B....',
        '........',
        '........',
        '........',
        '........',
      ]),
      1,
    );
    expect(legalMoves(s).sort((x, y) => x - y)).toEqual([at(0, 0), at(1, 1)]);
    expect(bestMove(s, 'medium', createRng(1).next)).toBe(at(0, 0));
  });

  it('hard 会为后续变化放弃眼前的位置分（3 层搜索 ≠ 1 层贪心）', () => {
    const s = stateOf(
      fromRows([
        '.WB.....',
        '........',
        '..W.....',
        '...B....',
        '........',
        '........',
        '........',
        '........',
      ]),
      1,
    );
    // 吃角 (0,0) 后白只有 (4,4) 一手，走完双方无步 → 3:3 立刻平局
    const corner = applyMove(s, at(0, 0));
    expect(legalMoves(corner)).toEqual([at(4, 4)]);
    expect(applyMove(corner, at(4, 4)).status).toBe('draw');
    // medium 只看静态权重 → 照吃角；hard 算出平局不可取 → 改走 (1,1) 继续扩大战果
    expect(bestMove(s, 'medium', createRng(1).next)).toBe(at(0, 0));
    const pick = bestMove(s, 'hard', createRng(1).next);
    expect(legalMoves(s).indexOf(pick)).not.toBe(-1);
    expect(pick).not.toBe(at(0, 0));
  });

  it('同局面同随机源结果可复现（hard / medium）', () => {
    const states = randomGame(9);
    const s = states[12];
    for (const d of ['medium', 'hard'] as Difficulty[]) {
      const a = bestMove(s, d, createRng(77).next);
      const b = bestMove(s, d, createRng(77).next);
      expect(a).toBe(b);
    }
  });

  it('hard 单步搜索节点数不超预算（4000 + 同层兄弟溢出）', () => {
    const rnd = createRng(314).next;
    let s = newGame({ difficulty: 'hard' });
    let maxNodes = 0;
    let maxPly = 0;
    while (s.status === 'playing') {
      const idx = bestMove(s, 'hard', rnd);
      maxNodes = Math.max(maxNodes, lastSearchNodes());
      s = applyMove(s, idx);
      maxPly++;
    }
    expect(maxPly).toBeLessThanOrEqual(60);
    expect(maxNodes).toBeGreaterThan(0);
    expect(maxNodes).toBeLessThanOrEqual(4200);
  });

  it('hard 自对弈抽样不输给 easy（各执黑白 4 局）', () => {
    let wins = 0;
    let draws = 0;
    let losses = 0;
    for (let g = 0; g < 8; g++) {
      const hardIsBlack = g % 2 === 0;
      const end = playMatch(hardIsBlack ? 'hard' : 'easy', hardIsBlack ? 'easy' : 'hard', 1000 + g * 97);
      if (end.status === 'draw') draws++;
      else if (end.winner === (hardIsBlack ? 1 : 2)) wins++;
      else losses++;
    }
    expect(losses).toBe(0);
    expect(wins).toBeGreaterThan(0);
  });

  it('hard 抽样明显强于 medium（各执黑白 6 局，胜局 > 负局）', () => {
    let wins = 0;
    let losses = 0;
    for (let g = 0; g < 12; g++) {
      const hardIsBlack = g % 2 === 0;
      const end = playMatch(hardIsBlack ? 'hard' : 'medium', hardIsBlack ? 'medium' : 'hard', 500 + g * 131);
      if (end.status !== 'won') continue;
      if (end.winner === (hardIsBlack ? 1 : 2)) wins++;
      else losses++;
    }
    expect(wins).toBeGreaterThan(losses);
    expect(wins).toBeGreaterThanOrEqual(8);
  });

  it('medium 对 easy 抽样占优（各执黑白 3 局）', () => {
    let mediumWins = 0;
    let easyWins = 0;
    for (let g = 0; g < 6; g++) {
      const mediumIsBlack = g % 2 === 0;
      const end = playMatch(mediumIsBlack ? 'medium' : 'easy', mediumIsBlack ? 'easy' : 'medium', 40 + g * 53);
      if (end.status !== 'won') continue;
      if (end.winner === (mediumIsBlack ? 1 : 2)) mediumWins++;
      else easyWins++;
    }
    expect(mediumWins).toBeGreaterThan(easyWins);
  });
});

// ---------------------------------------------------------------------------
// 存档序列化
// ---------------------------------------------------------------------------

describe('存档序列化', () => {
  it('开局与随机对局各局面往返一致', () => {
    const states = randomGame(64);
    for (const s of states) {
      const back = deserialize(serialize(s));
      expect(back).toEqual(s);
    }
  });

  it('序列化串结构：rev1;难度;64 位盘面;turn;moves;last', () => {
    const s = applyMove(newGame({ difficulty: 'hard' }), at(2, 3));
    const raw = serialize(s);
    const segs = raw.split(';');
    expect(segs.length).toBe(6);
    expect(segs[0]).toBe('rev1');
    expect(segs[1]).toBe('hard');
    expect(segs[2].length).toBe(CELLS);
    expect(segs[3]).toBe('2');
    expect(segs[4]).toBe('1');
    expect(segs[5]).toBe(String(at(2, 3)));
  });

  it('跳过状态与终局状态可往返（status/winner/passed 由盘面重建）', () => {
    const s0 = stateOf(
      fromRows([
        '...WWWB.',
        '........',
        '........',
        '........',
        '........',
        '........',
        '........',
        '..WWWBBB',
      ]),
      1,
    );
    const skipped = applyMove(s0, at(0, 2));
    expect(skipped.passed).toBe(2);
    expect(deserialize(serialize(skipped))).toEqual(skipped);

    const over = applyMove(skipped, at(7, 1));
    expect(over.status).toBe('won');
    const back = deserialize(serialize(over));
    expect(back).toEqual(over);
    expect(back && back.winner).toBe(1);
  });

  it('损坏/非法输入一律返回 null，且绝不抛', () => {
    const good = serialize(applyMove(newGame({ difficulty: 'medium' }), at(3, 2)));
    const segs = good.split(';');
    const withSeg = (i: number, v: string): string => {
      const copy = segs.slice();
      copy[i] = v;
      return copy.join(';');
    };
    const bad: unknown[] = [
      undefined,
      null,
      123,
      {},
      [],
      '',
      'rev1',
      good.replace('rev1', 'rev2'),
      good.replace('rev1', 'REV1'),
      good.slice(0, good.length - 1),
      good + ';1',
      withSeg(1, 'expert'),
      withSeg(1, ''),
      withSeg(2, segs[2].slice(1)),
      withSeg(2, segs[2] + '0'),
      withSeg(2, segs[2].replace('0', '3')),
      withSeg(2, segs[2].replace('0', 'x')),
      withSeg(2, segs[2].replace('0', ' ')),
      withSeg(3, '0'),
      withSeg(3, '3'),
      withSeg(3, ''),
      withSeg(4, '-1'),
      withSeg(4, 'abc'),
      withSeg(4, '61'),
      withSeg(5, '64'),
      withSeg(5, '-2'),
      withSeg(5, 'x'),
      withSeg(5, ''),
    ];
    for (const raw of bad) {
      expect(deserialize(raw as string)).toBeNull();
    }
  });

  it('严格校验：last / moves / 盘面必须自洽', () => {
    const s = applyMove(newGame({ difficulty: 'easy' }), at(2, 3));
    const segs = serialize(s).split(';');
    const withSeg = (i: number, v: string): string => {
      const copy = segs.slice();
      copy[i] = v;
      return copy.join(';');
    };
    // last=-1 只允许出现在开局四子
    expect(deserialize(withSeg(5, '-1'))).toBeNull();
    // last 指向空格
    expect(deserialize(withSeg(5, '0'))).toBeNull();
    // 玩家步数超过已落子总数（盘面 5 子 → 至多 1 手）
    expect(deserialize(withSeg(4, '2'))).toBeNull();
    // 子数不足 4
    expect(deserialize('rev1;easy;' + '0'.repeat(CELLS) + ';1;0;-1')).toBeNull();
  });

  it('严格校验：轮到的一方无步而对方有步 → null', () => {
    // 黑走 (0,0) 后的局面：白有 (7,1) 一手，黑无步
    const rows = [
      'BBBBB.W.',
      '........',
      '........',
      '........',
      '........',
      '........',
      '........',
      '..BBBWWW',
    ];
    const b = boardStr(fromRows(rows));
    expect(movesFor(fromRows(rows), 1)).toEqual([]);
    expect(movesFor(fromRows(rows), 2).length).toBeGreaterThan(0);
    expect(deserialize('rev1;easy;' + b + ';1;1;0')).toBeNull();
    // 同一局面轮到白则是合法存档
    const ok = deserialize('rev1;easy;' + b + ';2;1;0');
    expect(ok).not.toBeNull();
    expect(ok && ok.status).toBe('playing');
    expect(ok && ok.turn).toBe(2);
  });

  it('终局存档：双方无步时按子数重建胜负', () => {
    const rows = [
      'BBBBB...',
      '........',
      '........',
      '........',
      '........',
      '........',
      '........',
      '.BBBBBBB',
    ];
    const b = boardStr(fromRows(rows));
    const s = deserialize('rev1;hard;' + b + ';1;2;57');
    expect(s).not.toBeNull();
    expect(s && s.status).toBe('won');
    expect(s && s.winner).toBe(1);
    expect(s && s.difficulty).toBe('hard');
    expect(s && s.last).toBe(57);
    expect(s && s.moves).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 悔棋一轮（状态机语义，与 render.undoRound 同规则）
// ---------------------------------------------------------------------------

describe('悔棋一轮', () => {
  it('普通一轮：回退玩家一手 + 电脑应手，回到玩家落子前', () => {
    const m = createState<GameState>(newGame({ difficulty: 'easy' }));
    const start = m.get();
    const p = applyMove(m.get(), at(2, 3));
    m.commit(p);
    const ai = bestMove(m.get(), 'easy', createRng(7).next);
    m.commit(applyMove(m.get(), ai));
    expect(m.undoDepth()).toBe(2);
    expect(undoRound(m)).toBe(2);
    expect(m.get()).toEqual(start);
    expect(m.canUndo()).toBe(false);
  });

  it('电脑连下两手（玩家被跳过）：一并回退，仍回到玩家落子前', () => {
    // 顶行：黑 (0,1) 翻 (0,2)(0,3) → 白 (0,5) 反夹整串黑 → 玩家无步；
    // 底行：白 (7,5) 再夹掉最后一颗黑子 → 双方无步终局
    const s0 = stateOf(
      fromRows([
        'W.WWB.W.',
        '........',
        '........',
        '........',
        '........',
        '........',
        '........',
        '......BW',
      ]),
      1,
    );
    const m = createState<GameState>(s0);
    expect(legalMoves(m.get())).toEqual([at(0, 1)]);
    m.commit(applyMove(m.get(), at(0, 1))); // 玩家
    m.commit(applyMove(m.get(), at(0, 5))); // 电脑
    expect(m.get().passed).toBe(1);
    expect(m.get().turn).toBe(2);
    m.commit(applyMove(m.get(), at(7, 5))); // 电脑连下
    expect(m.get().status).toBe('won');
    expect(m.get().winner).toBe(2);
    expect(m.undoDepth()).toBe(3);
    expect(undoRound(m)).toBe(3);
    expect(m.get()).toEqual(s0);
    expect(m.canUndo()).toBe(false);
  });

  it('栈里只有电脑的手时不误撤（撤到玩家上一手为止）', () => {
    const m = createState<GameState>(newGame({ difficulty: 'easy' }));
    const start = m.get();
    for (let round = 0; round < 3; round++) {
      m.commit(applyMove(m.get(), legalMoves(m.get())[0]));
      const ai = bestMove(m.get(), 'easy', createRng(round + 1).next);
      m.commit(applyMove(m.get(), ai));
    }
    expect(m.undoDepth()).toBe(6);
    expect(undoRound(m)).toBe(2);
    expect(m.undoDepth()).toBe(4);
    expect(m.get().turn).toBe(1);
    expect(m.get().moves).toBe(2);
    expect(undoRound(m)).toBe(2);
    expect(m.undoDepth()).toBe(2);
    expect(m.get().turn).toBe(1);
    expect(m.get().moves).toBe(1);
    expect(undoRound(m)).toBe(2);
    expect(m.undoDepth()).toBe(0);
    expect(m.get()).toEqual(start);
  });
});
