// window.EGames 全局注册表类型声明（契约 §3.3）。
// 每个 bundle 在特性检测通过后向 window.EGames 注册 { mount }，并按
// window.__egamesHydrated 时序挂载到 #game-root[data-game="{slug}"]
// （水合后才立即挂载；未水合则留 2500ms 超时兜底，详见各 index.ts 挂载时序注释）。

export interface MountOpts {
  /** 预留：外部注入每日种子等（契约 §3.3.5；缺省 undefined 时 seeded 游戏自行取当日种子） */
  seed?: number;
}

declare global {
  interface Window {
    EGames: Record<string, { mount: (root: HTMLElement, opts?: MountOpts) => void }>;
    /**
     * React 水合完成标记（React #418 修复）：GameShell 的 useEffect 首行置 true。
     * 游戏 bundle boot 注册后据此决定挂载时机——为真才立即 mountAll()；
     * 未置位（直开且 bundle 先于水合执行）则不挂载，把 #game-root 子树留给 React，
     * 仅留 2500ms 超时兜底；MutationObserver 重挂同样受此标记门控。
     */
    __egamesHydrated?: boolean;
  }
}

export {};
