/**
 * 跨 Linux 发行版路径、端口、账号指纹与可执行文件探测工具
 * - 动态发现最高代数 state_*.sqlite / logs_*.sqlite，兼容未来数据库文件名演进
 * - 支持 install-meta.env 持久化端口与环境变量覆盖（显式参数 > 环境变量 > install-meta > 默认值）
 * - 只读提取脱敏账号哈希指纹（用于多账号切换时隔离额度历史，绝不暴露凭据原文）
 */
import crypto from 'node:crypto';
import { accessSync, closeSync, constants as fsConstants, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

export const DEFAULT_CDP_PORT = 19229;
export const DEFAULT_HTTP_PORT = 19231;
export const QUOTA_HISTORY_KEEP_MS = 14 * 86_400_000;
export const APP_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const MIN_NODE_MAJOR = 20;
export const MIN_NODE_MINOR = 11;

/**
 * 校验 Node.js 版本是否满足 >= 20.11.0 要求。
 */
export function checkNodeVersion(versionStr = process.versions.node) {
  const parts = String(versionStr || '').replace(/^v/, '').split('.').map((x) => Number.parseInt(x, 10));
  const major = parts[0] || 0;
  const minor = parts[1] || 0;
  const ok = major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR);
  return {
    ok,
    version: String(versionStr || ''),
    minRequired: `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`
  };
}

/**
 * 解析并校验端口号（1024..65535），非法值返回 fallback。
 */
export function parsePort(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const str = String(raw).trim();
  if (!/^\d+$/.test(str)) return fallback;
  const n = Number.parseInt(str, 10);
  if (Number.isInteger(n) && n >= 1024 && n <= 65535) return n;
  return fallback;
}

/**
 * 严格校验端口号（用于安装器与 CLI 参数校验，非法返回 null）。
 */
export function validateExplicitPort(raw) {
  const str = String(raw ?? '').trim();
  if (!/^\d+$/.test(str)) return null;
  const n = Number.parseInt(str, 10);
  return Number.isInteger(n) && n >= 1024 && n <= 65535 ? n : null;
}

/**
 * 读取 install-meta.env 中的键值（若存在），供管理脚本与守护进程共享已配置的端口。
 */
export function readInstallMeta(configDir) {
  const metaFile = join(configDir, 'install-meta.env');
  const out = {};
  if (!existsSync(metaFile)) return out;
  try {
    const lines = readFileSync(metaFile, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (!m) continue;
      let val = m[2].trim();
      if ((val.startsWith("'") && val.endsWith("'")) || (val.startsWith('"') && val.endsWith('"'))) {
        val = val.slice(1, -1).replace(/'\\''/g, "'");
      }
      out[m[1]] = val;
    }
  } catch {}
  return out;
}

/**
 * 在 ~/.codex 下动态发现最新一代 SQLite 文件（例如 state_5.sqlite、state_6.sqlite）。
 */
export function findLatestCodexSqlite(codexHome, prefix, fallbackName) {
  const fallback = join(codexHome, fallbackName);
  if (!existsSync(codexHome)) return fallback;
  try {
    const re = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`);
    let bestName = null;
    let bestGen = -1;
    for (const name of readdirSync(codexHome)) {
      const m = name.match(re);
      if (!m) continue;
      const gen = Number.parseInt(m[1], 10);
      if (gen > bestGen) {
        bestGen = gen;
        bestName = name;
      }
    }
    if (bestName) return join(codexHome, bestName);
  } catch {}
  return fallback;
}

/**
 * 返回运行时所需的全部只读与可写路径。
 * 优先级：显式环境变量 > install-meta.env > 默认值。
 */
export function resolvePaths(env = process.env) {
  const home = env.HOME || homedir();
  const codexHome = resolve(env.CODEX_HOME || join(home, '.codex'));
  const xdgConfig = env.XDG_CONFIG_HOME || join(home, '.config');
  const configDir = resolve(env.CODEX_TOKENTOOLS_DIR || join(xdgConfig, 'codex-tokentools'));
  const meta = readInstallMeta(configDir);

  const cdpPort = parsePort(
    env.CODEX_TOKENTOOLS_CDP_PORT ?? meta.CDP_PORT,
    DEFAULT_CDP_PORT
  );
  const httpPort = parsePort(
    env.CODEX_TOKENTOOLS_HTTP_PORT ?? meta.HTTP_PORT,
    DEFAULT_HTTP_PORT
  );

  return {
    home,
    codexHome,
    authFile: join(codexHome, 'auth.json'),
    sessionsDir: join(codexHome, 'sessions'),
    archivedSessionsDir: join(codexHome, 'archived_sessions'),
    modelsCacheFile: join(codexHome, 'models_cache.json'),
    stateDbFile: findLatestCodexSqlite(codexHome, 'state', 'state_5.sqlite'),
    logsDbFile: findLatestCodexSqlite(codexHome, 'logs', 'logs_2.sqlite'),
    configDir,
    metaFile: join(configDir, 'install-meta.env'),
    settingsFile: join(configDir, 'settings.json'),
    pricingFile: join(configDir, 'pricing.json'),
    customCssFile: join(configDir, 'custom.css'),
    quotaHistoryFile: join(configDir, 'quota-history.jsonl'),
    pidFile: join(configDir, 'daemon.pid'),
    logFile: join(configDir, 'daemon.log'),
    cdpHost: '127.0.0.1',
    cdpPort,
    httpHost: '127.0.0.1',
    httpPort
  };
}

export function ensureConfigDir(paths) {
  if (!existsSync(paths.configDir)) {
    mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
  }
}

/**
 * 检查目标路径是否为真实可执行普通文件（非目录、具备 X_OK 权限）。
 */
export function isExecutableFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 按优先级探测本机 Codex CLI 可执行文件：
 * 1) CODEX_CLI_PATH 显式环境变量
 * 2) Codex Desktop 内置二进制
 * 3) 用户 PATH 中的 codex（排除递归指向不存在目标的死链）
 * 4) VS Code 扩展目录中安装的最新版本 codex
 */
export function findCodexCliBinary(env = process.env) {
  const home = env.HOME || homedir();
  const directCandidates = [
    env.CODEX_CLI_PATH,
    '/usr/lib/chatgpt/resources/codex',
    join(home, '.local/bin/codex'),
    '/usr/local/bin/codex',
    '/usr/bin/codex'
  ].filter(Boolean);

  for (const p of directCandidates) {
    if (isExecutableFile(p)) return p;
  }

  const pathDirs = String(env.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const p = join(dir, 'codex');
    if (isExecutableFile(p)) return p;
  }

  // 兜底扫描 VS Code ChatGPT/Codex 扩展自带二进制
  for (const extRoot of [join(home, '.vscode/extensions'), join(home, '.vscode-insiders/extensions')]) {
    if (!existsSync(extRoot)) continue;
    try {
      const dirs = readdirSync(extRoot).filter((d) => d.startsWith('openai.chatgpt-')).sort();
      for (let i = dirs.length - 1; i >= 0; i--) {
        for (const archDir of ['linux-x86_64', 'linux-arm64', 'linux-aarch64']) {
          const bin = join(extRoot, dirs[i], 'bin', archDir, 'codex');
          if (isExecutableFile(bin)) return bin;
        }
      }
    } catch {}
  }

  return null;
}

export function hashAccountSeed(idSeed) {
  const s = String(idSeed ?? '').trim();
  if (!s) return 'default';
  return 'acct_' + crypto.createHash('sha256').update(s).digest('hex').slice(0, 12);
}

/**
 * 只读计算当前登录账号的脱敏哈希标识（12 位 hex），用于在切换账号时隔离本地额度历史。
 * 绝不缓存、打印或向外返回任何 token 原文。
 */
export function readLocalAccountKey(authFile) {
  if (!authFile || !existsSync(authFile)) return 'default';
  try {
    const raw = JSON.parse(readFileSync(authFile, 'utf8'));
    const idSeed =
      raw?.account_id ||
      raw?.accountId ||
      raw?.tokens?.account_id ||
      raw?.user?.id ||
      raw?.user?.email ||
      raw?.OPENAI_API_KEY?.slice(-12) ||
      '';
    return hashAccountSeed(idSeed);
  } catch {
    return 'default';
  }
}

/**
 * 对本地日志或历史 JSONL 文件执行体积裁剪，防止长期运行无限增长。
 */
export function trimFileLinesIfOversized(filePath, { maxBytes = 512 * 1024, keepLines = 1200 } = {}) {
  if (!filePath || !existsSync(filePath)) return;
  try {
    const st = statSync(filePath);
    if (st.size <= maxBytes) return;
    const buf = Buffer.allocUnsafe(maxBytes);
    const fd = openSync(filePath, 'r');
    let bytes;
    try { bytes = readSync(fd, buf, 0, maxBytes, st.size - maxBytes); } finally { closeSync(fd); }
    const tail = buf.subarray(0, bytes).toString('utf8');
    const firstCompleteLine = tail.indexOf('\n');
    const lastCompleteLine = tail.lastIndexOf('\n');
    const lines = firstCompleteLine < 0 ? [] : tail.slice(firstCompleteLine + 1, lastCompleteLine + 1).split('\n').filter(Boolean);
    const trimmed = lines.length ? lines.slice(-keepLines).join('\n') + '\n' : '';
    const tmp = `${filePath}.trim.${process.pid}.${Date.now()}`;
    writeFileSync(tmp, trimmed, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, filePath);
  } catch {}
}
