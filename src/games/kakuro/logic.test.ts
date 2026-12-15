/**
 * kakuro/logic 单测（任务书钉死项 7）。
 *
 * 覆盖：
 *   1. 生成题唯一解——两档各多局，countSolutions 断言 + **独立求解器**交叉复核
 *      （测试内的 bruteCount 与 logic.ts 的位掩码/MRV 实现无关，防止「自己验自己」）；
 *   2. 段和与不重复——测试内独立重扫段结构，逐段核对提示和 / 长度 / 不重复；
 *   3. check 判定——重复数字、满段和错、未满段已不可能凑出（MINI 手工题面精确控制）；
 *   4. 存档往返与损坏——serialize/deserialize 往返逐字段相等，损坏输入一律 null 不抛；
 *   5. 完成判定——填满且全部段和正确才算完成。
 */
import { describe, expect, it } from "vitest";
import {
  CELL_BLOCK,
  CELL_CLUE,
  CELL_PLAY,
  DIFFICULTIES,
  FALLBACK_PUZZLES,
  SIZES,
  applyMove,
  checkErrors,
  clearCell,
  countSolutions,
  decodePuzzle,
  encodePuzzle,
  getCandidates,
  isSolved,
  lastGenStats,
  lastSearchNodes,
  newGame,
  serialize,
  deserialize,
  solve,
  toggleNote,
  type Difficulty,
  type GameState,
  type Puzzle,
} from "./logic";

// ── 测试内独立实现（不复用 logic.ts 任何内部结构）─────────────────────

interface Run {
  cells: number[];
  sum: number;
  dir: "across" | "down";
  clue: number;
}

function playCells(p: Puzzle): number[] {
  const out: number[] = [];
  for (let i = 0; i < p.layout.length; i++) {
    if (p.layout[i] === CELL_PLAY) out.push(i);
  }
  return out;
}

/** 独立扫段：横向段 = 行内连续填数格；纵向段 = 列内连续填数格 */
function scanRuns(p: Puzzle): Run[] {
  const size = p.size;
  const runs: Run[] = [];
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (p.layout[r * size + c] !== CELL_PLAY) {
        c++;
        continue;
      }
      const cells: number[] = [];
      let k = c;
      while (k < size && p.layout[r * size + k] === CELL_PLAY) {
        cells.push(r * size + k);
        k++;
      }
      runs.push({ cells: cells, sum: p.across[r * size + c - 1], dir: "across", clue: r * size + c - 1 });
      c = k;
    }
  }
  for (let c = 0; c < size; c++) {
    let r = 0;
    while (r < size) {
      if (p.layout[r * size + c] !== CELL_PLAY) {
        r++;
        continue;
      }
      const cells: number[] = [];
      let k = r;
      while (k < size && p.layout[k * size + c] === CELL_PLAY) {
        cells.push(k * size + c);
        k++;
      }
      runs.push({ cells: cells, sum: p.down[(r - 1) * size + c], dir: "down", clue: (r - 1) * size + c });
      r = k;
    }
  }
  return runs;
}

/** 长度 len 的段，数字 1-9 不重复时的最小 / 最大和 */
function minSum(len: number): number {
  return (len * (len + 1)) / 2;
}
function maxSum(len: number): number {
  return (len * (19 - len)) / 2;
}

/** 题面结构自洽：段长 ≥2、提示格恰对应段首左/上、无悬空提示、每个填数格横纵各属一段 */
function expectStructureValid(p: Puzzle): void {
  const size = p.size;
  const n = size * size;
  expect(p.layout.length).toBe(n);
  expect(p.across.length).toBe(n);
  expect(p.down.length).toBe(n);

  for (let i = 0; i < size; i++) {
    expect(p.layout[i], "首行不得为填数格").not.toBe(CELL_PLAY);
    expect(p.layout[i * size], "首列不得为填数格").not.toBe(CELL_PLAY);
  }

  const runs = scanRuns(p);
  const acrossCount = new Array<number>(n).fill(0);
  const downCount = new Array<number>(n).fill(0);
  const acrossUsed = new Array<number>(n).fill(0);
  const downUsed = new Array<number>(n).fill(0);

  for (const run of runs) {
    expect(run.cells.length, "段长必须 ≥2").toBeGreaterThanOrEqual(2);
    expect(run.clue).toBeGreaterThanOrEqual(0);
    expect(run.clue).toBeLessThan(n);
    expect(p.layout[run.clue], "段首左/上必须是提示格").toBe(CELL_CLUE);
    expect(run.sum, "提示和须落在该段长度的可行区间").toBeGreaterThanOrEqual(minSum(run.cells.length));
    expect(run.sum).toBeLessThanOrEqual(maxSum(run.cells.length));
    for (const cell of run.cells) {
      if (run.dir === "across") {
        acrossCount[cell]++;
        expect(p.layout[cell]).toBe(CELL_PLAY);
      } else {
        downCount[cell]++;
        expect(p.layout[cell]).toBe(CELL_PLAY);
      }
    }
    if (run.dir === "across") acrossUsed[run.clue]++;
    else downUsed[run.clue]++;
  }

  for (let i = 0; i < n; i++) {
    if (p.layout[i] === CELL_PLAY) {
      expect(acrossCount[i], "每个填数格恰属一个横向段").toBe(1);
      expect(downCount[i], "每个填数格恰属一个纵向段").toBe(1);
      expect(p.across[i]).toBe(0);
      expect(p.down[i]).toBe(0);
    } else if (p.layout[i] === CELL_CLUE) {
      expect(p.across[i] > 0 || p.down[i] > 0, "提示格至少一个方向有提示").toBe(true);
      expect(acrossUsed[i] <= 1 && downUsed[i] <= 1).toBe(true);
    } else {
      expect(p.layout[i]).toBe(CELL_BLOCK);
      expect(p.across[i]).toBe(0);
      expect(p.down[i]).toBe(0);
    }
    // 无悬空提示：每个非零提示恰好被一段使用
    expect(p.across[i] !== 0).toBe(acrossUsed[i] === 1);
    expect(p.down[i] !== 0).toBe(downUsed[i] === 1);
  }
}

/** 解盘面合法：填数格 1-9、段内不重复、每段和等于提示数、非填数格恒 0 */
function expectSolutionValid(p: Puzzle, sol: number[]): void {
  for (const run of scanRuns(p)) {
    const seen: number[] = [];
    let sum = 0;
    for (const cell of run.cells) {
      const v = sol[cell];
      expect(v).toBeGreaterThanOrEqual(1);
      expect(v).toBeLessThanOrEqual(9);
      expect(seen, "段内数字不得重复").not.toContain(v);
      seen.push(v);
      sum += v;
    }
    expect(sum, "段和必须等于提示数").toBe(run.sum);
  }
  for (let i = 0; i < p.layout.length; i++) {
    if (p.layout[i] !== CELL_PLAY) expect(sol[i]).toBe(0);
  }
}

/**
 * 独立求解器：朴素数组回溯 + 段内不重复 + 段和上下界剪枝（不用 logic.ts 的
 * 位掩码 / SUM_MIN 表 / MRV）。数到 limit 个解即停；超出节点上限返回 -1（未证明）。
 */
function bruteCount(p: Puzzle, limit: number, nodeCap: number): number {
  const runs = scanRuns(p);
  const play = playCells(p);
  const cellRuns: number[][] = [];
  for (let i = 0; i < p.layout.length; i++) cellRuns.push([]);
  for (let ri = 0; ri < runs.length; ri++) {
    for (const cell of runs[ri].cells) cellRuns[cell].push(ri);
  }
  const used: number[][] = runs.map(() => []);
  const rem = runs.map((r) => r.sum);
  const left = runs.map((r) => r.cells.length);
  let nodes = 0;
  let found = 0;
  let aborted = false;

  const rec = (k: number): void => {
    if (found >= limit || aborted) return;
    if (k === play.length) {
      found++;
      return;
    }
    if (++nodes > nodeCap) {
      aborted = true;
      return;
    }
    const mine = cellRuns[play[k]];
    for (let v = 1; v <= 9; v++) {
      let ok = true;
      for (let j = 0; j < mine.length && ok; j++) {
        const ri = mine[j];
        if (used[ri].indexOf(v) !== -1) {
          ok = false;
          break;
        }
        const r2 = rem[ri] - v;
        const l2 = left[ri] - 1;
        if (r2 < minSum(l2) || r2 > maxSum(l2)) ok = false;
      }
      if (!ok) continue;
      for (let j = 0; j < mine.length; j++) {
        const ri = mine[j];
        used[ri].push(v);
        rem[ri] -= v;
        left[ri]--;
      }
      rec(k + 1);
      for (let j = 0; j < mine.length; j++) {
        const ri = mine[j];
        used[ri].pop();
        rem[ri] += v;
        left[ri]++;
      }
      if (found >= limit || aborted) return;
    }
  };
  rec(0);
  return aborted ? -1 : found;
}

// ── 手工 MINI 题面（6×6，2×2 十字，精确控制 check 判定）─────────────────
//
//   r0: . . C C . .      (0,2) 纵向和 8   (0,3) 纵向和 6
//   r1: . C P P . .      (1,1) 横向和 7   (1,2)=A (1,3)=B
//   r2: . C P P . .      (2,1) 横向和 7   (2,2)=C (2,3)=D
//   r3..r5: 全黑
//
//   一组合法解：A=2 B=5 C=6 D=1（横向 7/7，纵向 8/6）
const BLK = CELL_BLOCK;
const CLU = CELL_CLUE;
const PLY = CELL_PLAY;

const MINI: Puzzle = {
  size: 6,
  layout: [
    BLK, BLK, CLU, CLU, BLK, BLK,
    BLK, CLU, PLY, PLY, BLK, BLK,
    BLK, CLU, PLY, PLY, BLK, BLK,
    BLK, BLK, BLK, BLK, BLK, BLK,
    BLK, BLK, BLK, BLK, BLK, BLK,
    BLK, BLK, BLK, BLK, BLK, BLK,
  ],
  across: [
    0, 0, 0, 0, 0, 0,
    0, 7, 0, 0, 0, 0,
    0, 7, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0,
  ],
  down: [
    0, 0, 8, 6, 0, 0,
    0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0,
  ],
};

const CELL_A = 1 * 6 + 2; // (1,2)
const CELL_B = 1 * 6 + 3; // (1,3)
const CELL_C = 2 * 6 + 2; // (2,2)
const CELL_D = 2 * 6 + 3; // (2,3)
const MINI_SOLUTION: Array<[number, number]> = [
  [CELL_A, 2],
  [CELL_B, 5],
  [CELL_C, 6],
  [CELL_D, 1],
];

function miniState(): GameState {
  return {
    difficulty: "easy",
    seed: null,
    size: 6,
    layout: MINI.layout.slice(),
    across: MINI.across.slice(),
    down: MINI.down.slice(),
    values: new Array<number>(36).fill(0),
    notes: new Array<number>(36).fill(0),
    moves: 0,
  };
}

function put(s: GameState, idx: number, v: number): GameState {
  return applyMove(s, (idx / s.size) | 0, idx % s.size, v);
}

function note(s: GameState, idx: number, v: number): GameState {
  return toggleNote(s, (idx / s.size) | 0, idx % s.size, v);
}

function wipe(s: GameState, idx: number): GameState {
  return clearCell(s, (idx / s.size) | 0, idx % s.size);
}

function fillMiniSolution(s: GameState): GameState {
  let out = s;
  for (const pair of MINI_SOLUTION) out = put(out, pair[0], pair[1]);
  return out;
}

// ── 1. 生成与唯一解 ─────────────────────────────────────────────────

describe("生成与唯一解", () => {
  for (const d of DIFFICULTIES) {
    it(d + "：多局生成均唯一解、结构合法、预算有界", () => {
      for (let i = 0; i < 12; i++) {
        const seed = 1000 + i * 7919;
        const g = newGame({ difficulty: d, seed });

        expect(g.fallback, "预算内不应落到兜底题").toBe(false);
        expect(g.state.difficulty).toBe(d);
        expect(g.state.size).toBe(SIZES[d]);
        expect(g.state.seed).toBe(seed);
        expect(g.state.layout.length).toBe(SIZES[d] * SIZES[d]);
        for (let k = 0; k < g.state.values.length; k++) {
          expect(g.state.values[k]).toBe(0);
          expect(g.state.notes[k]).toBe(0);
        }
        expect(g.state.moves).toBe(0);

        // 唯一解：数解（limit=2 恰为 1）+ 求解器返回的盘面即生成时的解
        expect(countSolutions(g.state, 2)).toBe(1);
        const sol = solve(g.state);
        expect(sol).toEqual(g.solution);

        // 独立复核：结构自洽 + 解满足全部段和与不重复
        expectStructureValid(g.state);
        expectSolutionValid(g.state, g.solution);

        // 确定性预算上界（logic.ts：GEN_ATTEMPTS=6 / GEN_NODES=60000）
        const st = lastGenStats();
        expect(st.attempts).toBeLessThanOrEqual(6);
        expect(st.nodes).toBeLessThanOrEqual(60000);
      }
    });

    it(d + "：独立求解器交叉复核唯一解", () => {
      for (let i = 0; i < 3; i++) {
        const g = newGame({ difficulty: d, seed: 500 + i });
        expect(bruteCount(g.state, 2, 500000), "独立求解器必须完成搜索并恰好找到 1 个解").toBe(1);
      }
    });

    it(d + "：内置兜底题可解析且唯一解", () => {
      const p = decodePuzzle(FALLBACK_PUZZLES[d], SIZES[d]);
      expect(p).not.toBeNull();
      const puzzle = p as Puzzle;
      expect(countSolutions(puzzle, 2)).toBe(1);
      const sol = solve(puzzle);
      expect(sol).not.toBeNull();
      expectStructureValid(puzzle);
      expectSolutionValid(puzzle, sol as number[]);
    });
  }

  it("同 seed 必产出同题面（确定性；每日种子基础）", () => {
    for (const d of DIFFICULTIES) {
      const a = newGame({ difficulty: d, seed: 4242 });
      const b = newGame({ difficulty: d, seed: 4242 });
      expect(encodePuzzle(a.state)).toBe(encodePuzzle(b.state));
      expect(a.solution).toEqual(b.solution);
    }
  });

  it("不同 seed 产出不同题面", () => {
    let diff = 0;
    for (let i = 0; i < 10; i++) {
      const a = newGame({ difficulty: "hard", seed: 11 + i });
      const b = newGame({ difficulty: "hard", seed: 911 + i });
      if (encodePuzzle(a.state) !== encodePuzzle(b.state)) diff++;
    }
    expect(diff).toBeGreaterThanOrEqual(9);
  });

  it("不传 seed = 随机组局（state.seed 为 null）", () => {
    const g = newGame({ difficulty: "easy" });
    expect(g.state.seed).toBeNull();
    expect(g.fallback).toBe(false);
    expect(countSolutions(g.state, 2)).toBe(1);
    expect(serialize(g.state).split(";")[2]).toBe("-");
  });

  it("非法难度 / 非法 seed 抛错（编程错误）", () => {
    expect(() => newGame({ difficulty: "medium" as Difficulty })).toThrow();
    expect(() => newGame({ difficulty: "easy", seed: -1 })).toThrow();
    expect(() => newGame({ difficulty: "easy", seed: 1.5 })).toThrow();
    expect(() => newGame({ difficulty: "easy", seed: 4294967296 })).toThrow();
  });
});

// ── 2. 求解器接口 ───────────────────────────────────────────────────

describe("求解器接口", () => {
  const hard = decodePuzzle(FALLBACK_PUZZLES.hard, SIZES.hard) as Puzzle;

  it("countSolutions limit / nodeBudget 语义", () => {
    expect(countSolutions(hard, 1)).toBe(1);
    expect(countSolutions(hard, 2)).toBe(1);
    expect(countSolutions(hard)).toBe(1); // 默认 limit=2
    expect(lastSearchNodes()).toBeGreaterThan(0); // 节点计数对无预算搜索同样生效
    expect(countSolutions(hard, 2, 0)).toBe(-1); // 预算耗尽 = 未能证明
    expect(() => countSolutions(hard, 0)).toThrow();
    expect(() => countSolutions(hard, 2, -1)).toThrow();
  });

  it("结构非法的题面一律抛错（编程错误）", () => {
    const bad = { size: 6, layout: new Array<number>(36).fill(CELL_PLAY), across: [], down: [] };
    expect(() => countSolutions(bad as Puzzle)).toThrow();
    expect(() => solve(bad as Puzzle)).toThrow();
  });
});

// ── 3. 对局推进 ─────────────────────────────────────────────────────

describe("对局推进", () => {
  it("填数：写入、清笔记、计步；no-op 返回原引用", () => {
    const s0 = miniState();
    const s1 = put(s0, CELL_A, 3);
    expect(s1).not.toBe(s0);
    expect(s1.values[CELL_A]).toBe(3);
    expect(s1.moves).toBe(1);
    expect(s0.values[CELL_A], "不得改写入参").toBe(0);
    expect(s0.moves).toBe(0);

    expect(put(s1, CELL_A, 3), "同值重填 = no-op").toBe(s1);
    expect(put(s1, 0, 1), "黑格 = no-op").toBe(s1);
    expect(put(s1, 2, 1), "提示格 = no-op").toBe(s1);

    const s2 = put(s1, CELL_A, 4);
    expect(s2.values[CELL_A]).toBe(4);
    expect(s2.moves).toBe(2);
  });

  it("清除：清数字与笔记并计步；空格 no-op", () => {
    let s = miniState();
    s = note(s, CELL_A, 3);
    s = note(s, CELL_A, 7);
    expect(s.moves, "笔记不计步").toBe(0);
    expect(s.notes[CELL_A]).toBe((1 << 2) | (1 << 6));

    const cleared = wipe(s, CELL_A);
    expect(cleared.notes[CELL_A]).toBe(0);
    expect(cleared.moves).toBe(1);
    expect(wipe(cleared, CELL_A), "空格再清 = no-op").toBe(cleared);

    const filled = put(cleared, CELL_B, 5);
    expect(wipe(filled, CELL_B).values[CELL_B]).toBe(0);
  });

  it("笔记：翻转位、已有数字的格子 no-op、填数时自动清笔记", () => {
    let s = miniState();
    s = note(s, CELL_A, 1);
    s = note(s, CELL_A, 9);
    expect(s.notes[CELL_A]).toBe((1 << 0) | (1 << 8));
    s = note(s, CELL_A, 1);
    expect(s.notes[CELL_A]).toBe(1 << 8);

    const filled = put(s, CELL_A, 5);
    expect(filled.notes[CELL_A], "填数清掉该格笔记").toBe(0);
    expect(note(filled, CELL_A, 2), "已填格不可记笔记").toBe(filled);
    expect(note(filled, 0, 2), "黑格不可记笔记").toBe(filled);
  });

  it("越界 / 非法数字抛错", () => {
    const s = miniState();
    expect(() => applyMove(s, -1, 0, 1)).toThrow();
    expect(() => applyMove(s, 0, 6, 1)).toThrow();
    expect(() => applyMove(s, 1.5, 0, 1)).toThrow();
    expect(() => applyMove(s, 1, 2, 0)).toThrow();
    expect(() => applyMove(s, 1, 2, 10)).toThrow();
    expect(() => toggleNote(s, 1, 2, 0)).toThrow();
    expect(() => clearCell(s, 9, 9)).toThrow();
  });

  it("结构损坏的 state 抛错（不静默带病运行）", () => {
    const s = miniState();
    expect(() => applyMove({ ...s, values: [] } as GameState, 1, 2, 1)).toThrow();
    expect(() => applyMove({ ...s, difficulty: "medium" } as unknown as GameState, 1, 2, 1)).toThrow();
    expect(() => applyMove({ ...s, moves: -1 } as GameState, 1, 2, 1)).toThrow();
  });
});

// ── 4. check 判定（MINI 精确控制）────────────────────────────────────

describe("checkErrors（规则冲突语义，不对照答案）", () => {
  it("空盘无错", () => {
    expect(checkErrors(miniState())).toEqual([]);
  });

  it("段内重复：重复数字所在格全部标出", () => {
    let s = miniState();
    s = put(s, CELL_A, 2);
    s = put(s, CELL_B, 2);
    expect(checkErrors(s)).toEqual([CELL_A, CELL_B]);
  });

  it("段填满但和 ≠ 提示数：整段标出", () => {
    let s = miniState();
    s = put(s, CELL_A, 1);
    s = put(s, CELL_B, 2); // 横向 3 ≠ 7
    expect(checkErrors(s)).toEqual([CELL_A, CELL_B]);
  });

  it("段未填满但已不可能凑出提示和：已填格标出", () => {
    let s = miniState();
    s = put(s, CELL_A, 9); // 横向剩 -2、纵向剩 -1，两段都废了
    expect(checkErrors(s)).toEqual([CELL_A]);
  });

  it("未填满但仍可能凑出：无错", () => {
    let s = miniState();
    s = put(s, CELL_A, 2);
    expect(checkErrors(s)).toEqual([]);
  });

  it("笔记不参与判定", () => {
    let s = miniState();
    s = note(s, CELL_A, 1);
    s = note(s, CELL_B, 1);
    expect(checkErrors(s)).toEqual([]);
  });

  it("正确解：无错且完成", () => {
    const s = fillMiniSolution(miniState());
    expect(checkErrors(s)).toEqual([]);
    expect(isSolved(s)).toBe(true);
  });
});

// ── 5. 候选数 ───────────────────────────────────────────────────────

describe("getCandidates", () => {
  it("空盘：升序、含正解、排除把段和撑爆的数字", () => {
    const s = miniState();
    const cands = getCandidates(s, 1, 2);
    expect(cands).toEqual([1, 2, 3, 4, 5, 6]); // 横向和 7：7/8/9 会把剩余和压到 0 以下
    expect(cands).toContain(2); // 正解数字必须在候选里
    for (let i = 1; i < cands.length; i++) expect(cands[i]).toBeGreaterThan(cands[i - 1]);
  });

  it("同段已有数字：候选排除该数字", () => {
    let s = miniState();
    s = put(s, CELL_B, 5);
    const cands = getCandidates(s, 1, 2);
    expect(cands).not.toContain(5);
    expect(cands).toContain(2);
  });

  it("已填格 / 非填数格返回空数组", () => {
    let s = miniState();
    s = put(s, CELL_A, 2);
    expect(getCandidates(s, 1, 2)).toEqual([]);
    expect(getCandidates(s, 0, 2)).toEqual([]); // 提示格
    expect(getCandidates(s, 0, 0)).toEqual([]); // 黑格
  });
});

// ── 6. 完成判定 ─────────────────────────────────────────────────────

describe("isSolved", () => {
  it("未填满 = 未完成", () => {
    let s = miniState();
    expect(isSolved(s)).toBe(false);
    s = put(s, CELL_A, 2);
    s = put(s, CELL_B, 5);
    s = put(s, CELL_C, 6);
    expect(isSolved(s)).toBe(false); // 差一格
  });

  it("填满但段和错 / 段内重复 = 未完成", () => {
    let s = miniState();
    s = put(s, CELL_A, 1);
    s = put(s, CELL_B, 2);
    s = put(s, CELL_C, 6);
    s = put(s, CELL_D, 1);
    expect(isSolved(s)).toBe(false);

    let dup = miniState();
    dup = put(dup, CELL_A, 2);
    dup = put(dup, CELL_B, 2);
    dup = put(dup, CELL_C, 6);
    dup = put(dup, CELL_D, 1);
    expect(isSolved(dup)).toBe(false);
  });

  it("生成题：填入唯一解即完成，任意改错一格即未完成", () => {
    for (const d of DIFFICULTIES) {
      const g = newGame({ difficulty: d, seed: 2024 });
      let s = g.state;
      const play = playCells(s);
      for (const idx of play) s = put(s, idx, g.solution[idx]);
      expect(isSolved(s)).toBe(true);
      expect(checkErrors(s)).toEqual([]);

      const wrong = g.solution[play[0]] === 9 ? 8 : g.solution[play[0]] + 1;
      const broken = put(s, play[0], wrong);
      expect(isSolved(broken)).toBe(false);
    }
  });
});

// ── 7. 题面编码 ─────────────────────────────────────────────────────

describe("encodePuzzle / decodePuzzle", () => {
  it("往返一致（MINI / 兜底题 / 生成题）", () => {
    expect(decodePuzzle(encodePuzzle(MINI), 6)).toEqual(MINI);
    for (const d of DIFFICULTIES) {
      const fb = decodePuzzle(FALLBACK_PUZZLES[d], SIZES[d]) as Puzzle;
      expect(decodePuzzle(encodePuzzle(fb), SIZES[d])).toEqual(fb);
      const g = newGame({ difficulty: d, seed: 77 });
      expect(decodePuzzle(encodePuzzle(g.state), SIZES[d])).toEqual({
        size: g.state.size,
        layout: g.state.layout,
        across: g.state.across,
        down: g.state.down,
      });
    }
  });

  it("损坏 / 非法输入一律 null（绝不抛）", () => {
    const good = encodePuzzle(MINI);
    expect(decodePuzzle(good, 8)).toBeNull(); // 尺寸不符
    expect(decodePuzzle(good, 5)).toBeNull(); // 尺寸非法
    expect(decodePuzzle(good + "x", 6)).toBeNull(); // 尾随字符
    expect(decodePuzzle(good.slice(0, good.length - 1), 6)).toBeNull(); // 截断
    expect(decodePuzzle("", 6)).toBeNull();
    expect(decodePuzzle("zzz", 6)).toBeNull();
    expect(decodePuzzle(null as unknown as string, 6)).toBeNull();
    expect(decodePuzzle(42 as unknown as string, 6)).toBeNull();
    // 提示和越界（base36 两位：01..19 = 1..45）
    expect(decodePuzzle(good.replace("a07", "a00"), 6)).toBeNull();
    expect(decodePuzzle(good.replace("a07", "a1z"), 6)).toBeNull();
    // 悬空提示：把黑格改成带提示的提示格
    expect(decodePuzzle("d05" + good.slice(1), 6)).toBeNull();
  });

  it("提示和超出该段长度的可行区间 → null", () => {
    // MINI 的横向段长 2，可行和区间 3..17；直接改编码串（encodePuzzle 对非法题面是抛错）
    const good = encodePuzzle(MINI);
    expect(decodePuzzle(good.replace("a07", "a02"), 6)).toBeNull(); // 低于下限
    expect(decodePuzzle(good.replace("a07", "a11"), 6)).toBeNull(); // 37 高于上限
  });

  it("非法题面 encode 抛错", () => {
    expect(() => encodePuzzle({ size: 6, layout: [], across: [], down: [] } as Puzzle)).toThrow();
  });
});

// ── 8. 存档序列化 ───────────────────────────────────────────────────

describe("serialize / deserialize", () => {
  it("往返逐字段相等（含笔记、步数、seed）", () => {
    for (const d of DIFFICULTIES) {
      const g = newGame({ difficulty: d, seed: 99 });
      let s = g.state;
      const play = playCells(s);
      s = put(s, play[0], 3);
      s = put(s, play[1], 7);
      s = note(s, play[2], 1);
      s = note(s, play[2], 4);
      s = note(s, play[3], 9);

      const raw = serialize(s);
      expect(typeof raw).toBe("string");
      expect(raw.indexOf("kak1;") === 0).toBe(true);
      const back = deserialize(raw);
      expect(back).toEqual(s);
      expect(serialize(back as GameState)).toBe(raw); // 幂等
    }
  });

  it("无 seed / 空笔记的最小存档往返", () => {
    const s = miniState();
    const raw = serialize(s);
    expect(raw).toBe(
      "kak1;easy;-;" + encodePuzzle(MINI) + ";" + "0".repeat(36) + ";-;0",
    );
    expect(deserialize(raw)).toEqual(s);
  });

  it("存档只含题面与玩家进度，不含答案（防翻答案）", () => {
    const g = newGame({ difficulty: "easy", seed: 5 });
    const raw = serialize(g.state);
    const segs = raw.split(";");
    // 进度段是玩家填入的值：开局全 0，生成器算出的唯一解不进存档
    expect(segs[4]).toBe("0".repeat(g.state.size * g.state.size));
    expect(deserialize(raw)).toEqual(g.state);
  });

  it("规则冲突的盘面也能存档（可玩性不在校验范围）", () => {
    let s = miniState();
    s = put(s, CELL_A, 2);
    s = put(s, CELL_B, 2);
    expect(deserialize(serialize(s))).toEqual(s);
  });

  it("损坏 / 非法存档一律 null（绝不抛）", () => {
    const good = serialize(miniState());
    const segs = good.split(";");
    expect(segs.length).toBe(7);

    const bad: unknown[] = [
      "",
      "garbage",
      "kak1",
      good.slice(0, good.length - 1), // 截断
      good + ";extra", // 多一段
      "kak2;" + good.slice(5), // 版本不符
      segs.slice(0, 6).join(";"), // 少一段
      [segs[0], "medium", segs[2], segs[3], segs[4], segs[5], segs[6]].join(";"), // 难度非法
      [segs[0], segs[1], "4294967296", segs[3], segs[4], segs[5], segs[6]].join(";"), // seed 越界
      [segs[0], segs[1], "-1", segs[3], segs[4], segs[5], segs[6]].join(";"), // seed 负数
      [segs[0], segs[1], "abc", segs[3], segs[4], segs[5], segs[6]].join(";"), // seed 非数字
      [segs[0], segs[1], segs[2], segs[3] + "x", segs[4], segs[5], segs[6]].join(";"), // 题面尾随
      [segs[0], segs[1], segs[2], "xxx", segs[4], segs[5], segs[6]].join(";"), // 题面非法
      [segs[0], segs[1], segs[2], segs[3], segs[4].slice(1), segs[5], segs[6]].join(";"), // 值长度不符
      [segs[0], segs[1], segs[2], segs[3], segs[4].replace(/^0/, "a"), segs[5], segs[6]].join(";"), // 非数字
      [segs[0], segs[1], segs[2], segs[3], "1" + segs[4].slice(1), segs[5], segs[6]].join(";"), // 黑格带值
      [segs[0], segs[1], segs[2], segs[3], segs[4], "0.1", segs[6]].join(";"), // 笔记落在黑格
      [segs[0], segs[1], segs[2], segs[3], segs[4], "8.0", segs[6]].join(";"), // 笔记掩码 0
      [segs[0], segs[1], segs[2], segs[3], segs[4], "8.200", segs[6]].join(";"), // 掩码越界
      [segs[0], segs[1], segs[2], segs[3], segs[4], "8.1,8.2", segs[6]].join(";"), // 重复条目
      [segs[0], segs[1], segs[2], segs[3], segs[4], "8", segs[6]].join(";"), // 条目格式错
      [segs[0], segs[1], segs[2], segs[3], segs[4], segs[5], "-1"].join(";"), // 步数负数
      [segs[0], segs[1], segs[2], segs[3], segs[4], segs[5], "123456"].join(";"), // 步数超长
      [segs[0], segs[1], segs[2], segs[3], segs[4], segs[5], "x"].join(";"), // 步数非数字
      null,
      undefined,
      42,
      {},
      [],
    ];
    for (const raw of bad) {
      expect(deserialize(raw as string), "应返回 null: " + String(raw)).toBeNull();
    }
  });

  it("笔记落在已填格 → null", () => {
    let s = miniState();
    s = put(s, CELL_A, 3);
    const segs = serialize(s).split(";");
    segs[5] = CELL_A.toString(36) + ".1";
    expect(deserialize(segs.join(";"))).toBeNull();
  });

  it("serialize 对损坏 state 抛错（编程错误）", () => {
    const s = miniState();
    expect(() => serialize({ ...s, values: new Array<number>(35).fill(0) } as GameState)).toThrow();
    expect(() => serialize(null as unknown as GameState)).toThrow();
  });
});
