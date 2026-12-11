export const SHARED_CSS = `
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
  /* --ctt-pop-x 由脚本按视口边缘写入，只平移不改布局，窄输入框下弹层不越界 */
  transform: translate(var(--ctt-pop-x, 0px), 5px);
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
.ctt-popover.ctt-pop-quota { width: min(316px, calc(100vw - 24px)); }
.ctt-popover.align-right { left: auto; right: 0; }
.ctt-pill:hover .ctt-popover,
.ctt-pill.is-pinned .ctt-popover {
  opacity: 1;
  visibility: visible;
  transform: translate(var(--ctt-pop-x, 0px), 0);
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
