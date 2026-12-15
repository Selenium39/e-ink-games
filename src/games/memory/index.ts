// ═══════════════════════════════════════════════════════════════════
// memory — bundle 唯一入口（契约 §3，决策①）。
// esbuild 参数（scripts/build-games.mjs）：bundle → IIFE → es2015 → minify，
// 产物 public/games/memory.js，经普通 <script defer> 加载（非 module，§3.1）。
// 挂载/检测/注册骨架与 _template/sudoku 一致：替换 SLUG 与 mount 实现即可。
// ═══════════════════════════════════════════════════════════════════
import { mount } from "./render";
import type { MountOpts } from "../_engine/global";

const SLUG = "memory";
const FALLBACK = "This game needs a newer browser.";

function boot(): void {
  // ── 特性检测（契约 §3.2，三层增强第 3 层）──
  // 检测失败时：写降级文案（优先壳层预置的本地化 data-fallback，决策③）并终止——
  // 不注册、不挂载、不抛未捕获错误（§10.10）。
  if (!(window.customElements && typeof window.customElements.define === "function")) {
    const root = document.getElementById("game-root");
    if (root) root.textContent = root.getAttribute("data-fallback") || FALLBACK;
    return;
  }

  // ── 全局注册（§3.3.1）──
  const registry = window.EGames || (window.EGames = {});
  registry[SLUG] = { mount };

  // ── 挂载时序（§3.3.2；React #418 修复）──
  // 根因：本 bundle 是 defer script，直开时先于 React 水合执行；boot 自挂载改写了
  // React 拥有的 #game-root 子树，水合时服务端 HTML 与实际 DOM 不一致 → React #418，
  // 之后只能靠 MutationObserver 兜底重挂。
  // 修复：注册后先读 window.__egamesHydrated（GameShell useEffect 首行置位）：
  //   - 已为真（站内导航 / 水合先于 bundle 到达）→ 立即 mountAll()；
  //   - 未水合 → 不挂载（#game-root 子树留给 React），设 2500ms 超时兜底：超时后
  //     游戏 UI 仍缺席（查本游戏标记类 .mem-board）才 mountAll()——React JS 在老浏览器
  //     始终不水合时保证游戏能玩，此路径接受 #418。
  let fallbackMounted = false;
  if (window.__egamesHydrated === true) {
    mountAll();
  } else {
    window.setTimeout(() => {
      const roots = document.querySelectorAll('#game-root[data-game="' + SLUG + '"]');
      let present = false;
      for (let i = 0; i < roots.length; i++) {
        if ((roots[i] as HTMLElement).querySelector(".mem-board")) present = true;
      }
      if (present) return; // React 已水合并由 GameShell 挂上，不介入
      mountAll();
      fallbackMounted = true;
    }, 2500);
  }

  // ── 水合竞争防御（保留，门控加严）──
  // 仅当 __egamesHydrated 为真或超时兜底已触发（fallbackMounted）后才允许重挂，
  // 避免水合前抢挂（抢挂 = 再次改写 React 拥有的子树 = #418）。
  // mount 幂等（§3.3.3），重挂 = 全新开局后的存档恢复，无副作用累积。
  // 老浏览器无 MutationObserver 时跳过防御（渐进增强）。
  // 标记类名按游戏改：本游戏 UI 根为 .mem-board（render.ts 定义）。
  if (typeof MutationObserver !== "undefined" && typeof document.body !== "undefined") {
    let timer: number | null = null;
    const observer = new MutationObserver(() => {
      if (timer !== null) return;
      timer = window.setTimeout(() => {
        timer = null;
        if (!fallbackMounted && window.__egamesHydrated !== true) return;
        const roots = document.querySelectorAll('#game-root[data-game="' + SLUG + '"]');
        for (let i = 0; i < roots.length; i++) {
          const el = roots[i] as HTMLElement;
          if (!el.querySelector(".mem-board")) mount(el);
        }
      }, 120);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }
}

function mountAll(): void {
  const roots = document.querySelectorAll('#game-root[data-game="' + SLUG + '"]');
  for (let i = 0; i < roots.length; i++) {
    mount(roots[i] as HTMLElement);
  }
}

// MountOpts（每日种子等）经 mount opts 透传（契约 §3.3.5；当前页面路径不传，
// memory 为 seeded:false 游戏，opts.seed 仅作可复现组局通道）。
export type { MountOpts };

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}
