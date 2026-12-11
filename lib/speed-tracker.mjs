/**
 * 展示最近已完成请求的平均吞吐。SQLite 输出项事件仅用于判断当前活动状态。
 */
import { countOutputTokens } from './session-index.mjs';
import { querySqliteReadOnly } from './sqlite-reader.mjs';

async function hasRecentOpenOutput(logsDbFile, threadId) {
  if (!threadId) return false;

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

  const done = new Set();
  const now = Date.now();
  for (const row of rows) {
    const body = String(row.feedback_log_body || '');
    const id = body.match(/item_id="([^"]+)"/)?.[1];
    if (!id) continue;
    if (body.includes('handle_output_item_done')) {
      done.add(id);
    } else if (body.includes('Output item item_type=') && !done.has(id)) {
      const atMs = Number(row.ts) * 1000 + Math.floor(Number(row.ts_nanos || 0) / 1e6);
      if (atMs <= now && now - atMs < 20_000) return true;
    }
  }
  return false;
}

export function createSpeedTracker(paths) {
  const recentActivity = new WeakMap();

  async function measureThread(thread) {
    const allSteps = thread?.recentSteps || [];
    const toEntry = (step) => {
      const output = countOutputTokens(step);
      const durationMs = step.durationMs || 0;
      const measured = durationMs > 0 && output > 0;
      const tps = measured ? Math.round(output * 10_000 / durationMs) / 10 : 0;
      return {
        tsMs: step.tsMs,
        output,
        tps,
        ttftMs: step.ttftMs || 0,
        ttftType: step.ttftMs > 0 ? 'first_event_est' : 'none',
        method: measured ? 'request_average' : 'none',
        durationMs,
        cacheHitPct: step.input > 0 ? Math.round((step.cached / step.input) * 1000) / 10 : 0
      };
    };
    const entries = allSteps.map(toEntry);
    const history = entries.slice(-12);

    let activityState = 'idle';
    if (thread) {
      const now = Date.now();
      let activity = recentActivity.get(thread);
      if (!activity || now - activity.checkedAt >= 1200) {
        activity = { checkedAt: now, streaming: hasRecentOpenOutput(paths.logsDbFile, thread.threadId) };
        recentActivity.set(thread, activity);
      }
      const isRunning = thread.activityUntilMs === undefined ? thread.isRunning : now < thread.activityUntilMs;
      if (await activity.streaming) activityState = 'streaming';
      else if (isRunning) activityState = thread.isWaitingTool ? 'waiting_tool' : 'running';
    }

    const latest = entries.at(-1);
    return {
      tps: latest?.tps || 0,
      ttftMs: latest?.ttftMs || 0,
      ttftType: latest?.ttftType || 'none',
      lastDurationMs: latest?.durationMs || 0,
      isStreaming: activityState === 'streaming',
      activityState,
      method: latest?.method || 'none',
      // 最近一步不可测时，回看整个 recentSteps 窗口（与 HUD 曲线同源），而不是只看展示用的 12 步
      lastMeasured: latest?.method === 'none' ? entries.findLast((step) => step.method === 'request_average') || null : null,
      history
    };
  }

  return { measureThread };
}
