// reversi 引擎 UI 英文词表（单一来源）。
//
// 本地化通道（2026-09 16 语言）：render.ts mount 时读 #game-root 的
// data-egames-words 属性（页面 SSG 写入 ui-words.json 对应语言节）与本表
// 浅合并；缺键回退英文。难度词（easy/medium/hard）也走词表——diffLabel()
// 查键优先（键名即 meta.json 的 difficulty 值）。

export const EN_WORDS: Record<string, string> = {
  easy: "Easy",
  medium: "Medium",
  hard: "Hard",
  you: "You",
  computer: "Computer",
  yourMove: "Your move",
  computerTurn: "Computer is thinking…",
  skipYou: "You have no legal move — the computer plays again.",
  skipComputer: "The computer has no legal move — you play again.",
  youWin: "You win!",
  computerWins: "Computer wins",
  draw: "Draw",
  undo: "Undo",
  newGame: "New Game",
  hintsOn: "Hints: On",
  hintsOff: "Hints: Off",
  timeLabel: "TIME",
  movesLabel: "MOVES",
  confirm: "Start a new game? Current progress will be lost.",
  ok: "OK",
  cancel: "Cancel",
  progressSaved: "Progress is saved automatically.",
  howTo: "You are black. Tap a dotted square to place a disc — every white disc in a straight line between it and another black disc flips to black.",
  black: "Black",
  white: "White",
  empty: "Empty",
  row: "Row",
  column: "Column",
};
