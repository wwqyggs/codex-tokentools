/**
 * 真实生成速率（TPS）、首字耗时（TTFT）与任务活动三态计算器
 * 改进要点：
 * 1) 对 logs_*.sqlite 流式片段与本步时间窗口先取交集（裁剪越界部分），再合并重叠时间段，杜绝重叠或跨步片段重复计时
 * 2) 按步独立记录测量来源（logs_sqlite vs rollout_ts），顶层 method 严格反映最新一步的实际测量来源
 * 3) 仅在捕获首个可见助手文本项（message / agent_message）起始事件时才标为「首字」，其余诚实标为「首响估算」
 * 4) 明确区分四种活动状态：idle（空闲）| running（思考/请求中）| waiting_tool（等待工具执行）| streaming（模型流式输出中）
 */
import { querySqliteReadOnly } from './sqlite-reader.mjs';

const ITEM_ID_RE = /item_id="([^"]+)"/;
const ITEM_TYPE_RE = /item_type="([^"]+)"/;

/**
 * 将一组区间 [start, end] 裁剪到 [winStart, winEnd] 并合并重叠区间后求总毫秒数。
 */
export function sumMergedClippedSpans(spans, winStart, winEnd) {
  const clipped = [];
  for (const sp of spans) {
    const s = Math.max(winStart, sp.startMs);
    const e = Math.min(winEnd, sp.endMs);
    if (e > s) clipped.push([s, e]);
  }
  if (clipped.length === 0) return 0;
  clipped.sort((a, b) => a[0] - b[0]);

  let total = 0;
  let [curS, curE] = clipped[0];
  for (let i = 1; i < clipped.length; i++) {
    const [s, e] = clipped[i];
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      total += curE - curS;
      curS = s;
      curE = e;
    }
  }
  total += curE - curS;
  return total;
}

async function readStreamSpans(logsDbFile, threadId) {
  if (!threadId) return { spans: [], activeSinceMs: 0 };

  const rows = await querySqliteReadOnly(
    logsDbFile,
    `SELECT ts, ts_nanos, feedback_log_body
     FROM logs
     WHERE target = 'codex_core::stream_events_utils'
       AND thread_id = ?
     ORDER BY id DESC
     LIMIT 300`,
    [threadId],
    { timeoutMs: 800 }
  );

  if (!rows.length) return { spans: [], activeSinceMs: 0 };

  rows.reverse();
  const starts = new Map();
  const spans = [];

  for (const r of rows) {
    const body = String(r.feedback_log_body || '');
    const idMatch = body.match(ITEM_ID_RE);
    if (!idMatch) continue;
    const itemId = idMatch[1];
    const typeMatch = body.match(ITEM_TYPE_RE);
    const itemType = typeMatch ? typeMatch[1] : 'unknown';
    const timeMs = Number(r.ts || 0) * 1000 + Math.floor(Number(r.ts_nanos || 0) / 1e6);
    if (!Number.isFinite(timeMs) || timeMs <= 0) continue;

    if (body.includes('handle_output_item_done')) {
      const startEntry = starts.get(itemId);
      if (startEntry) {
        const durMs = Math.max(20, timeMs - startEntry.startMs);
        if (durMs < 180_000) {
          spans.push({
            itemId,
            itemType: startEntry.itemType,
            startMs: startEntry.startMs,
            endMs: timeMs,
            durMs
          });
        }
        starts.delete(itemId);
      }
    } else if (body.includes('Output item item_type=')) {
      if (!starts.has(itemId)) {
        starts.set(itemId, { startMs: timeMs, itemType });
      }
    }
  }

  const now = Date.now();
  let activeSinceMs = 0;
  for (const entry of starts.values()) {
    if (now - entry.startMs < 20_000 && entry.startMs > activeSinceMs) {
      activeSinceMs = entry.startMs;
    }
  }

  return { spans, activeSinceMs };
}

export function createSpeedTracker(paths) {
  const cache = new Map();

  async function measureThread(thread) {
    if (!thread) {
      return {
        tps: 0,
        ttftMs: 0,
        ttftType: 'none',
        lastDurationMs: 0,
        isStreaming: false,
        activityState: 'idle',
        method: 'none',
        history: []
      };
    }

    const steps = Array.isArray(thread.recentSteps) ? thread.recentSteps.slice(-12) : [];
    const now = Date.now();
    const cached = cache.get(thread.threadId);
    if (cached && cached.mtimeMs === thread.mtimeMs && now - cached.checkedAt < 1200) {
      return cached.value;
    }

    const { spans, activeSinceMs } = await readStreamSpans(paths.logsDbFile, thread.threadId);

    const history = steps.map((step, idx) => {
      const prevStep = steps[idx - 1];
      const prevEnd = prevStep ? prevStep.generationEndMs || prevStep.tsMs : step.stepStartMs;
      const winStart = Math.max(prevEnd, step.stepStartMs - 100);
      // 有精确完成记录时，流式片段不得越过该记录进入随后的工具返回或调用。
      const winEnd = step.generationEndMs || (step.tsMs + 250);

      // 严格裁剪到本步时间窗并合并重叠片段
      const streamMs = sumMergedClippedSpans(spans, winStart, winEnd);

      let firstVisibleStart = 0;
      let firstAnyStart = 0;
      for (const sp of spans) {
        if (sp.endMs <= winStart || sp.startMs >= winEnd) continue;
        if (!firstAnyStart || sp.startMs < firstAnyStart) firstAnyStart = sp.startMs;
        if ((sp.itemType === 'message' || sp.itemType === 'agent_message') && (!firstVisibleStart || sp.startMs < firstVisibleStart)) {
          firstVisibleStart = sp.startMs;
        }
      }

      let tps = step.fallbackTps;
      let ttftMs = step.ttftMs;
      let ttftType = step.ttftType || (ttftMs > 0 ? 'first_event_est' : 'none');
      let genMs = step.durationMs;
      let stepMethod = 'rollout_ts';

      const outTok = step.output + (step.reasoningMode === 'separate_additive' ? step.reasoning : 0);
      if (streamMs >= 100 && outTok > 0) {
        stepMethod = 'logs_sqlite';
        genMs = streamMs;
        tps = Math.min(450, Math.round((outTok / (streamMs / 1000)) * 10) / 10);

        if (firstVisibleStart > 0 && step.stepStartMs > 0 && firstVisibleStart >= step.stepStartMs) {
          ttftMs = Math.min(30_000, firstVisibleStart - step.stepStartMs);
          ttftType = 'first_visible_token';
        } else if (firstAnyStart > 0 && step.stepStartMs > 0 && firstAnyStart >= step.stepStartMs) {
          ttftMs = Math.min(30_000, firstAnyStart - step.stepStartMs);
          ttftType = 'first_event_est';
        }
      }

      return {
        tsMs: step.tsMs,
        output: outTok,
        tps,
        ttftMs,
        ttftType,
        method: stepMethod,
        durationMs: genMs,
        cacheHitPct: step.input > 0 ? Math.round((step.cached / step.input) * 1000) / 10 : 0
      };
    });

    let activityState = 'idle';
    if (activeSinceMs > 0) {
      activityState = 'streaming';
    } else if (thread.isWaitingTool) {
      activityState = 'waiting_tool';
    } else if (thread.isRunning) {
      activityState = 'running';
    }

    const latest = history.length ? history[history.length - 1] : null;
    const value = {
      tps: latest ? latest.tps : 0,
      ttftMs: latest ? latest.ttftMs : 0,
      ttftType: latest ? latest.ttftType : 'none',
      lastDurationMs: latest ? latest.durationMs : 0,
      isStreaming: activityState === 'streaming',
      activityState,
      // 严格使用最新一步的真实测量来源，不因旧历史步误标最新步
      method: latest ? latest.method : 'none',
      history
    };

    cache.set(thread.threadId, { mtimeMs: thread.mtimeMs, checkedAt: now, value });
    return value;
  }

  return { measureThread };
}
