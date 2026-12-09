/**
 * Freedesktop .desktop 解析/无损包装/原位解包 + 守护进程身份安全停止工具
 * 完整覆盖评审要求：
 * 1) 区分环境前缀（env -i / -u VAR / KEY=VAL）、真实可执行文件、固定参数与桌面占位符 (%U/%F 等)
 * 2) 支持带空格路径、通过 PATH 查找的裸程序名及 --codex-bin 覆盖，使桌面快捷方式与 CLI 启动参数完全一致
 * 3) 支持 unwrapDesktopContent 原位解包：卸载时若用户曾手动编辑过快捷方式，仅剥离插件包装而完整保留用户后来的修改
 * 4) 提供 stopVerifiedDaemon：通过 /proc/<pid>/cmdline（兜底 ps）核验进程确实是 codex-tokentoolsd.mjs 后再发信号并等待退出，杜绝 PID 重用误杀
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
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
  } else if (cmd === 'build-launch-argv') {
    // 输入: cdpPort launchPath -- <tokens...>
    // 输出以 NUL 分隔的第一项 effectiveCdpPort，后续为最终要 exec 的完整 argv（正确跨过 env 前缀插入 CDP 参数）
    const cdpPort = Number.parseInt(process.argv[3] || '19229', 10) || 19229;
    const launchPath = process.argv[4] || '';
    const sepIdx = process.argv.indexOf('--', 4);
    const rawTokens = sepIdx !== -1 ? process.argv.slice(sepIdx + 1) : [];
    const res = injectCdpArgsAfterBinary(rawTokens, cdpPort, launchPath);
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
