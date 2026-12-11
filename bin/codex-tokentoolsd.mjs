#!/usr/bin/env node
/**
 * codex-tokentoolsd — Codex TokenTools 本地后台守护进程
 * - 启动时核验 Node.js >= 20.11.0 并自动裁剪过大的历史日志文件
 * - 区分 standalone-daemon（常驻）与 desktop-managed（随桌面退出，但当独立网页正在被打开浏览时保持在线）
 * - 退出时异步等待 CDP 清理函数移除页面 HUD 与定时器，并写入带进程身份标记的 PID 文件
 */
import crypto from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import http from 'node:http';
import {
  APP_VERSION,
  checkNodeVersion,
  ensureConfigDir,
  resolvePaths,
  trimFileLinesIfOversized
} from '../lib/paths.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { createPricingStore } from '../lib/pricing.mjs';
import { createSessionIndex } from '../lib/session-index.mjs';
import { createSpeedTracker } from '../lib/speed-tracker.mjs';
import { createQuotaTracker } from '../lib/quota-tracker.mjs';
import { createHttpServer } from '../lib/http-server.mjs';
import { createCdpManager } from '../lib/cdp-client.mjs';
import { installCrashMonitor } from '../lib/crash-log.mjs';
import { buildInjectedClientScript } from '../ui/injected-hud.mjs';

const nodeCheck = checkNodeVersion();
if (!nodeCheck.ok) {
  console.error(`[codex-tokentoolsd] Node.js v${nodeCheck.version} 版本过低，至少需要 v${nodeCheck.minRequired}`);
  process.exit(1);
}

const args = new Set(process.argv.slice(2));
const watchCodex = args.has('--watch-codex');
const quiet = args.has('--quiet');
const lifecycleMode = watchCodex ? 'desktop-managed' : 'standalone-daemon';

const paths = resolvePaths(process.env);
ensureConfigDir(paths);
trimFileLinesIfOversized(paths.logFile, { maxBytes: 512 * 1024, keepLines: 1000 });
trimFileLinesIfOversized(paths.quotaHistoryFile, { maxBytes: 512 * 1024, keepLines: 1500 });

let logCounter = 0;
let logWrites = Promise.resolve();
function log(level, msg) {
  const line = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${msg}`;
  if (!quiet) {
    if (level === 'error' || level === 'warn') console.error(line);
    else console.log(line);
  }
  logWrites = logWrites.then(async () => {
    await appendFile(paths.logFile, line + '\n', { encoding: 'utf8', mode: 0o600 });
    logCounter += 1;
    if (logCounter % 200 === 0) {
      trimFileLinesIfOversized(paths.logFile, { maxBytes: 512 * 1024, keepLines: 1000 });
    }
  }).catch(() => {});
}

// 致命异常同步留痕；退出行为保持 Node 默认（非零退出），可恢复错误在各调用点单独捕获
installCrashMonitor(paths.logFile);

function checkExistingDaemon(host, port) {
  return new Promise((resolve) => {
    const req = http.get(
      { host, port, path: '/api/health', headers: { Host: `${host}:${port}` }, timeout: 900 },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            resolve(Boolean(j?.ok && j?.app === 'codex-tokentools'));
          } catch {
            resolve(false);
          }
        });
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function main() {
  if (await checkExistingDaemon(paths.httpHost, paths.httpPort)) {
    log('info', `Daemon already running at http://${paths.httpHost}:${paths.httpPort}, exiting duplicate starter.`);
    process.exit(0);
  }

  const authToken = crypto.randomBytes(32).toString('hex');
  const settingsStore = createSettingsStore(paths);
  const pricingStore = createPricingStore(paths);
  const sessionIndex = createSessionIndex(paths, pricingStore);
  const speedTracker = createSpeedTracker(paths);
  const quotaTracker = createQuotaTracker(paths, pricingStore);

  let cdpManager = null;

  const httpServer = createHttpServer({
    paths,
    authToken,
    lifecycleMode,
    settingsStore,
    pricingStore,
    sessionIndex,
    speedTracker,
    quotaTracker,
    log,
    getCdpStatus: () => (cdpManager ? cdpManager.getStatus() : { connected: false, targets: 0 })
  });

  try {
    await httpServer.start();
  } catch (err) {
    log('error', `Failed to bind http://${paths.httpHost}:${paths.httpPort}: ${err?.message || err}`);
    process.exit(1);
  }

  // PID 文件写入 JSON（含 pid 与 startedAtMs），配合 /proc/<pid>/cmdline 校验防止 PID 重用误杀
  const pidMeta = JSON.stringify({
    pid: process.pid,
    app: 'codex-tokentoolsd',
    startedAtMs: Date.now(),
    httpPort: paths.httpPort,
    cdpPort: paths.cdpPort
  });
  try {
    writeFileSync(paths.pidFile, pidMeta + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {}

  cdpManager = createCdpManager({
    paths,
    authToken,
    log,
    getInjectedScript: () => buildInjectedClientScript({
      apiBase: `http://${paths.httpHost}:${paths.httpPort}`,
      version: APP_VERSION
    })
  });

  cdpManager.start();
  log('info', `codex-tokentoolsd v${APP_VERSION} (${lifecycleMode}) ready at http://${paths.httpHost}:${paths.httpPort}, CDP ${paths.cdpHost}:${paths.cdpPort}`);

  // 延后一个事件循环再做首次全量历史扫描，避免同步读取大文件阻塞首轮 CDP 挂载与健康检查响应
  const initScanTimer = setTimeout(() => {
    sessionIndex.scan({ force: true }).catch((err) => log('warn', `Initial rollout scan: ${err?.message || err}`));
  }, 60);
  initScanTimer.unref?.();

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearTimeout(initScanTimer);
    log('info', `Shutting down (${signal})`);
    try { await cdpManager.stop(); } catch {}
    try { await httpServer.close(); } catch {}
    try {
      if (existsSync(paths.pidFile)) {
        const raw = readFileSync(paths.pidFile, 'utf8').trim();
        let ownerPid = Number.parseInt(raw, 10);
        if (raw.startsWith('{')) {
          ownerPid = JSON.parse(raw)?.pid;
        }
        if (ownerPid === process.pid) unlinkSync(paths.pidFile);
      }
    } catch {}
    await logWrites;
    process.exit(0);
  };

  const onSignal = (signal) => {
    shutdown(signal).catch((err) => log('error', `Shutdown failed: ${err?.stack || err}`));
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  // 桌面托管模式：若独立网页正被用户打开浏览，则保持在线不退出
  if (watchCodex) {
    const startedAt = Date.now();
    const watchTimer = setInterval(() => {
      if (httpServer.getActiveClientCount() > 0) return;
      const st = cdpManager.getStatus();
      const now = Date.now();
      if (st.hasEverAttached && st.targetsFound === 0 && !st.connected && st.lastTargetSeenMs > 0 && now - st.lastTargetSeenMs > 25_000) {
        clearInterval(watchTimer);
        shutdown('CODEX_EXITED');
      } else if (!st.hasEverAttached && st.targetsFound === 0 && now - startedAt > 180_000) {
        clearInterval(watchTimer);
        shutdown('NO_CDP_TARGET_TIMEOUT');
      }
    }, 5000);
    watchTimer.unref?.();
  }
}

main().catch(async (err) => {
  log('error', `Fatal startup error: ${err?.stack || err}`);
  await logWrites;
  process.exit(1);
});
