/**
 * 本机回环 HTTP / SSE API 服务（仅监听 127.0.0.1）
 * 改进要点：
 * 1) 新增轻量 /api/telemetry 接口供关闭面板时的底栏 HUD 轮询，免去每 2.5s 计算重型总览与价格表
 * 2) 独立网页（GET /）采用同源相对 API 路径（apiBase: ""），通过 localhost 或 127.0.0.1 打开均不触发跨源冲突
 * 3) 价格与汇率组合保存采用前置校验 + 失败回滚，绝不出现半套落盘且内存与磁盘分裂
 * 4) 暴露 SQLite 数据源诊断、三段 CDP 挂载状态、守护进程生命周期模式及活跃网页客户端计数
 */
import crypto from 'node:crypto';
import http from 'node:http';
import { URL } from 'node:url';
import { APP_VERSION } from './paths.mjs';
import { getSqliteDiagnostics } from './sqlite-reader.mjs';
import { buildStandalonePageHtml } from '../ui/injected-hud.mjs';

const MAX_BODY_BYTES = 256 * 1024;

function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

export function createHttpServer({
  paths,
  authToken,
  lifecycleMode = 'standalone-daemon',
  settingsStore,
  pricingStore,
  sessionIndex,
  speedTracker,
  quotaTracker,
  getCdpStatus,
  log = () => {}
}) {
  const token = authToken || crypto.randomBytes(32).toString('hex');
  const allowedHosts = new Set([
    `127.0.0.1:${paths.httpPort}`,
    `localhost:${paths.httpPort}`
  ]);
  const allowedOrigins = new Set([
    `http://127.0.0.1:${paths.httpPort}`,
    `http://localhost:${paths.httpPort}`
  ]);

  const sseClients = new Set();
  let lastStandalonePageAccessMs = 0;

  function isValidHost(hostHeader) {
    if (!hostHeader || typeof hostHeader !== 'string') return false;
    return allowedHosts.has(hostHeader.trim().toLowerCase());
  }

  function isAllowedOrigin(originHeader) {
    if (!originHeader) return true;
    return allowedOrigins.has(String(originHeader).trim().toLowerCase());
  }

  function isValidReferer(refererHeader) {
    if (!refererHeader) return true;
    try {
      const u = new URL(refererHeader);
      return allowedOrigins.has(u.origin.toLowerCase());
    } catch {
      return false;
    }
  }

  function setStrictLocalHeaders(req, res) {
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CTT-Token');
  }

  function verifyCaller(req, { requireWriteAuth = false } = {}) {
    if (!isValidHost(req.headers.host)) {
      return { ok: false, status: 403, error: 'FORBIDDEN_HOST' };
    }
    if (req.headers.origin && !isAllowedOrigin(req.headers.origin)) {
      return { ok: false, status: 403, error: 'FORBIDDEN_ORIGIN' };
    }
    if (requireWriteAuth) {
      if (req.headers.referer && !isValidReferer(req.headers.referer)) {
        return { ok: false, status: 403, error: 'FORBIDDEN_REFERER' };
      }
      const provided = String(req.headers['x-ctt-token'] || '');
      if (!constantTimeEqual(provided, token)) {
        return { ok: false, status: 403, error: 'INVALID_AUTH_TOKEN' };
      }
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/json')) {
        return { ok: false, status: 415, error: 'JSON_CONTENT_TYPE_REQUIRED' };
      }
    }
    return { ok: true };
  }

  async function buildStatusObject() {
    const cdp = typeof getCdpStatus === 'function'
      ? getCdpStatus()
      : { connected: false, targets: 0, targetsFound: 0, wsConnected: 0, hudMounted: 0 };
    const sqlite = await getSqliteDiagnostics(paths);
    return {
      lifecycleMode,
      activeWebClients: sseClients.size,
      cdpConnected: Boolean(cdp.connected),
      cdpTargets: Number(cdp.targets || 0),
      cdp: {
        targetsFound: Number(cdp.targetsFound || 0),
        wsConnected: Number(cdp.wsConnected || 0),
        hudMounted: Number(cdp.hudMounted || 0),
        pendingRetries: Number(cdp.pendingRetries || 0),
        lastError: cdp.lastError || null
      },
      sqlite,
      cdpPort: paths.cdpPort,
      httpPort: paths.httpPort,
      codexHome: paths.codexHome,
      configDir: paths.configDir
    };
  }

  async function buildCurrentPayload({ threadId = '', title = '', isBlank = false, strict = false } = {}) {
    const { thread, matchStatus } = sessionIndex.resolveActiveThreadWithStatus({ threadId, title, isBlank, strict });
    if (!thread) {
      return {
        threadId: null,
        title: '',
        model: '',
        isBlank: Boolean(isBlank),
        matched: false,
        matchStatus,
        context: null,
        speed: {
          tps: 0,
          ttftMs: 0,
          ttftType: 'none',
          lastDurationMs: 0,
          isStreaming: false,
          activityState: 'idle',
          method: 'none',
          history: []
        }
      };
    }

    const speed = await speedTracker.measureThread(thread);
    const ctx = thread.latestContext;
    const modelRate = pricingStore.getRate(ctx?.model || thread.model);
    const effectiveWindow = (ctx?.contextWindow > 0 ? ctx.contextWindow : modelRate.contextWindow) || 272000;

    return {
      threadId: thread.threadId,
      segmentCount: thread.segmentCount || 1,
      title: thread.title || '',
      model: ctx?.model || thread.model || 'unknown',
      updatedAtMs: thread.lastTsMs,
      isBlank: false,
      matched: true,
      matchStatus,
      userTurns: thread.userTurns || 0,
      context: ctx ? {
        used: ctx.contextUsed,
        window: effectiveWindow,
        percent: Math.min(100, Math.round((ctx.contextUsed / Math.max(1, effectiveWindow)) * 1000) / 10),
        lastStepInput: ctx.lastStepInput ?? ctx.contextUsed,
        cached: ctx.cached,
        fresh: ctx.fresh,
        output: ctx.output,
        visibleOutput: ctx.visibleOutput ?? ctx.output,
        reasoning: ctx.reasoning,
        includesReasoning: ctx.includesReasoning,
        reasoningMode: ctx.reasoningMode || 'none',
        lastStepTotal: ctx.lastStepTotal ?? (ctx.cached + ctx.fresh + ctx.output),
        cacheHitRate: ctx.cacheHitRate,
        compactions: ctx.compactions
      } : null,
      speed
    };
  }

  async function buildTelemetryOnly({ threadId = '', title = '', isBlank = false, strict = false, limitId = '' } = {}) {
    const snap = await sessionIndex.scan();
    const current = await buildCurrentPayload({ threadId, title, isBlank, strict });
    const status = await buildStatusObject();
    const settings = settingsStore.get();
    const quota = quotaTracker.buildQuotaReport(snap, Date.now(), { selectedLimitId: limitId });

    return {
      version: APP_VERSION,
      nowMs: Date.now(),
      settings,
      customCss: settings.customCssEnabled ? settingsStore.readCustomCss() : '',
      current,
      quotaSummary: {
        accountKey: quota.accountKey,
        activeLimitId: quota.activeLimitId,
        buckets: quota.buckets,
        planType: quota.planType,
        observedAtMs: quota.observedAtMs,
        primary: quota.primary,
        secondary: quota.secondary
      },
      status
    };
  }

  async function buildFullState({
    range = 'week',
    source = 'all',
    threadId = '',
    title = '',
    isBlank = false,
    strict = false,
    limitId = '',
    forceScan = false
  } = {}) {
    const snap = await sessionIndex.scan({ force: forceScan });
    const current = await buildCurrentPayload({ threadId, title, isBlank, strict });
    const status = await buildStatusObject();
    const settings = settingsStore.get();
    const overview = sessionIndex.buildOverview({
      range,
      source,
      mergeCliSources: settings.mergeCliSources
    });
    const quota = quotaTracker.buildQuotaReport(snap, Date.now(), { selectedLimitId: limitId });
    const pricingModels = pricingStore.listModels(snap.observedModels);

    return {
      version: APP_VERSION,
      nowMs: Date.now(),
      settings,
      customCss: settings.customCssEnabled ? settingsStore.readCustomCss() : '',
      customCssRaw: settingsStore.readCustomCss(),
      pricing: {
        meta: pricingStore.meta,
        models: pricingModels
      },
      overview,
      quota,
      current,
      status
    };
  }

  function broadcastEvent(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      if (client.res.writableNeedDrain || client.res.destroyed) continue;
      try {
        client.res.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  let lastBroadcastDigest = '';
  let pollingEvents = false;
  let lastSseError = null;
  const pollTimer = setInterval(async () => {
    if (pollingEvents || sseClients.size === 0) return;
    pollingEvents = true;
    try {
      const snap = await sessionIndex.scan();
      const settings = settingsStore.get();
      const customCss = settings.customCssEnabled ? settingsStore.readCustomCss() : '';
      const status = await buildStatusObject();
      const nowMs = Date.now();
      const quotaByLimit = new Map();
      const currentByContext = new Map();

      for (const client of sseClients) {
        if (client.res.writableNeedDrain || client.res.destroyed) continue;
        if (!quotaByLimit.has(client.limitId)) {
          quotaByLimit.set(client.limitId, quotaTracker.buildQuotaReport(snap, nowMs, { selectedLimitId: client.limitId }));
        }
        const quota = quotaByLimit.get(client.limitId);
        const context = { threadId: client.threadId, title: client.title, isBlank: client.isBlank, strict: client.strict };
        const contextKey = JSON.stringify(context);
        if (!currentByContext.has(contextKey)) currentByContext.set(contextKey, await buildCurrentPayload(context));
        const current = currentByContext.get(contextKey);
        if (!sseClients.has(client) || client.res.writableNeedDrain || client.res.destroyed) continue;
        const payload = {
          nowMs,
          settings,
          customCss,
          current,
          status,
          quotaSummary: {
            accountKey: quota.accountKey,
            activeLimitId: quota.activeLimitId,
            buckets: quota.buckets,
            planType: quota.planType,
            observedAtMs: quota.observedAtMs,
            primary: quota.primary,
            secondary: quota.secondary
          }
        };
        const digest = JSON.stringify({
          s: settings,
          css: customCss,
          c: current,
          cdp: status.cdp,
          quota: [quota.accountKey, quota.activeLimitId, quota.buckets, quota.observedAtMs,
            quota.primary.forecast, quota.secondary.forecast]
        });
        if (digest !== client.lastDigest || nowMs - client.lastPushMs > 15_000) {
          client.lastDigest = digest;
          client.lastPushMs = nowMs;
          client.res.write(`event: telemetry\ndata: ${JSON.stringify(payload)}\n\n`);
        }
      }
      lastBroadcastDigest = String(nowMs);
      lastSseError = null;
    } catch (err) {
      const message = err?.message || String(err);
      if (lastSseError !== message) log('warn', `SSE telemetry: ${message}`);
      lastSseError = message;
    } finally {
      pollingEvents = false;
    }
  }, 1500);
  pollTimer.unref?.();

  const server = http.createServer(async (req, res) => {
    setStrictLocalHeaders(req, res);

    const baseCheck = verifyCaller(req, { requireWriteAuth: false });
    if (!baseCheck.ok) {
      sendJson(res, baseCheck.status, { error: baseCheck.error });
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://${paths.httpHost}:${paths.httpPort}`);
    } catch {
      sendJson(res, 400, { error: 'BAD_URL' });
      return;
    }

    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        const status = await buildStatusObject();
        sendJson(res, 200, {
          ok: true,
          app: 'codex-tokentools',
          version: APP_VERSION,
          pid: process.pid,
          lifecycleMode: status.lifecycleMode,
          cdpConnected: status.cdpConnected,
          cdpTargets: status.cdpTargets,
          cdp: status.cdp,
          sqlite: status.sqlite,
          cdpPort: paths.cdpPort,
          httpPort: paths.httpPort,
          lastBroadcastDigest
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/telemetry') {
        const data = await buildTelemetryOnly({
          threadId: url.searchParams.get('threadId') || '',
          title: url.searchParams.get('title') || '',
          isBlank: url.searchParams.get('isBlank') === '1',
          strict: url.searchParams.get('strict') === '1',
          limitId: url.searchParams.get('limitId') || ''
        });
        sendJson(res, 200, data);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        if (req.headers.referer) lastStandalonePageAccessMs = Date.now();
        const data = await buildFullState({
          range: url.searchParams.get('range') || 'week',
          source: url.searchParams.get('source') || 'all',
          threadId: url.searchParams.get('threadId') || '',
          title: url.searchParams.get('title') || '',
          isBlank: url.searchParams.get('isBlank') === '1',
          strict: url.searchParams.get('strict') === '1',
          limitId: url.searchParams.get('limitId') || '',
          forceScan: url.searchParams.get('force') === '1'
        });
        sendJson(res, 200, data);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        lastStandalonePageAccessMs = Date.now();
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });
        res.write(': connected\n\n');
        const client = {
          res,
          threadId: url.searchParams.get('threadId') || '',
          title: url.searchParams.get('title') || '',
          isBlank: url.searchParams.get('isBlank') === '1',
          strict: url.searchParams.get('strict') === '1',
          limitId: url.searchParams.get('limitId') || '',
          lastDigest: '',
          lastPushMs: 0
        };
        sseClients.add(client);
        res.on('close', () => sseClients.delete(client));

        try {
          const initPayload = await buildTelemetryOnly({
            threadId: client.threadId,
            title: client.title,
            isBlank: client.isBlank,
            strict: client.strict,
            limitId: client.limitId
          });
          if (sseClients.has(client) && !client.lastPushMs && !res.writableNeedDrain && !res.destroyed) {
            client.lastPushMs = Date.now();
            res.write(`event: telemetry\ndata: ${JSON.stringify(initPayload)}\n\n`);
          }
        } catch (err) {
          log('warn', `Initial SSE telemetry: ${err?.message || err}`);
        }
        return;
      }

      if (req.method === 'POST') {
        const writeCheck = verifyCaller(req, { requireWriteAuth: true });
        if (!writeCheck.ok) {
          sendJson(res, writeCheck.status, { error: writeCheck.error });
          return;
        }

        if (pathname === '/api/settings') {
          const body = await readJsonBody(req);
          const updated = settingsStore.update(body);
          const customCss = updated.customCssEnabled ? settingsStore.readCustomCss() : '';
          broadcastEvent('settings', { settings: updated, customCss });
          sendJson(res, 200, { ok: true, settings: updated, customCss });
          return;
        }

        if (pathname === '/api/custom-css') {
          const body = await readJsonBody(req);
          const saved = settingsStore.writeCustomCss(body?.css ?? '');
          const settings = settingsStore.get();
          broadcastEvent('settings', {
            settings,
            customCss: settings.customCssEnabled ? saved : ''
          });
          sendJson(res, 200, {
            ok: true,
            css: saved,
            customCssEnabled: Boolean(settings.customCssEnabled)
          });
          return;
        }

        if (pathname === '/api/pricing') {
          const body = await readJsonBody(req);

          // 前置校验汇率，防止价格已写盘而汇率非法导致半套生效
          let nextFx = undefined;
          if (body?.fxRate !== undefined) {
            const parsedFx = Number(body.fxRate);
            if (!Number.isFinite(parsedFx) || parsedFx < 1 || parsedFx > 20) {
              sendJson(res, 400, { error: '汇率必须在 1 ~ 20 之间' });
              return;
            }
            nextFx = Math.round(parsedFx * 1000) / 1000;
          }

          const prevOverrides = pricingStore.getOverrides();
          let ratesSaved = false;

          if (body?.reset === true) {
            pricingStore.resetRates();
            ratesSaved = true;
          } else if (body?.rates && typeof body.rates === 'object' && Object.keys(body.rates).length > 0) {
            pricingStore.updateRates(body.rates);
            ratesSaved = true;
          }

          if (nextFx !== undefined) {
            try {
              settingsStore.update({ fxRate: nextFx });
            } catch (fxErr) {
              // 若第二阶段写 settings.json 失败，尽力回滚 pricing.json 以保持两份配置原子一致
              let rolledBack = false;
              if (ratesSaved) {
                try {
                  pricingStore.resetRates();
                  if (Object.keys(prevOverrides).length > 0) pricingStore.updateRates(prevOverrides);
                  rolledBack = true;
                } catch {}
              }
              sendJson(res, 500, {
                error: rolledBack
                  ? `保存汇率失败，已回滚单价变更: ${fxErr?.message || 'WRITE_ERROR'}`
                  : `单价已保存，但汇率写盘失败: ${fxErr?.message || 'WRITE_ERROR'}`
              });
              return;
            }
          }

          const state = await buildFullState({
            range: body?.range || 'week',
            source: body?.source || 'all',
            threadId: body?.threadId || '',
            title: body?.title || '',
            isBlank: Boolean(body?.isBlank),
            strict: Boolean(body?.strict),
            limitId: body?.limitId || ''
          });
          broadcastEvent('pricing', { ok: true });
          sendJson(res, 200, { ok: true, state });
          return;
        }

        if (pathname === '/api/quota/refresh') {
          const body = await readJsonBody(req);
          const resLive = await quotaTracker.refreshLive({ force: Boolean(body?.force) });
          const snap = await sessionIndex.scan({ force: true });
          const quota = quotaTracker.buildQuotaReport(snap, Date.now(), { selectedLimitId: body?.limitId || '' });
          sendJson(res, 200, { ok: Boolean(resLive.ok), live: resLive, quota });
          return;
        }
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        lastStandalonePageAccessMs = Date.now();
        // 使用同源相对 API 路径 (apiBase: '')，彻底消除 localhost 与 127.0.0.1 之间的跨源不匹配
        const html = buildStandalonePageHtml({
          apiBase: '',
          version: APP_VERSION,
          authToken: token,
          lifecycleMode
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self';"
        });
        res.end(html);
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      const code = err?.code === 'CSS_TOO_LARGE' || err?.message === 'PAYLOAD_TOO_LARGE'
        ? 413
        : (err?.code === 'INVALID_MODEL_PRICE' || err?.message === 'INVALID_JSON' ? 400 : 500);
      sendJson(res, code, { error: err?.message || 'INTERNAL_ERROR' });
    }
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(paths.httpPort, paths.httpHost, () => {
        server.off('error', reject);
        resolve({ host: paths.httpHost, port: paths.httpPort });
      });
    });
  }

  function close() {
    clearInterval(pollTimer);
    for (const c of sseClients) {
      try { c.res.end(); } catch {}
    }
    sseClients.clear();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  function getActiveClientCount() {
    const recentAccess = Date.now() - lastStandalonePageAccessMs < 20_000 ? 1 : 0;
    return sseClients.size + recentAccess;
  }

  return { server, start, close, broadcastEvent, getActiveClientCount, authToken: token };
}
