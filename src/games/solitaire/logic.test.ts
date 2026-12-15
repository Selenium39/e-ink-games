/**
 * solitaire/logic 单测（契约 §5.2 + 任务书验收标准）。
 * 纯 Node 环境（vitest），无 DOM。撤销语义经 _engine/state 状态机验证。
 */

import { describe, it, expect } from 'vitest';
import {
  newGame,
  drawFromStock,
  canMove,
  applyMove,
  foundationMove,
  findHint,
  isWon,
  serialize,
  deserialize,
  cardId,
  isFaceUp,
  suitOf,
  rankOf,
  isRed,
  rankLabel,
  FACE_UP,
  DECK_SIZE,
  COLUMN_COUNT,
  type Card,
  type Difficulty,
  type GameState,
  type Move,
} from './logic';
import { createState } from '../_engine/state';

// ---------------------------------------------------------------------------
// 辅助
// ---------------------------------------------------------------------------

const SPADE = 0;
const HEART = 1;
const CLUB = 2;
const DIAMOND = 3;

/** 明牌：花色 + 点数（1-13） */
function up(suit: number, rank: number): Card {
  return suit * 13 + (rank - 1) + FACE_UP;
}

/** 暗牌 */
function down(suit: number, rank: number): Card {
  return suit * 13 + (rank - 1);
}

function emptyState(difficulty: Difficulty = 'draw-1'): GameState {
  return {
    difficulty,
    stock: [],
    waste: [],
    foundations: [[], [], [], []],
    tableau: [[], [], [], [], [], [], []],
    moves: 0,
  };
}

function t2t(from: number, cardIndex: number, to: number): Move {
  return { from: 't', to: 't', fromIndex: from, cardIndex, toIndex: to };
}
function t2f(from: number, cardIndex: number, suit: number): Move {
  return { from: 't', to: 'f', fromIndex: from, cardIndex, toIndex: suit };
}
function w2t(to: number): Move {
  return { from: 'w', to: 't', fromIndex: -1, cardIndex: -1, toIndex: to };
}
function w2f(suit: number): Move {
  return { from: 'w', to: 'f', fromIndex: -1, cardIndex: -1, toIndex: suit };
}
function f2t(from: number, to: number): Move {
  return { from: 'f', to: 't', fromIndex: from, cardIndex: -1, toIndex: to };
}

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    const rec = v as unknown as Record<string, unknown>;
    for (const k of Object.keys(rec)) deepFreeze(rec[k]);
  }
  return v;
}

/**
 * 结构不变量校验：52 张不重不漏、朝向合法、回收堆 A 起连续、桌面列明牌为连续后缀。
 * 合法返回 null，否则返回第一处违规描述（纯 JS，不逐张 expect，贪心对局热循环里可承受）。
 */
function invariantError(s: GameState): string | null {
  const ids: number[] = [];
  const push = (pile: Card[]): void => {
    for (const c of pile) ids.push(cardId(c));
  };
  push(s.stock);
  push(s.waste);
  s.foundations.forEach(push);
  s.tableau.forEach(push);
  if (ids.length !== DECK_SIZE) return '牌总数应为 ' + DECK_SIZE + '，实际 ' + ids.length;
  if (new Set(ids).size !== DECK_SIZE) return '存在重复牌';

  for (const c of s.stock) if (isFaceUp(c)) return '翻牌堆出现明牌';
  for (const c of s.waste) if (!isFaceUp(c)) return '废牌堆出现暗牌';

  for (let f = 0; f < 4; f++) {
    const pile = s.foundations[f];
    for (let i = 0; i < pile.length; i++) {
      if (suitOf(pile[i]) !== f) return '回收堆 ' + f + ' 混入花色 ' + suitOf(pile[i]);
      if (rankOf(pile[i]) !== i + 1) {
        return '回收堆 ' + f + ' 第 ' + (i + 1) + ' 张点数应为 ' + (i + 1) + '，实际 ' + rankOf(pile[i]);
      }
      if (!isFaceUp(pile[i])) return '回收堆 ' + f + ' 出现暗牌';
    }
  }

  for (let c = 0; c < s.tableau.length; c++) {
    const col = s.tableau[c];
    let seenUp = false;
    for (const card of col) {
      if (isFaceUp(card)) {
        seenUp = true;
      } else if (seenUp) {
        return '第 ' + c + ' 列暗牌压在明牌上面';
      }
    }
    if (col.length > 0 && !isFaceUp(col[col.length - 1])) return '第 ' + c + ' 列顶牌是暗牌';
  }
  return null;
}

/** 结构不变量断言：违规时把 invariantError 的描述作为失败信息打印出来 */
function expectInvariants(s: GameState): void {
  expect(invariantError(s)).toBeNull();
}

/** 把除 exclude 之外的牌全放进翻牌堆（暗牌），用于构造"整副牌"测试局面 */
function deckInStock(exclude: Card[]): Card[] {
  const out: Card[] = [];
  for (let id = 0; id < DECK_SIZE; id++) {
    if (exclude.indexOf(id) === -1) out.push(id);
  }
  return out;
}

/** 把翻牌堆翻完一轮，返回翻出顺序（先翻出的在前） */
function drawRound(s0: GameState): { state: GameState; order: number[] } {
  let s = s0;
  const order: number[] = [];
  while (s.stock.length > 0) {
    const before = s.waste.length;
    s = drawFromStock(s);
    for (let i = before; i < s.waste.length; i++) order.push(cardId(s.waste[i])); // 新翻出的牌：先翻出的在下
  }
  return { state: s, order };
}

// ---------------------------------------------------------------------------
// newGame 发牌结构
// ---------------------------------------------------------------------------

describe('newGame 发牌结构', () => {
  it('7 列依次 1..7 张共 28 张，翻牌堆 24 张，废牌堆与回收堆为空', () => {
    const s = newGame({ difficulty: 'draw-1', seed: 7 });
    expect(s.difficulty).toBe('draw-1');
    expect(s.tableau.length).toBe(COLUMN_COUNT);
    let tableauCount = 0;
    for (let c = 0; c < COLUMN_COUNT; c++) {
      expect(s.tableau[c].length).toBe(c + 1);
      tableauCount += s.tableau[c].length;
    }
    expect(tableauCount).toBe(28);
    expect(s.stock.length).toBe(24);
    expect(s.waste).toEqual([]);
    expect(s.foundations).toEqual([[], [], [], []]);
    expect(s.moves).toBe(0);
  });

  it('每列只有顶牌是明牌，翻牌堆全是暗牌', () => {
    const s = newGame({ difficulty: 'draw-3', seed: 11 });
    for (const col of s.tableau) {
      for (let i = 0; i < col.length - 1; i++) expect(isFaceUp(col[i])).toBe(false);
      expect(isFaceUp(col[col.length - 1])).toBe(true);
    }
    for (const c of s.stock) expect(isFaceUp(c)).toBe(false);
  });

  it('一副牌 52 张不重不漏', () => {
    for (const seed of [1, 2, 3, 99, 123456]) {
      expectInvariants(newGame({ difficulty: 'draw-1', seed }));
    }
  });

  it('同 seed 同牌局，不同 seed 牌局不同', () => {
    const a = newGame({ difficulty: 'draw-1', seed: 42 });
    const b = newGame({ difficulty: 'draw-1', seed: 42 });
    const c = newGame({ difficulty: 'draw-1', seed: 43 });
    expect(a).toEqual(b);
    expect(serialize(a)).toBe(serialize(b));
    expect(serialize(a)).not.toBe(serialize(c));
  });

  it('draw-1 与 draw-3 只差难度字段（同 seed 牌序相同）', () => {
    const a = newGame({ difficulty: 'draw-1', seed: 5 });
    const b = newGame({ difficulty: 'draw-3', seed: 5 });
    expect(a.stock).toEqual(b.stock);
    expect(a.tableau).toEqual(b.tableau);
    expect(b.difficulty).toBe('draw-3');
  });

  it('非法难度 throw', () => {
    expect(() => newGame({ difficulty: 'easy' as unknown as Difficulty, seed: 1 })).toThrow();
    expect(() => newGame(undefined as unknown as { difficulty: Difficulty })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// 牌面编码
// ---------------------------------------------------------------------------

describe('牌面编码工具', () => {
  it('id / 明暗 / 花色 / 点数 / 红黑 / 点数字符', () => {
    const sA = up(SPADE, 1);
    expect(cardId(sA)).toBe(0);
    expect(isFaceUp(sA)).toBe(true);
    expect(suitOf(sA)).toBe(SPADE);
    expect(rankOf(sA)).toBe(1);
    expect(isRed(sA)).toBe(false);

    const hK = down(HEART, 13);
    expect(cardId(hK)).toBe(25); // 红桃 K：花色 1 × 13 + (13 - 1)
    expect(isFaceUp(hK)).toBe(false);
    expect(isRed(hK)).toBe(true);
    expect(rankLabel(rankOf(hK))).toBe('K');

    expect(isRed(up(DIAMOND, 7))).toBe(true);
    expect(isRed(up(CLUB, 7))).toBe(false);
    expect(rankLabel(1)).toBe('A');
    expect(rankLabel(10)).toBe('10');
    expect(rankLabel(11)).toBe('J');
    expect(rankLabel(12)).toBe('Q');
    expect(rankLabel(0)).toBe('');
  });
});

// ---------------------------------------------------------------------------
// 翻牌堆
// ---------------------------------------------------------------------------

describe('翻牌堆 draw-1 / draw-3 与循环', () => {
  it('draw-1 每次翻 1 张到废牌堆顶', () => {
    const s = emptyState('draw-1');
    s.stock = [down(SPADE, 5), down(HEART, 9)];
    const next = drawFromStock(s);
    expect(next.stock).toEqual([down(SPADE, 5)]);
    expect(next.waste).toEqual([up(HEART, 9)]);
    expect(next.moves).toBe(1);
    expect(s.waste).toEqual([]); // 入参未变
  });

  it('draw-3 每次翻 3 张，先翻出的在下', () => {
    const s = emptyState('draw-3');
    s.stock = [down(SPADE, 5), down(HEART, 9), down(CLUB, 2), down(DIAMOND, 7)];
    const next = drawFromStock(s);
    expect(next.stock).toEqual([down(SPADE, 5)]);
    expect(next.waste).toEqual([up(DIAMOND, 7), up(CLUB, 2), up(HEART, 9)]);
    expect(next.moves).toBe(1);
  });

  it('draw-3 剩余不足 3 张时翻完剩余', () => {
    const s = emptyState('draw-3');
    s.stock = [down(SPADE, 5), down(HEART, 9)];
    const next = drawFromStock(s);
    expect(next.stock).toEqual([]);
    expect(next.waste).toEqual([up(HEART, 9), up(SPADE, 5)]);
  });

  it('翻完可循环：废牌堆整堆翻回，最先翻出的牌仍在最上面', () => {
    const s = emptyState('draw-1');
    s.stock = [];
    s.waste = [up(SPADE, 5), up(HEART, 9), up(CLUB, 2)];
    const next = drawFromStock(s);
    expect(next.waste).toEqual([]);
    expect(next.stock).toEqual([down(CLUB, 2), down(HEART, 9), down(SPADE, 5)]);
    expect(next.moves).toBe(1);
    const again = drawFromStock(next);
    expect(again.waste).toEqual([up(SPADE, 5)]);
  });

  it('多次循环顺序保持一致', () => {
    const s0 = emptyState('draw-3');
    s0.stock = [down(SPADE, 1), down(HEART, 2), down(CLUB, 3), down(DIAMOND, 4), down(SPADE, 5)];

    // 第一轮：先翻 3 张（5♠ 4♦ 3♣，最后翻出的 3♣ 在堆顶），再翻剩余 2 张
    const first = drawFromStock(s0);
    expect(first.waste.map(cardId)).toEqual([up(SPADE, 5), up(DIAMOND, 4), up(CLUB, 3)].map(cardId));
    const firstDone = drawRound(s0); // 完整一轮的翻出顺序
    expect(firstDone.order).toEqual(
      [up(SPADE, 5), up(DIAMOND, 4), up(CLUB, 3), up(HEART, 2), up(SPADE, 1)].map(cardId),
    );
    expect(firstDone.state.stock).toEqual([]);

    // 翻回后第二轮翻出顺序与第一轮完全一致
    const recycled = drawFromStock(firstDone.state);
    expect(recycled.waste).toEqual([]);
    expect(drawRound(recycled).order).toEqual(firstDone.order);
  });

  it('翻牌堆与废牌堆都空时为 no-op（返回原引用）', () => {
    const s = emptyState('draw-1');
    expect(drawFromStock(s)).toBe(s);
  });

  it('转移函数不改入参（冻结后仍可执行）', () => {
    const a = emptyState('draw-3');
    a.stock = [down(SPADE, 5), down(HEART, 9), down(CLUB, 2)];
    const b = emptyState();
    b.tableau[0] = [up(SPADE, 8)];
    b.tableau[1] = [down(CLUB, 3), up(HEART, 7)];
    deepFreeze(a);
    deepFreeze(b);
    expect(() => drawFromStock(a)).not.toThrow();
    expect(() => applyMove(b, t2t(1, 1, 0))).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 桌面列：红黑交替降序
// ---------------------------------------------------------------------------

describe('桌面列：红黑交替降序', () => {
  it('红 7 放到黑 8 上合法，源列新露出的暗牌自动翻开', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 8)];
    s.tableau[1] = [down(CLUB, 3), up(HEART, 7)];
    const m = t2t(1, 1, 0);
    expect(canMove(s, m)).toBe(true);
    const next = applyMove(s, m);
    expect(next.tableau[0]).toEqual([up(SPADE, 8), up(HEART, 7)]);
    expect(next.tableau[1]).toEqual([up(CLUB, 3)]);
    expect(next.moves).toBe(1);
    expect(s.tableau[1]).toEqual([down(CLUB, 3), up(HEART, 7)]); // 入参未变
  });

  it('同色不能叠（黑 7 → 黑 8）', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 8)];
    s.tableau[1] = [up(CLUB, 7)];
    expect(canMove(s, t2t(1, 0, 0))).toBe(false);
    expect(applyMove(s, t2t(1, 0, 0))).toBe(s);
  });

  it('点数必须恰好降 1（跳点与升序都非法）', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 9)];
    s.tableau[1] = [up(HEART, 7)];
    s.tableau[2] = [up(SPADE, 8)];
    s.tableau[3] = [up(HEART, 9)];
    expect(canMove(s, t2t(1, 0, 0))).toBe(false); // 7 → 9 跳了 2
    expect(canMove(s, t2t(3, 0, 2))).toBe(false); // 9 → 8 是升序
  });

  it('选中中间一张，其上整串一起移动', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 9)];
    s.tableau[1] = [down(DIAMOND, 2), up(HEART, 8), up(CLUB, 7), up(DIAMOND, 6)];
    const next = applyMove(s, t2t(1, 1, 0));
    expect(next.tableau[0]).toEqual([up(SPADE, 9), up(HEART, 8), up(CLUB, 7), up(DIAMOND, 6)]);
    expect(next.tableau[1]).toEqual([up(DIAMOND, 2)]);
  });

  it('同一列内不能移动', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 9), up(HEART, 8)];
    expect(canMove(s, t2t(0, 1, 0))).toBe(false);
  });

  it('暗牌不能作为移动起点', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 9)];
    s.tableau[1] = [down(HEART, 8), up(CLUB, 7)];
    expect(canMove(s, t2t(1, 0, 0))).toBe(false);
  });

  it('下标越界或来源非法一律不合法且不抛', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 9)];
    expect(canMove(s, t2t(7, 0, 0))).toBe(false);
    expect(canMove(s, t2t(0, 5, 1))).toBe(false);
    expect(canMove(s, t2t(0, 0, -1))).toBe(false);
    expect(canMove(s, t2t(0, 0, 7))).toBe(false);
    expect(
      canMove(s, { from: 'x', to: 't', fromIndex: 0, cardIndex: 0, toIndex: 0 } as unknown as Move),
    ).toBe(false);
    expect(applyMove(s, t2t(0, 0, 7))).toBe(s);
  });
});

// ---------------------------------------------------------------------------
// 空列只收 K
// ---------------------------------------------------------------------------

describe('空列只收 K', () => {
  it('K 可放到空列（可带整串）', () => {
    const s = emptyState();
    s.tableau[1] = [up(HEART, 13), up(CLUB, 12)];
    s.tableau[2] = [];
    const next = applyMove(s, t2t(1, 0, 2));
    expect(next.tableau[2]).toEqual([up(HEART, 13), up(CLUB, 12)]);
    expect(next.tableau[1]).toEqual([]);
  });

  it('非 K 不能放到空列', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 12)];
    expect(canMove(s, t2t(0, 0, 2))).toBe(false);
    expect(applyMove(s, t2t(0, 0, 2))).toBe(s);
  });

  it('废牌堆顶牌 K 可放到空列，非 K 不行', () => {
    const s = emptyState();
    s.waste = [up(SPADE, 5), up(DIAMOND, 13)];
    const next = applyMove(s, w2t(3));
    expect(next.waste).toEqual([up(SPADE, 5)]);
    expect(next.tableau[3]).toEqual([up(DIAMOND, 13)]);

    const s2 = emptyState();
    s2.waste = [up(DIAMOND, 12)];
    expect(canMove(s2, w2t(3))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 回收堆
// ---------------------------------------------------------------------------

describe('回收堆：按花色 A→K', () => {
  it('A 送空回收堆；同花色 2 接 A', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 1)];
    s.tableau[1] = [up(SPADE, 2)];
    const m1 = t2f(0, 0, SPADE);
    expect(canMove(s, m1)).toBe(true);
    const s1 = applyMove(s, m1);
    expect(s1.foundations[SPADE]).toEqual([up(SPADE, 1)]);
    expect(s1.tableau[0]).toEqual([]);
    expect(s1.moves).toBe(1);

    const m2 = t2f(1, 0, SPADE);
    expect(canMove(s1, m2)).toBe(true);
    const s2 = applyMove(s1, m2);
    expect(s2.foundations[SPADE]).toEqual([up(SPADE, 1), up(SPADE, 2)]);
    expect(s2.moves).toBe(2);
  });

  it('3 不能接在 A 上（点数须连续）', () => {
    const s = emptyState();
    s.foundations[SPADE] = [up(SPADE, 1)];
    s.tableau[0] = [up(SPADE, 3)];
    expect(canMove(s, t2f(0, 0, SPADE))).toBe(false);
  });

  it('花色必须与回收堆槽位一致', () => {
    const s = emptyState();
    s.foundations[SPADE] = [up(SPADE, 1)];
    s.tableau[0] = [up(HEART, 2)];
    s.tableau[1] = [up(HEART, 1)];
    expect(canMove(s, t2f(0, 0, SPADE))).toBe(false); // 红桃 2 不能进黑桃堆
    expect(canMove(s, t2f(0, 0, HEART))).toBe(false); // 红桃堆为空，2 不能先于 A 进
    expect(canMove(s, t2f(1, 0, HEART))).toBe(true); // 红桃 A 进红桃堆
    expect(canMove(s, t2f(1, 0, SPADE))).toBe(false); // 红桃 A 不能进黑桃堆
  });

  it('只有列顶牌能送回收堆', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 1), up(HEART, 2)];
    expect(canMove(s, t2f(0, 0, SPADE))).toBe(false); // A 上面压着 2
    expect(canMove(s, t2f(0, 1, HEART))).toBe(false); // 2 不能进空堆
  });

  it('送回收堆后源列新露出的暗牌自动翻开', () => {
    const s = emptyState();
    s.tableau[0] = [down(CLUB, 4), up(SPADE, 1)];
    const next = applyMove(s, t2f(0, 1, SPADE));
    expect(next.tableau[0]).toEqual([up(CLUB, 4)]);
    expect(next.foundations[SPADE]).toEqual([up(SPADE, 1)]);
  });

  it('废牌堆顶牌可送回收堆', () => {
    const s = emptyState();
    s.foundations[HEART] = [up(HEART, 1)];
    s.waste = [up(CLUB, 9), up(HEART, 2)];
    const next = applyMove(s, w2f(HEART));
    expect(next.waste).toEqual([up(CLUB, 9)]);
    expect(next.foundations[HEART]).toEqual([up(HEART, 1), up(HEART, 2)]);

    const s2 = emptyState();
    s2.foundations[HEART] = [up(HEART, 1)];
    s2.waste = [up(CLUB, 9), up(HEART, 3)];
    expect(canMove(s2, w2f(HEART))).toBe(false);
  });

  it('回收堆之间不能互挪', () => {
    const s = emptyState();
    s.foundations[SPADE] = [up(SPADE, 1)];
    const m: Move = { from: 'f', to: 'f', fromIndex: SPADE, cardIndex: -1, toIndex: SPADE };
    expect(canMove(s, m)).toBe(false);
  });
});

describe('回收堆顶牌可放回桌面列', () => {
  it('黑桃 A 放回红桃 2 上合法，取走后回收堆少一张', () => {
    const s = emptyState();
    s.foundations[SPADE] = [up(SPADE, 1)];
    s.tableau[0] = [up(HEART, 2)];
    const m = f2t(SPADE, 0);
    expect(canMove(s, m)).toBe(true);
    const next = applyMove(s, m);
    expect(next.foundations[SPADE]).toEqual([]);
    expect(next.tableau[0]).toEqual([up(HEART, 2), up(SPADE, 1)]);
    expect(next.moves).toBe(1);
  });

  it('不满足红黑交替降序则非法', () => {
    const s = emptyState();
    s.foundations[SPADE] = [up(SPADE, 1)];
    s.tableau[0] = [up(CLUB, 2)];
    expect(canMove(s, f2t(SPADE, 0))).toBe(false);
    expect(applyMove(s, f2t(SPADE, 0))).toBe(s);
  });

  it('空回收堆不能作为来源', () => {
    const s = emptyState();
    s.tableau[0] = [up(HEART, 2)];
    expect(canMove(s, f2t(SPADE, 0))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// foundationMove（双击自动送回收堆）
// ---------------------------------------------------------------------------

describe('foundationMove（双击自动送回收堆）', () => {
  it('合法时目标回收堆 = 牌的花色', () => {
    const s = emptyState();
    s.tableau[2] = [down(CLUB, 4), up(DIAMOND, 1)];
    const m = foundationMove(s, 't', 2, 1);
    expect(m).toEqual({ from: 't', to: 'f', fromIndex: 2, cardIndex: 1, toIndex: DIAMOND });
    const next = applyMove(s, m as Move);
    expect(next.foundations[DIAMOND]).toEqual([up(DIAMOND, 1)]);
    expect(next.tableau[2]).toEqual([up(CLUB, 4)]);
  });

  it('废牌堆顶牌同理', () => {
    const s = emptyState();
    s.foundations[CLUB] = [up(CLUB, 1)];
    s.waste = [up(CLUB, 2)];
    expect(foundationMove(s, 'w', -1, -1)).toEqual({
      from: 'w',
      to: 'f',
      fromIndex: -1,
      cardIndex: -1,
      toIndex: CLUB,
    });
  });

  it('不合法 / 非顶牌 / 废牌堆为空 / 越界 → null', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 1), up(HEART, 2)];
    s.tableau[1] = [up(SPADE, 5)];
    expect(foundationMove(s, 't', 0, 0)).toBeNull(); // 非顶牌
    expect(foundationMove(s, 't', 1, 0)).toBeNull(); // 5 不能进空堆
    expect(foundationMove(s, 'w', -1, -1)).toBeNull(); // 废牌堆空
    expect(foundationMove(s, 't', 9, 0)).toBeNull(); // 越界列
  });
});

// ---------------------------------------------------------------------------
// 胜负判定
// ---------------------------------------------------------------------------

describe('胜负判定', () => {
  function nearlyWon(): GameState {
    const s = emptyState();
    for (let f = 0; f < 4; f++) {
      const pile: Card[] = [];
      for (let r = 1; r <= 12; r++) pile.push(up(f, r));
      s.foundations[f] = pile;
    }
    s.tableau[0] = [up(SPADE, 13)];
    s.tableau[1] = [up(HEART, 13)];
    s.tableau[2] = [up(CLUB, 13)];
    s.tableau[3] = [up(DIAMOND, 13)];
    return s;
  }

  it('初始与中途未胜', () => {
    expect(isWon(newGame({ difficulty: 'draw-1', seed: 3 }))).toBe(false);
    expect(isWon(nearlyWon())).toBe(false);
  });

  it('四堆各 13 张（A→K）即胜', () => {
    let s = nearlyWon();
    for (let f = 0; f < 4; f++) {
      expect(isWon(s)).toBe(false);
      s = applyMove(s, t2f(f, 0, f));
    }
    expect(isWon(s)).toBe(true);
    expect(s.moves).toBe(4);
    expectInvariants(s);
  });

  it('三堆满、第四堆 12 张仍未胜', () => {
    const s = nearlyWon();
    s.foundations[DIAMOND] = s.foundations[DIAMOND].slice(0, 11);
    expect(isWon(s)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// findHint
// ---------------------------------------------------------------------------

describe('findHint 提示', () => {
  it('有牌可送回收堆时优先提示', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 5)];
    s.tableau[1] = [down(CLUB, 2), up(HEART, 1)];
    expect(findHint(s)).toEqual({ from: 't', to: 'f', fromIndex: 1, cardIndex: 1, toIndex: HEART });
  });

  it('有暗牌可翻时提示整串移动，不提示 K 在空列间互挪', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 9)];
    s.tableau[1] = [down(CLUB, 2), up(HEART, 8), up(CLUB, 7)];
    s.tableau[2] = [up(SPADE, 13)];
    s.tableau[3] = [];
    expect(findHint(s)).toEqual({ from: 't', to: 't', fromIndex: 1, cardIndex: 1, toIndex: 0 });
    expect(canMove(s, t2t(2, 0, 3))).toBe(true); // K → 空列合法但无意义，不作为提示
  });

  it('废牌堆顶牌可上桌时提示', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 9)];
    s.waste = [up(HEART, 8)];
    expect(findHint(s)).toEqual({ from: 'w', to: 't', fromIndex: -1, cardIndex: -1, toIndex: 0 });
  });

  it('只有翻牌堆可动时返回 draw', () => {
    const s = emptyState();
    s.stock = [down(SPADE, 5)];
    s.tableau[0] = [up(SPADE, 9)];
    expect(findHint(s)).toBe('draw');

    const s2 = emptyState();
    s2.stock = [];
    s2.waste = [up(HEART, 4)];
    s2.tableau[0] = [up(SPADE, 9)];
    expect(findHint(s2)).toBe('draw'); // 废牌堆可翻回
  });

  it('无路可走返回 null（不判负）', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 9)];
    s.tableau[1] = [up(SPADE, 5)];
    expect(findHint(s)).toBeNull();
  });

  it('提示给出的移动一定合法（20 个开局）', () => {
    for (let seed = 1; seed <= 20; seed++) {
      const s = newGame({ difficulty: 'draw-1', seed });
      const h = findHint(s);
      if (h !== null && h !== 'draw') {
        expect(canMove(s, h)).toBe(true);
        expect(applyMove(s, h)).not.toBe(s);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// 存档序列化
// ---------------------------------------------------------------------------

describe('存档序列化', () => {
  it('开局往返相等', () => {
    const s = newGame({ difficulty: 'draw-3', seed: 21 });
    expect(deserialize(serialize(s))).toEqual(s);
  });

  it('中局往返相等（含 moves 与明暗位）', () => {
    let s = newGame({ difficulty: 'draw-1', seed: 8 });
    s = drawFromStock(s);
    s = drawFromStock(s);
    const back = deserialize(serialize(s));
    expect(back).toEqual(s);
    expect(back!.moves).toBe(2);
  });

  it('反序列化后仍可继续走棋', () => {
    const s = newGame({ difficulty: 'draw-1', seed: 8 });
    const back = deserialize(serialize(s)) as GameState;
    const next = drawFromStock(back);
    expect(next.moves).toBe(1);
    expectInvariants(next);
  });

  it('损坏输入一律返回 null 且不抛', () => {
    const good = serialize(newGame({ difficulty: 'draw-1', seed: 5 }));
    const segs = good.split(';');
    const piles = segs[3].split('.');

    const dup = piles.slice();
    dup[0] = dup[6].slice(0, 2) + dup[0].slice(2); // 桌面列 0 的首张牌重复出现在翻牌堆
    const missing = piles.slice();
    missing[0] = missing[0].slice(2); // 少一张牌

    const bad: unknown[] = [
      null,
      undefined,
      42,
      {},
      [],
      '',
      'solitaire1;draw-1;0', // 段数不足
      'solitaire0;' + segs.slice(1).join(';'), // 魔数错
      segs[0] + ';' + segs[1] + ';x;' + segs[3], // moves 非数字
      segs[0] + ';easy;' + segs[2] + ';' + segs[3], // 难度非法
      good.slice(0, -1), // 末堆奇数长度
      segs[0] + ';' + segs[1] + ';' + segs[2] + ';' + piles.join(''), // 堆数不足
      segs[0] + ';' + segs[1] + ';' + segs[2] + ';' + dup.join('.'), // 牌重复
      segs[0] + ';' + segs[1] + ';' + segs[2] + ';' + missing.join('.'), // 缺牌
    ];
    for (const raw of bad) {
      expect(deserialize(raw as string), String(raw).slice(0, 40)).toBeNull();
    }
  });

  it('回收堆花色错位 / 不从 A 起 / 跳点 → null', () => {
    const wrongSuit = emptyState();
    wrongSuit.foundations[SPADE] = [up(HEART, 1)];
    wrongSuit.stock = deckInStock([cardId(up(HEART, 1))]);
    expect(deserialize(serialize(wrongSuit))).toBeNull();

    const notAce = emptyState();
    notAce.foundations[SPADE] = [up(SPADE, 2)];
    notAce.stock = deckInStock([cardId(up(SPADE, 2))]);
    expect(deserialize(serialize(notAce))).toBeNull();

    const gap = emptyState();
    gap.foundations[SPADE] = [up(SPADE, 1), up(SPADE, 3)];
    gap.stock = deckInStock([cardId(up(SPADE, 1)), cardId(up(SPADE, 3))]);
    expect(deserialize(serialize(gap))).toBeNull();
  });

  it('桌面列明暗顺序非法（暗牌压在明牌上）→ null', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 1), down(HEART, 2)];
    s.stock = deckInStock([cardId(up(SPADE, 1)), cardId(down(HEART, 2))]);
    expect(deserialize(serialize(s))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 撤销（_engine/state 状态机）
// ---------------------------------------------------------------------------

describe('撤销（_engine/state 状态机）', () => {
  it('走一步后撤销回到原局面', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 8)];
    s.tableau[1] = [down(CLUB, 3), up(HEART, 7)];
    const machine = createState<GameState>(s);
    machine.commit(applyMove(machine.get(), t2t(1, 1, 0)));
    expect(machine.canUndo()).toBe(true);
    const back = machine.undo();
    expect(back).toEqual(s);
    expect(machine.get()).toEqual(s);
    expect(machine.canUndo()).toBe(false);
  });

  it('多步撤销按相反顺序回退，步数同步回退', () => {
    const s0 = emptyState('draw-1');
    s0.stock = [down(SPADE, 5), down(HEART, 9)];
    s0.tableau[0] = [up(SPADE, 1)];
    const s1 = drawFromStock(s0); // 翻 9♥
    const s2 = applyMove(s1, t2f(0, 0, SPADE)); // A♠ 进回收堆
    const s3 = drawFromStock(s2); // 翻 5♠

    const machine = createState<GameState>(s0);
    machine.commit(s1);
    machine.commit(s2);
    machine.commit(s3);
    expect(machine.undoDepth()).toBe(3);
    expect(machine.get().moves).toBe(3);

    machine.undo();
    expect(machine.get()).toEqual(s2);
    expect(machine.get().moves).toBe(2);
    machine.undo();
    expect(machine.get()).toEqual(s1);
    machine.undo();
    expect(machine.get()).toEqual(s0);
    expect(machine.get().moves).toBe(0);
    expect(machine.undo()).toBeNull(); // 栈空不再回退
  });

  it('非法移动不入撤销栈（render 的 commitIfChanged 语义）', () => {
    const s = emptyState();
    s.tableau[0] = [up(SPADE, 9)];
    s.tableau[1] = [up(HEART, 5)];
    const machine = createState<GameState>(s);
    const next = applyMove(machine.get(), t2t(1, 0, 0));
    expect(next).toBe(machine.get()); // no-op 返回原引用
    if (next !== machine.get()) machine.commit(next); // render 的守卫：原引用不 commit
    expect(machine.canUndo()).toBe(false);
  });

  it('撤销翻牌恢复翻牌堆与废牌堆', () => {
    const s0 = emptyState('draw-3');
    s0.stock = [down(SPADE, 5), down(HEART, 9), down(CLUB, 2)];
    const machine = createState<GameState>(s0);
    machine.commit(drawFromStock(s0));
    expect(machine.get().waste.length).toBe(3);
    machine.undo();
    expect(machine.get().stock).toEqual(s0.stock);
    expect(machine.get().waste).toEqual([]);
  });

  it('撤销上限：超出后丢最旧', () => {
    const s0 = emptyState('draw-1');
    s0.stock = [down(SPADE, 1), down(SPADE, 2), down(SPADE, 3)];
    const machine = createState<GameState>(s0, { undoLimit: 2 });
    machine.commit(drawFromStock(s0));
    machine.commit(drawFromStock(machine.get()));
    machine.commit(drawFromStock(machine.get()));
    expect(machine.undoDepth()).toBe(2);
    machine.undo();
    machine.undo();
    expect(machine.canUndo()).toBe(false);
    expect(machine.get().moves).toBe(1); // 只能回到第 1 步之后
  });
});

// ---------------------------------------------------------------------------
// 贪心对局不变量
// ---------------------------------------------------------------------------

describe('不变量校验器自检', () => {
  it('合法局面返回 null，缺牌、重复牌、回收堆乱序、暗牌压明牌各自返回违规描述', () => {
    expect(invariantError(newGame({ difficulty: 'draw-3', seed: 3 }))).toBeNull();

    expect(invariantError(emptyState())).not.toBeNull(); // 不足 52 张

    const dup = emptyState();
    dup.stock = deckInStock([]);
    dup.stock[1] = dup.stock[0]; // 制造重复牌，总数仍是 52
    expect(invariantError(dup)).not.toBeNull();

    const badFoundation = emptyState();
    badFoundation.foundations[0] = [up(SPADE, 5)]; // 回收堆必须 A 起
    badFoundation.stock = deckInStock([down(SPADE, 5)]);
    expect(invariantError(badFoundation)).not.toBeNull();

    const buried = emptyState();
    buried.tableau[0] = [up(SPADE, 8), down(HEART, 3)]; // 暗牌压明牌
    buried.stock = deckInStock([down(SPADE, 8), down(HEART, 3)]);
    expect(invariantError(buried)).not.toBeNull();
  });
});

describe('贪心对局不变量（30 个种子）', () => {
  it('按提示走棋，每步后牌局结构恒合法', () => {
    for (let seed = 1; seed <= 30; seed++) {
      let s = newGame({ difficulty: seed % 2 === 0 ? 'draw-1' : 'draw-3', seed });
      for (let step = 0; step < 400 && !isWon(s); step++) {
        const h = findHint(s);
        if (h === null) break;
        const before = s;
        s = h === 'draw' ? drawFromStock(s) : applyMove(s, h);
        expect(s).not.toBe(before); // 提示必须真的改变局面
        expect(s.moves).toBe(before.moves + 1);
        expectInvariants(s);
      }
    }
  });
});
