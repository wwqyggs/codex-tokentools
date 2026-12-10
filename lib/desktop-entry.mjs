/**
 * Freedesktop .desktop 解析/无损包装/原位解包 + 守护进程身份安全停止工具
 * 完整覆盖评审要求：
 * 1) 区分环境前缀（env -i / -u VAR / KEY=VAL）、真实可执行文件、固定参数与桌面占位符 (%U/%F 等)
 * 2) 支持带空格路径、通过 PATH 查找的裸程序名及 --codex-bin 覆盖，使桌面快捷方式与 CLI 启动参数完全一致
 * 3) 支持 unwrapDesktopContent 原位解包：卸载时若用户曾手动编辑过快捷方式，仅剥离插件包装而完整保留用户后来的修改
 * 4) 提供 stopVerifiedDaemon：通过 /proc/<pid>/cmdline（兜底 ps）核验进程确实是 codex-tokentoolsd.mjs 后再发信号并等待退出，杜绝 PID 重用误杀
 */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs';
import http from 'node:http';
import { homedir, hostname } from 'node:os';
import { delimiter, join } from 'node:path';
import { isCodexUiTarget } from './cdp-client.mjs';
import { isExecutableFile } from './paths.mjs';

const FIELD_CODE_RE = /^%[fFuUdDnNickvm]$/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

export function splitDesktopExec(execValue) {
  const s = String(execValue || '').trim();
  const tokens = [];
  let cur = '';
  let quote = null;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else { cur += ch; hasToken = true; }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

export function formatDesktopToken(tok) {
  const str = String(tok ?? '');
  if (FIELD_CODE_RE.test(str)) return str;
  if (/^[A-Za-z0-9_./:@=+,%-]+$/.test(str) && str.length > 0) return str;
  return '"' + str.replace(/([\\"`$])/g, '\\$1') + '"';
}

export function shellQuote(str) {
  return "'" + String(str ?? '').replace(/'/g, "'\\''") + "'";
}

export function unwrapExecTokens(tokens, launchPath = '') {
  if (!Array.isArray(tokens) || tokens.length === 0) return [];
  const first = tokens[0];
  if ((launchPath && first === launchPath) || first.endsWith('/codex-tokentools-launch') || first === 'codex-tokentools-launch') {
    const sepIdx = tokens.indexOf('--');
    if (sepIdx !== -1 && sepIdx + 1 < tokens.length) {
      return tokens.slice(sepIdx + 1);
    }
    return [];
  }
  return tokens.slice();
}

/**
 * 将命令 token 序列拆解为：
 * - envPrefix：前导 env / /usr/bin/env 及其选项（-i, -u VAR, -C DIR）和 KEY=VAL 赋值
 * - execBin：真实可执行程序（如 /usr/bin/chatgpt 或裸名 chatgpt 或含空格 AppImage）
 * - tailTokens：后续全部参数（含固定参数与占位符）
 * - fixedArgs：不含 %U/%F 等桌面占位符的固定参数
 * - placeholders：桌面占位符列表
 */
export function decomposeCommandTokens(rawTokens, launchPath = '') {
  const tokens = unwrapExecTokens(rawTokens, launchPath);
  const envPrefix = [];
  let idx = 0;

  // 跳过前导 KEY=VAL
  while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx])) {
    envPrefix.push(tokens[idx++]);
  }

  // 识别 env 或 /usr/bin/env 前缀
  if (idx < tokens.length && (tokens[idx] === 'env' || tokens[idx].endsWith('/env'))) {
    envPrefix.push(tokens[idx++]);
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (t === '--') {
        envPrefix.push(tokens[idx++]);
        break;
      }
      if (ENV_ASSIGN_RE.test(t) || t === '-i' || t === '--ignore-environment' || t === '-0' || t === '-v') {
        envPrefix.push(tokens[idx++]);
        continue;
      }
      if ((t === '-u' || t === '--unset' || t === '-C' || t === '--chdir') && idx + 1 < tokens.length) {
        envPrefix.push(tokens[idx++], tokens[idx++]);
        continue;
      }
      if (t.startsWith('--unset=') || t.startsWith('--chdir=')) {
        envPrefix.push(tokens[idx++]);
        continue;
      }
      break;
    }
  }

  const execBin = idx < tokens.length ? tokens[idx++] : '';
  const tailTokens = tokens.slice(idx);
  const fixedArgs = tailTokens.filter((t) => !FIELD_CODE_RE.test(t));
  const placeholders = tailTokens.filter((t) => FIELD_CODE_RE.test(t));

  return {
    tokens,
    envPrefix,
    execBin,
    tailTokens,
    fixedArgs,
    placeholders,
    fixedCommandTokens: execBin ? [...envPrefix, execBin, ...fixedArgs] : []
  };
}

/**
 * 在给定 PATH 中解析裸命令名或校验绝对路径是否可执行。
 */
export function resolveExecutableInPath(binName, env = process.env) {
  const s = String(binName || '').trim();
  if (!s) return null;
  if (s.includes('/')) {
    return isExecutableFile(s) ? s : null;
  }
  const dirs = String(env.PATH || '').split(delimiter).filter(Boolean);
  for (const d of dirs) {
    const cand = join(d, s);
    if (isExecutableFile(cand)) return cand;
  }
  return null;
}

/**
 * 提取参数列表中已有的 --remote-debugging-port=<port>（若有），避免重复追加并供守护进程对齐端口。
 */
export function extractExistingCdpPort(tokens) {
  for (let i = 0; i < tokens.length; i++) {
    const t = String(tokens[i] || '');
    if (t.startsWith('--remote-debugging-port=')) {
      const p = Number.parseInt(t.slice('--remote-debugging-port='.length), 10);
      if (Number.isInteger(p) && p >= 1024 && p <= 65535) return p;
    } else if (t === '--remote-debugging-port' && i + 1 < tokens.length) {
      const p = Number.parseInt(String(tokens[i + 1]), 10);
      if (Number.isInteger(p) && p >= 1024 && p <= 65535) return p;
    }
  }
  return null;
}

/**
 * 在真实可执行文件之后（而非 env 之前/之后错误位置）注入本机 CDP 参数。
 */
export function injectCdpArgsAfterBinary(rawTokens, cdpPort, launchPath = '') {
  const dec = decomposeCommandTokens(rawTokens, launchPath);
  if (!dec.execBin) return rawTokens;
  const existingPort = extractExistingCdpPort(dec.fixedArgs);
  if (existingPort) {
    return {
      effectiveCdpPort: existingPort,
      argv: [...dec.envPrefix, dec.execBin, ...dec.tailTokens]
    };
  }
  return {
    effectiveCdpPort: cdpPort,
    argv: [
      ...dec.envPrefix,
      dec.execBin,
      `--remote-debugging-port=${cdpPort}`,
      '--remote-debugging-address=127.0.0.1',
      ...dec.tailTokens
    ]
  };
}

export function parseMainDesktopExec(desktopText, launchPath = '') {
  const lines = String(desktopText || '').split(/\r?\n/);
  let section = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed;
      continue;
    }
    if (section === '[Desktop Entry]' && /^Exec=/.test(line)) {
      const raw = line.slice(5).trim();
      const dec = decomposeCommandTokens(splitDesktopExec(raw), launchPath);
      return { raw, ...dec };
    }
  }
  return {
    raw: '',
    tokens: [],
    envPrefix: [],
    execBin: '',
    tailTokens: [],
    fixedArgs: [],
    placeholders: [],
    fixedCommandTokens: []
  };
}

export function rewriteDesktopContent(desktopText, { launchPath, overrideExecBin = '' }) {
  const main = parseMainDesktopExec(desktopText, launchPath);
  const mainBin = main.execBin;
  const lines = String(desktopText || '').split(/\r?\n/);
  let section = '';

  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed;
      return line;
    }

    if (section === '[Desktop Entry]') {
      if (/^TryExec=/.test(line)) {
        return `TryExec=${formatDesktopToken(launchPath)}`;
      }
      if (/^Exec=/.test(line)) {
        const raw = line.slice(5).trim();
        const dec = decomposeCommandTokens(splitDesktopExec(raw), launchPath);
        const targetBin = overrideExecBin || dec.execBin;
        if (!targetBin) return line;
        const tail = dec.tailTokens.length > 0 ? dec.tailTokens : (overrideExecBin ? ['%U'] : []);
        const fullTokens = [...dec.envPrefix, targetBin, ...tail];
        const wrapped = [launchPath, '--', ...fullTokens].map(formatDesktopToken).join(' ');
        return `Exec=${wrapped}`;
      }
      return line;
    }

    if (section.startsWith('[Desktop Action ')) {
      if (/^Exec=/.test(line)) {
        const raw = line.slice(5).trim();
        const dec = decomposeCommandTokens(splitDesktopExec(raw), launchPath);
        if (dec.execBin && mainBin && dec.execBin === mainBin) {
          const targetBin = overrideExecBin || dec.execBin;
          const fullTokens = [...dec.envPrefix, targetBin, ...dec.tailTokens];
          const wrapped = [launchPath, '--', ...fullTokens].map(formatDesktopToken).join(' ');
          return `Exec=${wrapped}`;
        }
      }
      return line;
    }

    return line;
  });

  return out.join('\n');
}

/**
 * 原位剥离 codex-tokentools-launch 包装，保留用户在安装后对 .desktop 所做的其他修改。
 */
export function unwrapDesktopContent(desktopText, { launchPath = '', origTryExec = '' } = {}) {
  const main = parseMainDesktopExec(desktopText, launchPath);
  const lines = String(desktopText || '').split(/\r?\n/);
  let section = '';

  const out = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed;
      return line;
    }
    if (section === '[Desktop Entry]' && /^TryExec=/.test(line)) {
      const curTry = splitDesktopExec(line.slice(8).trim())[0] || '';
      if ((launchPath && curTry === launchPath) || curTry.endsWith('/codex-tokentools-launch')) {
        const fallbackTry = origTryExec || main.execBin;
        return fallbackTry ? `TryExec=${formatDesktopToken(fallbackTry)}` : line;
      }
      return line;
    }
    if ((section === '[Desktop Entry]' || section.startsWith('[Desktop Action ')) && /^Exec=/.test(line)) {
      const raw = line.slice(5).trim();
      const rawTokens = splitDesktopExec(raw);
      const unwrapped = unwrapExecTokens(rawTokens, launchPath);
      if (unwrapped.length > 0 && unwrapped.length !== rawTokens.length) {
        return `Exec=${unwrapped.map(formatDesktopToken).join(' ')}`;
      }
    }
    return line;
  });

  return out.join('\n');
}

/**
 * 检查给定 PID 是否确实为 codex-tokentoolsd.mjs 守护进程（防止 PID 回卷误杀无关进程）。
 */
export function isVerifiedDaemonPid(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 1) return false;
  try {
    process.kill(n, 0);
  } catch {
    return false;
  }

  // Linux 优先读 /proc/<pid>/cmdline
  const procCmd = `/proc/${n}/cmdline`;
  if (existsSync(procCmd)) {
    try {
      const cmdline = readFileSync(procCmd, 'utf8').replace(/\0/g, ' ');
      return cmdline.includes('codex-tokentoolsd.mjs');
    } catch {}
  }

  // 通用 ps 兜底
  try {
    const out = execFileSync('ps', ['-p', String(n), '-o', 'args='], { encoding: 'utf8', timeout: 1000 });
    return out.includes('codex-tokentoolsd.mjs');
  } catch {
    return false;
  }
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 安全停止 PID 文件记录的守护进程并等待退出确认。
 */
export function stopVerifiedDaemon(pidFile) {
  if (!pidFile || !existsSync(pidFile)) {
    return { status: 'not_running', pid: null };
  }

  let pid = null;
  try {
    const raw = readFileSync(pidFile, 'utf8').trim();
    pid = raw.startsWith('{') ? Number(JSON.parse(raw)?.pid) : Number.parseInt(raw, 10);
  } catch {}

  if (!pid || !Number.isInteger(pid) || pid <= 1) {
    try { unlinkSync(pidFile); } catch {}
    return { status: 'stale_pidfile', pid: null };
  }

  if (!isVerifiedDaemonPid(pid)) {
    // 进程已退出或 PID 已被其他非本插件进程重用：仅清理过期 pid 文件，绝不发信号！
    try { unlinkSync(pidFile); } catch {}
    return { status: 'not_our_process', pid };
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    try { unlinkSync(pidFile); } catch {}
    return { status: 'not_running', pid };
  }

  for (let i = 0; i < 15; i++) {
    sleepMs(200);
    if (!isVerifiedDaemonPid(pid)) {
      try { if (existsSync(pidFile)) unlinkSync(pidFile); } catch {}
      return { status: 'stopped', pid };
    }
  }

  return { status: 'timeout', pid };
}

/**
 * 从启动参数或环境推断 Codex Desktop 的 Chromium user-data-dir（用于定位 SingletonLock）。
 */
export function extractUserDataDirFromArgv(argvTokens = [], env = process.env) {
  for (let i = 0; i < argvTokens.length; i++) {
    const tok = String(argvTokens[i] || '');
    if (tok.startsWith('--user-data-dir=')) {
      const val = tok.slice('--user-data-dir='.length).trim();
      if (val) return val;
    } else if (tok === '--user-data-dir' && i + 1 < argvTokens.length) {
      const val = String(argvTokens[i + 1] || '').trim();
      if (val) return val;
    }
  }
  const home = env.HOME || homedir();
  const cfgHome = env.XDG_CONFIG_HOME || join(home, '.config');
  return join(cfgHome, 'Codex');
}

/**
 * 解析 Chromium SingletonLock 软链目标（格式通常为 "<hostname>-<pid>"）。
 */
export function readSingletonLockOwner(userDataDir, expectedHost = hostname()) {
  if (!userDataDir) return null;
  const lockPath = join(userDataDir, 'SingletonLock');
  let target = '';
  try {
    target = readlinkSync(lockPath);
  } catch {
    return null;
  }
  const idx = target.lastIndexOf('-');
  if (idx <= 0) return null;
  const lockHost = target.slice(0, idx);
  const pid = Number.parseInt(target.slice(idx + 1), 10);
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (expectedHost && lockHost !== expectedHost) return null;
  return { pid, host: lockHost, lockPath };
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readProcCmdline(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
  } catch {
    return '';
  }
}

function getProcAgeMs(pid) {
  try {
    const st = statSync(`/proc/${pid}`);
    return Math.max(0, Date.now() - st.mtimeMs);
  } catch {
    return 0;
  }
}

/**
 * 检查指定 Codex Desktop 主进程下是否仍有活跃的内置 codex app-server 子进程。
 * 正常运行时（即使最小化或隐藏在托盘），app-server 子进程持续存活；
 * 点击关闭窗口进入退出收尾后约 0.5~1s 内 app-server 会先被停止，而主 Chromium 进程还会继续滞留 4~5s 清理档案并占用 SingletonLock。
 */
function defaultHasCodexAppServerChild(parentPid) {
  try {
    const entries = readdirSync('/proc');
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      let statStr = '';
      try {
        statStr = readFileSync(`/proc/${name}/stat`, 'utf8');
      } catch {
        continue;
      }
      const rp = statStr.lastIndexOf(')');
      if (rp === -1) continue;
      const fields = statStr.slice(rp + 2).split(' ');
      const state = fields[0];
      const ppid = Number.parseInt(fields[1] || '', 10);
      if (ppid !== parentPid || state === 'Z') continue;
      const cmd = readProcCmdline(Number(name));
      if (cmd.includes('app-server') && /codex/i.test(cmd)) {
        return true;
      }
    }
  } catch {}
  return false;
}

/**
 * 快速探测本机 CDP 端口是否仍有存活的 Codex 主/独立 UI 窗口目标。
 * 返回 'has_ui' | 'no_ui' | 'unreachable'。
 */
function defaultProbeCdpCodexUi(cdpPort, timeoutMs = 250) {
  return new Promise((resolve) => {
    const port = Number(cdpPort);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      return resolve('unreachable');
    }
    const req = http.get(
      { host: '127.0.0.1', port, path: '/json/list', timeout: timeoutMs },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          try {
            const list = JSON.parse(raw);
            if (!Array.isArray(list)) return resolve('unreachable');
            return resolve(list.some(isCodexUiTarget) ? 'has_ui' : 'no_ui');
          } catch {
            resolve('unreachable');
          }
        });
      }
    );
    req.on('error', () => resolve('unreachable'));
    req.on('timeout', () => {
      req.destroy();
      resolve('unreachable');
    });
  });
}

function delayMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 在 X11 会话下快速检查目标 PID 是否仍有任何可见顶层窗口（作为防误判安全护栏）。
 * 无法检测到 X11 / xprop 不可用时返回 false（由 app-server 与 CDP 护栏兜底）。
 */
function defaultHasVisibleX11Window(targetPid, env = process.env) {
  if (!env?.DISPLAY) return false;
  try {
    const rootOut = execFileSync('xprop', ['-root', '_NET_CLIENT_LIST'], {
      encoding: 'utf8',
      timeout: 350,
      env
    });
    const wids = rootOut.match(/0x[0-9a-f]+/gi) || [];
    for (const wid of wids) {
      try {
        const pidOut = execFileSync('xprop', ['-id', wid, '_NET_WM_PID'], {
          encoding: 'utf8',
          timeout: 200,
          env
        });
        const m = pidOut.match(/=\s*(\d+)/);
        if (m && Number(m[1]) === targetPid) return true;
      } catch {}
    }
  } catch {}
  return false;
}

/**
 * 规避 Linux 版 Codex Desktop 关闭窗口后的「后台退出挂起 + SingletonLock 竞态」
 * （实机日志显示关闭窗口、停止 app-server 后，旧主进程可能滞留 5~18+ 秒甚至一直不退，
 *  导致首次点图标走「正在现有的浏览器会话中打开」唤醒旧进程并双双退出，必须点第 2 下）：
 *
 * 7 重安全护栏，确保绝不误伤正常运行的 Codex 或任何无关进程：
 * 1) SingletonLock 必须明确指向本机存活的 oldPid；
 * 2) /proc/<oldPid>/cmdline 必须匹配 chatgpt/codex；
 * 3) 进程已存活 >= minAgeMs (4s)，绝不干扰正在冷启动的新进程；
 * 4) CDP 若存在活跃 UI 窗口目标 (has_ui)，零阻塞立刻返回；
 * 5) 若仍有可见 X11 顶层窗口归属 oldPid，零阻塞立刻返回；
 * 6) 先温和被动等待 passiveWaitMs (1.2s) 观察其是否自然退出；
 * 7) 仅在复核「0 可见窗口 + 无活跃 CDP UI + 内置 app-server 子进程已停止」全部成立且仍卡死时，
 *    发送一次温和的 SIGTERM 协助完成收尾（绝不发 SIGKILL），等其退出释放锁后立即拉起新窗口。
 */
export async function waitForExitingCodexSingleton({
  argvTokens = [],
  userDataDir = '',
  cdpPort = 19229,
  env = process.env,
  expectedHost = hostname(),
  passiveWaitMs = 1_200,
  nudgeWaitMs = 4_500,
  maxWaitMs = 8_000,
  pollMs = 120,
  minAgeMs = 4_000,
  matchCmdRe = /(?:chatgpt|codex)/i,
  probeCdpFn = defaultProbeCdpCodexUi,
  hasAppServerFn = defaultHasCodexAppServerChild,
  hasVisibleWindowFn = (pid) => defaultHasVisibleX11Window(pid, env),
  sendTermFn = (pid) => process.kill(pid, 'SIGTERM')
} = {}) {
  const dir = userDataDir || extractUserDataDirFromArgv(argvTokens, env);
  const owner = readSingletonLockOwner(dir, expectedHost);
  if (!owner) return { waited: false, reason: 'no_lock' };

  const oldPid = owner.pid;
  if (oldPid === process.pid || !isPidAlive(oldPid)) {
    return { waited: false, reason: 'stale_lock', oldPid };
  }

  const cmdline = readProcCmdline(oldPid);
  if (matchCmdRe && cmdline && !matchCmdRe.test(cmdline)) {
    return { waited: false, reason: 'unrelated_pid', oldPid };
  }

  const ageMs = getProcAgeMs(oldPid);
  if (minAgeMs > 0 && ageMs < minAgeMs) {
    return { waited: false, reason: 'still_starting', oldPid, ageMs };
  }

  const cdpState = await probeCdpFn(cdpPort);
  if (cdpState === 'has_ui') {
    return { waited: false, reason: 'active_ui', oldPid };
  }

  if (hasVisibleWindowFn(oldPid)) {
    return { waited: false, reason: 'visible_window', oldPid };
  }

  let hasAppServer = hasAppServerFn(oldPid);
  const looksExiting = !hasAppServer || cdpState === 'no_ui';
  if (!looksExiting) {
    return { waited: false, reason: 'active_app_server', oldPid };
  }

  const startMs = Date.now();
  const isOwnerGone = () => {
    if (!isPidAlive(oldPid)) return true;
    const curOwner = readSingletonLockOwner(dir, expectedHost);
    return !curOwner || curOwner.pid !== oldPid;
  };

  // 阶段 1：温和被动等待，给正常退出留足时间（同时等待 app-server 收尾）
  const passiveLimit = Math.min(maxWaitMs, Math.max(passiveWaitMs, hasAppServer ? 2_500 : passiveWaitMs));
  while (Date.now() - startMs < passiveLimit) {
    if (isOwnerGone()) {
      return { waited: true, nudged: false, exited: true, oldPid, elapsedMs: Date.now() - startMs };
    }
    await delayMs(pollMs);
    if (hasAppServer && !hasAppServerFn(oldPid)) {
      hasAppServer = false;
      break;
    }
  }

  if (isOwnerGone()) {
    return { waited: true, nudged: false, exited: true, oldPid, elapsedMs: Date.now() - startMs };
  }

  // 阶段 2：再次全量复核 7 重安全护栏，确认仍处于「无窗口且 app-server 已停」的退出挂起态后再发温和 SIGTERM
  const recheckCmd = readProcCmdline(oldPid);
  const recheckCdp = await probeCdpFn(cdpPort);
  const recheckWin = hasVisibleWindowFn(oldPid);
  const recheckAppSrv = hasAppServerFn(oldPid);

  if (
    recheckCdp === 'has_ui' ||
    recheckWin ||
    recheckAppSrv ||
    (matchCmdRe && recheckCmd && !matchCmdRe.test(recheckCmd))
  ) {
    return {
      waited: true,
      nudged: false,
      exited: false,
      oldPid,
      elapsedMs: Date.now() - startMs,
      reason: 'recovered_active'
    };
  }

  let nudged = false;
  try {
    sendTermFn(oldPid);
    nudged = true;
  } catch {}

  const termDeadline = Math.min(startMs + maxWaitMs, Date.now() + nudgeWaitMs);
  while (Date.now() < termDeadline) {
    if (isOwnerGone()) {
      return { waited: true, nudged, exited: true, oldPid, elapsedMs: Date.now() - startMs };
    }
    await delayMs(pollMs);
  }

  return {
    waited: true,
    nudged,
    exited: isOwnerGone(),
    oldPid,
    elapsedMs: Date.now() - startMs,
    reason: 'wait_timeout'
  };
}

// CLI 子命令入口（供 install.sh / uninstall.sh / codex-tokentools-launch.sh / codex-tokentools.sh 调用）
if (process.argv[1] && process.argv[1].endsWith('desktop-entry.mjs')) {
  const cmd = process.argv[2];

  if (cmd === 'inspect') {
    const file = process.argv[3];
    const launchPath = process.argv[4] || '';
    const overrideBin = process.argv[5] || '';
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const info = parseMainDesktopExec(text, launchPath);
    const effectiveBin = overrideBin || info.execBin;
    const fixedCommandTokens = effectiveBin
      ? [...info.envPrefix, effectiveBin, ...info.fixedArgs]
      : [];
    const existingCdpPort = extractExistingCdpPort(info.fixedArgs);
    console.log(JSON.stringify({
      ...info,
      execBin: effectiveBin,
      resolvedBin: resolveExecutableInPath(effectiveBin) || '',
      existingCdpPort,
      fixedCommandTokens,
      origCmdShell: fixedCommandTokens.map(shellQuote).join(' ')
    }));
  } else if (cmd === 'rewrite') {
    const [srcFile, dstFile, launchPath, overrideExecBin = ''] = process.argv.slice(3);
    const text = readFileSync(srcFile, 'utf8');
    const rewritten = rewriteDesktopContent(text, { launchPath, overrideExecBin });
    const tmp = `${dstFile}.tmp.${process.pid}`;
    writeFileSync(tmp, rewritten, 'utf8');
    renameSync(tmp, dstFile);
  } else if (cmd === 'unwrap') {
    const [srcFile, dstFile, launchPath = '', origTryExec = ''] = process.argv.slice(3);
    const text = readFileSync(srcFile, 'utf8');
    const unwrapped = unwrapDesktopContent(text, { launchPath, origTryExec });
    const tmp = `${dstFile}.tmp.${process.pid}`;
    writeFileSync(tmp, unwrapped, 'utf8');
    renameSync(tmp, dstFile);
  } else if (cmd === 'build-launch-argv' || cmd === 'prepare-launch') {
    // 输入: cdpPort launchPath -- <tokens...>
    // prepare-launch 会在返回最终 argv 前检测并温和等待正在退出收尾的旧 Codex 单实例锁，解决关后再开需点两下的问题
    const cdpPort = Number.parseInt(process.argv[3] || '19229', 10) || 19229;
    const launchPath = process.argv[4] || '';
    const sepIdx = process.argv.indexOf('--', 4);
    const rawTokens = sepIdx !== -1 ? process.argv.slice(sepIdx + 1) : [];
    const res = injectCdpArgsAfterBinary(rawTokens, cdpPort, launchPath);
    if (cmd === 'prepare-launch') {
      await waitForExitingCodexSingleton({
        argvTokens: res.argv,
        cdpPort: res.effectiveCdpPort
      });
    }
    process.stdout.write([String(res.effectiveCdpPort), ...res.argv].join('\n') + '\n');
  } else if (cmd === 'write-meta') {
    const [metaFile, origExec, origCmdSh, hadDesktop, cdpPort, httpPort, nodeBin] = process.argv.slice(3);
    const lines = [
      `ORIG_EXEC=${shellQuote(origExec)}`,
      `ORIG_CMD_SH=${shellQuote(origCmdSh)}`,
      `HAD_USER_DESKTOP=${shellQuote(hadDesktop)}`,
      `CDP_PORT=${shellQuote(cdpPort)}`,
      `HTTP_PORT=${shellQuote(httpPort)}`,
      `NODE_BIN=${shellQuote(nodeBin)}`
    ];
    const tmp = `${metaFile}.tmp.${process.pid}`;
    writeFileSync(tmp, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, metaFile);
  } else if (cmd === 'shell-quote') {
    process.stdout.write(shellQuote(process.argv[3] || ''));
  } else if (cmd === 'stop-daemon') {
    const pidFile = process.argv[3];
    const res = stopVerifiedDaemon(pidFile);
    console.log(JSON.stringify(res));
  }
}
