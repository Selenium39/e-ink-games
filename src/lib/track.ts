// 游戏自定义埋点薄封装（docs/brief-games-umami-events-2026-12-15.md）。
//
// 硬约束（简报「不做/验收」）：
//  - 绝不因埋点影响游戏：全程 try/catch，任何异常静默吞掉；
//  - SSR 安全：typeof window 守卫（Next 静态导出构建期会求值本模块）；
//  - 不新增依赖、不改 Analytics 组件——只在运行时调用已注入的 window.umami；
//  - 本文件会被打进各游戏 bundle（scripts/build-games.mjs：esbuild target es2015
//    + ES2016+ API 黑名单静态扫描），故只用 ES5/ES2015 级语法与内建 API，
//    不碰 Object.entries / .at( / globalThis 等（黑名单命中即构建失败）。
//
// 事件口径（与主站 snake_case 一致）：
//   game_start    { game, locale, difficulty?, mode? }
//   game_complete { game, locale, result: 'win'|'lose'|'complete', difficulty?, mode?, duration_s?, moves? }
//   game_restart  { game, locale, difficulty?, mode? }
// 不埋页面浏览（已有）、不埋每次点击/落子、不带任何个人信息。

export type GameEventName = "game_start" | "game_complete" | "game_restart";

/** 完局结果：胜 / 负 / 无明确胜负的完成（平局、双人对局等） */
export type GameResult = "win" | "lose" | "complete";

export interface GameEventData {
  /** 难度（easy/medium/hard/expert…）；无难度选择的游戏不带（2048、word-daily） */
  difficulty?: string;
  /** 模式（ai/2p、daily/practice、daily/random…）；无模式概念的游戏不带 */
  mode?: string;
  /** 完局结果；仅 game_complete 携带 */
  result?: GameResult;
  /** 本局用时（秒，取游戏自身计时器）；拿不到就不带，不为埋点改造游戏 */
  duration_s?: number;
  /** 本局步数（玩家有效操作次数）；仅 game_complete 携带，能顺手统计的游戏带 */
  moves?: number;
}

/** Umami 官方 snippet 暴露的 window.umami（Analytics.tsx 注入，defer 加载） */
interface UmamiTracker {
  track: (name: string, data?: Record<string, unknown>) => void;
}

declare global {
  interface Window {
    umami?: UmamiTracker;
  }
}

/**
 * 当前页面语言：<html lang>（src/app/[locale]/layout.tsx 输出）→ URL 首段
 * （/{locale}/games/{slug}/）→ "unknown"。游戏 bundle 是全语言共享的静态 IIFE，
 * 拿不到也不该硬编码语言，故走 DOM/URL 通道。
 */
function currentLocale(): string {
  try {
    if (typeof document !== "undefined") {
      const el = document.documentElement;
      const lang = el && typeof el.lang === "string" ? el.lang : "";
      if (lang) return lang;
    }
    if (typeof location !== "undefined" && typeof location.pathname === "string") {
      const seg = location.pathname.split("/")[1] || "";
      // 只认语言段形状（en / zh / zh-TW），避免把 "games" 之类的路径段当语言
      if (/^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(seg)) return seg;
    }
  } catch {
    /* 静默：读不到语言不影响埋点主流程 */
  }
  return "unknown";
}

/**
 * 上报一个游戏事件。game / locale 由本函数补齐，data 只带该事件的可选字段。
 * 永不抛错：脚本未加载、被拦截、参数异常一律静默丢弃。
 */
export function trackGameEvent(
  event: GameEventName,
  game: string,
  data?: GameEventData,
): void {
  try {
    if (typeof window === "undefined") return; // SSR / 构建期求值：直接跳过
    // window.umami?.track 存在性判断（保持方法调用形式，不脱离 this）
    const umami = window.umami;
    if (!umami || typeof umami.track !== "function") return; // 脚本未加载/被拦截

    const payload: Record<string, unknown> = { game: game, locale: currentLocale() };
    if (data) {
      if (typeof data.difficulty === "string" && data.difficulty) {
        payload.difficulty = data.difficulty;
      }
      if (typeof data.mode === "string" && data.mode) payload.mode = data.mode;
      if (typeof data.result === "string" && data.result) payload.result = data.result;
      if (typeof data.duration_s === "number" && isFinite(data.duration_s) && data.duration_s >= 0) {
        payload.duration_s = Math.round(data.duration_s);
      }
      if (typeof data.moves === "number" && isFinite(data.moves) && data.moves >= 0) {
        payload.moves = Math.round(data.moves);
      }
    }
    umami.track(event, payload);
  } catch {
    /* 埋点失败静默：绝不因统计影响游戏 */
  }
}

/**
 * 单局埋点会话：把「同一局只报一次」的标记收敛在一处，各游戏只在状态转换点调用。
 * 生命周期 = 一次 mount（vanilla 实现里等价于 React 的 ref 标记）。
 *
 *  - start()    首次有效操作（第一次真正改变对局状态的操作）时报一次；
 *  - complete() 本局终局时报一次，且要求本局已 start 过——挂载时「恢复即终局」的
 *               存档（存档已是 finished/solved）不会误报完局；
 *  - restart()  局内重开/再来一局/换难度换模式：报一次并重置单局标记，新一局可再次
 *               上报 start/complete。本局尚未开始过（没 start 也没 complete）则只重置、
 *               不报——避免「落地就点新局」产生没有对应开局的孤儿 restart。
 *  - resume()   存档恢复的进行中局：本局在先前会话已开过局，只置标记、不再重复上报
 *               game_start（同局防重复跨刷新成立），完局仍可正常上报 complete。
 */
export interface GameSession {
  start(data?: GameEventData): void;
  complete(result: GameResult, data?: GameEventData): void;
  restart(data?: GameEventData): void;
  /** 存档恢复：标记本局已开局，不再重复上报 game_start */
  resume(): void;
}

export function createGameSession(game: string): GameSession {
  let started = false;
  let completed = false;

  return {
    start(data?: GameEventData): void {
      if (started) return;
      started = true;
      trackGameEvent("game_start", game, data);
    },

    complete(result: GameResult, data?: GameEventData): void {
      if (completed || !started) return;
      completed = true;
      const payload: GameEventData = {};
      if (data) {
        if (data.difficulty !== undefined) payload.difficulty = data.difficulty;
        if (data.mode !== undefined) payload.mode = data.mode;
        if (data.duration_s !== undefined) payload.duration_s = data.duration_s;
        if (data.moves !== undefined) payload.moves = data.moves;
      }
      payload.result = result;
      trackGameEvent("game_complete", game, payload);
    },

    restart(data?: GameEventData): void {
      const wasActive = started;
      started = false;
      completed = false;
      if (!wasActive) return;
      trackGameEvent("game_restart", game, data);
    },

    resume(): void {
      started = true;
    },
  };
}
