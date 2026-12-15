// solitaire 引擎 UI 英文词表（单一来源）。
//
// 本地化通道（2026-09 16 语言）：render.ts mount 时读 #game-root 的
// data-egames-words 属性（页面 SSG 写入 ui-words.json 对应语言节）与本表
// 浅合并；缺键回退英文。难度词（draw-1/draw-3）也走词表——diffLabel()
// 查键优先（键名即 meta.json 的 difficulty 值）。

export const EN_WORDS: Record<string, string> = {
  confirm: "Start a new game? Current progress will be lost.",
  ok: "OK",
  cancel: "Cancel",
  undo: "Undo",
  hint: "Hint",
  newGame: "New Game",
  won: "You won!",
  timeLabel: "TIME",
  movesLabel: "MOVES",
  progressSaved: "Progress is saved automatically.",
  "draw-1": "Draw 1",
  "draw-3": "Draw 3",
  redeal: "Redeal",
  hintDraw: "Hint: draw from the stock.",
  hintMove: "Hint: move the highlighted card.",
  noMoves: "No moves left. Undo a step or start a new game.",
  howTo: "Tap a card to select it, then tap where it goes. Double-tap a card to send it to its foundation.",
  stock: "Stock",
  waste: "Waste",
  foundation: "Foundation",
  column: "Column",
  faceDown: "Face-down card",
};
