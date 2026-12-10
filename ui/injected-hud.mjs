/**
 * Codex TokenTools 前端 UI 注入器（Shadow DOM 完全样式隔离）
 * 同时支持：
 * 1) CDP 隔离世界内嵌模式（Codex Desktop）：最左侧图标栏动态定位 TT 入口 + 输入框正下方自适应 HUD + 4 页签弹层
 * 2) 独立网页同源模式（apiBase: ""）：支持 localhost 或 127.0.0.1 无缝打开，并展示生命周期与离线状态
 */

const SHARED_CSS = `
:host, .ctt-scope {
  --bg-app: #ffffff;
  --bg-sidebar: #f7f7f8;
  --bg-surface: #ffffff;
  --bg-subtle: #f3f4f6;
  --bg-hover: #eceef2;
  --bg-overlay: rgba(15, 23, 42, 0.28);
  --border: #e5e7eb;
  --border-strong: #d1d5db;
  --text: #111827;
  --text-secondary: #4b5563;
  --text-muted: #6b7280;
  --accent: #2563eb;
  --accent-soft: rgba(37, 99, 235, 0.10);
  --green: #10b981;
  --green-soft: rgba(16, 185, 129, 0.12);
  --amber: #f59e0b;
  --amber-soft: rgba(245, 158, 11, 0.14);
  --red: #ef4444;
  --red-soft: rgba(239, 68, 68, 0.12);
  --violet: #7c3aed;
  --violet-soft: rgba(124, 58, 237, 0.12);
  --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.05);
  --shadow-md: 0 12px 30px -6px rgba(15, 23, 42, 0.16), 0 4px 10px -4px rgba(15, 23, 42, 0.06);
  --shadow-lg: 0 24px 60px -12px rgba(15, 23, 42, 0.26), 0 8px 20px -6px rgba(15, 23, 42, 0.10);
  --code-bg: #f6f8fa;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, "JetBrains Mono", Menlo, Monaco, Consolas, monospace;
  font-family: var(--font-sans);
  font-size: 13px;
  line-height: 1.5;
  color: var(--text);
  box-sizing: border-box;
}

.ctt-scope[data-theme="dark"] {
  --bg-app: #141518;
  --bg-sidebar: #101114;
  --bg-surface: #1b1d22;
  --bg-subtle: #23262d;
  --bg-hover: #2a2e37;
  --bg-overlay: rgba(0, 0, 0, 0.56);
  --border: #2b2f38;
  --border-strong: #3b414e;
  --text: #f3f4f6;
  --text-secondary: #cbd5e1;
  --text-muted: #94a3b8;
  --accent: #60a5fa;
  --accent-soft: rgba(96, 165, 250, 0.14);
  --green: #34d399;
  --green-soft: rgba(52, 211, 153, 0.14);
  --amber: #fbbf24;
  --amber-soft: rgba(251, 191, 36, 0.15);
  --red: #f87171;
  --red-soft: rgba(248, 113, 113, 0.15);
  --violet: #a78bfa;
  --violet-soft: rgba(167, 139, 250, 0.15);
  --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.28);
  --shadow-md: 0 14px 34px -6px rgba(0, 0, 0, 0.58);
  --shadow-lg: 0 28px 70px -12px rgba(0, 0, 0, 0.74);
  --code-bg: #111317;
}

.ctt-scope *, .ctt-scope *::before, .ctt-scope *::after { box-sizing: border-box; }
.ctt-hidden { display: none !important; }

/* ====== 1. 最左侧竖向图标栏常驻入口 ====== */
.ctt-rail-btn {
  position: fixed;
  left: 7px;
  bottom: 112px;
  width: 34px;
  height: 34px;
  border-radius: 10px;
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text);
  display: grid;
  place-items: center;
  cursor: pointer;
  pointer-events: auto;
  z-index: 41;
  box-shadow: var(--shadow-sm);
  transition: border-color 0.15s, background 0.15s, transform 0.12s;
  padding: 0;
}
.ctt-rail-btn:hover, .ctt-rail-btn:focus-visible {
  border-color: var(--accent);
  background: var(--accent-soft);
  transform: translateY(-1px);
  outline: none;
}
.ctt-rail-logo {
  font-size: 11px;
  font-weight: 800;
  letter-spacing: -0.04em;
  background: linear-gradient(135deg, #2563eb, #10b981);
  -webkit-background-clip: text;
  background-clip: text;
  color: transparent;
}
.ctt-rail-dot {
  position: absolute;
  right: 3px;
  top: 3px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--green);
}
.ctt-rail-dot.offline {
  background: var(--red);
}
.ctt-rail-tip {
  position: absolute;
  left: calc(100% + 10px);
  top: 50%;
  transform: translateY(-50%) translateX(-4px);
  white-space: nowrap;
  padding: 6px 10px;
  border-radius: 9px;
  background: var(--bg-surface);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-md);
  color: var(--text);
  font-size: 11.5px;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity 0.14s, transform 0.14s, visibility 0.14s;
}
.ctt-rail-btn:hover .ctt-rail-tip, .ctt-rail-btn:focus-visible .ctt-rail-tip {
  opacity: 1;
  visibility: visible;
  transform: translateY(-50%) translateX(0);
}

/* ====== 2. 对话框正下方自适应贴合 HUD 状态条 ====== */
.ctt-hud-dock {
  position: fixed;
  box-sizing: border-box;
  z-index: 1;
  pointer-events: auto;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
  padding: 3px 7px;
  min-height: 29px;
  border-radius: 10px;
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-sm);
  font-size: 11.5px;
  user-select: none;
}
.ctt-hud-dock.narrow .ctt-hide-narrow { display: none !important; }
.ctt-hud-dock.stacked { flex-wrap: wrap; }
.ctt-hud-dock.stacked .ctt-hud-left,
.ctt-hud-dock.stacked .ctt-hud-right { flex-wrap: wrap; }
.ctt-hud-left, .ctt-hud-right {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 5px;
  max-width: 100%;
}
.ctt-pill {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  height: 23px;
  border-radius: 7px;
  background: var(--bg-surface);
  border: 1px solid var(--border);
  color: var(--text-secondary);
  cursor: pointer;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  transition: background 0.14s, border-color 0.14s, color 0.14s;
}
.ctt-pill:hover, .ctt-pill.is-pinned {
  background: var(--bg-hover);
  border-color: var(--border-strong);
  color: var(--text);
}
.ctt-pill.is-pinned {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.ctt-pill strong { color: var(--text); font-weight: 600; }
.ctt-pill.is-streaming {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-soft);
}
.ctt-pill.is-waiting-tool {
  border-color: var(--amber);
}
.ctt-badge-green {
  padding: 0 5px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  background: var(--green-soft);
  color: var(--green);
}
.ctt-badge-offline {
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  background: var(--red-soft);
  color: var(--red);
}
.ctt-divider { width: 1px; height: 12px; background: var(--border); }
.ctt-pill-trigger { font-weight: 600; color: var(--text); }
.ctt-pill-trigger:hover {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-soft);
}

/* Hover & Click-Pinned Popovers（带底部透明悬停桥接，鼠标移入不消失且可交互） */
.ctt-popover {
  position: absolute;
  bottom: calc(100% + 9px);
  left: 0;
  width: min(338px, calc(100vw - 24px));
  background: var(--bg-surface);
  border: 1px solid var(--border-strong);
  border-radius: 12px;
  padding: 12px 13px;
  box-shadow: var(--shadow-md);
  opacity: 0;
  visibility: hidden;
  transform: translateY(5px);
  transition: opacity 0.14s, transform 0.14s, visibility 0.14s;
  pointer-events: none;
  z-index: 1;
  color: var(--text);
  white-space: normal;
  cursor: default;
}
.ctt-popover::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: -14px;
  height: 14px;
}
.ctt-popover.ctt-pop-wide { width: min(376px, calc(100vw - 24px)); }
.ctt-popover.align-right { left: auto; right: 0; }
.ctt-pill:hover .ctt-popover,
.ctt-pill.is-pinned .ctt-popover {
  opacity: 1;
  visibility: visible;
  transform: translateY(0);
  pointer-events: auto;
}
.ctt-pop-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 7px;
  font-size: 12px;
  font-weight: 600;
  gap: 8px;
}
.ctt-pop-head-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.ctt-pop-sub {
  color: var(--text-muted);
  font-size: 11px;
  font-weight: 500;
  font-family: var(--font-mono);
  white-space: nowrap;
  flex-shrink: 0;
}
.ctt-pop-pin-btn {
  padding: 1px 6px;
  border-radius: 5px;
  border: 1px solid var(--border);
  background: var(--bg-subtle);
  color: var(--text-muted);
  font-size: 10.5px;
  font-weight: 500;
  cursor: pointer;
  line-height: 1.45;
  white-space: nowrap;
}
.ctt-pop-pin-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-soft);
}
.ctt-pop-pin-btn.active {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-soft);
}
.ctt-spd-detail {
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 7px 9px;
  margin-bottom: 8px;
  font-size: 11px;
}
.ctt-spd-detail-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 5px;
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 10.5px;
}
.ctt-quota-hover-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 6px 10px;
  border-radius: 8px;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  font-size: 11.5px;
  color: var(--text-secondary);
  margin-bottom: 8px;
  font-variant-numeric: tabular-nums;
}
.ctt-bar-stack {
  height: 7px;
  border-radius: 999px;
  background: var(--bg-subtle);
  overflow: hidden;
  display: flex;
  margin-bottom: 8px;
}
.ctt-pop-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 5px 12px;
  font-size: 11.5px;
}
.ctt-pop-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.ctt-legend { display: inline-flex; align-items: center; gap: 5px; color: var(--text-secondary); }
.ctt-dot { width: 7px; height: 7px; border-radius: 50%; flex-shrink: 0; display: inline-block; }
.ctt-pop-foot {
  margin-top: 8px;
  padding-top: 7px;
  border-top: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  font-size: 11px;
  color: var(--text-muted);
  gap: 8px;
}

/* ====== 3. 内置 4 页签弹层面板 ====== */
.ctt-backdrop {
  position: fixed;
  inset: 0;
  background: var(--bg-overlay);
  backdrop-filter: blur(4px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 2147483100;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity 0.16s ease;
}
.ctt-backdrop.open {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
}
.ctt-backdrop.standalone {
  position: relative;
  min-height: 100vh;
  background: var(--bg-sidebar);
  backdrop-filter: none;
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  padding: 20px 14px;
  align-items: flex-start;
}

.ctt-modal {
  width: min(950px, 100%);
  height: min(680px, calc(100vh - 32px));
  background: var(--bg-surface);
  border: 1px solid var(--border-strong);
  border-radius: 17px;
  box-shadow: var(--shadow-lg);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  pointer-events: auto;
}
.ctt-backdrop.standalone .ctt-modal {
  height: auto;
  min-height: calc(100vh - 40px);
  box-shadow: var(--shadow-md);
}

.ctt-modal-header {
  padding: 12px 18px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-shrink: 0;
  flex-wrap: wrap;
}
.ctt-brand { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ctt-logo {
  width: 28px;
  height: 28px;
  border-radius: 8px;
  background: linear-gradient(135deg, #2563eb, #10b981);
  color: #fff;
  display: grid;
  place-items: center;
  font-weight: 800;
  font-size: 12px;
}
.ctt-brand-name { font-weight: 700; font-size: 14.5px; letter-spacing: -0.01em; }
.ctt-brand-ver {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--bg-subtle);
  color: var(--text-muted);
  border: 1px solid var(--border);
  font-family: var(--font-mono);
}

.ctt-tabs {
  display: inline-flex;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 3px;
  gap: 2px;
}
.ctt-tab {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  padding: 5px 14px;
  border-radius: 7px;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
}
.ctt-tab:hover { color: var(--text); }
.ctt-tab:focus-visible, .ctt-btn:focus-visible, .ctt-icon-btn:focus-visible, .ctt-seg button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 1px;
}
.ctt-tab.active {
  background: var(--bg-surface);
  color: var(--text);
  box-shadow: var(--shadow-sm);
}

.ctt-header-actions { display: flex; align-items: center; gap: 6px; }
.ctt-icon-btn {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  display: grid;
  place-items: center;
  cursor: pointer;
  font-size: 14px;
}
.ctt-icon-btn:hover { background: var(--bg-hover); color: var(--text); }

.ctt-modal-body { flex: 1; overflow-y: auto; padding: 15px 18px 22px; }
.ctt-panel { display: none; flex-direction: column; gap: 13px; }
.ctt-panel.active { display: flex; }

.ctt-row { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; }
.ctt-seg {
  display: inline-flex;
  background: var(--bg-subtle);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 2px;
  gap: 2px;
  flex-wrap: wrap;
}
.ctt-seg button {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  padding: 4px 9px;
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.ctt-seg button.active {
  background: var(--bg-surface);
  color: var(--text);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}
.ctt-btn {
  border: 1px solid var(--border);
  background: var(--bg-surface);
  color: var(--text);
  padding: 5px 11px;
  border-radius: 8px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.ctt-btn:hover { background: var(--bg-hover); border-color: var(--border-strong); }
.ctt-btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
.ctt-btn.primary:hover { filter: brightness(1.06); }

.ctt-notice {
  font-size: 11.5px;
  padding: 5px 10px;
  border-radius: 8px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.ctt-notice.ok { background: var(--green-soft); color: var(--green); }
.ctt-notice.err { background: var(--red-soft); color: var(--red); }
.ctt-notice.warn { background: var(--amber-soft); color: var(--amber); }
.ctt-notice.info { background: var(--accent-soft); color: var(--accent); }

.ctt-kpi-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 11px; }
.ctt-card { background: var(--bg-surface); border: 1px solid var(--border); border-radius: 13px; padding: 13px 15px; }
.ctt-card-soft { background: var(--bg-sidebar); border: 1px solid var(--border); border-radius: 12px; padding: 11px 14px; }
.ctt-kpi-label { font-size: 11.5px; color: var(--text-muted); margin-bottom: 5px; display: flex; justify-content: space-between; gap: 4px; }
.ctt-kpi-val { font-size: 20px; font-weight: 700; letter-spacing: -0.02em; font-variant-numeric: tabular-nums; line-height: 1.2; }
.ctt-kpi-sub { margin-top: 5px; font-size: 11px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
.ctt-green { color: var(--green); }
.ctt-accent { color: var(--accent); }
.ctt-amber { color: var(--amber); }
.ctt-red { color: var(--red); }
.ctt-violet { color: var(--violet); }

.ctt-bento { display: grid; grid-template-columns: 1.55fr 1fr; gap: 12px; }
.ctt-sec-title { font-size: 12.5px; font-weight: 600; margin: 0 0 10px; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.ctt-sec-hint { font-size: 11px; font-weight: 400; color: var(--text-muted); }

/* 三段堆叠柱状图：模型输出 (紫) + 新增输入 (蓝) + 缓存命中 (绿) */
.ctt-bars { height: 136px; display: grid; grid-template-columns: repeat(7, 1fr); gap: 8px; align-items: end; padding-top: 8px; }
.ctt-bar-col { display: flex; flex-direction: column; align-items: center; gap: 5px; height: 100%; justify-content: flex-end; }
.ctt-bar-track {
  width: 100%;
  max-width: 34px;
  height: 102px;
  background: var(--bg-subtle);
  border-radius: 7px;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  overflow: hidden;
}
.ctt-bar-out { background: linear-gradient(180deg, #a78bfa, #7c3aed); width: 100%; }
.ctt-bar-fresh { background: linear-gradient(180deg, #60a5fa, #2563eb); width: 100%; }
.ctt-bar-cached { background: linear-gradient(180deg, #34d399, #10b981); width: 100%; }
.ctt-bar-day { font-size: 11px; color: var(--text-muted); }

.ctt-table { width: 100%; border-collapse: collapse; font-size: 12px; font-variant-numeric: tabular-nums; }
.ctt-table th { text-align: left; font-weight: 600; color: var(--text-muted); font-size: 11.5px; padding: 7px 9px; border-bottom: 1px solid var(--border); }
.ctt-table td { padding: 8px 9px; border-bottom: 1px solid var(--border); color: var(--text-secondary); }
.ctt-table tr:last-child td { border-bottom: none; }
.ctt-table th.num, .ctt-table td.num { text-align: right; }
.ctt-model-code { font-family: var(--font-mono); font-weight: 600; color: var(--text); font-size: 11.5px; }
.ctt-tag {
  display: inline-block;
  margin-left: 6px;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  font-weight: 600;
}
.ctt-tag.custom { background: var(--accent-soft); color: var(--accent); }
.ctt-tag.ref { background: var(--bg-subtle); color: var(--text-muted); }
.ctt-tag.unpriced { background: var(--amber-soft); color: var(--amber); }

/* Quota + Forecast */
.ctt-quota-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.ctt-q-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.ctt-ring-box { position: relative; width: 80px; height: 80px; flex-shrink: 0; }
.ctt-ring-label {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 15.5px;
  font-variant-numeric: tabular-nums;
}
.ctt-ring-label span { font-size: 10px; font-weight: 500; color: var(--text-muted); }
.ctt-pace { position: relative; height: 7px; background: var(--bg-subtle); border-radius: 999px; margin-top: 11px; }
.ctt-pace-fill { height: 100%; border-radius: 999px; }
.ctt-pace-mark { position: absolute; top: -4px; width: 2px; height: 15px; background: var(--amber); border-radius: 2px; }

.ctt-forecast {
  margin-top: 11px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--bg-sidebar);
  border: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 7px;
}
.ctt-f-head { display: flex; align-items: center; justify-content: space-between; font-size: 11.5px; font-weight: 600; gap: 6px; flex-wrap: wrap; }
.ctt-conf { font-size: 10.5px; font-weight: 600; padding: 1px 7px; border-radius: 999px; background: var(--green-soft); color: var(--green); }
.ctt-conf.med { background: var(--accent-soft); color: var(--accent); }
.ctt-conf.low { background: var(--amber-soft); color: var(--amber); }
.ctt-f-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px 10px; font-variant-numeric: tabular-nums; }
.ctt-f-label { font-size: 11px; color: var(--text-muted); }
.ctt-f-val { font-size: 13.5px; font-weight: 700; color: var(--text); }
.ctt-f-sub { font-size: 10.5px; color: var(--text-muted); }
.ctt-f-note {
  font-size: 11px;
  color: var(--text-secondary);
  padding-top: 6px;
  border-top: 1px dashed var(--border);
  display: flex;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

/* Settings */
.ctt-settings { border: 1px solid var(--border); border-radius: 13px; overflow: hidden; }
.ctt-set-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 15px;
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border);
}
.ctt-set-item:last-child { border-bottom: none; }
.ctt-set-title { font-weight: 600; font-size: 12.5px; }
.ctt-set-desc { font-size: 11.5px; color: var(--text-muted); margin-top: 2px; }
.ctt-switch { position: relative; width: 38px; height: 21px; flex-shrink: 0; display: inline-block; }
.ctt-switch input { opacity: 0; width: 0; height: 0; }
.ctt-slider { position: absolute; inset: 0; border-radius: 999px; background: var(--border-strong); cursor: pointer; transition: background 0.16s; }
.ctt-slider::before {
  content: "";
  position: absolute;
  left: 3px;
  top: 3px;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  background: #fff;
  transition: transform 0.16s;
  box-shadow: 0 1px 2px rgba(0,0,0,0.25);
}
.ctt-switch input:checked + .ctt-slider { background: var(--accent); }
.ctt-switch input:checked + .ctt-slider::before { transform: translateX(17px); }
.ctt-textarea {
  width: 100%;
  min-height: 76px;
  margin-top: 8px;
  padding: 9px 11px;
  border-radius: 9px;
  border: 1px solid var(--border);
  background: var(--code-bg);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 11.5px;
  resize: vertical;
}

@media (max-width: 780px) {
  .ctt-kpi-grid { grid-template-columns: repeat(2, 1fr); }
  .ctt-bento, .ctt-quota-grid { grid-template-columns: 1fr; }
}
`;

function buildClientRuntimeSource({ apiBase, version, authToken = '', standalone = false, lifecycleMode = 'standalone-daemon' }) {
  return `(() => {
  const VERSION = ${JSON.stringify(version)};
  const API_BASE = ${JSON.stringify(standalone ? '' : apiBase)};
  const AUTH_TOKEN = ${JSON.stringify(standalone ? authToken : '')};
  const STANDALONE = ${standalone ? 'true' : 'false'};
  const INIT_LIFECYCLE = ${JSON.stringify(lifecycleMode)};
  const CSS_MAX_CHARS = 131072;
  const HOST_ID = 'codex-tokentools-host';
  const STYLE_ID = 'codex-tokentools-host-css';
  const SHARED_CSS = ${JSON.stringify(SHARED_CSS)};

  if (typeof window.__codexTokenToolsCleanup === 'function') {
    try { window.__codexTokenToolsCleanup(); } catch {}
  }
  try {
    document.dispatchEvent(new CustomEvent('codex-tokentools-teardown'));
    const staleHost = document.getElementById(HOST_ID);
    if (staleHost) staleHost.remove();
  } catch {}

  let rpcSeq = 0;
  const rpcPending = new Map();
  window.__cttBridgeResolve = (reqId, ok, data) => {
    const entry = rpcPending.get(reqId);
    if (!entry) return;
    rpcPending.delete(reqId);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(data);
    else entry.reject(new Error(typeof data === 'string' ? data : 'BRIDGE_ERROR'));
  };

  function apiCall(method, path, body) {
    if (!STANDALONE && typeof window.__cttBridgeSend === 'function') {
      return new Promise((resolve, reject) => {
        const reqId = 'r_' + (++rpcSeq) + '_' + Date.now();
        const timer = setTimeout(() => {
          rpcPending.delete(reqId);
          reject(new Error('BRIDGE_TIMEOUT'));
        }, 12000);
        rpcPending.set(reqId, { resolve, reject, timer });
        try {
          window.__cttBridgeSend(JSON.stringify({ reqId, method, path, body }));
        } catch (err) {
          rpcPending.delete(reqId);
          clearTimeout(timer);
          reject(err);
        }
      });
    }
    const opts = { method, headers: {} };
    if (AUTH_TOKEN) opts.headers['X-CTT-Token'] = AUTH_TOKEN;
    if (body !== undefined || String(method || '').toUpperCase() === 'POST') {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body !== undefined ? body : {});
    }
    return fetch(API_BASE + path, opts).then(async (r) => {
      const json = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(json?.error || ('HTTP_' + r.status));
      return json;
    });
  }

  const ui = {
    open: STANDALONE,
    tab: 'overview',
    range: 'week',
    source: 'all',
    selectedLimitId: '',
    state: null,
    // 连接健康状态与最后成功时间
    backendOnline: true,
    lastSyncOkMs: 0,
    lastSyncError: '',
    // 单聊天单在途请求控制 + 切换会话序号取消
    contextEpoch: 0,
    activeContextKey: '',
    inFlightTelemetryEpoch: -1,
    inFlightStateEpoch: -1,
    // 主动查询额度状态横幅与交互视图
    syncingQuota: false,
    quotaRefreshNotice: null,
    quotaChartMode: 'compact', // 'compact'（压缩长空闲段）| '24h' | '48h'
    quotaHoverIdx: -1,
    quotaChartTimeline: [],
    // 底栏弹卡点击固定与速率曲线交互状态
    pinnedPopover: null, // 'ctx' | 'speed' | null
    selectedSpeedIdx: -1,
    lastSpeedSig: '',
    lastSpeedGeo: null,
    // CSS 草稿版本号用于保留保存期间继续输入的内容
    cssDirty: false,
    cssDraftVer: 0,
    cssDraft: null,
    cssNotice: null,
    settingsNotice: null,
    // 焦点管理
    lastHostFocusedEl: null
  };

  const host = document.createElement('div');
  host.id = HOST_ID;
  // HUD 低于 Codex 浮层，侧栏入口高于原生侧栏 (40)、低于原生提示 (50)。
  // 主面板单独使用较高层叠级，打开时仍能正常显示遮罩并接收焦点。
  host.style.cssText = STANDALONE
    ? 'display:block;min-height:100vh;'
    : 'display:contents;pointer-events:none;';
  (document.body || document.documentElement).appendChild(host);
  const shadow = host.attachShadow({ mode: 'open' });

  const styleEl = document.createElement('style');
  styleEl.textContent = SHARED_CSS;
  shadow.appendChild(styleEl);

  const scope = document.createElement('div');
  scope.className = 'ctt-scope';
  scope.setAttribute('data-theme', 'light');
  shadow.appendChild(scope);

  let hostStyleEl = document.getElementById(STYLE_ID);
  if (!hostStyleEl) {
    hostStyleEl = document.createElement('style');
    hostStyleEl.id = STYLE_ID;
    (document.head || document.documentElement).appendChild(hostStyleEl);
  }

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

  function getSettings() {
    return ui.state?.settings || {
      hudEnabled: true, showContext: true, showSpeed: true, showQuota: true,
      currency: 'CNY', fxRate: 7.25, tokenUnit: 'intl', compactLayout: false,
      mergeCliSources: true, customCssEnabled: false, themeOverride: 'auto'
    };
  }

  function fmtTokens(n) {
    const v = Number(n || 0);
    if (!Number.isFinite(v)) return '0';
    if (getSettings().tokenUnit === 'zh') {
      if (v >= 1e8) return (v / 1e8).toFixed(2) + '亿';
      if (v >= 1e4) return (v / 1e4).toFixed(1) + '万';
      return String(Math.round(v));
    }
    if (v >= 1e9) return (v / 1e9).toFixed(2) + 'B';
    if (v >= 1e6) return (v / 1e6).toFixed(1) + 'M';
    if (v >= 1e3) return (v / 1e3).toFixed(1) + 'K';
    return String(Math.round(v));
  }

  function fmtMoney(usd, decimals = 2) {
    if (usd == null || !Number.isFinite(Number(usd))) return '—';
    const s = getSettings();
    const val = s.currency === 'CNY' ? Number(usd) * (s.fxRate || 7.25) : Number(usd);
    const sym = s.currency === 'CNY' ? '¥' : '$';
    return sym + val.toFixed(decimals);
  }

  function fmtDateTimeShort(ms) {
    if (!ms || !Number.isFinite(Number(ms))) return '—';
    const d = new Date(ms);
    return String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' +
      String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function fmtTimeHms(ms) {
    if (!ms || !Number.isFinite(Number(ms))) return '—';
    const d = new Date(ms);
    return String(d.getHours()).padStart(2, '0') + ':' +
      String(d.getMinutes()).padStart(2, '0') + ':' +
      String(d.getSeconds()).padStart(2, '0');
  }

  // 前端同时结合本地实时时钟判断窗口是否已跨过重置点（即使后台断线也能及时切换为等待更新）
  function isWindowExpiredNow(win) {
    if (!win) return false;
    if (win.expired) return true;
    if (win.resetsAtMs && win.resetsAtMs > 0 && Date.now() >= win.resetsAtMs) return true;
    return false;
  }

  function remainingQuotaPercent(win) {
    if (!win?.available || isWindowExpiredNow(win)) return null;
    if (Number.isFinite(win.remainingPercent)) return Math.max(0, Math.min(100, win.remainingPercent));
    return Number.isFinite(win.usedPercent) ? Math.max(0, Math.min(100, 100 - win.usedPercent)) : null;
  }

  function fmtRemainingQuota(win) {
    if (isWindowExpiredNow(win)) return '待更新';
    const pct = remainingQuotaPercent(win);
    return pct == null ? '--' : Math.round(pct) + '%';
  }

  function fmtCountdown(win) {
    if (!win) return '—';
    if (isWindowExpiredNow(win)) return '已过重置点，等待新样本';
    if (win.resetUnknown || !win.resetsAtMs) return '重置时间未知';
    const sec = Math.max(0, Math.floor((win.resetsAtMs - Date.now()) / 1000));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return d + '天' + h + '时后重置';
    return String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0') + ' 后重置';
  }

  function fmtResetClock(win) {
    if (!win || isWindowExpiredNow(win)) return '等待更新';
    if (win.resetUnknown || !win.resetsAtMs) return '重置时间未知';
    const d = new Date(win.resetsAtMs);
    const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return hm;
    const wk = ['周日','周一','周二','周三','周四','周五','周六'][d.getDay()];
    return wk + ' ' + hm;
  }

  const systemTheme = window.matchMedia?.('(prefers-color-scheme: dark)');

  function detectHostTheme() {
    const override = getSettings().themeOverride;
    if (override === 'dark' || override === 'light') return override;

    if (!STANDALONE) {
      const html = document.documentElement;
      const body = document.body;
      for (const root of [html, body]) {
        if (!root) continue;
        const theme = root.getAttribute('data-theme');
        if (theme === 'light' || theme === 'dark') return theme;
        if (root.classList.contains('dark')) return 'dark';
        if (root.classList.contains('light')) return 'light';
      }

      for (const root of [body, html]) {
        if (!root) continue;
        const { colorScheme, backgroundColor } = getComputedStyle(root);
        if (colorScheme === 'light' || colorScheme === 'dark') return colorScheme;

        // 半透明背景无法代表最终的页面底色，由宿主或系统主题继续判断。
        const rgb = backgroundColor?.match(/^rgba?\\(([\\d.]+),\\s*([\\d.]+),\\s*([\\d.]+)(?:,\\s*([\\d.]+))?\\)$/);
        if (!rgb || (rgb[4] !== undefined && Number(rgb[4]) !== 1)) continue;
        const luminance = 0.2126 * Number(rgb[1]) + 0.7152 * Number(rgb[2]) + 0.0722 * Number(rgb[3]);
        return luminance < 128 ? 'dark' : 'light';
      }
    }

    return systemTheme?.matches ? 'dark' : 'light';
  }

  function applyHostTheme() {
    scope.setAttribute('data-theme', detectHostTheme());
  }

  let hostThemeObserver = null;
  if (!STANDALONE && typeof MutationObserver === 'function') {
    const themeAttributes = { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] };
    hostThemeObserver = new MutationObserver(applyHostTheme);
    hostThemeObserver.observe(document.documentElement, themeAttributes);
    if (document.body) hostThemeObserver.observe(document.body, themeAttributes);
  }
  systemTheme?.addEventListener?.('change', applyHostTheme);
  applyHostTheme();

  function applyHostStyles() {
    const s = getSettings();
    applyHostTheme();
    if (STANDALONE) return;
    let css = '';
    if (s.compactLayout) {
      css += 'main p, article p, [data-message-author-role] p { line-height: 1.46 !important; margin-top: 0.35em !important; margin-bottom: 0.35em !important; }';
    }
    if (s.customCssEnabled && ui.state?.customCss) {
      css += '\\n' + ui.state.customCss;
    }
    hostStyleEl.textContent = css;
  }

  const BLANK_TITLES = new Set(['新聊天', '新建聊天', 'new chat', 'new thread', 'codex', 'chatgpt', '']);

  function detectActiveContextHint() {
    if (STANDALONE) return { threadId: '', title: '', isBlank: false, strict: false, key: 'standalone' };
    const href = String(window.location?.href || '');
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const composer = findNativeComposerInput();
    const footer = composer?.closest('[data-thread-scroll-footer]');
    const hintedId = footer?.querySelector('[data-above-composer-conversation-id]')?.getAttribute('data-above-composer-conversation-id') || '';
    let threadId = uuid.test(hintedId) ? hintedId.toLowerCase() : '';
    let looksLikeNewRoute = false;
    if (!threadId) {
      try {
        const url = new URL(href);
        const routes = [url.pathname, url.hash.slice(1), url.searchParams.get('initialRoute') || ''];
        for (const route of routes) {
          const path = route.split(/[?#]/, 1)[0];
          if (path === '/new' || path === '/new-thread') looksLikeNewRoute = true;
          const parts = path.split('/').filter(Boolean);
          const routeId = parts.length === 2 && (parts[0] === 'local' || parts[0] === 'remote') ? parts[1]
            : parts.length === 3 && parts[0] === 'hotkey-window' && parts[1] === 'thread' ? parts[2] : '';
          if (uuid.test(routeId)) {
            threadId = routeId.toLowerCase();
            break;
          }
        }
      } catch {}
    }
    if (!threadId && footer && !looksLikeNewRoute) {
      const rows = Array.from(document.querySelectorAll(
        '[data-app-action-sidebar-thread-active="true"][aria-current="page"]'
      )).filter(isActiveHostElement);
      if (rows.length === 1) {
        const rowId = (rows[0].getAttribute('data-app-action-sidebar-thread-id') || '').replace(/^(local|remote):/, '');
        if (uuid.test(rowId)) threadId = rowId.toLowerCase();
      }
    }

    let title = '';
    if (!threadId) try {
      const candidates = Array.from(document.querySelectorAll('header, [role="banner"], main h1, [data-testid*="title"]'));
      for (const el of candidates) {
        if (!isActiveHostElement(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 40 || r.height < 12 || r.top > 120) continue;
        const lines = (el.innerText || '').split('\\n').map((s) => s.trim()).filter(Boolean);
        for (const t of lines) {
          if (t.length <= 80 && !BLANK_TITLES.has(t.toLowerCase())) {
            title = t;
            break;
          }
        }
        if (title) break;
      }
    } catch {}

    const isBlank = !threadId && (looksLikeNewRoute || (!footer && !title));
    const key = threadId + '|' + title + '|' + (isBlank ? '1' : '0');
    return { threadId, title, isBlank, strict: true, key };
  }

  scope.innerHTML = \`
    \${STANDALONE ? '' : \`
      <button class="ctt-rail-btn" id="cttRailBtn" aria-label="打开 Codex TokenTools 面板">
        <span class="ctt-rail-logo">TT</span>
        <span class="ctt-rail-dot" id="cttRailDot"></span>
        <span class="ctt-rail-tip" id="cttRailTip">Codex TokenTools · Alt+Shift+T</span>
      </button>

      <div class="ctt-hud-dock ctt-hidden" id="cttHudDock">
        <div class="ctt-hud-left">
          <span class="ctt-badge-offline ctt-hidden" id="cttHudOffline">离线</span>

          <div class="ctt-pill" id="cttPillCtx">
            <svg width="15" height="15" viewBox="0 0 20 20">
              <circle cx="10" cy="10" r="7.5" fill="none" stroke="var(--border-strong)" stroke-width="2.4" />
              <circle id="cttCtxArc" cx="10" cy="10" r="7.5" fill="none" stroke="var(--green)" stroke-width="2.4"
                stroke-linecap="round" stroke-dasharray="47.12" stroke-dashoffset="47.12" transform="rotate(-90 10 10)" />
            </svg>
            <span>上下文 <strong id="cttCtxText">等待对话</strong></span>
            <span style="color:var(--text-muted);" id="cttCtxPct"></span>
            <span class="ctt-badge-green ctt-hide-narrow" id="cttCacheBadge">缓存 --</span>
            <div class="ctt-popover" id="cttPopCtx"></div>
          </div>

          <div class="ctt-pill" id="cttPillSpeed">
            <span style="color:var(--accent);font-weight:700;" id="cttSpeedIcon">⚡</span>
            <span><strong id="cttTps">--</strong> tok/s</span>
            <span style="color:var(--text-muted);" class="ctt-hide-narrow" id="cttTtft"></span>
            <svg class="ctt-hide-narrow" width="42" height="14" viewBox="0 0 42 14" style="margin-left:1px;">
              <polyline id="cttSpark" fill="none" stroke="var(--accent)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" points="1,12 41,12" />
            </svg>
            <div class="ctt-popover ctt-pop-wide" id="cttPopSpeed"></div>
          </div>
        </div>

        <div class="ctt-hud-right">
          <div class="ctt-pill" id="cttPillQuota">
            <svg width="17" height="17" viewBox="0 0 22 22">
              <circle cx="11" cy="11" r="9" fill="none" stroke="var(--border-strong)" stroke-width="2.1" />
              <circle id="cttQ7Arc" cx="11" cy="11" r="9" fill="none" stroke="var(--accent)" stroke-width="2.1"
                stroke-linecap="round" stroke-dasharray="56.55" stroke-dashoffset="56.55" transform="rotate(-90 11 11)" />
              <circle cx="11" cy="11" r="5.5" fill="none" stroke="var(--border-strong)" stroke-width="2.1" />
              <circle id="cttQ5Arc" cx="11" cy="11" r="5.5" fill="none" stroke="var(--green)" stroke-width="2.1"
                stroke-linecap="round" stroke-dasharray="34.56" stroke-dashoffset="34.56" transform="rotate(-90 11 11)" />
            </svg>
            <span id="cttQ5Wrap">5h 剩余 <strong id="cttQ5Text">--</strong></span>
            <span class="ctt-divider"></span>
            <span id="cttQ7Wrap">7d 剩余 <strong id="cttQ7Text">--</strong></span>
            <div class="ctt-popover align-right" style="width:316px;" id="cttPopQuota"></div>
          </div>

          <button class="ctt-pill ctt-pill-trigger" id="cttHudOpenBtn">
            <span>⊞</span><span class="ctt-hide-narrow">TokenTools</span>
          </button>
        </div>
      </div>
    \`}

    <div class="ctt-backdrop \${STANDALONE ? 'standalone open' : ''}" id="cttBackdrop">
      <div class="ctt-modal" id="cttModal" role="dialog" aria-modal="true" aria-label="Codex TokenTools">
        <div class="ctt-modal-header">
          <div class="ctt-brand">
            <div class="ctt-logo">TT</div>
            <span class="ctt-brand-name">Codex TokenTools</span>
            <span class="ctt-brand-ver">v\${esc(VERSION)}</span>
            <span class="ctt-brand-ver" id="cttConnBadge">连接中...</span>
          </div>

          <div class="ctt-tabs" role="tablist">
            <button class="ctt-tab active" data-tab="overview">概览</button>
            <button class="ctt-tab" data-tab="quota">额度</button>
            <button class="ctt-tab" data-tab="pricing">价格</button>
            <button class="ctt-tab" data-tab="settings">设置</button>
          </div>

          <div class="ctt-header-actions">
            <button class="ctt-icon-btn" id="cttRefreshBtn" title="立即重新扫描本地数据">↻</button>
            \${STANDALONE ? '' : '<button class="ctt-icon-btn" id="cttCloseBtn" title="关闭 (Esc)">✕</button>'}
          </div>
        </div>

        <div class="ctt-modal-body">
          <section class="ctt-panel active" id="ctt-panel-overview"></section>
          <section class="ctt-panel" id="ctt-panel-quota"></section>
          <section class="ctt-panel" id="ctt-panel-pricing"></section>
          <section class="ctt-panel" id="ctt-panel-settings"></section>
        </div>
      </div>
    </div>
  \`;

  const $ = (sel) => shadow.querySelector(sel);
  const $$ = (sel) => Array.from(shadow.querySelectorAll(sel));

  // ===== 动态检测最左侧图标栏与窄窗口响应式输入框锚点 =====
  let lastPaddedEl = null;
  let originalComposerPaddingPx = 0;
  function clearComposerPadding() {
    if (lastPaddedEl && lastPaddedEl.dataset) {
      if (lastPaddedEl.dataset.cttOrigPad !== undefined) {
        lastPaddedEl.style.paddingBottom = lastPaddedEl.dataset.cttOrigPad;
        delete lastPaddedEl.dataset.cttOrigPad;
      }
      lastPaddedEl = null;
    }
  }

  function ensureComposerPadding(wrap, height) {
    if (wrap !== lastPaddedEl) clearComposerPadding();
    if (!wrap || wrap === document.body) return;
    if (wrap !== lastPaddedEl) {
      originalComposerPaddingPx = parseFloat(getComputedStyle(wrap).paddingBottom) || 0;
      wrap.dataset.cttOrigPad = wrap.style.paddingBottom;
      lastPaddedEl = wrap;
    }
    const padding = Math.max(originalComposerPaddingPx, height) + 'px';
    if (wrap.style.paddingBottom !== padding) wrap.style.paddingBottom = padding;
  }

  function isActiveHostElement(el) {
    return !el.closest('#' + HOST_ID + ', [hidden], [inert], [aria-hidden="true"], [data-app-shell-active-page="false"]');
  }

  function findNativeComposerInput() {
    const inputs = document.querySelectorAll('[data-composer-input]');
    return Array.from(inputs).find((el) => {
      if (!isActiveHostElement(el)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    }) || null;
  }

  function detectLeftActivityRail() {
    const vh = window.innerHeight || 800;
    const candidates = Array.from(document.querySelectorAll('nav, aside, [role="navigation"]'));
    let best = null;
    for (const el of candidates) {
      if (el.closest('#' + HOST_ID)) continue;
      const r = el.getBoundingClientRect();
      if (r.left >= -2 && r.left <= 12 && r.width >= 36 && r.width <= 84 && r.height >= vh * 0.5) {
        if (!best || r.width < best.width) best = r;
      }
    }
    return best;
  }

  function findComposerCard() {
    const nativeInput = findNativeComposerInput();
    if (nativeInput) {
      return nativeInput.closest('[data-composer-surface-variant]') ||
        nativeInput.closest('[data-thread-find-composer]') || nativeInput;
    }
    const inputs = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]'));
    let bestInput = null;
    let bestScore = -1;
    const vh = window.innerHeight || 800;
    const vw = window.innerWidth || 1200;

    for (const el of inputs) {
      if (!isActiveHostElement(el)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 160 || r.height < 16 || r.bottom < vh * 0.48 || r.top > vh) continue;
      const score = r.bottom * 2 + r.width;
      if (score > bestScore) {
        bestScore = score;
        bestInput = el;
      }
    }
    if (!bestInput) return null;

    let card = bestInput;
    let cur = bestInput.parentElement;
    for (let depth = 0; depth < 7 && cur && cur !== document.body; depth++) {
      const r = cur.getBoundingClientRect();
      if (r.width > vw * 0.94 || r.height > 260) break;
      const cs = getComputedStyle(cur);
      const radius = parseFloat(cs.borderTopLeftRadius) || 0;
      const hasBorder = (parseFloat(cs.borderTopWidth) || 0) > 0 || cs.boxShadow !== 'none';
      if (r.width >= 240 && r.height >= 44 && (radius >= 10 || hasBorder)) {
        card = cur;
      }
      cur = cur.parentElement;
    }
    return card;
  }

  function updateAnchorPositions() {
    if (STANDALONE) return;
    const s = getSettings();
    const vw = window.innerWidth || 1200;
    const vh = window.innerHeight || 800;

    // 1. 根据实际探测到的最左侧竖向图标栏水平居中放置 TT 按钮，窄窗无侧栏时避开输入框停靠左下角
    const railBtn = $('#cttRailBtn');
    const railRect = detectLeftActivityRail();
    if (railBtn) {
      if (railRect) {
        const cx = Math.max(4, Math.round(railRect.left + (railRect.width - 34) / 2));
        railBtn.style.left = cx + 'px';
        railBtn.style.bottom = Math.min(Math.max(88, Math.round(vh * 0.14)), 140) + 'px';
      } else {
        railBtn.style.left = '8px';
        railBtn.style.bottom = '12px';
      }
    }

    // 2. 输入框正下方自适应贴合 HUD（不再写死最小 320px 溢出窗口，窄窗口自动折叠次要标签）
    const dock = $('#cttHudDock');
    if (!dock) return;
    if (!s.hudEnabled) {
      dock.classList.add('ctt-hidden');
      clearComposerPadding();
      return;
    }

    const card = findComposerCard();
    if (!card) {
      dock.classList.add('ctt-hidden');
      clearComposerPadding();
      return;
    }

    const rect = card.getBoundingClientRect();
    const minLeft = railRect ? Math.round(railRect.right + 6) : 8;
    const left = Math.min(Math.max(minLeft, Math.round(rect.left)), Math.max(8, vw - 248));
    const width = Math.max(1, Math.min(Math.round(rect.width), vw - left - 8));

    dock.style.left = left + 'px';
    dock.style.width = width + 'px';
    dock.classList.remove('ctt-hidden');
    dock.classList.remove('narrow', 'stacked');

    const leftGroup = $('.ctt-hud-left');
    const rightGroup = $('.ctt-hud-right');
    const dockStyle = getComputedStyle(dock);
    const innerWidth = dock.clientWidth - parseFloat(dockStyle.paddingLeft) - parseFloat(dockStyle.paddingRight);
    const needsMoreWidth = () => leftGroup.getBoundingClientRect().width + rightGroup.getBoundingClientRect().width +
      parseFloat(dockStyle.columnGap) > innerWidth;
    dock.classList.toggle('narrow', needsMoreWidth());
    dock.classList.toggle('stacked', needsMoreWidth());

    const dockHeight = Math.ceil(dock.getBoundingClientRect().height);
    const gap = 5;
    const margin = 4;
    const wrap = card.matches('[data-thread-find-composer]') ? card.closest('[data-thread-scroll-footer]') : card.parentElement;
    ensureComposerPadding(wrap, dockHeight + gap + margin);

    const anchor = card.getBoundingClientRect();
    const below = Math.round(anchor.bottom) + gap;
    const above = Math.round(anchor.top) - gap - dockHeight;
    const maxTop = Math.max(margin, vh - dockHeight - margin);
    const top = below <= maxTop || above < margin ? Math.min(below, maxTop) : above;
    dock.style.top = Math.max(margin, top) + 'px';
  }

  function renderConnectionState() {
    const dot = $('#cttRailDot');
    const offBadge = $('#cttHudOffline');
    const connBadge = $('#cttConnBadge');
    const st = ui.state?.status || {};
    const modeLabel = (st.lifecycleMode || INIT_LIFECYCLE) === 'desktop-managed' ? '桌面托管' : '独立常驻';

    if (!ui.backendOnline) {
      dot?.classList.add('offline');
      offBadge?.classList.remove('ctt-hidden');
      if (offBadge) {
        offBadge.textContent = ui.lastSyncOkMs ? ('离线 · ' + fmtTimeHms(ui.lastSyncOkMs)) : '后台未连接';
      }
      if (connBadge) {
        connBadge.style.color = 'var(--red)';
        connBadge.textContent = '已断开' + (ui.lastSyncOkMs ? (' · 最后同步 ' + fmtTimeHms(ui.lastSyncOkMs)) : '');
      }
    } else {
      dot?.classList.remove('offline');
      offBadge?.classList.add('ctt-hidden');
      if (connBadge) {
        connBadge.style.color = 'var(--text-muted)';
        connBadge.textContent = modeLabel + (ui.lastSyncOkMs ? (' · 同步 ' + fmtTimeHms(ui.lastSyncOkMs)) : '');
      }
    }
  }

  function getActiveQuotaObject() {
    return ui.state?.quota || ui.state?.quotaSummary || {};
  }

  function quotaGroupLabel(limitId, limitName) {
    if (!limitId || limitId === 'codex') return 'Codex 主额度';
    return limitName || limitId;
  }

  function activeQuotaGroupLabel(quota) {
    const active = quota.buckets?.find((group) => group.limitId === quota.activeLimitId);
    return quotaGroupLabel(quota.activeLimitId, active?.limitName);
  }

  function renderHud() {
    renderConnectionState();
    if (STANDALONE || !ui.state) return;

    const s = getSettings();
    const cur = ui.state.current || {};
    const ctx = cur.context;
    const sp = cur.speed || {};
    const q = getActiveQuotaObject();
    const p5 = q.primary || {};
    const p7 = q.secondary || {};

    $('#cttPillCtx')?.classList.toggle('ctt-hidden', !s.showContext);
    $('#cttPillSpeed')?.classList.toggle('ctt-hidden', !s.showSpeed);
    $('#cttPillQuota')?.classList.toggle('ctt-hidden', !s.showQuota);

    const s5Label = p5.labelShort || '5h';
    const s7Label = p7.labelShort || '7d';

    const railTip = $('#cttRailTip');
    if (railTip) {
      const onlinePrefix = ui.backendOnline ? '' : '[离线] ';
      railTip.textContent = \`\${onlinePrefix}Codex TokenTools · \${s5Label} 剩余 \${fmtRemainingQuota(p5)} / \${s7Label} 剩余 \${fmtRemainingQuota(p7)} · Alt+Shift+T\`;
    }

    // 1. 上下文胶囊（分开标注「当前上下文窗口占用」与「上一请求用量构成」，严格按 reasoningMode 拆分）
    const arc = $('#cttCtxArc');
    if (ctx && ctx.window > 0) {
      const pct = Math.min(100, Math.max(0, ctx.percent || 0));
      arc?.setAttribute('stroke-dashoffset', (47.12 * (1 - pct / 100)).toFixed(1));
      arc?.setAttribute('stroke', pct >= 85 ? 'var(--red)' : pct >= 65 ? 'var(--amber)' : 'var(--green)');
      $('#cttCtxText').textContent = \`\${fmtTokens(ctx.used)} / \${fmtTokens(ctx.window)}\`;
      $('#cttCtxPct').textContent = Math.round(pct) + '%';
      const cachePct = Math.round((ctx.cacheHitRate || 0) * 100);
      $('#cttCacheBadge').textContent = \`缓存 \${cachePct}%\`;

      const rMode = ctx.reasoningMode || 'none';
      const showReasoningBar = rMode === 'included_in_output' || rMode === 'separate_additive';
      const visOut = rMode === 'included_in_output' ? ctx.visibleOutput : ctx.output;
      const reasSeg = showReasoningBar ? ctx.reasoning : 0;
      const segBase = Math.max(1, ctx.cached + ctx.fresh + visOut + reasSeg);

      const wC = Math.round((ctx.cached / segBase) * 100);
      const wF = Math.round((ctx.fresh / segBase) * 100);
      const wO = Math.round((visOut / segBase) * 100);
      const wR = showReasoningBar ? Math.max(0, 100 - wC - wF - wO) : 0;

      const reasoningRowHtml = rMode === 'included_in_output'
        ? \`<div class="ctt-pop-row"><span class="ctt-legend"><i class="ctt-dot" style="background:var(--amber)"></i>推理输出(已从输出拆出)</span><strong>\${fmtTokens(ctx.reasoning)}</strong></div>\`
        : rMode === 'separate_additive'
          ? \`<div class="ctt-pop-row"><span class="ctt-legend"><i class="ctt-dot" style="background:var(--amber)"></i>推理输出(独立计入总量)</span><strong>\${fmtTokens(ctx.reasoning)}</strong></div>\`
          : (ctx.reasoning > 0
              ? \`<div class="ctt-pop-row"><span class="ctt-legend"><i class="ctt-dot" style="background:var(--amber)"></i>推理思考(单独统计)</span><strong>\${fmtTokens(ctx.reasoning)}</strong></div>\`
              : \`<div class="ctt-pop-row"><span class="ctt-legend"><i class="ctt-dot" style="background:var(--amber)"></i>推理思考</span><strong>0</strong></div>\`);

      const ctxPinBtn = ui.pinnedPopover === 'ctx'
        ? '<button type="button" class="ctt-pop-pin-btn active" data-unpin-pop="ctx" title="取消固定">已固定 ✕</button>'
        : '<button type="button" class="ctt-pop-pin-btn" data-pin-pop="ctx" title="点击固定悬浮窗">固定</button>';

      $('#cttPopCtx').innerHTML = \`
        <div class="ctt-pop-head">
          <span>当前上下文：\${fmtTokens(ctx.used)} / \${fmtTokens(ctx.window)} (\${pct}%)</span>
          <span class="ctt-pop-head-right">
            <span class="ctt-pop-sub">\${esc(cur.model || 'codex')}</span>
            \${ctxPinBtn}
          </span>
        </div>
        <div style="font-size:11px;color:var(--text-muted);margin-bottom:6px;">
          上一请求 Token 构成（共 \${fmtTokens(ctx.lastStepTotal)}\${cur.segmentCount > 1 ? ' · 已合并 ' + cur.segmentCount + ' 份分段日志' : ''}）
        </div>
        <div class="ctt-bar-stack">
          <div style="width:\${wC}%;background:var(--green);"></div>
          <div style="width:\${wF}%;background:var(--accent);"></div>
          <div style="width:\${wO}%;background:var(--violet);"></div>
          \${wR > 0 ? \`<div style="width:\${wR}%;background:var(--amber);"></div>\` : ''}
        </div>
        <div class="ctt-pop-grid">
          <div class="ctt-pop-row"><span class="ctt-legend"><i class="ctt-dot" style="background:var(--green)"></i>缓存输入</span><strong>\${fmtTokens(ctx.cached)}</strong></div>
          <div class="ctt-pop-row"><span class="ctt-legend"><i class="ctt-dot" style="background:var(--accent)"></i>新增输入</span><strong>\${fmtTokens(ctx.fresh)}</strong></div>
          <div class="ctt-pop-row"><span class="ctt-legend"><i class="ctt-dot" style="background:var(--violet)"></i>\${rMode === 'included_in_output' ? '可见输出' : '模型输出'}</span><strong>\${fmtTokens(visOut)}</strong></div>
          \${reasoningRowHtml}
        </div>
        <div class="ctt-pop-foot">
          <span>上下文压缩：\${ctx.compactions || 0} 次 · 对话 \${cur.userTurns || 0} 轮</span>
          <span class="ctt-green">缓存命中 \${(ctx.cacheHitRate * 100).toFixed(1)}%</span>
        </div>
      \`;
    } else {
      arc?.setAttribute('stroke-dashoffset', '47.12');
      arc?.setAttribute('stroke', 'var(--border-strong)');
      const statusLabel = cur.matchStatus === 'ambiguous'
        ? '同名聊天·待识别'
        : (cur.isBlank ? '新对话' : '等待首轮');
      $('#cttCtxText').textContent = statusLabel;
      $('#cttCtxPct').textContent = '';
      $('#cttCacheBadge').textContent = '缓存 --';
      const emptyPinBtn = ui.pinnedPopover === 'ctx'
        ? '<button type="button" class="ctt-pop-pin-btn active" data-unpin-pop="ctx">已固定 ✕</button>'
        : '';
      $('#cttPopCtx').innerHTML = \`
        <div class="ctt-pop-head"><span>上下文窗口</span>\${emptyPinBtn}</div>
        \${cur.matchStatus === 'ambiguous'
          ? '<div style="color:var(--amber);font-size:12px;">检测到多个同名聊天且当前 URL 未暴露唯一会话 ID，为防止数据串台暂不绑定；发送新消息后将自动识别。</div>'
          : '<div style="color:var(--text-muted);font-size:12px;">当前对话尚无已完成的 Token 记录，发送首条消息后自动展示上下文占用与构成拆解。</div>'}
      \`;
    }

    // 2. 速率胶囊（支持点击固定停留 + 鼠标沿曲线查看各时间点速率/缓存/首字/耗时）
    const pillSp = $('#cttPillSpeed');
    const act = sp.activityState || 'idle';
    pillSp?.classList.toggle('is-streaming', act === 'streaming');
    pillSp?.classList.toggle('is-waiting-tool', act === 'waiting_tool');
    $('#cttTps').textContent = sp.tps > 0 ? sp.tps.toFixed(1) : '--';

    const ttftLabel = sp.ttftMs > 0
      ? ((sp.ttftType === 'first_visible_token' ? '首字 ' : '首响≈') + (sp.ttftMs / 1000).toFixed(1) + 's')
      : (act === 'waiting_tool' ? '工具执行中' : act === 'running' ? '思考中' : '');
    $('#cttTtft').textContent = ttftLabel;

    const hist = Array.isArray(sp.history) ? sp.history : [];
    const maxTps = Math.max(40, ...hist.map((h) => h.tps || 0));
    if (hist.length >= 2) {
      const pts = hist.map((h, i) => {
        const x = 1 + (i / (hist.length - 1)) * 40;
        const y = 12 - Math.min(10, ((h.tps || 0) / maxTps) * 10);
        return x.toFixed(1) + ',' + y.toFixed(1);
      }).join(' ');
      $('#cttSpark')?.setAttribute('points', pts);
    } else {
      $('#cttSpark')?.setAttribute('points', '1,12 41,12');
    }

    const actText = act === 'streaming' ? '模型流式输出中' : act === 'waiting_tool' ? '等待本地工具返回' : act === 'running' ? '请求处理中' : '空闲';
    const spdSig = [
      act,
      ui.pinnedPopover === 'speed' ? '1' : '0',
      hist.length,
      hist.map((h) => (h.tsMs || 0) + ':' + (h.tps || 0) + ':' + (h.cacheHitPct || 0)).join(',')
    ].join('|');

    const popSpeedEl = $('#cttPopSpeed');
    if (popSpeedEl && spdSig !== ui.lastSpeedSig) {
      ui.lastSpeedSig = spdSig;
      const padL = 32;
      const padR = 10;
      const plotW = 340 - padL - padR; // 298
      const topY = 12;
      const botY = 74;
      const plotH = botY - topY; // 62

      const geoPts = hist.map((h, i) => {
        const x = hist.length === 1 ? (padL + plotW / 2) : (padL + (i / (hist.length - 1)) * plotW);
        const yTps = botY - Math.min(plotH, ((h.tps || 0) / maxTps) * plotH);
        const yCache = botY - Math.min(plotH, ((h.cacheHitPct || 0) / 100) * plotH);
        return {
          idx: i,
          x: Number(x.toFixed(1)),
          yTps: Number(yTps.toFixed(1)),
          yCache: Number(yCache.toFixed(1)),
          step: h
        };
      });
      ui.lastSpeedGeo = geoPts;
      if (ui.selectedSpeedIdx < 0 || ui.selectedSpeedIdx >= geoPts.length) {
        ui.selectedSpeedIdx = geoPts.length - 1;
      }

      const tpsLine = geoPts.map((p) => p.x + ',' + p.yTps).join(' ');
      const cacheLine = geoPts.map((p) => p.x + ',' + p.yCache).join(' ');
      const areaPath = geoPts.length >= 2
        ? ('M' + geoPts[0].x + ',' + botY + ' ' + geoPts.map((p) => 'L' + p.x + ',' + p.yTps).join(' ') + ' L' + geoPts[geoPts.length - 1].x + ',' + botY + ' Z')
        : '';

      const nodesSvg = geoPts.map((p) =>
        \`<circle cx="\${p.x}" cy="\${p.yTps}" r="2.7" fill="var(--bg-surface)" stroke="var(--accent)" stroke-width="1.6" />\`
      ).join('');

      const hitStripsSvg = geoPts.map((p, i) => {
        const prevX = i === 0 ? padL : (geoPts[i - 1].x + p.x) / 2;
        const nextX = i === geoPts.length - 1 ? (padL + plotW) : (p.x + geoPts[i + 1].x) / 2;
        const w = Math.max(8, nextX - prevX);
        return \`<rect x="\${prevX.toFixed(1)}" y="\${topY - 4}" width="\${w.toFixed(1)}" height="\${plotH + 10}" fill="transparent" style="cursor:pointer;" data-spd-idx="\${i}" />\`;
      }).join('');

      const tStart = hist.length ? fmtTimeHms(hist[0].tsMs) : '--:--:--';
      const tEnd = hist.length ? fmtTimeHms(hist[hist.length - 1].tsMs) : '--:--:--';
      const tMid = hist.length >= 3 ? fmtTimeHms(hist[Math.floor(hist.length / 2)].tsMs) : '';

      const spdPinBtn = ui.pinnedPopover === 'speed'
        ? '<button type="button" class="ctt-pop-pin-btn active" data-unpin-pop="speed" title="取消固定">已固定 ✕</button>'
        : '<button type="button" class="ctt-pop-pin-btn" data-pin-pop="speed" title="点击固定悬浮窗">固定</button>';

      popSpeedEl.innerHTML = \`
        <div class="ctt-pop-head">
          <span>生成速率曲线（\${actText}）</span>
          <span class="ctt-pop-head-right">\${spdPinBtn}</span>
        </div>
        \${geoPts.length >= 1 ? \`
          <svg id="cttSpdSvg" width="100%" height="94" viewBox="0 0 340 94" style="display:block;margin-bottom:7px;">
            <defs>
              <linearGradient id="cttSpdGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.24" />
                <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.02" />
              </linearGradient>
            </defs>
            <line x1="\${padL}" y1="\${topY}" x2="\${padL + plotW}" y2="\${topY}" stroke="var(--border)" stroke-dasharray="3 3" />
            <line x1="\${padL}" y1="\${topY + plotH / 2}" x2="\${padL + plotW}" y2="\${topY + plotH / 2}" stroke="var(--border)" stroke-dasharray="3 3" />
            <line x1="\${padL}" y1="\${botY}" x2="\${padL + plotW}" y2="\${botY}" stroke="var(--border)" />
            <text x="2" y="\${topY + 4}" font-size="9" fill="var(--text-muted)">\${Math.round(maxTps)}</text>
            <text x="2" y="\${topY + plotH / 2 + 3}" font-size="9" fill="var(--text-muted)">\${Math.round(maxTps / 2)}</text>
            <text x="12" y="\${botY + 3}" font-size="9" fill="var(--text-muted)">0</text>
            \${areaPath ? \`<path d="\${areaPath}" fill="url(#cttSpdGrad)" />\` : ''}
            \${geoPts.length >= 2 ? \`<polyline fill="none" stroke="var(--green)" stroke-width="1.4" stroke-dasharray="4 3" points="\${cacheLine}" />\` : ''}
            \${geoPts.length >= 2 ? \`<polyline fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" points="\${tpsLine}" />\` : ''}
            \${nodesSvg}
            <line id="cttSpdCross" x1="0" y1="\${topY}" x2="0" y2="\${botY}" stroke="var(--accent)" stroke-width="1" stroke-dasharray="2 2" style="display:none;" />
            <circle id="cttSpdActCache" cx="0" cy="0" r="3.4" fill="var(--green)" stroke="var(--bg-surface)" stroke-width="1.5" style="display:none;" />
            <circle id="cttSpdActTps" cx="0" cy="0" r="4.4" fill="var(--accent)" stroke="var(--bg-surface)" stroke-width="1.8" style="display:none;" />
            <text x="\${padL}" y="89" font-size="9.5" fill="var(--text-muted)">\${tStart}</text>
            \${tMid ? \`<text x="\${padL + plotW / 2}" y="89" font-size="9.5" fill="var(--text-muted)" text-anchor="middle">\${tMid}</text>\` : ''}
            <text x="\${padL + plotW}" y="89" font-size="9.5" fill="var(--text-muted)" text-anchor="end">\${tEnd}</text>
            \${hitStripsSvg}
          </svg>
        \` : '<div style="text-align:center;color:var(--text-muted);padding:16px 6px;font-size:12px;">等待本会话产生首条已完成响应后自动绘制各时间段速率曲线。</div>'}
        <div class="ctt-spd-detail" id="cttSpdDetail"></div>
        <div class="ctt-pop-foot" style="margin-top:0;">
          <span><i class="ctt-dot" style="background:var(--accent);margin-right:3px;"></i>速率 tok/s · <i class="ctt-dot" style="background:var(--green);margin:0 3px 0 4px;"></i>缓存%</span>
          <span>共最近 \${hist.length} 步</span>
        </div>
      \`;
      updateSpeedInspector(ui.selectedSpeedIdx);
    }

    // 3. 双额度胶囊的文字与圆环均显示剩余比例
    const q5Pct = remainingQuotaPercent(p5) ?? 0;
    const q7Pct = remainingQuotaPercent(p7) ?? 0;
    $('#cttQ5Arc')?.setAttribute('stroke-dashoffset', (34.56 * (1 - q5Pct / 100)).toFixed(1));
    $('#cttQ7Arc')?.setAttribute('stroke-dashoffset', (56.55 * (1 - q7Pct / 100)).toFixed(1));
    $('#cttQ5Wrap').innerHTML = \`\${esc(s5Label)} 剩余 <strong id="cttQ5Text">\${esc(fmtRemainingQuota(p5))}</strong>\`;
    $('#cttQ7Wrap').innerHTML = \`\${esc(s7Label)} 剩余 <strong id="cttQ7Text">\${esc(fmtRemainingQuota(p7))}</strong>\`;

    const renderPopRow = (w, barColor) => {
      const f = w?.forecast || {};
      const title = (w?.labelFull || '窗口') + '限额';
      const exp = isWindowExpiredNow(w);
      if (exp) {
        return \`
          <div>
            <div style="display:flex;justify-content:space-between;margin-bottom:3px;">
              <span>\${esc(title)}（等待更新）</span>
              <strong class="ctt-amber">最后采样 \${fmtDateTimeShort(w.observedAtMs)}</strong>
            </div>
            <div class="ctt-bar-stack" style="margin:0;height:6px;"><div style="width:100%;background:var(--amber-soft);"></div></div>
            <div style="font-size:10.5px;color:var(--text-muted);margin-top:2px;">该采样已过重置点 · 点击可主动刷新</div>
          </div>
        \`;
      }
      const pct = remainingQuotaPercent(w);
      const rightSummary = f.confidence === 'insufficient'
        ? '样本积累中'
        : (f.estimatedFullUsd != null
            ? ('满额≈' + fmtMoney(f.estimatedFullUsd, 0) + (f.remainingUsd != null ? ' · 剩' + fmtMoney(f.remainingUsd, 0) : ''))
            : (f.estimatedFullTokens != null ? ('满额≈' + fmtTokens(f.estimatedFullTokens)) : '样本积累中'));
      return \`
        <div>
          <div style="display:flex;justify-content:space-between;margin-bottom:3px;">
            <span>\${esc(title)}（剩余 \${fmtRemainingQuota(w)}）</span>
            <strong>\${rightSummary}</strong>
          </div>
          <div class="ctt-bar-stack" style="margin:0;height:6px;"><div style="width:\${pct ?? 0}%;background:\${barColor};"></div></div>
          <div style="font-size:10.5px;color:var(--text-muted);margin-top:2px;">\${fmtCountdown(w)}\${f.remainingTokens != null ? (' · 本机折算剩约 ' + fmtTokens(f.remainingTokens)) : ''}</div>
        </div>
      \`;
    };

    $('#cttPopQuota').innerHTML = \`
      <div class="ctt-pop-head">
        <span>额度监控（\${esc(activeQuotaGroupLabel(q))}）</span>
        <span class="ctt-pop-sub">\${esc(q.planType || 'Codex')}</span>
      </div>
      <div style="display:flex;flex-direction:column;gap:9px;font-size:11.5px;">
        \${renderPopRow(p5, 'var(--green)')}
        \${renderPopRow(p7, 'var(--accent)')}
      </div>
      <div class="ctt-pop-foot">
        <span>采样：\${fmtDateTimeShort(q.observedAtMs)}</span>
        <span class="ctt-accent">打开「额度」↗</span>
      </div>
    \`;

    updateAnchorPositions();
  }

  // ===== 渲染 4 个页签 =====
  function renderOverviewTab() {
    const ov = ui.state?.overview;
    const q = getActiveQuotaObject();
    const s = getSettings();
    if (!ov) return;
    const t = ov.totals;
    const cov = ov.coverage || {};
    const p5 = q.primary || {};
    const p7 = q.secondary || {};
    const p5Exp = isWindowExpiredNow(p5);
    const p7Exp = isWindowExpiredNow(p7);
    const maxDayTok = Math.max(1, ...(ov.trendDays || []).map((d) => d.totalTokens));

    // 三段严格对应后端给出的 cachedTokens / freshTokens / outputTokens
    const barsHtml = (ov.trendDays || []).map((d) => {
      const totalH = d.totalTokens > 0 ? Math.max(8, Math.round((d.totalTokens / maxDayTok) * 100)) : 0;
      const cH = d.totalTokens > 0 ? Math.round(totalH * (d.cachedTokens / d.totalTokens)) : 0;
      const fH = d.totalTokens > 0 ? Math.round(totalH * (d.freshTokens / d.totalTokens)) : 0;
      const oH = Math.max(0, totalH - cH - fH);
      return \`
        <div class="ctt-bar-col">
          <div class="ctt-bar-track" title="\${esc(d.date)} (\${esc(d.label)}) · 缓存 \${fmtTokens(d.cachedTokens)} + 新增输入 \${fmtTokens(d.freshTokens)} + 输出 \${fmtTokens(d.outputTokens)} (\${d.requests} 步)">
            <div class="ctt-bar-out" style="height:\${oH}%"></div>
            <div class="ctt-bar-fresh" style="height:\${fH}%"></div>
            <div class="ctt-bar-cached" style="height:\${cH}%"></div>
          </div>
          <span class="ctt-bar-day">\${esc(d.label)}</span>
        </div>
      \`;
    }).join('');

    const modelRows = (ov.models || []).length
      ? ov.models.map((m) => {
          const badge = m.priceStatus === 'custom'
            ? '<span class="ctt-tag custom">自定义价</span>'
            : m.priceStatus === 'unpriced'
              ? '<span class="ctt-tag unpriced">未定价</span>'
              : '';
          return \`
            <tr>
              <td><span class="ctt-model-code">\${esc(m.model)}</span>\${badge}</td>
              <td class="num">\${m.requests}</td>
              <td class="num">\${fmtTokens(m.input)}</td>
              <td class="num">\${fmtTokens(m.output)}</td>
              <td class="num ctt-green">\${(m.cacheHitRate * 100).toFixed(1)}%</td>
              <td class="num">\${m.avgTps > 0 ? m.avgTps.toFixed(1) + ' tok/s' : '—'}</td>
              <td class="num">\${m.priced ? ('<strong>' + fmtMoney(m.costUsd) + '</strong>') : '<span class="ctt-amber" style="cursor:pointer;" data-jump="pricing">查看官方价 ↗</span>'}</td>
            </tr>
          \`;
        }).join('')
      : '<tr><td colspan="7" style="text-align:center;color:var(--text-muted);padding:18px;">该时间范围内暂无会话记录</td></tr>';

    const p5Off = (213.6 * (1 - (remainingQuotaPercent(p5) ?? 0) / 100)).toFixed(1);
    const p7Off = (213.6 * (1 - (remainingQuotaPercent(p7) ?? 0) / 100)).toFixed(1);

    const unpricedBanner = t.unpricedRequests > 0
      ? \`<div class="ctt-notice warn">参考费用和缓存节省只汇总已定价的模型。另有 \${fmtTokens(t.unpricedTokens)} Token（\${t.unpricedRequests} 步：\${esc(t.unpricedModels.join(', '))}）暂无可用单价。</div>\`
      : '';

    const capBanner = ui.range === 'all' && cov.cappedByFileLimit
      ? \`<div class="ctt-notice info">覆盖范围提示：本地共发现 \${cov.totalDiscoveredFiles} 份会话文件，已优先扫描全部活跃会话及最新归档共 \${cov.scannedFiles} 份（最早记录至 \${fmtDateTimeShort(cov.earliestEventMs)}）。</div>\`
      : '';

    $('#ctt-panel-overview').innerHTML = \`
      <div class="ctt-row">
        <div class="ctt-seg" data-seg="range">
          \${[['today','今日'],['5h','5 小时'],['week','本周(周一至今)'],['7d','近 7 天'],['30d','30 天'],['all','全部']].map(([k,l]) =>
            \`<button class="\${ui.range === k ? 'active' : ''}" data-val="\${k}">\${l}</button>\`
          ).join('')}
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <div class="ctt-seg" data-seg="source">
            \${[['all','全部来源'],['desktop','Desktop'],['cli','CLI / VSCode']].map(([k,l]) =>
              \`<button class="\${ui.source === k ? 'active' : ''}" data-val="\${k}">\${l}</button>\`
            ).join('')}
          </div>
          <div class="ctt-seg" data-seg="currency">
            <button class="\${s.currency === 'USD' ? 'active' : ''}" data-val="USD">USD</button>
            <button class="\${s.currency === 'CNY' ? 'active' : ''}" data-val="CNY">CNY</button>
          </div>
        </div>
      </div>

      \${unpricedBanner}
      \${capBanner}

      <div class="ctt-kpi-grid">
        <div class="ctt-card">
          <div class="ctt-kpi-label"><span>模型调用步数</span><span class="ctt-accent" title="基于 rollout 单步生成跨度估算">\${t.avgTps > 0 ? ('步均≈' + t.avgTps + ' tok/s') : ''}</span></div>
          <div class="ctt-kpi-val">\${t.requests}</div>
          <div class="ctt-kpi-sub">跨 \${t.sessions} 个会话 · 约 \${t.userTurns} 轮提问</div>
        </div>
        <div class="ctt-card">
          <div class="ctt-kpi-label"><span>总 Token</span></div>
          <div class="ctt-kpi-val">\${fmtTokens(t.totalTokens)}</div>
          <div class="ctt-kpi-sub">输入 \${fmtTokens(t.inputTokens)} · 输出 \${fmtTokens(t.outputTokens)}</div>
        </div>
        <div class="ctt-card">
          <div class="ctt-kpi-label"><span>缓存命中率</span></div>
          <div class="ctt-kpi-val ctt-green">\${(t.cacheHitRate * 100).toFixed(1)}%</div>
          <div class="ctt-kpi-sub">已定价模型节省约 \${fmtMoney(t.savedUsd)}</div>
        </div>
        <div class="ctt-card">
          <div class="ctt-kpi-label"><span>API 参考折算费用</span><span style="cursor:pointer;" class="ctt-accent" data-jump="pricing">价目表 ↗</span></div>
          <div class="ctt-kpi-val">\${fmtMoney(t.costUsd)}</div>
          <div class="ctt-kpi-sub">按当前价目表重算（已覆盖 \${t.pricedRequests}/\${t.requests} 步）</div>
        </div>
      </div>

      <div class="ctt-bento">
        <div class="ctt-card">
          <div class="ctt-sec-title">
            <span>近 7 天每日构成（按自然日，含今天）</span>
            <span class="ctt-sec-hint">
              <i class="ctt-dot" style="background:var(--green);margin-right:3px;"></i>缓存输入
              <i class="ctt-dot" style="background:var(--accent);margin:0 3px 0 7px;"></i>新增输入
              <i class="ctt-dot" style="background:var(--violet);margin:0 3px 0 7px;"></i>模型输出
            </span>
          </div>
          <div class="ctt-bars">\${barsHtml}</div>
        </div>

        <div class="ctt-card">
          <div class="ctt-sec-title">
            <span>当前额度快照（\${esc(activeQuotaGroupLabel(q))}）</span>
            <span style="font-size:11.5px;cursor:pointer;" class="ctt-accent" data-jump="quota">预测详情 →</span>
          </div>
          <div style="display:flex;justify-content:space-around;align-items:center;padding:4px 0;">
            <div style="text-align:center;">
              <div class="ctt-ring-box" style="margin:0 auto;">
                <svg width="80" height="80" viewBox="0 0 84 84">
                  <circle cx="42" cy="42" r="34" fill="none" stroke="var(--bg-subtle)" stroke-width="8" />
                  <circle cx="42" cy="42" r="34" fill="none" stroke="\${p5Exp ? 'var(--amber)' : p5.isExhausted ? 'var(--red)' : 'var(--green)'}" stroke-width="8"
                    stroke-linecap="round" stroke-dasharray="213.6" stroke-dashoffset="\${p5Off}" transform="rotate(-90 42 42)" />
                </svg>
                <div class="ctt-ring-label">\${fmtRemainingQuota(p5)}<span>\${esc(p5.labelFull || '5 小时')}剩余</span></div>
              </div>
              <div style="font-size:11.5px;font-weight:600;margin-top:5px;">\${p5.forecast?.estimatedFullUsd != null ? ('满额≈' + fmtMoney(p5.forecast.estimatedFullUsd, 0)) : '样本积累中'}</div>
              <div style="font-size:11px;color:var(--text-muted);">\${p5Exp ? ('采样 ' + fmtDateTimeShort(p5.observedAtMs)) : fmtCountdown(p5)}</div>
            </div>
            <div style="text-align:center;">
              <div class="ctt-ring-box" style="margin:0 auto;">
                <svg width="80" height="80" viewBox="0 0 84 84">
                  <circle cx="42" cy="42" r="34" fill="none" stroke="var(--bg-subtle)" stroke-width="8" />
                  <circle cx="42" cy="42" r="34" fill="none" stroke="\${p7Exp ? 'var(--amber)' : p7.isExhausted ? 'var(--red)' : 'var(--accent)'}" stroke-width="8"
                    stroke-linecap="round" stroke-dasharray="213.6" stroke-dashoffset="\${p7Off}" transform="rotate(-90 42 42)" />
                </svg>
                <div class="ctt-ring-label">\${fmtRemainingQuota(p7)}<span>\${esc(p7.labelFull || '7 天')}剩余</span></div>
              </div>
              <div style="font-size:11.5px;font-weight:600;margin-top:5px;">\${p7.forecast?.estimatedFullUsd != null ? ('满额≈' + fmtMoney(p7.forecast.estimatedFullUsd, 0)) : '样本积累中'}</div>
              <div style="font-size:11px;color:var(--text-muted);">\${p7Exp ? ('采样 ' + fmtDateTimeShort(p7.observedAtMs)) : (p7.paceDeltaPct != null ? (p7.paceDeltaPct >= 0 ? '比匀速省 ' + p7.paceDeltaPct + '%' : '超匀速 ' + Math.abs(p7.paceDeltaPct) + '%') : fmtCountdown(p7))}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="ctt-card">
        <div class="ctt-sec-title">
          <span>模型用量明细</span>
          <span class="ctt-sec-hint">步均速率为 rollout 生成耗时均值 · 历史金额按当前价目表重算</span>
        </div>
        <table class="ctt-table">
          <thead>
            <tr>
              <th>模型</th>
              <th class="num">调用步数</th>
              <th class="num">输入 Token</th>
              <th class="num">输出 Token</th>
              <th class="num">缓存命中</th>
              <th class="num">步均速率</th>
              <th class="num">API 参考费用</th>
            </tr>
          </thead>
          <tbody>\${modelRows}</tbody>
        </table>
      </div>
    \`;
  }

  function renderForecastCard(roleTag, win, colorVar, isSecondary) {
    const f = win?.forecast || {};
    const labelFull = win?.labelFull || (isSecondary ? '7 天' : '5 小时');
    const expired = isWindowExpiredNow(win);
    const live = Boolean(win?.available && !expired && win?.usedPercent != null);
    const exhausted = Boolean(live && (win.isExhausted || win.usedPercent >= 100));
    const used = live ? win.usedPercent : 0;
    const rem = remainingQuotaPercent(win);
    const off = (213.6 * (1 - (rem ?? 0) / 100)).toFixed(1);
    const ringStroke = expired ? 'var(--amber)' : exhausted ? 'var(--red)' : colorVar;

    const confLabel = f.confidence === 'high'
      ? '高置信度'
      : f.confidence === 'medium'
        ? '中置信度'
        : '样本积累中（需 ≥8 步且 Δ≥5%）';
    const confCls = f.confidence === 'high' ? '' : (f.confidence === 'medium' ? 'med' : 'low');
    const obsMeta = f.observedSteps > 0 ? \` · \${f.observedWindows || 1} 窗口 / \${f.observedSteps} 步\` : '';

    const headline = expired
      ? '<span class="ctt-amber">等待更新</span>'
      : exhausted
        ? '<span class="ctt-red">剩余 0%</span>'
        : (live ? ('剩余 ' + fmtRemainingQuota(win)) : '暂无数据');

    const subLine = expired
      ? \`最后采样 \${fmtDateTimeShort(win.observedAtMs)}（已过重置时间）\`
      : (live
          ? \`预计重置：<strong>\${fmtResetClock(win)}</strong>（\${fmtCountdown(win)}）\`
          : '发送消息或点击右上角主动查询实时额度');

    let paceHint = expired ? '等待新周期首个样本' : (win?.resetUnknown ? '重置时间未知' : '等待更多时间点');
    if (live && !win.resetUnknown && win.timeProgressPct != null && win.paceDeltaPct != null) {
      paceHint = win.paceDeltaPct >= 0
        ? \`时间进度 \${win.timeProgressPct}% · 比匀速余量 +\${win.paceDeltaPct}%\`
        : \`时间进度 \${win.timeProgressPct}% · 高于匀速 \${Math.abs(win.paceDeltaPct)}%\`;
    }

    let burnLeft = '';
    let burnRight = '';
    let burnCls = 'ctt-sec-hint';

    if (expired) {
      burnLeft = '窗口已过重置点';
      burnRight = '点击右上角主动刷新';
    } else if (exhausted) {
      burnLeft = '当前窗口已达 100% 上限';
      burnRight = '额度耗尽，请等待重置';
      burnCls = 'ctt-red';
    } else if (f.exhaustionStatus === 'stale_sample') {
      burnLeft = \`最后采样于 \${fmtDateTimeShort(win.observedAtMs)}\`;
      burnRight = '采样距今过久，已暂停斜率预测';
    } else if (f.exhaustionStatus === 'reset_unknown') {
      burnLeft = '服务端未提供重置时间戳';
      burnRight = '暂不预测触顶';
    } else if (live && f.burnRatePctPerHour != null) {
      burnLeft = isSecondary
        ? \`有效样本跨度内日均消耗约 \${(f.burnRatePctPerHour * 24).toFixed(1)}%/天\`
        : \`有效样本跨度内速率约 \${f.burnRatePctPerHour.toFixed(1)}%/小时\`;
      if (f.willExhaustBeforeReset && f.hoursToExhaust != null) {
        burnRight = isSecondary
          ? \`按该斜率约 \${(f.hoursToExhaust / 24).toFixed(1)} 天触顶\`
          : \`按该斜率预计 \${f.hoursToExhaust.toFixed(1)} 小时后触顶\`;
        burnCls = 'ctt-amber';
      } else {
        burnRight = \`重置前预计剩余约 \${Math.max(0, 100 - Math.round(f.projectedAtResetPct ?? used))}%\`;
        burnCls = 'ctt-green';
      }
    } else {
      burnLeft = \`同窗口有效样本跨度 \${f.currentWindowSampleSpanMinutes || 0} 分钟（Δ\${f.currentWindowDeltaPct || 0}%）\`;
      burnRight = '有效增量跨度不足，暂不预测触顶';
    }

    const fullValText = f.confidence === 'insufficient'
      ? '积累中'
      : (f.costCoverageIncomplete ? '部分模型未定价' : fmtMoney(f.estimatedFullUsd));
    const fullTokText = f.confidence === 'insufficient'
      ? '需本机 ≥8 步且 Δ≥5%'
      : (f.estimatedFullTokens != null ? ('本机折算约 ' + fmtTokens(f.estimatedFullTokens) + ' Token') : '—');

    const remValText = expired
      ? '等待更新'
      : exhausted
        ? fmtMoney(0)
        : (f.confidence === 'insufficient'
            ? '积累中'
            : (f.costCoverageIncomplete ? '仅估算 Token' : fmtMoney(f.remainingUsd)));
    const remTokText = expired
      ? '同步新周期百分比后重算'
      : (f.confidence === 'insufficient'
          ? '按近期本机日志积累样本后展示'
          : (f.remainingTokens != null
              ? ('约 ' + fmtTokens(f.remainingTokens) + ' Token' + (f.remainingSteps != null ? ' · ~' + f.remainingSteps + ' 步调用' : ''))
              : '—'));

    return \`
      <div class="ctt-card">
        <div class="ctt-q-top">
          <div>
            <div style="font-size:12px;color:var(--text-muted);">\${esc(labelFull)}限额（\${esc(roleTag)}）</div>
            <div style="font-size:21px;font-weight:700;margin:3px 0;">\${headline}</div>
            <div style="font-size:11.5px;color:var(--text-secondary);">\${subLine}</div>
          </div>
          <div class="ctt-ring-box">
            <svg width="80" height="80" viewBox="0 0 84 84">
              <circle cx="42" cy="42" r="34" fill="none" stroke="var(--bg-subtle)" stroke-width="8" />
              <circle cx="42" cy="42" r="34" fill="none" stroke="\${ringStroke}" stroke-width="8"
                stroke-linecap="round" stroke-dasharray="213.6" stroke-dashoffset="\${off}" transform="rotate(-90 42 42)" />
            </svg>
            <div class="ctt-ring-label">\${fmtRemainingQuota(win)}<span>\${expired ? '已过期' : '剩余'}</span></div>
          </div>
        </div>

        <div class="ctt-pace">
          <div class="ctt-pace-fill" style="width:\${rem ?? 0}%;background:\${ringStroke};"></div>
          \${live && !win.resetUnknown && win.timeProgressPct != null ? \`<div class="ctt-pace-mark" style="left:\${100 - win.timeProgressPct}%;" title="按时间进度的参考剩余 \${100 - win.timeProgressPct}%"></div>\` : ''}
        </div>
        <div style="display:flex;justify-content:space-between;font-size:11px;color:var(--text-muted);margin-top:6px;">
          <span>剩余 0%</span>
          <span class="\${expired || exhausted ? 'ctt-amber' : (win?.paceDeltaPct != null && win.paceDeltaPct < 0 ? 'ctt-amber' : 'ctt-green')}">\${paceHint}</span>
          <span>剩余 100%</span>
        </div>

        <div class="ctt-forecast">
          <div class="ctt-f-head">
            <span>\${esc(labelFull)}总额度折算预测</span>
            <span class="ctt-conf \${confCls}">\${confLabel}\${obsMeta}</span>
          </div>
          <div class="ctt-f-grid">
            <div>
              <div class="ctt-f-label">推算 100% 满额 API 参考价</div>
              <div class="ctt-f-val">\${fullValText}</div>
              <div class="ctt-f-sub">\${fullTokText}</div>
            </div>
            <div>
              <div class="ctt-f-label">预计剩余本机可用量</div>
              <div class="ctt-f-val" style="color:\${ringStroke};">\${remValText}</div>
              <div class="ctt-f-sub">\${remTokText}</div>
            </div>
          </div>
          <div class="ctt-f-note">
            <span>\${burnLeft}</span>
            <strong class="\${burnCls}">\${burnRight}</strong>
          </div>
        </div>
      </div>
    \`;
  }

  function updateSpeedInspector(idx) {
    const geo = ui.lastSpeedGeo || [];
    const detailEl = $('#cttSpdDetail');
    if (!detailEl) return;
    if (!geo.length) {
      detailEl.innerHTML = '<div style="color:var(--text-muted);text-align:center;">暂无速率明细（移动或点击曲线节点可查看各时间段速率）</div>';
      return;
    }
    const safeIdx = (idx >= 0 && idx < geo.length) ? idx : (geo.length - 1);
    ui.selectedSpeedIdx = safeIdx;
    const pt = geo[safeIdx];
    const h = pt.step;

    const cross = $('#cttSpdCross');
    const dotT = $('#cttSpdActTps');
    const dotC = $('#cttSpdActCache');
    if (cross) {
      cross.setAttribute('x1', pt.x);
      cross.setAttribute('x2', pt.x);
      cross.style.display = '';
    }
    if (dotT) {
      dotT.setAttribute('cx', pt.x);
      dotT.setAttribute('cy', pt.yTps);
      dotT.style.display = '';
    }
    if (dotC) {
      dotC.setAttribute('cx', pt.x);
      dotC.setAttribute('cy', pt.yCache);
      dotC.style.display = '';
    }

    const srcTag = h.method === 'logs_sqlite' ? 'SQLite 精测' : '日志估算';
    const ttftName = h.ttftType === 'first_visible_token' ? '首字耗时' : '首响估算';
    const isLatest = safeIdx === geo.length - 1;
    detailEl.innerHTML = \`
      <div class="ctt-spd-detail-head">
        <span><strong>\${fmtTimeHms(h.tsMs)}</strong> · 第 \${safeIdx + 1}/\${geo.length} 步\${isLatest ? '（最新）' : ''}</span>
        <span>\${srcTag}</span>
      </div>
      <div class="ctt-pop-grid">
        <div class="ctt-pop-row"><span class="ctt-legend"><i class="ctt-dot" style="background:var(--accent)"></i>输出速率</span><strong>\${h.tps > 0 ? h.tps.toFixed(1) + ' tok/s' : '--'}</strong></div>
        <div class="ctt-pop-row"><span class="ctt-legend"><i class="ctt-dot" style="background:var(--green)"></i>缓存命中</span><strong>\${Number.isFinite(h.cacheHitPct) ? h.cacheHitPct.toFixed(1) + '%' : '--'}</strong></div>
        <div class="ctt-pop-row"><span class="ctt-legend">\${ttftName}</span><strong>\${h.ttftMs > 0 ? (h.ttftMs / 1000).toFixed(2) + ' s' : '--'}</strong></div>
        <div class="ctt-pop-row"><span class="ctt-legend">输出 / 耗时</span><strong>\${fmtTokens(h.output || 0)} · \${h.durationMs > 0 ? (h.durationMs / 1000).toFixed(1) + 's' : '--'}</strong></div>
      </div>
    \`;
  }

  function updateQuotaInspector(idx) {
    const timeline = ui.quotaChartTimeline || [];
    const bar = $('#cttQuotaHoverBar');
    if (!bar) return;
    if (!timeline.length) {
      bar.innerHTML = '<span>悬停曲线可查看各时间点剩余额度</span>';
      return;
    }
    const safeIdx = (idx >= 0 && idx < timeline.length) ? idx : (timeline.length - 1);
    ui.quotaHoverIdx = safeIdx;
    const item = timeline[safeIdx];
    const pLabel = ui.state?.quota?.primary?.labelShort || '5h';
    const sLabel = ui.state?.quota?.secondary?.labelShort || '7d';

    const cross = $('#cttQuotaCross');
    const dotP = $('#cttQuotaDotP');
    const dotS = $('#cttQuotaDotS');
    if (cross) {
      cross.setAttribute('x1', item.x);
      cross.setAttribute('x2', item.x);
      cross.style.display = '';
    }
    if (dotP) {
      if (item.pY != null) {
        dotP.setAttribute('cx', item.x);
        dotP.setAttribute('cy', item.pY);
        dotP.style.display = '';
      } else {
        dotP.style.display = 'none';
      }
    }
    if (dotS) {
      if (item.sY != null) {
        dotS.setAttribute('cx', item.x);
        dotS.setAttribute('cy', item.sY);
        dotS.style.display = '';
      } else {
        dotS.style.display = 'none';
      }
    }

    const pText = item.pRem != null ? \`<strong class="ctt-green">\${esc(pLabel)} 剩余 \${item.pRem.toFixed(1)}%</strong> <span style="color:var(--text-muted);">(已用 \${item.pUsed.toFixed(1)}%)</span>\` : \`<span style="color:var(--text-muted);">\${esc(pLabel)} --</span>\`;
    const sText = item.sRem != null ? \`<strong class="ctt-accent">\${esc(sLabel)} 剩余 \${item.sRem.toFixed(1)}%</strong> <span style="color:var(--text-muted);">(已用 \${item.sUsed.toFixed(1)}%)</span>\` : \`<span style="color:var(--text-muted);">\${esc(sLabel)} --</span>\`;
    const hint = safeIdx === timeline.length - 1 ? '（最新采样 · 移动鼠标查看历史节点）' : '';
    bar.innerHTML = \`
      <span><strong>\${fmtDateTimeShort(item.tsMs)}</strong> <span style="color:var(--text-muted);font-size:11px;">\${hint}</span></span>
      <span style="display:flex;gap:12px;flex-wrap:wrap;"><span>\${pText}</span><span>\${sText}</span></span>
    \`;
  }

  function renderQuotaTab({ fromPoll = false } = {}) {
    const q = ui.state?.quota;
    if (!q) return;
    if (fromPoll && $('#cttQuotaSvg')?.matches?.(':hover')) return;

    const nowMs = Date.now();
    const mode = ui.quotaChartMode || 'compact';
    const rangeCutoff = mode === '24h' ? (nowMs - 24 * 3_600_000) : 0;
    const filterSegs = (segs) => (segs || [])
      .map((seg) => (rangeCutoff > 0 ? seg.filter((p) => p.tsMs >= rangeCutoff) : seg))
      .filter((seg) => seg.length > 0);

    const pSegs = filterSegs(q.curve?.primarySegments);
    const sSegs = filterSegs(q.curve?.secondarySegments);
    const allPts = [];
    for (const seg of pSegs) for (const pt of seg) allPts.push(pt);
    for (const seg of sSegs) for (const pt of seg) allPts.push(pt);

    const plotLeft = 38;
    const plotRight = 804;
    const plotW = plotRight - plotLeft; // 766
    const topY = 18;
    const botY = 122;
    const plotH = botY - topY; // 104
    const mapY = (usedPct) => Number((botY - (1 - Math.max(0, Math.min(100, usedPct)) / 100) * plotH).toFixed(1));

    let pSvg = '';
    let sSvg = '';
    let gapsSvg = '';
    let resetsSvg = '';
    let ticksSvg = '';
    let hitRectsSvg = '';
    const timeline = [];

    if (allPts.length >= 2) {
      const sortedTs = Array.from(new Set(allPts.map((p) => p.tsMs))).sort((a, b) => a - b);
      let mapX;
      const gapMarkers = [];
      const xTicks = [];

      if (mode === 'compact') {
        // 紧凑视图：将 >90 分钟的夜间/离线空档压缩为清爽窄隔断，保留真实活跃段的完整展开比例
        const IDLE_COMPRESS_MS = 90 * 60_000;
        const clusters = [];
        let cur = { start: sortedTs[0], end: sortedTs[0] };
        for (let i = 1; i < sortedTs.length; i++) {
          if (sortedTs[i] - cur.end > IDLE_COMPRESS_MS) {
            clusters.push(cur);
            cur = { start: sortedTs[i], end: sortedTs[i] };
          } else {
            cur.end = sortedTs[i];
          }
        }
        clusters.push(cur);

        const gapCount = Math.max(0, clusters.length - 1);
        const gapWidth = gapCount > 0 ? Math.min(34, Math.max(20, Math.floor(140 / gapCount))) : 0;
        const availW = Math.max(120, plotW - gapCount * gapWidth);
        const MIN_CLUSTER_MS = 18 * 60_000;
        const weights = clusters.map((c) => Math.max(MIN_CLUSTER_MS, c.end - c.start));
        const totalWeight = weights.reduce((a, b) => a + b, 0);

        let cursorX = plotLeft;
        const layout = clusters.map((c, idx) => {
          const w = (weights[idx] / totalWeight) * availW;
          const x0 = cursorX;
          const x1 = x0 + w;
          cursorX = x1;
          if (idx < clusters.length - 1) {
            const gapMs = clusters[idx + 1].start - c.end;
            gapMarkers.push({ x0: cursorX, x1: cursorX + gapWidth, gapMs });
            cursorX += gapWidth;
          }
          return { ...c, x0, x1 };
        });

        mapX = (ts) => {
          for (const c of layout) {
            if (ts <= c.end) {
              const span = c.end - c.start;
              if (span <= 0) return Number(((c.x0 + c.x1) / 2).toFixed(1));
              const ratio = Math.max(0, Math.min(1, (ts - c.start) / span));
              return Number((c.x0 + ratio * (c.x1 - c.x0)).toFixed(1));
            }
          }
          const last = layout[layout.length - 1];
          return Number(last.x1.toFixed(1));
        };

        for (const c of layout) {
          const cx = (c.x0 + c.x1) / 2;
          if (c.x1 - c.x0 >= 66) {
            xTicks.push({ x: cx, anchor: 'middle', label: fmtDateTimeShort(c.start) });
          } else if (layout.length <= 5) {
            xTicks.push({ x: cx, anchor: 'middle', label: fmtTimeHms(c.start).slice(0, 5) });
          }
        }
        if (xTicks.length === 0) {
          xTicks.push({ x: plotLeft, anchor: 'start', label: fmtDateTimeShort(sortedTs[0]) });
          xTicks.push({ x: plotRight, anchor: 'end', label: fmtDateTimeShort(sortedTs[sortedTs.length - 1]) });
        }

        gapsSvg = gapMarkers.map((g) => {
          const hrs = Math.round((g.gapMs / 3_600_000) * 10) / 10;
          const lbl = hrs >= 1 ? (hrs + 'h') : (Math.round(g.gapMs / 60_000) + 'm');
          const mid = ((g.x0 + g.x1) / 2).toFixed(1);
          return \`
            <rect x="\${g.x0.toFixed(1)}" y="\${topY}" width="\${(g.x1 - g.x0).toFixed(1)}" height="\${plotH}" fill="var(--bg-subtle)" opacity="0.82" />
            <line x1="\${mid}" y1="\${topY}" x2="\${mid}" y2="\${botY}" stroke="var(--border-strong)" stroke-dasharray="2 3" />
            <text x="\${mid}" y="\${botY - 6}" font-size="9" fill="var(--text-muted)" text-anchor="middle">休眠 \${lbl}</text>
          \`;
        }).join('');
      } else {
        const minT = sortedTs[0];
        const maxT = sortedTs[sortedTs.length - 1];
        const span = Math.max(60_000, maxT - minT);
        mapX = (ts) => Number((plotLeft + ((ts - minT) / span) * plotW).toFixed(1));
        const tickCount = 4;
        for (let i = 0; i <= tickCount; i++) {
          const ratio = i / tickCount;
          const tVal = minT + span * ratio;
          xTicks.push({
            x: plotLeft + plotW * ratio,
            anchor: i === 0 ? 'start' : (i === tickCount ? 'end' : 'middle'),
            label: fmtDateTimeShort(tVal)
          });
        }
      }

      ticksSvg = xTicks.map((tk) =>
        \`<text x="\${tk.x.toFixed(1)}" y="142" font-size="10" fill="var(--text-muted)" text-anchor="\${tk.anchor}">\${esc(tk.label)}</text>\`
      ).join('');

      // 识别 5h 重置分界线
      const resetXs = [];
      for (let i = 1; i < pSegs.length; i++) {
        const prevLast = pSegs[i - 1][pSegs[i - 1].length - 1];
        const nextFirst = pSegs[i][0];
        if (prevLast.resetsAtMs > 0 && nextFirst.resetsAtMs > 0 && Math.abs(prevLast.resetsAtMs - nextFirst.resetsAtMs) > 120_000 && !(prevLast.pct === 0 && nextFirst.pct === 0)) {
          const rx = mapX(nextFirst.tsMs);
          if (resetXs.every((x) => Math.abs(x - rx) > 26)) resetXs.push(rx);
        }
      }
      resetsSvg = resetXs.map((rx) => \`
        <line x1="\${rx}" y1="\${topY}" x2="\${rx}" y2="\${botY}" stroke="var(--amber)" stroke-width="1" stroke-dasharray="3 3" opacity="0.7" />
        <text x="\${rx}" y="\${topY - 4}" font-size="9" fill="var(--amber)" text-anchor="middle">↺重置</text>
      \`).join('');

      const renderRichSegs = (segs, strokeColor, gradId, width) => segs.map((seg) => {
        if (seg.length === 1) {
          const x = mapX(seg[0].tsMs);
          const y = mapY(seg[0].pct);
          return \`<circle cx="\${x}" cy="\${y}" r="3.4" fill="\${strokeColor}" stroke="var(--bg-surface)" stroke-width="1.4" />\`;
        }
        const coords = seg.map((p) => ({ x: mapX(p.tsMs), y: mapY(p.pct) }));
        const linePts = coords.map((c) => c.x + ',' + c.y).join(' ');
        const areaD = 'M' + coords[0].x + ',' + botY + ' ' + coords.map((c) => 'L' + c.x + ',' + c.y).join(' ') + ' L' + coords[coords.length - 1].x + ',' + botY + ' Z';
        const firstC = coords[0];
        const lastC = coords[coords.length - 1];
        return \`
          <path d="\${areaD}" fill="url(#\${gradId})" />
          <polyline fill="none" stroke="\${strokeColor}" stroke-width="\${width}" stroke-linecap="round" stroke-linejoin="round" points="\${linePts}" />
          <circle cx="\${firstC.x}" cy="\${firstC.y}" r="2.2" fill="\${strokeColor}" />
          <circle cx="\${lastC.x}" cy="\${lastC.y}" r="2.5" fill="\${strokeColor}" />
        \`;
      }).join('');

      sSvg = renderRichSegs(sSegs, 'var(--accent)', 'cttQuotaGradS', '2.2');
      pSvg = renderRichSegs(pSegs, 'var(--green)', 'cttQuotaGradP', '2.1');

      // 合并统一时间轴索引用于鼠标悬停查看任意时间点的 5h & 7d 剩余%
      const byTs = new Map();
      for (const seg of pSegs) {
        for (const p of seg) {
          const e = byTs.get(p.tsMs) || { tsMs: p.tsMs, pUsed: null, sUsed: null };
          e.pUsed = p.pct;
          byTs.set(p.tsMs, e);
        }
      }
      for (const seg of sSegs) {
        for (const p of seg) {
          const e = byTs.get(p.tsMs) || { tsMs: p.tsMs, pUsed: null, sUsed: null };
          e.sUsed = p.pct;
          byTs.set(p.tsMs, e);
        }
      }
      const unified = Array.from(byTs.values()).sort((a, b) => a.tsMs - b.tsMs);
      for (const u of unified) {
        timeline.push({
          tsMs: u.tsMs,
          x: mapX(u.tsMs),
          pUsed: u.pUsed,
          pRem: u.pUsed != null ? Math.max(0, 100 - u.pUsed) : null,
          pY: u.pUsed != null ? mapY(u.pUsed) : null,
          sUsed: u.sUsed,
          sRem: u.sUsed != null ? Math.max(0, 100 - u.sUsed) : null,
          sY: u.sUsed != null ? mapY(u.sUsed) : null
        });
      }

      hitRectsSvg = timeline.map((pt, i) => {
        const prevX = i === 0 ? plotLeft : (timeline[i - 1].x + pt.x) / 2;
        const nextX = i === timeline.length - 1 ? plotRight : (pt.x + timeline[i + 1].x) / 2;
        const w = Math.max(4, nextX - prevX);
        return \`<rect x="\${prevX.toFixed(1)}" y="\${topY}" width="\${w.toFixed(1)}" height="\${plotH}" fill="transparent" style="cursor:crosshair;" data-quota-idx="\${i}" />\`;
      }).join('');
    }
    ui.quotaChartTimeline = timeline;

    const quotaGroupSelector = (q.buckets || []).length > 1
      ? \`
        <div class="ctt-seg" data-seg="limitId" role="group" aria-label="额度组">
          \${q.buckets.map((b) => \`
            <button class="\${q.activeLimitId === b.limitId ? 'active' : ''}" data-val="\${esc(b.limitId)}" aria-pressed="\${q.activeLimitId === b.limitId}">
              \${esc(quotaGroupLabel(b.limitId, b.limitName))}
            </button>
          \`).join('')}
        </div>
      \`
      : '';

    const refreshNoticeHtml = ui.quotaRefreshNotice
      ? \`<span class="ctt-notice \${ui.quotaRefreshNotice.type}">\${esc(ui.quotaRefreshNotice.text)}</span>\`
      : '';

    const pLabel = q.primary?.labelShort || '5h';
    const sLabel = q.secondary?.labelShort || '7d';

    $('#ctt-panel-quota').innerHTML = \`
      <div class="ctt-row">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <strong style="font-size:13.5px;">额度监测与总额度预测</strong>
          \${quotaGroupSelector}
          <span style="font-size:11.5px;color:var(--text-muted);">最后有效采样：\${q.observedAtMs ? fmtDateTimeShort(q.observedAtMs) : '暂无'}</span>
        </div>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          \${refreshNoticeHtml}
          <button class="ctt-btn" id="cttSyncQuotaBtn">\${ui.syncingQuota ? '查询中...' : '↻ 立即查询实时额度'}</button>
        </div>
      </div>

      <div class="ctt-quota-grid">
        \${renderForecastCard('Primary', q.primary, 'var(--green)', false)}
        \${renderForecastCard('Secondary', q.secondary, 'var(--accent)', true)}
      </div>

      <div class="ctt-card">
        <div class="ctt-sec-title" style="flex-wrap:wrap;gap:8px;">
          <span>本地额度剩余趋势（跨重置点与休眠自动断线）</span>
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <span class="ctt-sec-hint">
              <i class="ctt-dot" style="background:var(--green);margin-right:3px;"></i>\${esc(pLabel)} 剩余%
              <i class="ctt-dot" style="background:var(--accent);margin:0 3px 0 8px;"></i>\${esc(sLabel)} 剩余%
            </span>
            <div class="ctt-seg" data-seg="quotaChartMode">
              <button class="\${mode === 'compact' ? 'active' : ''}" data-val="compact" title="自动压缩夜间/离线空档">紧凑去空白</button>
              <button class="\${mode === '24h' ? 'active' : ''}" data-val="24h">近 24h</button>
              <button class="\${mode === '48h' ? 'active' : ''}" data-val="48h">近 48h</button>
            </div>
          </div>
        </div>
        <div class="ctt-quota-hover-bar" id="cttQuotaHoverBar"></div>
        \${allPts.length >= 2 ? \`
          <svg id="cttQuotaSvg" width="100%" height="150" viewBox="0 0 820 150" style="display:block;">
            <defs>
              <linearGradient id="cttQuotaGradP" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="var(--green)" stop-opacity="0.22" />
                <stop offset="100%" stop-color="var(--green)" stop-opacity="0.02" />
              </linearGradient>
              <linearGradient id="cttQuotaGradS" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.18" />
                <stop offset="100%" stop-color="var(--accent)" stop-opacity="0.01" />
              </linearGradient>
            </defs>
            <line x1="\${plotLeft}" y1="\${topY}" x2="\${plotRight}" y2="\${topY}" stroke="var(--border)" stroke-dasharray="3 3" />
            <line x1="\${plotLeft}" y1="\${topY + plotH / 2}" x2="\${plotRight}" y2="\${topY + plotH / 2}" stroke="var(--border)" stroke-dasharray="3 3" />
            <line x1="\${plotLeft}" y1="\${botY}" x2="\${plotRight}" y2="\${botY}" stroke="var(--border)" />
            <text x="6" y="\${topY + 4}" font-size="10" fill="var(--text-muted)">100%</text>
            <text x="12" y="\${topY + plotH / 2 + 4}" font-size="10" fill="var(--text-muted)">50%</text>
            <text x="18" y="\${botY + 4}" font-size="10" fill="var(--text-muted)">0%</text>
            \${gapsSvg}
            \${resetsSvg}
            \${sSvg}
            \${pSvg}
            <line id="cttQuotaCross" x1="0" y1="\${topY}" x2="0" y2="\${botY}" stroke="var(--text-muted)" stroke-width="1" stroke-dasharray="2 2" style="display:none;" />
            <circle id="cttQuotaDotS" cx="0" cy="0" r="4" fill="var(--accent)" stroke="var(--bg-surface)" stroke-width="1.6" style="display:none;" />
            <circle id="cttQuotaDotP" cx="0" cy="0" r="4.2" fill="var(--green)" stroke="var(--bg-surface)" stroke-width="1.6" style="display:none;" />
            \${ticksSvg}
            \${hitRectsSvg}
          </svg>
        \` : '<div style="text-align:center;color:var(--text-muted);padding:22px;font-size:12px;">当前时间范围有效采样点不足 2 个，使用 Codex 或点击右上角主动查询后自动绘制趋势图。</div>'}
      </div>

      <div class="ctt-card-soft" style="font-size:11.5px;color:var(--text-secondary);">
        <strong>口径说明：</strong>预测容量仅根据<strong>本机近期日志在同重置窗口内观测到的模型调用步数</strong>与当前 API 参考价目表折算；若同一账号同时在其他设备或网页/云端消耗额度，官方百分比会包含外部消耗，本机仅对可对齐区间进行反推。
      </div>
    \`;
    updateQuotaInspector(timeline.length - 1);
  }

  function renderPricingTab() {
    const pricing = ui.state?.pricing;
    const models = pricing?.models || [];
    const officialPricingUrl = 'https://developers.openai.com/api/docs/pricing';
    const formatRate = (rate) => Number.isFinite(rate) ? String(rate) : '—';
    const rowsHtml = models.map((model) => {
      const rates = model.officialPricing;
      const published = [rates?.input, rates?.cached, rates?.output].some(Number.isFinite);
      const modelSourceUrl = typeof rates?.sourceUrl === 'string' && rates.sourceUrl.startsWith('https://developers.openai.com/api/docs/')
        ? rates.sourceUrl
        : officialPricingUrl;
      const source = published
        ? \`<a class="ctt-tag ref" href="\${esc(modelSourceUrl)}" target="_blank" rel="noopener noreferrer" aria-label="查看 \${esc(model.id)} 的官方单价">官方 ↗</a>\`
        : '<span class="ctt-tag unpriced">暂无官网价</span>';

      return \`
        <tr>
          <td><span class="ctt-model-code">\${esc(model.id)}</span>\${source}</td>
          <td class="num">\${formatRate(rates?.input)}</td>
          <td class="num">\${formatRate(rates?.cached)}</td>
          <td class="num">\${formatRate(rates?.output)}</td>
        </tr>
      \`;
    }).join('') || '<tr><td colspan="4" style="text-align:center;color:var(--text-muted);">暂无模型记录</td></tr>';

    $('#ctt-panel-pricing').innerHTML = \`
      <div class="ctt-row">
        <div>
          <strong style="font-size:13.5px;">官方 API 单价（Standard 短上下文 · USD / 百万 Token）</strong>
          \${pricing?.meta?.updatedAt ? \`<div style="font-size:11.5px;color:var(--text-muted);">核对于 \${esc(pricing.meta.updatedAt)}</div>\` : ''}
        </div>
        <a class="ctt-accent" href="\${officialPricingUrl}" target="_blank" rel="noopener noreferrer">OpenAI 官方价目表 ↗</a>
      </div>

      <div class="ctt-card">
        <table class="ctt-table">
          <thead>
            <tr>
              <th scope="col">模型</th>
              <th scope="col" class="num">输入</th>
              <th scope="col" class="num">缓存输入</th>
              <th scope="col" class="num">输出</th>
            </tr>
          </thead>
          <tbody>\${rowsHtml}</tbody>
        </table>
      </div>
    \`;
  }

  function renderSettingsTab() {
    const s = getSettings();
    const st = ui.state?.status || {};
    const cdp = st.cdp || {};
    const sq = st.sqlite || {};
    const cssVal = ui.cssDirty && ui.cssDraft !== null ? ui.cssDraft : (ui.state?.customCssRaw || '');

    const cssNoticeHtml = ui.cssNotice
      ? \`<span class="ctt-notice \${ui.cssNotice.type}" id="cttCssStatus">\${esc(ui.cssNotice.text)}</span>\`
      : (ui.cssDirty
          ? '<span class="ctt-notice warn" id="cttCssStatus">CSS 有未保存草稿</span>'
          : '<span id="cttCssStatus"></span>');
    const setNoticeHtml = ui.settingsNotice
      ? \`<div class="ctt-notice \${ui.settingsNotice.type}">\${esc(ui.settingsNotice.text)}</div>\`
      : '';

    const fmtDbDiag = (d) => {
      if (!d) return '未检测';
      if (!d.exists) return \`\${d.file || 'db'} (文件不存在)\`;
      if (d.ok === false) return \`\${d.file} (读取异常: \${d.lastError || 'unknown'})\`;
      return \`\${d.file} (\${d.driver || sq.preferredDriver || 'ok'})\`;
    };

    $('#ctt-panel-settings').innerHTML = \`
      \${setNoticeHtml}
      <div class="ctt-settings">
        <div class="ctt-set-item">
          <div>
            <div class="ctt-set-title">启用对话框底部 HUD 状态条（默认开启）</div>
            <div class="ctt-set-desc">关闭后仅隐藏输入框下方遥测条；随时可点<strong>最左侧图标栏「TT」</strong>、按 <code>Alt+Shift+T</code> 或打开本机独立页。</div>
          </div>
          <label class="ctt-switch"><input type="checkbox" data-setting="hudEnabled" \${s.hudEnabled ? 'checked' : ''} /><span class="ctt-slider"></span></label>
        </div>

        <div class="ctt-set-item">
          <div>
            <div class="ctt-set-title">底栏显示模块</div>
            <div class="ctt-set-desc">按需开关输入框下方的独立胶囊</div>
          </div>
          <div style="display:flex;gap:12px;font-size:12px;flex-wrap:wrap;">
            <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" data-setting="showContext" \${s.showContext ? 'checked' : ''} /> 上下文</label>
            <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" data-setting="showSpeed" \${s.showSpeed ? 'checked' : ''} /> 速率</label>
            <label style="display:flex;align-items:center;gap:4px;cursor:pointer;"><input type="checkbox" data-setting="showQuota" \${s.showQuota ? 'checked' : ''} /> 额度</label>
          </div>
        </div>

        <div class="ctt-set-item">
          <div>
            <div class="ctt-set-title">显示币种、单位与主题</div>
            <div class="ctt-set-desc">即时同步到所有页签和底栏悬浮窗</div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <div class="ctt-seg" data-seg="currency">
              <button class="\${s.currency === 'USD' ? 'active' : ''}" data-val="USD">USD ($)</button>
              <button class="\${s.currency === 'CNY' ? 'active' : ''}" data-val="CNY">CNY (¥)</button>
            </div>
            <div class="ctt-seg" data-seg="tokenUnit">
              <button class="\${s.tokenUnit === 'intl' ? 'active' : ''}" data-val="intl">K / M</button>
              <button class="\${s.tokenUnit === 'zh' ? 'active' : ''}" data-val="zh">万 / 亿</button>
            </div>
            <div class="ctt-seg" data-seg="themeOverride">
              <button class="\${s.themeOverride === 'auto' ? 'active' : ''}" data-val="auto">自动</button>
              <button class="\${s.themeOverride === 'light' ? 'active' : ''}" data-val="light">浅色</button>
              <button class="\${s.themeOverride === 'dark' ? 'active' : ''}" data-val="dark">深色</button>
            </div>
          </div>
        </div>

        <div class="ctt-set-item">
          <div>
            <div class="ctt-set-title">紧凑聊天排版（默认关闭）</div>
            <div class="ctt-set-desc">适度收紧对话段落行高，一屏显示更多代码与日志</div>
          </div>
          <label class="ctt-switch"><input type="checkbox" data-setting="compactLayout" \${s.compactLayout ? 'checked' : ''} /><span class="ctt-slider"></span></label>
        </div>

        <div class="ctt-set-item">
          <div>
            <div class="ctt-set-title">合并统计 CLI 与 VS Code 扩展用量</div>
            <div class="ctt-set-desc">汇总 ~/.codex/sessions 中来自非桌面端的记录</div>
          </div>
          <label class="ctt-switch"><input type="checkbox" data-setting="mergeCliSources" \${s.mergeCliSources ? 'checked' : ''} /><span class="ctt-slider"></span></label>
        </div>

        <div class="ctt-set-item" style="flex-direction:column;align-items:stretch;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div>
              <div class="ctt-set-title">自定义 CSS 热重载（默认关闭 · 上限 128KB）</div>
              <div class="ctt-set-desc">保存至 ~/.config/codex-tokentools/custom.css（保存中继续输入亦不会丢失新草稿）</div>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              \${cssNoticeHtml}
              <button class="ctt-btn primary" id="cttSaveCssBtn">保存 CSS</button>
              <label class="ctt-switch"><input type="checkbox" data-setting="customCssEnabled" \${s.customCssEnabled ? 'checked' : ''} /><span class="ctt-slider"></span></label>
            </div>
          </div>
          <textarea class="ctt-textarea" id="cttCssEditor" spellcheck="false">\${esc(cssVal)}</textarea>
        </div>
      </div>

      <div class="ctt-card-soft" style="font-size:11.5px;color:var(--text-secondary);display:flex;flex-direction:column;gap:5px;">
        <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <strong>运行与数据源诊断</strong>
          <span style="font-family:var(--font-mono);">生命周期：\${(st.lifecycleMode || INIT_LIFECYCLE) === 'desktop-managed' ? '桌面托管模式（随 Codex 退出，网页打开时保持在线）' : '独立常驻守护进程'}</span>
        </div>
        <div style="font-family:var(--font-mono);color:var(--text-muted);">
          CDP 端口 127.0.0.1:\${st.cdpPort || 19229} → 发现窗口 \${cdp.targetsFound ?? 0} · 通道已连 \${cdp.wsConnected ?? 0} · HUD 已挂载 \${cdp.hudMounted ?? 0}\${cdp.lastError ? (' · 最近错误: ' + esc(cdp.lastError)) : ''}
        </div>
        <div style="font-family:var(--font-mono);color:var(--text-muted);">
          SQLite 数据源 → 状态库: \${esc(fmtDbDiag(sq.stateDb))} · 日志库: \${esc(fmtDbDiag(sq.logsDb))}
        </div>
      </div>
    \`;
  }

  function hasFocusInside(selector) {
    const active = shadow.activeElement;
    if (!active) return false;
    const container = $(selector);
    return Boolean(container && container.contains(active));
  }

  function renderActiveTab({ fromPoll = false } = {}) {
    if (!ui.state) return;
    if (ui.tab === 'overview') {
      renderOverviewTab();
    } else if (ui.tab === 'quota') {
      renderQuotaTab({ fromPoll });
    } else if (ui.tab === 'pricing') {
      if (fromPoll && hasFocusInside('#ctt-panel-pricing')) return;
      renderPricingTab();
    } else if (ui.tab === 'settings') {
      if (fromPoll && (ui.cssDirty || hasFocusInside('#ctt-panel-settings'))) return;
      renderSettingsTab();
    }
  }

  function switchTab(tab) {
    ui.tab = tab;
    $$('.ctt-tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    $$('.ctt-panel').forEach((p) => p.classList.toggle('active', p.id === 'ctt-panel-' + tab));
    renderActiveTab({ fromPoll: false });
  }

  // ===== 会话切换感知与单聊天单在途请求（避免慢响应自饿死，也杜绝切聊天串台） =====
  function syncContextEpoch() {
    const hint = detectActiveContextHint();
    if (hint.key !== ui.activeContextKey) {
      ui.activeContextKey = hint.key;
      ui.contextEpoch += 1;
      ui.inFlightTelemetryEpoch = -1;
      ui.inFlightStateEpoch = -1;
      if (ui.state) {
        ui.state.current = {
          threadId: null,
          title: '',
          model: '',
          isBlank: hint.isBlank,
          matched: false,
          matchStatus: hint.isBlank ? 'blank' : 'unmatched',
          context: null,
          speed: { tps: 0, ttftMs: 0, ttftType: 'none', lastDurationMs: 0, isStreaming: false, activityState: 'idle', method: 'none', history: [] }
        };
        renderHud();
      }
      return { changed: true, hint, epoch: ui.contextEpoch };
    }
    return { changed: false, hint, epoch: ui.contextEpoch };
  }

  async function pollHudTelemetry() {
    const { hint, epoch } = syncContextEpoch();
    // 同一会话若已有在途遥测请求，则跳过本轮，绝不用新序号把慢请求饿死
    if (ui.inFlightTelemetryEpoch === epoch) return;
    ui.inFlightTelemetryEpoch = epoch;

    const qs = new URLSearchParams({
      threadId: hint.threadId,
      title: hint.title,
      isBlank: hint.isBlank ? '1' : '0',
      strict: hint.strict ? '1' : '0',
      limitId: ui.selectedLimitId
    });

    try {
      const tele = await apiCall('GET', '/api/telemetry?' + qs.toString());
      if (epoch !== ui.contextEpoch) return; // 切换会话前发出的旧请求直接丢弃

      ui.backendOnline = true;
      ui.lastSyncOkMs = Date.now();
      ui.lastSyncError = '';

      if (!ui.state) {
        ui.state = {
          version: tele.version,
          settings: tele.settings,
          customCss: tele.customCss,
          current: tele.current,
          quotaSummary: tele.quotaSummary,
          status: tele.status
        };
      } else {
        ui.state.settings = tele.settings;
        ui.state.customCss = tele.customCss;
        ui.state.current = tele.current;
        ui.state.quotaSummary = tele.quotaSummary;
        ui.state.status = tele.status;
        if (ui.state.quota && tele.quotaSummary) {
          ui.state.quota.activeLimitId = tele.quotaSummary.activeLimitId;
          ui.state.quota.buckets = tele.quotaSummary.buckets;
          ui.state.quota.planType = tele.quotaSummary.planType;
          ui.state.quota.observedAtMs = tele.quotaSummary.observedAtMs;
          ui.state.quota.primary = tele.quotaSummary.primary;
          ui.state.quota.secondary = tele.quotaSummary.secondary;
        }
      }
      applyHostStyles();
      renderHud();
    } catch (err) {
      if (epoch !== ui.contextEpoch) return;
      ui.backendOnline = false;
      ui.lastSyncError = err?.message || 'OFFLINE';
      renderHud();
    } finally {
      if (ui.inFlightTelemetryEpoch === epoch) {
        ui.inFlightTelemetryEpoch = -1;
      }
    }
  }

  async function refreshFullState({ force = false, fromPoll = false } = {}) {
    const { hint, epoch } = syncContextEpoch();
    if (fromPoll && ui.inFlightStateEpoch === epoch) return;
    ui.inFlightStateEpoch = epoch;

    const qs = new URLSearchParams({
      range: ui.range,
      source: ui.source,
      threadId: hint.threadId,
      title: hint.title,
      isBlank: hint.isBlank ? '1' : '0',
      strict: hint.strict ? '1' : '0',
      limitId: ui.selectedLimitId,
      force: force ? '1' : '0'
    });

    try {
      const nextState = await apiCall('GET', '/api/state?' + qs.toString());
      if (epoch !== ui.contextEpoch) return;

      ui.backendOnline = true;
      ui.lastSyncOkMs = Date.now();
      ui.lastSyncError = '';
      ui.state = nextState;
      applyHostStyles();
      renderHud();
      if (ui.open) renderActiveTab({ fromPoll });
    } catch (err) {
      if (epoch !== ui.contextEpoch) return;
      ui.backendOnline = false;
      ui.lastSyncError = err?.message || 'OFFLINE';
      renderHud();
    } finally {
      if (ui.inFlightStateEpoch === epoch) {
        ui.inFlightStateEpoch = -1;
      }
    }
  }

  // ===== 弹层焦点移入、Tab 焦点环限制与关闭焦点归还 =====
  function getModalFocusableElements() {
    const modal = $('#cttModal');
    if (!modal) return [];
    return Array.from(
      modal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')
    ).filter((el) => el.offsetParent !== null);
  }

  // ===== 底栏弹卡点击固定与外部点击收起 =====
  function setPinnedPopover(which) {
    const next = (which === 'ctx' || which === 'speed') ? which : null;
    if (ui.pinnedPopover === next) return;
    ui.pinnedPopover = next;
    ui.lastSpeedSig = '';
    $('#cttPillCtx')?.classList.toggle('is-pinned', next === 'ctx');
    $('#cttPillSpeed')?.classList.toggle('is-pinned', next === 'speed');
    renderHud();
  }

  function openPanel(tab = 'overview') {
    setPinnedPopover(null);
    if (!STANDALONE && !ui.open) {
      ui.lastHostFocusedEl = document.activeElement;
    }
    ui.open = true;
    const backdrop = $('#cttBackdrop');
    backdrop?.classList.add('open');
    switchTab(tab);
    refreshFullState({ force: false, fromPoll: false });
    if (!STANDALONE) {
      // 触发同步样式计算，确保 visibility: visible 立即生效以接收键盘焦点
      void backdrop?.offsetWidth;
      const focusFirstInModal = () => {
        const activeTabBtn = shadow.querySelector('.ctt-tab.active') || $('#cttCloseBtn');
        try { activeTabBtn?.focus?.({ preventScroll: true }); } catch { activeTabBtn?.focus?.(); }
      };
      focusFirstInModal();
      if (!shadow.activeElement) {
        requestAnimationFrame(focusFirstInModal);
      }
    }
  }

  function closePanel() {
    if (STANDALONE) return;
    ui.open = false;
    $('#cttBackdrop')?.classList.remove('open');
    const prev = ui.lastHostFocusedEl;
    ui.lastHostFocusedEl = null;
    if (prev && typeof prev.focus === 'function') {
      try { prev.focus(); } catch {}
    }
  }

  $('#cttRailBtn')?.addEventListener('click', () => ui.open ? closePanel() : openPanel(ui.tab));
  $('#cttHudOpenBtn')?.addEventListener('click', () => openPanel('overview'));
  $('#cttPillQuota')?.addEventListener('click', () => openPanel('quota'));
  $('#cttPillCtx')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-unpin-pop]')) {
      e.stopPropagation();
      setPinnedPopover(null);
      return;
    }
    if (e.target.closest('[data-pin-pop]')) {
      e.stopPropagation();
      setPinnedPopover('ctx');
      return;
    }
    // 点击已打开的弹卡正文区域时保持停留，仅点胶囊本身时切换固定/取消
    if (e.target.closest('#cttPopCtx')) return;
    setPinnedPopover(ui.pinnedPopover === 'ctx' ? null : 'ctx');
  });
  $('#cttPillSpeed')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-unpin-pop]')) {
      e.stopPropagation();
      setPinnedPopover(null);
      return;
    }
    if (e.target.closest('[data-pin-pop]')) {
      e.stopPropagation();
      setPinnedPopover('speed');
      return;
    }
    const spdHit = e.target.closest('[data-spd-idx]');
    if (spdHit) {
      e.stopPropagation();
      updateSpeedInspector(Number(spdHit.dataset.spdIdx));
      if (ui.pinnedPopover !== 'speed') setPinnedPopover('speed');
      return;
    }
    if (e.target.closest('#cttPopSpeed')) return;
    setPinnedPopover(ui.pinnedPopover === 'speed' ? null : 'speed');
  });
  $('#cttCloseBtn')?.addEventListener('click', closePanel);
  $('#cttRefreshBtn')?.addEventListener('click', () => refreshFullState({ force: true, fromPoll: false }));
  $('#cttBackdrop')?.addEventListener('click', (e) => { if (!STANDALONE && e.target === e.currentTarget) closePanel(); });

  $$('.ctt-tab').forEach((b) => b.addEventListener('click', () => switchTab(b.dataset.tab)));

  // 输入事件：按递增版本号记录 CSS 草稿
  scope.addEventListener('input', (e) => {
    const t = e.target;
    if (t.id === 'cttCssEditor') {
      ui.cssDraft = t.value;
      ui.cssDirty = true;
      ui.cssDraftVer += 1;
      ui.cssNotice = null;
      const stEl = $('#cttCssStatus');
      if (stEl) {
        if (t.value.length > CSS_MAX_CHARS) {
          stEl.className = 'ctt-notice err';
          stEl.textContent = \`已超出 128KB 上限（当前 \${t.value.length} 字符）\`;
        } else {
          stEl.className = 'ctt-notice warn';
          stEl.textContent = 'CSS 有未保存草稿';
        }
      }
    }
  });

  scope.addEventListener('click', async (e) => {
    const jump = e.target.closest('[data-jump]');
    if (jump) {
      switchTab(jump.dataset.jump);
      return;
    }

    const segBtn = e.target.closest('.ctt-seg button');
    if (segBtn) {
      const seg = segBtn.parentElement?.dataset?.seg;
      const val = segBtn.dataset.val;
      if (seg === 'range') {
        ui.range = val;
        refreshFullState({ force: false, fromPoll: false });
      } else if (seg === 'source') {
        ui.source = val;
        refreshFullState({ force: false, fromPoll: false });
      } else if (seg === 'limitId') {
        ui.selectedLimitId = val;
        refreshFullState({ force: false, fromPoll: false });
      } else if (seg === 'quotaChartMode') {
        ui.quotaChartMode = val;
        renderQuotaTab({ fromPoll: false });
      } else if (seg === 'currency' || seg === 'tokenUnit' || seg === 'themeOverride') {
        try {
          await apiCall('POST', '/api/settings', { [seg]: val });
          ui.settingsNotice = null;
          refreshFullState({ force: false, fromPoll: false });
        } catch (err) {
          ui.settingsNotice = { type: 'err', text: '设置保存失败：' + (err?.message || '未知错误') };
          if (ui.tab === 'settings') renderSettingsTab();
        }
      }
      return;
    }

    // 主动查询实时额度：清晰区分 fresh / cached / failed 与真实采样时间
    if (e.target.closest('#cttSyncQuotaBtn')) {
      if (ui.syncingQuota) return;
      ui.syncingQuota = true;
      ui.quotaRefreshNotice = null;
      renderQuotaTab();
      try {
        const res = await apiCall('POST', '/api/quota/refresh', { limitId: ui.selectedLimitId });
        const live = res?.live || {};
        if (live.status === 'fresh') {
          ui.quotaRefreshNotice = { type: 'ok', text: \`✓ 已获取最新实时样本（\${fmtTimeHms(live.observedAtMs)}）\` };
        } else if (live.status === 'cached') {
          ui.quotaRefreshNotice = { type: 'info', text: \`ℹ 使用 25s 内最新缓存（采样于 \${fmtTimeHms(live.observedAtMs)}）\` };
        } else {
          const fallbackTs = res?.quota?.observedAtMs ? (' · 当前展示本地采样 ' + fmtDateTimeShort(res.quota.observedAtMs)) : '';
          ui.quotaRefreshNotice = { type: 'err', text: \`✕ 实时查询失败：\${live.message || live.reason || '未知原因'}\${fallbackTs}\` };
        }
      } catch (err) {
        ui.quotaRefreshNotice = { type: 'err', text: '✕ 实时查询请求异常：' + (err?.message || '网络或后台断开') };
      }
      ui.syncingQuota = false;
      await refreshFullState({ force: true, fromPoll: false });
      return;
    }

    // CSS 保存：前置长度校验、草稿版本号比对，以及未启用开关时的明确提示
    if (e.target.closest('#cttSaveCssBtn')) {
      const submitVer = ui.cssDraftVer;
      const css = ui.cssDirty && ui.cssDraft !== null ? ui.cssDraft : ($('#cttCssEditor')?.value ?? '');
      if (css.length > CSS_MAX_CHARS) {
        ui.cssDirty = true;
        ui.cssDraft = css;
        ui.cssNotice = { type: 'err', text: \`保存失败：CSS 长度 (\${css.length}) 超过 128KB (\${CSS_MAX_CHARS} 字符) 上限\` };
        renderSettingsTab();
        return;
      }
      try {
        const res = await apiCall('POST', '/api/custom-css', { css });
        const enabledNow = Boolean(res?.customCssEnabled ?? getSettings().customCssEnabled);
        if (ui.cssDraftVer === submitVer) {
          ui.cssDirty = false;
          ui.cssDraft = null;
          ui.cssNotice = enabledNow
            ? { type: 'ok', text: '✓ CSS 已保存并实时生效' }
            : { type: 'info', text: '✓ CSS 已保存（当前未启用，打开右侧开关后生效）' };
        } else {
          ui.cssNotice = { type: 'warn', text: '✓ 前一版已保存，保存期间新输入的内容仍保留在编辑框中' };
        }
        await refreshFullState({ force: false, fromPoll: false });
      } catch (err) {
        ui.cssDirty = true;
        ui.cssDraft = css;
        ui.cssNotice = { type: 'err', text: 'CSS 保存失败（已保留草稿）：' + (err?.message || '请求错误') };
        renderSettingsTab();
      }
    }
  });

  scope.addEventListener('change', async (e) => {
    const chk = e.target.closest('input[data-setting]');
    if (!chk) return;
    const key = chk.dataset.setting;
    const val = Boolean(chk.checked);
    try {
      await apiCall('POST', '/api/settings', { [key]: val });
      ui.settingsNotice = null;
      await refreshFullState({ force: false, fromPoll: false });
    } catch (err) {
      chk.checked = !val;
      ui.settingsNotice = { type: 'err', text: '设置保存失败：' + (err?.message || '请求错误') };
      renderSettingsTab();
    }
  });

  // 速率曲线与额度曲线的实时悬停/点击交互（零重绘闪烁）
  scope.addEventListener('mousemove', (e) => {
    const spdHit = e.target.closest?.('[data-spd-idx]');
    if (spdHit) {
      const idx = Number(spdHit.dataset.spdIdx);
      if (Number.isInteger(idx) && idx !== ui.selectedSpeedIdx) {
        updateSpeedInspector(idx);
      }
      return;
    }
    const qHit = e.target.closest?.('[data-quota-idx]');
    if (qHit) {
      const idx = Number(qHit.dataset.quotaIdx);
      if (Number.isInteger(idx) && idx !== ui.quotaHoverIdx) {
        updateQuotaInspector(idx);
      }
    }
  });

  const onOutsidePointerDown = (e) => {
    if (!ui.pinnedPopover) return;
    const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
    const pillEl = ui.pinnedPopover === 'ctx' ? $('#cttPillCtx') : $('#cttPillSpeed');
    if (pillEl && path.includes(pillEl)) return;
    setPinnedPopover(null);
  };
  if (!STANDALONE) {
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
  }

  // 全局快捷键 Alt+Shift+T、Esc 与打开态弹层 Tab 焦点环限制
  const onKeydown = (e) => {
    if (e.altKey && e.shiftKey && e.code === 'KeyT') {
      e.preventDefault();
      ui.open ? closePanel() : openPanel(ui.tab);
      return;
    }
    if (!ui.open && ui.pinnedPopover && e.key === 'Escape') {
      e.preventDefault();
      setPinnedPopover(null);
      return;
    }
    if (!ui.open || STANDALONE) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      closePanel();
      return;
    }

    if (e.key === 'Tab') {
      const focusables = getModalFocusableElements();
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = shadow.activeElement;
      if (e.shiftKey) {
        if (!active || active === first || !$('#cttModal').contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else {
        if (!active || active === last || !$('#cttModal').contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    }
  };
  window.addEventListener('keydown', onKeydown, true);

  window.__cttOnTelemetry = (payload) => {
    if (!payload) return;
    const hint = detectActiveContextHint();
    if (!STANDALONE && hint.key !== ui.activeContextKey) return;
    ui.backendOnline = true;
    ui.lastSyncOkMs = Date.now();
    if (!ui.state) ui.state = {};
    if (payload.settings) ui.state.settings = payload.settings;
    if (payload.customCss !== undefined) ui.state.customCss = payload.customCss;
    if (payload.status) ui.state.status = payload.status;
    if (payload.current && (STANDALONE || !hint.isBlank)) ui.state.current = payload.current;
    if (payload.quotaSummary) {
      ui.state.quotaSummary = payload.quotaSummary;
      if (ui.state.quota) {
        ui.state.quota.activeLimitId = payload.quotaSummary.activeLimitId;
        ui.state.quota.buckets = payload.quotaSummary.buckets;
        ui.state.quota.planType = payload.quotaSummary.planType;
        ui.state.quota.observedAtMs = payload.quotaSummary.observedAtMs;
        ui.state.quota.primary = payload.quotaSummary.primary;
        ui.state.quota.secondary = payload.quotaSummary.secondary;
      }
    }
    applyHostStyles();
    renderHud();
    if (ui.open && ui.tab === 'quota') renderQuotaTab();
  };

  let es = null;
  if (STANDALONE) {
    try {
      es = new EventSource(API_BASE + '/api/events');
      es.addEventListener('telemetry', (ev) => {
        try { window.__cttOnTelemetry(JSON.parse(ev.data)); } catch {}
      });
      es.onerror = () => {
        ui.backendOnline = false;
        renderConnectionState();
      };
    } catch {}
  }

  let rafId = 0;
  const scheduleLayout = () => {
    if (rafId || STANDALONE) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      applyHostStyles();
      updateAnchorPositions();
      const { changed } = syncContextEpoch();
      if (changed) {
        if (ui.open) refreshFullState({ force: false, fromPoll: true });
        else pollHudTelemetry();
      }
    });
  };

  window.addEventListener('resize', scheduleLayout);
  window.addEventListener('hashchange', scheduleLayout);
  window.addEventListener('popstate', scheduleLayout);

  let mutObs = null;
  if (!STANDALONE && typeof MutationObserver !== 'undefined') {
    mutObs = new MutationObserver(scheduleLayout);
    mutObs.observe(document.body || document.documentElement, { childList: true, subtree: true, attributes: false });
  }

  // 面板关闭时仅请求轻量 /api/telemetry；面板打开时才刷新完整 /api/state
  const pollId = setInterval(() => {
    if (document.visibilityState === 'hidden') return;
    if (ui.open) refreshFullState({ force: false, fromPoll: true });
    else pollHudTelemetry();
  }, STANDALONE ? 8000 : 2500);

  window.__cttGetContextHint = detectActiveContextHint;

  window.__codexTokenToolsCleanup = () => {
    clearInterval(pollId);
    if (rafId) cancelAnimationFrame(rafId);
    window.removeEventListener('resize', scheduleLayout);
    window.removeEventListener('hashchange', scheduleLayout);
    window.removeEventListener('popstate', scheduleLayout);
    window.removeEventListener('keydown', onKeydown, true);
    document.removeEventListener('pointerdown', onOutsidePointerDown, true);
    document.removeEventListener('codex-tokentools-teardown', onExternalTeardown);
    try { mutObs?.disconnect(); } catch {}
    try { es?.close(); } catch {}
    clearComposerPadding();
    try { host.remove(); } catch {}
    try { hostStyleEl.textContent = ''; } catch {}
    hostThemeObserver?.disconnect();
    systemTheme?.removeEventListener?.('change', applyHostTheme);
    delete window.__cttOnTelemetry;
    delete window.__cttBridgeResolve;
    delete window.__cttGetContextHint;
    delete window.__codexTokenToolsCleanup;
    return true;
  };
  const onExternalTeardown = () => {
    if (typeof window.__codexTokenToolsCleanup === 'function') {
      window.__codexTokenToolsCleanup();
    }
  };
  document.addEventListener('codex-tokentools-teardown', onExternalTeardown);

  if (STANDALONE) {
    refreshFullState({ force: false, fromPoll: false });
  } else {
    pollHudTelemetry();
  }

  // 同步返回真实挂载确认对象，供 CDP 管理器核验无异常就绪
  return { ok: true, mounted: Boolean(host.isConnected && shadow), version: VERSION };
})();`;
}

export function buildInjectedClientScript({ apiBase, version }) {
  return buildClientRuntimeSource({ apiBase, version, authToken: '', standalone: false });
}

export function buildStandalonePageHtml({ apiBase = '', version, authToken = '', lifecycleMode = 'standalone-daemon' }) {
  const script = buildClientRuntimeSource({ apiBase, version, authToken, standalone: true, lifecycleMode });
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Codex TokenTools</title>
  <style>html, body { margin: 0; padding: 0; min-height: 100%; }</style>
</head>
<body>
  <script>${script.replace(/<\/script/gi, '<\\/script')}</script>
</body>
</html>`;
}
