# games.e-ink.me 自定义埋点事件简报（2026-12-15）

## 背景
games.e-ink.me 日均 50–75 会话（Umami 实测），但只有页面浏览、无自定义事件，看不到「进了游戏页之后到底开没开局、玩没玩完」。补一层轻量事件埋点，回答三个问题：哪个游戏真有人玩、开局率多少、完局率多少。

## 现状
- 仓库 Selenium39/e-ink-games，Next.js，Cloudflare Pages（e-ink-games.pages.dev / games.e-ink.me）。
- Umami 已接入：`src/components/Analytics.tsx` 内置自托管 umami.selenium39.me + e-ink 的 website id（与主站共用，靠 hostname 区分）。事件用 `window.umami.track(name, data)` 上报即可，不新增依赖、不改 Analytics 组件。
- 游戏在 `src/games/`：2048、hangman、hidden-code、memory、minesweeper、nonogram、sudoku、tic-tac-toe、word-daily，另有 `_engine`/`_template`/`_probe`。

## 要做的事
1. 新建 `src/lib/track.ts`：`trackGameEvent(event, game, data?)` 薄封装，内部 try/catch + `window.umami?.track` 存在性判断，SSR 安全，绝不因埋点抛错影响游戏。
2. 三个事件（命名与主站 snake_case 口径一致）：
   - `game_start`：玩家真正开始一局时（首次有效操作或点开始/新局按钮，以各游戏现有逻辑的自然起点为准），data: `{ game, locale }`，有难度/模式的游戏带 `difficulty`/`mode`。
   - `game_complete`：一局结束（胜/负/完成），data: `{ game, locale, result: 'win'|'lose'|'complete', duration_s? }`（时长能顺手拿到就带，拿不到不强求改造）。
   - `game_restart`：局内点重开/再来一局，data: `{ game, locale }`。
3. 9 个游戏逐个接入；优先在 `_engine`/共享层找统一钩子，能一处覆盖多游戏就别逐个改。接入点选在状态机/事件处理里，不要绑在渲染 effect 上（防重复触发）。
4. 防重复：同一局 game_start 只报一次（ref 标记，restart 后重置）；game_complete 同理。
5. 不埋：页面浏览（已有）、每次点击/落子（量太大且无分析价值）、任何个人信息。

## 验收标准
- 本地构建通过（`npm run build` 或仓库现有检查命令），tsc 零错误。
- 本地或预览环境手动验证至少 2 个游戏（建议 sudoku + 2048）：开局、完局、重开各触发一次对应事件（浏览器控制台/network 里 umami 上报请求可见，事件名与 data 正确），重复操作不重复上报。
- 游戏本身行为零变化：不改玩法、UI、文案；埋点代码失败静默。
- 部署：合并到生产分支触发 Cloudflare Pages 部署后，curl games.e-ink.me 首页 200；Umami 后台/数据库能查到 hostname=games.e-ink.me 的 game_start 事件（验收方 OPC 查库确认）。

## 不做
- 不给主站 e-ink.me 加事件（已有 selection_ai 等埋点体系）。
- 不引入 GA4 事件、不加新统计服务。
- 不做排行榜/成绩上报（那是另一个功能）。
