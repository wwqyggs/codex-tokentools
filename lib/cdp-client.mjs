/**
 * 零依赖 Chrome DevTools Protocol (CDP) 客户端管理器（隔离世界 + 失败退避重试 + 优雅卸载）
 * 关键加固：
 * 1) 真实挂载确认：检查 Runtime.evaluate 的 exceptionDetails 及返回值 { mounted: true }；抛错或未就绪时释放会话并按指数退避重试
 * 2) 三段状态可观测：区分 targetsFound（发现主窗口）、wsConnected（调试通道已连）、hudMounted（HUD 实际挂载就绪）
 * 3) 隔离执行世界（Page.createIsolatedWorld）：桥接函数 __cttBridgeSend 仅注入到主框架的专用隔离上下文 codex-tokentools，主页面脚本与子 iframe 不可见，且每次调用严格校验 executionContextId
 * 4) 优雅停用清理：stop() 时主动在隔离上下文执行 __codexTokenToolsCleanup()，实时移除 HUD 节点与定时器
 * 5) 完整 RFC 6455 分片重组：旧版 Node 兜底 WebSocket 客户端支持 FIN=0 多帧延续分片重组与穿插控制帧
 */
import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { URL } from 'node:url';

const ISOLATED_WORLD_NAME = 'codex-tokentools';
const CODEX_WINDOW_PATHS = new Set(['/', '/index.html', '/detached-window.html']);
const CODEX_THREAD_ROUTE_RE = /^\/(?:local|remote|hotkey-window\/thread)\/[a-z0-9_-]+\/?$/i;

const ALLOWED_BRIDGE_GET_PATHS = new Set(['/api/state', '/api/telemetry']);
const ALLOWED_BRIDGE_POST_PATHS = new Set([
  '/api/settings',
  '/api/custom-css',
  '/api/pricing',
  '/api/quota/refresh'
]);

function isCodexWindowRoute(route) {
  const [path] = route.split(/[?#]/, 1);
  return path === '/' || path === '/new' || path === '/detached-window' || CODEX_THREAD_ROUTE_RE.test(path);
}

function isCodexWindowUrl(rawUrl) {
  try {
    const { protocol, host, pathname, username, password, searchParams, hash } = new URL(rawUrl);
    if (protocol !== 'app:' || host !== '-' || username || password || !CODEX_WINDOW_PATHS.has(pathname)) return false;

    // index.html is also used by app surfaces such as /avatar-overlay.
    const routes = searchParams.getAll('initialRoute');
    if (routes.length > 1 || routes.some((route) => !isCodexWindowRoute(route))) return false;
    return !hash.startsWith('#/') || isCodexWindowRoute(hash.slice(1));
  } catch {
    return false;
  }
}

function isCodexMainFrame(frame) {
  return Boolean(frame?.id && !frame.parentId && isCodexWindowUrl(`${frame.url}${frame.urlFragment ?? ''}`));
}

export function isCodexUiTarget(t) {
  return Boolean(t?.type === 'page' && t.webSocketDebuggerUrl && isCodexWindowUrl(t.url));
}

export function isAllowedBridgeRequest(method, rawPath) {
  const m = String(method || '').toUpperCase();
  const p = String(rawPath || '');
  if (!p.startsWith('/api/')) return false;
  const qIdx = p.indexOf('?');
  const pathname = qIdx === -1 ? p : p.slice(0, qIdx);
  if (m === 'GET') return ALLOWED_BRIDGE_GET_PATHS.has(pathname);
  if (m === 'POST') return ALLOWED_BRIDGE_POST_PATHS.has(pathname);
  return false;
}

/**
 * 纯函数式的 RFC 6455 WebSocket 帧解码器（完整支持 FIN=0 分片重组与穿插 Ping/Close 控制帧），
 * 同时导出以便在回归测试中直接对分片消息做协议级验证。
 */
export function createWsFrameParser({ onTextMessage, onPing, onClose }) {
  let buf = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks = [];

  return function pushChunk(chunk) {
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);

    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      if (buf.length < offset + maskBytes + len) return;

      let payload = buf.subarray(offset + maskBytes, offset + maskBytes + len);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        const unmasked = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      } else {
        // 拷贝出独立切片，避免持有底层大接收缓冲区引用
        payload = Buffer.from(payload);
      }
      buf = buf.subarray(offset + maskBytes + len);

      // 控制帧（RFC 6455 允许穿插在分片数据帧中间）
      if (opcode >= 0x08) {
        if (opcode === 0x08) {
          onClose?.();
          return;
        }
        if (opcode === 0x09) {
          onPing?.(payload);
        }
        continue;
      }

      // 数据帧与延续帧（opcode 0x00=continuation, 0x01=text, 0x02=binary）
      if (opcode !== 0x00) {
        fragOpcode = opcode;
        fragChunks = [payload];
      } else if (fragOpcode !== 0) {
        fragChunks.push(payload);
      } else {
        // 孤立的 continuation 帧：安全丢弃
        continue;
      }

      if (fin) {
        const fullPayload = fragChunks.length === 1 ? fragChunks[0] : Buffer.concat(fragChunks);
        const completedOpcode = fragOpcode;
        fragOpcode = 0;
        fragChunks = [];
        if (completedOpcode === 0x01) {
          onTextMessage?.(fullPayload.toString('utf8'));
        }
      }
    }
  };
}

export function encodeWsClientFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  const mask = crypto.randomBytes(4);
  let header;
  if (len < 126) {
    header = Buffer.alloc(6);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | len;
    mask.copy(header, 2);
  } else if (len < 65536) {
    header = Buffer.alloc(8);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
    mask.copy(header, 4);
  } else {
    header = Buffer.alloc(14);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
    mask.copy(header, 10);
  }
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) masked[i] = payloadBuf[i] ^ mask[i & 3];
  return Buffer.concat([header, masked]);
}

export function createMinimalWs(wsUrl) {
  const u = new URL(wsUrl);
  const host = u.hostname.startsWith('[') ? u.hostname.slice(1, -1) : u.hostname;
  const port = Number(u.port || 80);
  const path = `${u.pathname}${u.search}`;
  const key = crypto.randomBytes(16).toString('base64');

  const handlers = { open: [], message: [], close: [], error: [] };
  let socket = null;
  let upgraded = false;
  let handshakeBuf = Buffer.alloc(0);
  let closed = false;

  const emit = (ev, arg) => {
    for (const fn of handlers[ev] || []) {
      try { fn(arg); } catch {}
    }
  };

  function close() {
    if (closed) return;
    closed = true;
    try { socket?.destroy(); } catch {}
    emit('close', {});
  }

  function sendFrame(opcode, payloadBuf) {
    if (!socket || closed) return;
    socket.write(encodeWsClientFrame(opcode, payloadBuf));
  }

  const pushFrames = createWsFrameParser({
    onTextMessage: (text) => emit('message', { data: text }),
    onPing: (payload) => sendFrame(0x0a, payload),
    onClose: () => close()
  });

  socket = net.createConnection({ host, port }, () => {
    const req = [
      `GET ${path} HTTP/1.1`,
      `Host: ${u.host}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '\r\n'
    ].join('\r\n');
    socket.write(req);
  });

  socket.on('data', (chunk) => {
    if (!upgraded) {
      handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
      const idx = handshakeBuf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const head = handshakeBuf.subarray(0, idx).toString('utf8');
      if (!head.includes(' 101 ')) {
        emit('error', new Error('WS_UPGRADE_FAILED'));
        close();
        return;
      }
      upgraded = true;
      const rest = handshakeBuf.subarray(idx + 4);
      handshakeBuf = Buffer.alloc(0);
      emit('open', {});
      if (rest.length > 0) pushFrames(rest);
      return;
    }
    pushFrames(chunk);
  });

  socket.on('error', (err) => emit('error', err));
  socket.on('close', () => close());

  return {
    addEventListener: (ev, fn) => { if (handlers[ev]) handlers[ev].push(fn); },
    send: (text) => sendFrame(0x01, Buffer.from(String(text), 'utf8')),
    close
  };
}

function defaultOpenWebSocket(wsUrl) {
  if (typeof globalThis.WebSocket === 'function') {
    return new globalThis.WebSocket(wsUrl);
  }
  return createMinimalWs(wsUrl);
}

function fetchCdpTargets(host, port, timeoutMs, signal) {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host, port, path: '/json/list', agent: false, timeout: timeoutMs, signal },
      (res) => {
        res.on('error', reject);
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`CDP_HTTP_${res.statusCode}`));
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body);
            if (!Array.isArray(parsed)) throw new Error('Expected target array');
            resolve(parsed);
          } catch {
            reject(new Error('CDP_INVALID_TARGET_LIST'));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('CDP_DISCOVERY_TIMEOUT')));
  });
}

export async function fetchLocalCdpTargets(host, port, timeoutMs = 1500) {
  const preferred = host === '[::1]' ? '::1' : host === 'localhost' ? '127.0.0.1' : host;
  if (preferred !== '127.0.0.1' && preferred !== '::1') throw new Error('CDP_HOST_NOT_LOOPBACK');

  const addresses = [preferred, preferred === '::1' ? '127.0.0.1' : '::1'];
  const controller = new AbortController();
  let reachableTargets;
  try {
    const attempts = addresses.map(async (address) => {
      const targets = await fetchCdpTargets(address, port, timeoutMs, controller.signal);
      if (targets.some(isCodexUiTarget)) return targets;
      // 另一种地址族可能有真正的 Codex 窗口。两个并行探测都结束后再使用已成功的空结果。
      reachableTargets ??= targets;
      throw new Error('CDP_NO_CODEX_UI');
    });
    return await Promise.any(attempts);
  } catch (err) {
    if (reachableTargets) return reachableTargets;
    const unavailable = new Set(['ECONNREFUSED', 'EAFNOSUPPORT', 'EADDRNOTAVAIL', 'ENETUNREACH']);
    throw err.errors.find((failure) => !unavailable.has(failure.code)) || err.errors[0];
  } finally {
    controller.abort();
  }
}

function defaultInvokeLocalApi(httpHost, httpPort, authToken, method, path, body) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Host: `${httpHost}:${httpPort}`,
      'X-CTT-Token': authToken
    };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    } else if (String(method || '').toUpperCase() === 'POST') {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = 2;
    }

    const req = http.request(
      {
        host: httpHost,
        port: httpPort,
        method: method || 'GET',
        path: path || '/api/state',
        headers,
        timeout: 10_000
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          try {
            const json = raw ? JSON.parse(raw) : {};
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
            else reject(new Error(json?.error || `HTTP_${res.statusCode}`));
          } catch {
            reject(new Error('INVALID_LOCAL_RESPONSE'));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('LOCAL_API_TIMEOUT'));
    });
    if (payload !== null) req.write(payload);
    else if (String(method || '').toUpperCase() === 'POST') req.write('{}');
    req.end();
  });
}

export function createCdpManager({
  paths,
  authToken,
  getInjectedScript,
  log = () => {},
  fetchTargetsFn = fetchLocalCdpTargets,
  openWsFn = defaultOpenWebSocket,
  invokeApiFn = defaultInvokeLocalApi
}) {
  const sessions = new Map();
  const retryState = new Map(); // targetId -> { fails, nextRetryMs, lastError }
  let stopped = false;
  let pollTimer = null;
  let discovering = null;
  let hasEverAttached = false;
  let lastTargetSeenMs = 0;
  let lastTargetsFoundCount = 0;
  let lastInjectError = null;
  let lastDiscoveryError = null;

  function scheduleRetry(targetId, errMsg) {
    const prev = retryState.get(targetId) || { fails: 0 };
    const fails = prev.fails + 1;
    const baseMs = Math.min(15_000, 1000 * Math.pow(2, Math.min(4, fails - 1)));
    const backoffMs = Math.min(15_000, Math.round(baseMs * (0.9 + Math.random() * 0.2)));
    const entry = {
      fails,
      nextRetryMs: Date.now() + backoffMs,
      lastError: errMsg
    };
    retryState.set(targetId, entry);
    lastInjectError = errMsg;
    log('warn', `CDP ${String(targetId).slice(0, 8)} retry in ${backoffMs}ms: ${errMsg}`);
  }

  async function cleanInjection(session) {
    const contextId = session.isolatedContextId;
    const hadBinding = session.bindingActive;
    session.mountGeneration += 1;
    session.mounted = false;
    session.isolatedContextId = null;
    session.bindingActive = false;
    if (!session.wsOpen) return;

    if (contextId != null) {
      await session.send('Runtime.evaluate', {
        expression: 'typeof window.__codexTokenToolsCleanup === "function" && window.__codexTokenToolsCleanup()',
        contextId,
        returnByValue: true
      }, 500).catch(() => {});
    }
    if (hadBinding && session.wsOpen) {
      await session.send('Runtime.removeBinding', { name: '__cttBridgeSend' }, 500).catch(() => {});
    }
  }

  function closeSession(session, cleanup = true) {
    if (session.closing) return session.closing;
    const finish = () => {
      if (sessions.get(session.id) === session) sessions.delete(session.id);
      session.close();
    };
    if (!cleanup || !session.wsOpen) {
      sessions.delete(session.id);
      session.closing = Promise.resolve();
      finish();
    } else {
      session.closing = cleanInjection(session).finally(finish);
    }
    return session.closing;
  }

  function attachTarget(target) {
    if (sessions.has(target.id) || stopped) return;
    const retry = retryState.get(target.id);
    if (retry && Date.now() < retry.nextRetryMs) return;

    const ws = openWsFn(target.webSocketDebuggerUrl);
    let seq = 0;
    const pending = new Map();
    const session = {
      id: target.id,
      url: target.url,
      ws,
      wsOpen: false,
      mounted: false,
      mountedSinceMs: 0,
      isolatedContextId: null,
      bindingActive: false,
      mountGeneration: 0,
      injecting: false,
      remountRequested: false,
      closing: null,
      send(method, params = {}, timeoutMs = 8000) {
        return new Promise((resolve, reject) => {
          const id = ++seq;
          const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error(`CDP_TIMEOUT:${method}`));
          }, timeoutMs);
          pending.set(id, { resolve, reject, timer });
          try {
            ws.send(JSON.stringify({ id, method, params }));
          } catch (err) {
            pending.delete(id);
            clearTimeout(timer);
            reject(err);
          }
        });
      },
      close() {
        session.wsOpen = false;
        session.mounted = false;
        session.isolatedContextId = null;
        for (const p of pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP_CLOSED'));
        }
        pending.clear();
        try { ws.close(); } catch {}
      }
    };

    sessions.set(target.id, session);

    const dropFailedSession = (errMsg) => {
      if (sessions.get(target.id) !== session || session.closing) return;
      if (!stopped) scheduleRetry(target.id, errMsg);
      closeSession(session);
    };

    const mountIsolatedWorldHud = async () => {
      if (stopped || session.closing || !session.wsOpen) return;
      if (session.injecting) {
        session.remountRequested = true;
        return;
      }
      session.injecting = true;
      try {
        if (session.isolatedContextId != null || session.bindingActive) await cleanInjection(session);
        if (stopped || session.closing) return;
        await session.send('Page.enable');
        await session.send('Runtime.enable');

        const tree = await session.send('Page.getFrameTree');
        const mainFrame = tree?.frameTree?.frame;
        if (!mainFrame?.id) {
          throw new Error('NO_MAIN_FRAME_ID');
        }
        if (!isCodexMainFrame(mainFrame)) throw new Error('UNTRUSTED_MAIN_FRAME_URL');

        // 在主框架创建专用隔离执行世界，与主页面全局对象和子框架彻底隔离
        const world = await session.send('Page.createIsolatedWorld', {
          frameId: mainFrame.id,
          worldName: ISOLATED_WORLD_NAME,
          grantUniveralAccess: false
        });
        const contextId = world?.executionContextId;
        if (!Number.isInteger(contextId) || contextId <= 0) throw new Error('NO_ISOLATED_EXECUTION_CONTEXT');
        session.isolatedContextId = contextId;

        await session.send('Runtime.addBinding', {
          name: '__cttBridgeSend',
          executionContextName: ISOLATED_WORLD_NAME
        });
        session.bindingActive = true;
        if (stopped || session.closing) return;

        const evalRes = await session.send('Runtime.evaluate', {
          expression: getInjectedScript(),
          contextId,
          returnByValue: true,
          awaitPromise: false,
          userGesture: false
        });
        if (evalRes?.exceptionDetails) {
          const excText =
            evalRes.exceptionDetails.exception?.description ||
            evalRes.exceptionDetails.text ||
            'SCRIPT_EXCEPTION';
          throw new Error(`EVAL_EXCEPTION:${excText.slice(0, 140)}`);
        }

        const retVal = evalRes?.result?.value;
        if (!retVal || retVal.mounted !== true) {
          throw new Error('HUD_MOUNT_ACK_MISSING');
        }
        if (stopped || session.closing || session.isolatedContextId !== contextId) return;

        session.mounted = true;
        session.mountedSinceMs = Date.now();
        hasEverAttached = true;
        lastTargetSeenMs = session.mountedSinceMs;
        lastInjectError = null;
        log('info', `Mounted CDP HUD in isolated world on ${target.url} (${target.id.slice(0, 8)})`);
      } catch (err) {
        const msg = err?.message || String(err);
        log('warn', `CDP mount failed for ${target.id.slice(0, 8)}: ${msg}`);
        dropFailedSession(msg);
      } finally {
        session.injecting = false;
        if (session.remountRequested) {
          session.remountRequested = false;
          void mountIsolatedWorldHud();
        }
      }
    };

    ws.addEventListener('open', () => {
      session.wsOpen = true;
      mountIsolatedWorldHud();
    });

    ws.addEventListener('message', async (ev) => {
      let msg;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) entry.reject(new Error(msg.error.message || 'CDP_RPC_ERROR'));
        else entry.resolve(msg.result);
        return;
      }

      // 主框架导航/刷新后自动重建隔离世界并重新挂载 HUD
      if (msg.method === 'Page.frameNavigated') {
        const frame = msg.params?.frame;
        if (frame && !frame.parentId) {
          if (isCodexMainFrame(frame)) mountIsolatedWorldHud();
          else dropFailedSession('UNTRUSTED_MAIN_FRAME_URL');
        }
        return;
      }

      if (msg.method === 'Runtime.executionContextsCleared' || (msg.method === 'Runtime.executionContextDestroyed' &&
          msg.params?.executionContextId === session.isolatedContextId)) {
        session.mounted = false;
        session.isolatedContextId = null;
        session.mountGeneration += 1;
        return;
      }

      // 严格校验桥接调用必须来自我们创建的专用隔离世界 executionContextId
      if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__cttBridgeSend') {
        const contextId = session.isolatedContextId;
        const generation = session.mountGeneration;
        if (stopped || session.closing || contextId == null || msg.params.executionContextId !== contextId) {
          log('warn', `Blocked untrusted bridge call from context ${msg.params.executionContextId}`);
          return;
        }

        let req;
        try {
          req = JSON.parse(msg.params.payload || '{}');
        } catch {
          return;
        }
        const reqId = req?.reqId;
        if (typeof reqId !== 'string' || !reqId) return;

        const evalReply = (ok, payloadObj) => {
          if (stopped || session.closing || session.mountGeneration !== generation || session.isolatedContextId !== contextId) return;
          return session.send('Runtime.evaluate', {
            contextId,
            expression: `window.__cttBridgeResolve && window.__cttBridgeResolve(${JSON.stringify(reqId)}, ${ok ? 'true' : 'false'}, ${JSON.stringify(payloadObj)})`
          }).catch(() => {});
        };

        if (!isAllowedBridgeRequest(req.method, req.path)) {
          await evalReply(false, 'FORBIDDEN_BRIDGE_ROUTE');
          return;
        }
        try {
          const data = await invokeApiFn(paths.httpHost, paths.httpPort, authToken, req.method, req.path, req.body);
          await evalReply(true, data);
        } catch (err) {
          await evalReply(false, err?.message || 'ERROR');
        }
      }
    });

    ws.addEventListener('close', () => {
      session.wsOpen = false;
      dropFailedSession('CDP_WS_CLOSED');
    });

    ws.addEventListener('error', (err) => {
      dropFailedSession(err?.message || 'WS_ERROR');
    });
  }

  async function discoverTargets({ forceRetry = false } = {}) {
    if (stopped) return;
    if (forceRetry) retryState.clear();

    const targets = await fetchTargetsFn(paths.cdpHost, paths.cdpPort);
    if (stopped) return;
    const uiTargets = targets.filter(isCodexUiTarget);
    lastDiscoveryError = null;
    lastTargetsFoundCount = uiTargets.length;

    if (uiTargets.length > 0) {
      lastTargetSeenMs = Date.now();
    }

    const activeIds = new Set(uiTargets.map((t) => t.id));
    for (const t of uiTargets) {
      const existing = sessions.get(t.id);
      if (!existing) {
        try { attachTarget(t); } catch (err) { scheduleRetry(t.id, err?.message || String(err)); }
      } else if (existing.mounted && Date.now() - existing.mountedSinceMs > 15_000) {
        retryState.delete(t.id);
      }
    }

    for (const [id, sess] of sessions.entries()) {
      if (!activeIds.has(id)) {
        closeSession(sess);
      }
    }
    for (const id of retryState.keys()) {
      if (!activeIds.has(id)) retryState.delete(id);
    }
  }

  function scanTargets(options) {
    if (!discovering) {
      discovering = discoverTargets(options).catch((err) => {
        const message = err?.code || err?.message || String(err);
        if (lastDiscoveryError !== message) log('warn', `CDP target discovery: ${message}`);
        lastDiscoveryError = message;
        lastTargetsFoundCount = 0;
      }).finally(() => { discovering = null; });
    }
    return discovering;
  }

  function start() {
    if (pollTimer) return;
    stopped = false;
    scanTargets();
    pollTimer = setInterval(() => scanTargets(), 2500);
    pollTimer.unref?.();
  }

  /**
   * 优雅停止：先通知所有已挂载的页面执行 __codexTokenToolsCleanup() 移除 HUD 和轮询，再关闭调试连接。
   */
  async function stop() {
    stopped = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }

    await Promise.allSettled([...sessions.values()].map((session) => closeSession(session)));
  }

  function getStatus() {
    let wsConnected = 0;
    let hudMounted = 0;
    for (const sess of sessions.values()) {
      if (sess.wsOpen) wsConnected += 1;
      if (sess.mounted) hudMounted += 1;
    }
    return {
      // connected 仅在至少一个窗口真正完成 HUD 挂载确认时才为 true
      connected: hudMounted > 0,
      targets: hudMounted,
      targetsFound: lastTargetsFoundCount,
      wsConnected,
      hudMounted,
      pendingRetries: [...retryState.keys()].filter((id) => !sessions.get(id)?.mounted).length,
      lastError: lastDiscoveryError || lastInjectError,
      hasEverAttached,
      lastTargetSeenMs
    };
  }

  return { start, stop, getStatus, scanTargets };
}
