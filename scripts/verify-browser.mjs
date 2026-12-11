import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants as fsConstants } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { APP_VERSION } from '../lib/paths.mjs';
import { buildInjectedClientScript } from '../ui/injected-hud.mjs';

function runFixture(runtime) {
  return `(async () => {
    const assert = (condition, message) => { if (!condition) throw new Error(message); };
    const progress = (label) => fetch('/progress', { method: 'POST', body: label }).catch(() => {});
    progress('fixture-start');
    const intervals = new Set();
    const originalInterval = window.setInterval.bind(window);
    const originalClear = window.clearInterval.bind(window);
    window.setInterval = (...args) => {
      const id = originalInterval(...args);
      intervals.add(id);
      return id;
    };
    window.clearInterval = (id) => { intervals.delete(id); originalClear(id); };
    const requests = [];
    window.__cttBridgeSend = (request) => { requests.push(JSON.parse(request)); };
    const mountedRuntime = ${JSON.stringify(runtime)};
    try {
      assert(eval(mountedRuntime).mounted, 'Initial HUD injection failed');
      progress('mounted');
      const prior = window.__cttBridgeResolve;
      assert(requests.length === 1, 'Expected one initial telemetry request');
      assert(eval(mountedRuntime).mounted, 'HUD re-injection failed');
      assert(requests.length === 2, 'Expected one telemetry request from each instance');
      prior(requests[0].reqId, true, { customCss: 'body { color: red; }' });
      window.__cttBridgeResolve(requests[1].reqId, true, {
        settings: { customCssEnabled: true, hudEnabled: true, showContext: true, showSpeed: true, showQuota: true },
        customCss: 'body { color: blue; }',
        current: { speed: { method: 'request_average', tps: 30.4 } }
      });
      await Promise.resolve();
      assert(intervals.size === 1, 'Re-injection left an extra polling interval');
      const hosts = document.querySelectorAll('#codex-tokentools-host');
      assert(hosts.length === 1, 'Re-injection left a duplicate HUD');
      assert(hosts[0].shadowRoot.querySelector('#cttTps').textContent === '30.4', 'HUD did not render request average');
      window.__cttOnTelemetry({ current: { speed: { method: 'none', lastMeasured: { tsMs: Date.now(), tps: 44.7 } } } });
      assert(hosts[0].shadowRoot.querySelector('#cttTps').textContent === '44.7', 'HUD did not retain the last measured request');
      assert(hosts[0].shadowRoot.querySelector('#cttRateLabel').textContent.trim() === '上次', 'Previous rate must be labelled');
      const styles = document.querySelectorAll('#codex-tokentools-host-css');
      assert(styles.length === 1 && styles[0].textContent.includes('color: blue'), 'Old or duplicate host CSS survived');
      progress('rendered');
      // 关闭展开动画，保证测到的是最终位置而不是过渡中的中间帧
      const measureCss = document.createElement('style');
      measureCss.textContent = '.ctt-popover{transition:none !important}';
      hosts[0].shadowRoot.appendChild(measureCss);
      // 直接指定 280px 宽的窄停靠位，不依赖页面锚点重排（无头环境里 rAF 可能被节流）
      const dock = hosts[0].shadowRoot.querySelector('#cttHudDock');
      assert(dock, 'HUD dock missing');
      // 保留窄窗的换行布局（left/right 两组上下排），右侧额度胶囊随之靠近左侧，复现越界
      dock.classList.remove('ctt-hidden');
      dock.classList.add('narrow', 'stacked');
      dock.style.left = '8px';
      dock.style.top = '48px';
      dock.style.width = '280px';
      const quotaPill = hosts[0].shadowRoot.querySelector('#cttPillQuota');
      const quotaPop = hosts[0].shadowRoot.querySelector('#cttPopQuota');
      assert(quotaPill && quotaPop, 'Quota pill or popover missing');
      assert(quotaPop.getBoundingClientRect().width > 0, 'Quota popover must be laid out before measuring');
      quotaPill.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
      const popRect = quotaPop.getBoundingClientRect();
      const diag = JSON.stringify({
        vw: window.innerWidth, left: popRect.left, right: popRect.right, width: popRect.width,
        shift: getComputedStyle(quotaPop).getPropertyValue('--ctt-pop-x'),
        transform: getComputedStyle(quotaPop).transform,
        dockLeft: dock ? dock.style.left : null, dockWidth: dock ? dock.style.width : null,
        dockClass: dock ? dock.className : null, pillRight: quotaPill.getBoundingClientRect().right
      });
      assert(popRect.left >= 7.5, 'Narrow composer: quota popover must not cross the left viewport edge ' + diag);
      assert(popRect.right <= window.innerWidth - 7.5, 'Quota popover must stay inside the right viewport edge');
      progress('popover-clamped');
      const cleanup = window.__codexTokenToolsCleanup;
      assert(cleanup() && cleanup(), 'HUD cleanup should be idempotent');
      assert(intervals.size === 0, 'Cleanup left a polling interval');
      assert(!document.getElementById('codex-tokentools-host'), 'Cleanup left the HUD');
      assert(!document.getElementById('codex-tokentools-host-css'), 'Cleanup left host CSS');
      progress('cleaned');
      await fetch('/result', { method: 'POST', body: 'ok' });
    } catch (error) {
      await fetch('/result', { method: 'POST', body: String(error.message || error) + ' || ' + String(error.stack || '') });
    }
  })();`;
}

function resolveBrowser() {
  const requested = process.env.CTT_TEST_BROWSER || '';
  const names = requested
    ? [requested]
    : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'firefox'];
  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean);
  for (const name of names) {
    const candidates = name.includes('/') ? [name] : pathDirs.map((dir) => join(dir, name));
    for (const candidate of candidates) {
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {}
    }
  }
  return '';
}

const binary = resolveBrowser();
if (!binary) {
  console.error('未找到可用浏览器。请安装 Chrome/Chromium/Firefox，或用 CTT_TEST_BROWSER 指定可执行文件路径。');
  process.exit(1);
}
const profile = await mkdtemp(join(tmpdir(), 'ctt-browser-'));
const runtime = buildInjectedClientScript({ apiBase: '', version: APP_VERSION });
const fixture = runFixture(runtime).replace(/<\/script/gi, '<\\/script');
let report;
let lastProgress = '';
const reported = new Promise((resolve) => { report = resolve; });
const server = createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/progress') {
    let body = '';
    for await (const chunk of req) { body = (body + chunk.toString()).slice(0, 200); }
    lastProgress = body;
    res.writeHead(204).end();
    return;
  }
  if (req.method === 'POST' && req.url === '/result') {
    let body = '';
    for await (const chunk of req) { body = (body + chunk.toString()).slice(0, 4000); }
    res.writeHead(204).end();
    report(body);
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>TokenTools test</title><style>html,body{margin:0}main{width:280px;padding:24px 0}[data-thread-scroll-footer]{width:280px}[data-composer-surface-variant]{width:280px}</style><main><div data-thread-scroll-footer><div data-above-composer-conversation-id="01a25973-7068-7212-ba7a-4c90ec4e6f08"><div data-composer-surface-variant><textarea data-composer-input placeholder="测试输入框"></textarea></div></div></div></main><script>${fixture}</script>`);
  }
});

let child;
let stopped;
let timer;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  const flags = basename(binary).includes('firefox')
    ? ['--headless', '--no-remote', '--profile', profile]
    : ['--headless', '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--disable-dev-shm-usage',
      '--no-sandbox', '--disable-extensions', '--mute-audio', '--window-size=1280,900', '--enable-logging=stderr',
      `--user-data-dir=${profile}`];
  if (!basename(binary).includes('firefox') && process.getuid?.() === 0) flags.push('--no-sandbox');
  child = spawn(binary, [...flags, url], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (data) => { stderr = (stderr + data.toString()).slice(-2000); });
  stopped = new Promise((resolve) => {
    child.once('exit', (code) => resolve(`Browser exited before reporting (${code})\n${stderr}`));
    child.once('error', (err) => resolve(err.message));
  });
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(`Browser test timed out (last progress: ${lastProgress || 'none'})\n${stderr}`), 25_000);
  });
  assert.equal(await Promise.race([reported, stopped, timeout]), 'ok');
  console.log(`HUD mount, re-mount and cleanup passed in ${basename(binary)}`);
} finally {
  clearTimeout(timer);
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    if (!(await Promise.race([stopped.then(() => true), delay(2000, false, { ref: false })]))) {
      child.kill('SIGKILL');
      await stopped;
    }
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
