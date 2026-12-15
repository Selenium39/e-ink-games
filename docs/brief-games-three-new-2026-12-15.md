# Inkme Games 新增三个游戏简报 — Solitaire / Reversi / Kakuro（2026-12-15）

Alex 拍板：三个游戏**一个一个开发、逐个验收上线**，顺序 Solitaire → Reversi → Kakuro。每个游戏独立 commit、独立部署、独立验收，不要攒批。

## 通用规范（三个游戏都适用）
- 仓库 Selenium39/e-ink-games；照现有游戏结构：`src/games/<slug>/`（index.ts / logic.ts / logic.test.ts / meta.json / render.ts / ui-words.json / words.en.ts）+ `src/content/games/<slug>/` 16 语言内容 JSON + 注册表登记。先读 `_template` 和一个现有游戏（如 sudoku、minesweeper）对齐契约。
- **墨水屏约束**：回合制、点选操作（禁止拖拽为唯一操作方式）、高对比黑白为主、无动画依赖（状态变化靠重绘，不靠过渡）、大点击区域、Kindle 浏览器可用。不引入新依赖（AI/求解器自己写轻量版）。
- **埋点**：照 `src/lib/track.ts` 口径接 game_start / game_complete / game_restart（data 带 game/locale，有难度带 difficulty，complete 带 result 与 duration_s 如有计时器），同局防重复。
- **i18n**：16 语言内容齐全（玩法说明、SEO 文案、keywordsHint 含 "for kindle"/"e ink" 长尾词），ui-words 全语言。文案质量对齐现有游戏，不要机翻腔占位。
- **存档**：localStorage 保存进行中对局（刷新/关浏览器可恢复），口径对齐现有游戏；恢复即终局不误报 complete。
- 验收（每个游戏）：tsc 零错误、logic 单测覆盖核心规则、全部测试绿、完整构建通过；Playwright 实机打完一局（或关键路径）验证三事件各触发一次；部署后首页与游戏页 200，OPC 查 Umami 落库。玩法/UI 与现有站点风格一致（品牌 Inkme Games）。

## 1. Solitaire（Klondike 纸牌）— slug: solitaire
- 规则：标准 Klondike，翻牌堆 1 张/3 张两档（difficulty: draw-1 / draw-3），回收堆按花色 A→K，桌面列红黑交替降序，K 可放空列。
- 操作：**点选**——点牌选中（高亮），再点目标列/回收堆移动；双击/双点自动送回收堆（如现有交互框架支持）；禁止要求拖拽。提供撤销（undo，至少一步，理想多步）、提示（hint，可选，有余力再做）、新局。
- 牌面：大字体点数+花色，红黑靠花色符号+灰度区分（墨水屏无彩色，红桃/方块用空心或加标记区分，不能只靠颜色）。牌背图案简洁。
- 胜负：四回收堆集满 = win；无路可走不强制判负（玩家可重开），complete 只报 win（result=win），带 duration_s 与 moves（步数，能顺手带就带）。
- 发牌保证可解性不做硬保证（标准 Klondike 本就可能无解），但避免明显死局开局（如翻牌堆全压关键牌——不做特殊处理也可，注明即可）。

## 2. Reversi（黑白棋）— slug: reversi
- 规则：8×8 标准 Reversi，玩家执黑先行，对 AI；无合法步自动跳过，双方无步终局，子多者胜。
- AI：三档难度（easy 随机+贪心 / medium 位置权重 / hard 位置权重+2–3 层 minimax alpha-beta），纯前端轻量实现，单步计算 Kindle 上可接受（<1s）。difficulty 进埋点。
- 操作：点格落子，合法位置显示小点提示（可开关，默认开）；翻子直接重绘无动画；显示双方子数与当前回合；悔棋（undo 一轮）可选。
- complete：result 按玩家视角 win/lose，平局 result=complete；带 duration_s。

## 3. Kakuro（数和）— slug: kakuro
- 规则：标准 Kakuro，空格填 1–9，连续段内不重复、和等于提示数。棋盘尺寸两档：easy 6×6 / hard 8×8（difficulty 进埋点）。
- 谜题生成：前端生成器生成有唯一解的题（生成+求解器验证唯一性，生成耗时 Kindle 可接受，预生成题库打包也可，二选一在实施时定，注明选择）。每日一题模式可选（mode: daily/random，有余力再做，daily 用日期种子）。
- 操作：点格选中、数字键盘填入（对齐数独交互），支持笔记/候选数（如数独已有模式可复用）；错误检查按钮（check）可选，默认不实时标错。
- complete：填满且全部段和正确 = win，带 duration_s。

## 顺序与节奏
Solitaire 先行（搜索量最大、规则最重），验收上线后再开 Reversi，最后 Kakuro。每个游戏完成后回报 OPC 验收（commit、测试数、Playwright 证据、部署状态），OPC 查 Umami game_start 落库后才算闭环，再开下一个。
