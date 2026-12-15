// kakuro 引擎 UI 英文词表（单一来源）。
//
// 本地化通道（2026-09 16 语言）：render.ts mount 时读 #game-root 的
// data-egames-words 属性（页面 SSG 写入 ui-words.json 对应语言节）与本表
// 浅合并；缺键回退英文。难度词（easy/hard）也走词表——diffLabel() 查键优先。
//
// 键集即 ui-words.json 每个语言节必须严格相等的键集（src/games/ui-words.test.ts）。

export const EN_WORDS: Record<string, string> = {
  confirm: "Start a new game? Current progress will be lost.",
  ok: "OK",
  cancel: "Cancel",
  notes: "Notes",
  erase: "Erase",
  undo: "Undo",
  check: "Check",
  newGame: "New Game",
  solved: "Solved!",
  timeLabel: "TIME",
  movesLabel: "MOVES",
  errLabel: "ERR",
  checkOk: "No rule conflicts so far.",
  legend: "Clue cells: upper right = across sum, lower left = down sum.",
  progressSaved: "Progress is saved automatically.",
  row: "Row",
  column: "Column",
  across: "across",
  down: "down",
  easy: "Easy",
  hard: "Hard",
};
