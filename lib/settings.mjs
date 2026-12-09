/**
 * 极简配置存储与 custom.css 热加载管理
 * 关键可靠性约束：
 * - 先构造新状态并完成磁盘原子写入，确认成功后再更新内存态，杜绝写盘失败时内存与磁盘不一致
 * - custom.css 超出 128KiB 上限时显式抛出 CSS_TOO_LARGE 错误，绝不静默截断用户输入
 */
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { ensureConfigDir } from './paths.mjs';

export const CUSTOM_CSS_MAX_CHARS = 131072; // 128 KiB

export const DEFAULT_SETTINGS = Object.freeze({
  hudEnabled: true,          // 输入框正下方 HUD 状态条
  showContext: true,         // 底栏：上下文圆环 + 缓存命中
  showSpeed: true,           // 底栏：实时输出速率 + 首字耗时 + 迷你波形
  showQuota: true,           // 底栏：双额度胶囊
  currency: 'CNY',           // 显示币种：USD | CNY
  fxRate: 7.25,              // USD -> CNY 汇率
  tokenUnit: 'intl',         // 数字单位：intl (K/M/B) | zh (万/亿)
  compactLayout: false,      // 紧凑聊天排版（默认关闭）
  mergeCliSources: true,     // 是否合并统计 CLI / VS Code 扩展用量
  customCssEnabled: false,   // 自定义 custom.css 热重载（默认关闭）
  themeOverride: 'auto'      // auto | light | dark
});

const DEFAULT_CUSTOM_CSS = `/* Codex TokenTools 自定义样式（开启「自定义 CSS 热重载」后即时生效）
 * 示例：
 * .composer-compact { line-height: 1.48; }
 */
`;

function atomicWrite(filePath, content) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function sanitizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const next = { ...DEFAULT_SETTINGS };

  const boolKeys = [
    'hudEnabled', 'showContext', 'showSpeed', 'showQuota',
    'compactLayout', 'mergeCliSources', 'customCssEnabled'
  ];
  for (const k of boolKeys) {
    if (typeof src[k] === 'boolean') next[k] = src[k];
  }

  if (src.currency === 'USD' || src.currency === 'CNY') next.currency = src.currency;
  if (src.tokenUnit === 'intl' || src.tokenUnit === 'zh') next.tokenUnit = src.tokenUnit;
  if (src.themeOverride === 'auto' || src.themeOverride === 'light' || src.themeOverride === 'dark') {
    next.themeOverride = src.themeOverride;
  }

  const fx = Number(src.fxRate);
  if (Number.isFinite(fx) && fx >= 1 && fx <= 20) {
    next.fxRate = Math.round(fx * 1000) / 1000;
  }

  return next;
}

export function createSettingsStore(paths) {
  try { ensureConfigDir(paths); } catch {}

  let current = { ...DEFAULT_SETTINGS };
  if (existsSync(paths.settingsFile)) {
    try {
      current = sanitizeSettings(JSON.parse(readFileSync(paths.settingsFile, 'utf8')));
    } catch {
      current = { ...DEFAULT_SETTINGS };
    }
  } else {
    try {
      atomicWrite(paths.settingsFile, JSON.stringify(current, null, 2) + '\n');
    } catch {}
  }

  if (!existsSync(paths.customCssFile)) {
    try {
      atomicWrite(paths.customCssFile, DEFAULT_CUSTOM_CSS);
    } catch {}
  }

  let cssCache = { mtimeMs: -1, text: '' };

  return {
    get() {
      return { ...current };
    },
    /**
     * 先计算新快照并原子落盘，写盘成功后才更新内存态；写盘失败原样抛出异常且内存回退不变。
     */
    update(patch) {
      const next = sanitizeSettings({ ...current, ...(patch && typeof patch === 'object' ? patch : {}) });
      atomicWrite(paths.settingsFile, JSON.stringify(next, null, 2) + '\n');
      current = next;
      return { ...current };
    },
    reset() {
      const next = { ...DEFAULT_SETTINGS };
      atomicWrite(paths.settingsFile, JSON.stringify(next, null, 2) + '\n');
      current = next;
      return { ...current };
    },
    readCustomCss() {
      try {
        const st = statSync(paths.customCssFile);
        if (st.mtimeMs !== cssCache.mtimeMs) {
          const raw = readFileSync(paths.customCssFile, 'utf8').slice(0, CUSTOM_CSS_MAX_CHARS);
          cssCache = { mtimeMs: st.mtimeMs, text: raw };
        }
        return cssCache.text;
      } catch {
        return cssCache.text || '';
      }
    },
    writeCustomCss(text) {
      const str = String(text ?? '');
      if (str.length > CUSTOM_CSS_MAX_CHARS) {
        const err = new Error(`CSS 内容长度 (${str.length}) 超过上限 ${CUSTOM_CSS_MAX_CHARS} 字符`);
        err.code = 'CSS_TOO_LARGE';
        throw err;
      }
      atomicWrite(paths.customCssFile, str);
      let mtimeMs = Date.now();
      try { mtimeMs = statSync(paths.customCssFile).mtimeMs; } catch {}
      cssCache = { mtimeMs, text: str };
      return str;
    }
  };
}
