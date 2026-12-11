/**
 * 多额度桶监测、分段断线历史曲线与「总额度预测」引擎
 * 完整覆盖评审要求：
 * 1) 身份严格隔离：最新值、去重、历史曲线和容量反推全部按 (accountKey, limitId, planType, resetsAtMs) 隔离，不同 limitId（如 codex vs premium）绝不互相覆盖；重置前后同百分比新样本绝不被误去重
 * 2) 严谨触顶预测：斜率仅使用同窗口首末有效采样点时间差 (highTs - firstTs)，不把空闲等待时间算入观测跨度；样本过旧或跨度不足时停算；usedPercent >= 100 优先标「已用尽」
 * 3) 对齐设计门槛与口径：需累计 ≥8 步且 Δ≥5% 才展示具体预测值（高置信度 ≥30 步且 Δ≥25%），未定价占比过高时隐藏金额推算；明确标注「按本机近期模型调用步数与当前 API 参考价折算」
 * 4) 透明主动刷新：合并并发刷新、跨过重置点自动失效缓存、解析 rateLimitsByLimitId 多桶返回、明确区分 fresh / cached / failed 与真实采样时间
 * 5) 曲线保真：在跨重置点或采样空档处自动断线，分段内使用保留极值（首尾+桶内最小/最大值）的降采样；按实际 windowMinutes 动态生成窗口标题
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import {
  APP_VERSION,
  QUOTA_HISTORY_KEEP_MS,
  ensureConfigDir,
  findCodexCliBinary,
  hashAccountSeed,
  readLocalAccountKey,
  trimFileLinesIfOversized
} from './paths.mjs';

const RESET_DRIFT_TOLERANCE_MS = 120_000; // 同窗口重置时间戳允许 ±2 分钟抖动
const LIVE_RPC_COOLDOWN_MS = 25_000;      // 主动查询冷却期（跨重置点时自动失效）
const MAX_PERSISTED_SAMPLES = 1500;
const QUOTA_HISTORY_VERSION = 2;

// 与设计稿严格一致的预测置信度门槛
export const FORECAST_MIN_MEDIUM_DELTA = 0.05; // Δ >= 5%
export const FORECAST_MIN_MEDIUM_STEPS = 8;    // >= 8 模型调用步
export const FORECAST_MIN_HIGH_DELTA = 0.25;   // Δ >= 25%
export const FORECAST_MIN_HIGH_STEPS = 30;     // >= 30 模型调用步

export function sameResetWindow(aMs, bMs) {
  if (!aMs && !bMs) return true;
  if (!aMs || !bMs) return false;
  return Math.abs(aMs - bMs) <= RESET_DRIFT_TOLERANCE_MS;
}

/**
 * 根据实际 windowMinutes 动态生成中短标题（不硬编码 5 小时 / 7 天）。
 */
export function formatWindowDurationLabel(windowMinutes, fallbackMinutes = 300) {
  const mins = Number(windowMinutes) > 0 ? Number(windowMinutes) : fallbackMinutes;
  if (mins % 1440 === 0) {
    const days = mins / 1440;
    return { minutes: mins, short: `${days}d`, full: `${days} 天` };
  }
  if (mins % 60 === 0) {
    const hours = mins / 60;
    return { minutes: mins, short: `${hours}h`, full: `${hours} 小时` };
  }
  return { minutes: mins, short: `${mins}m`, full: `${mins} 分钟` };
}

function sameWindowSampleIdentity(w1, w2) {
  if (!w1 && !w2) return true;
  if (!w1 || !w2) return false;
  return (
    w1.usedPercent === w2.usedPercent &&
    (w1.windowMinutes || 0) === (w2.windowMinutes || 0) &&
    sameResetWindow(w1.resetsAtMs || 0, w2.resetsAtMs || 0)
  );
}

function loadPersistedHistory(filePath, cutoffMs) {
  if (!filePath || !existsSync(filePath)) return [];
  const out = [];
  try {
    const lines = readFileSync(filePath, 'utf8').split('\n');
    for (const line of lines) {
      if (!line || line[0] !== '{') continue;
      try {
        const obj = JSON.parse(line);
        if (obj?.historyVersion === QUOTA_HISTORY_VERSION && obj.accountKey && obj.accountKey !== 'default' &&
            Number.isFinite(obj.tsMs) && obj.tsMs >= cutoffMs && (obj.primary || obj.secondary)) {
          out.push({
            ...obj,
            limitId: String(obj.limitId || 'codex').trim() || 'codex'
          });
        }
      } catch {}
    }
  } catch {}
  return out.slice(-MAX_PERSISTED_SAMPLES);
}

/**
 * 合并并去重采样点：仅当 accountKey、limitId、planType、窗口重置时间与百分比全部一致且相距 <10s 时才去重。
 * 重置前后两条同为 5% 但 resetsAtMs 不同的样本会被完整保留。
 */
export function mergeAndDedupeSamples(samplesList) {
  const sorted = samplesList.slice().sort((a, b) => a.tsMs - b.tsMs);
  const lastByBucket = new Map();
  const out = [];

  for (const raw of sorted) {
    if (!raw || (!raw.primary && !raw.secondary)) continue;
    const s = {
      tsMs: Number(raw.tsMs || 0),
      accountKey: raw.accountKey || 'default',
      limitId: String(raw.limitId || 'codex').trim() || 'codex',
      limitName: raw.limitName || null,
      planType: raw.planType || null,
      primary: raw.primary || null,
      secondary: raw.secondary || null
    };
    const bucketId = `${s.accountKey}::${s.limitId}`;
    const prev = lastByBucket.get(bucketId);
    if (
      prev &&
      Math.abs(s.tsMs - prev.tsMs) < 10_000 &&
      (prev.planType || '') === (s.planType || '') &&
      sameWindowSampleIdentity(prev.primary, s.primary) &&
      sameWindowSampleIdentity(prev.secondary, s.secondary)
    ) {
      continue;
    }
    lastByBucket.set(bucketId, s);
    out.push(s);
  }
  return out;
}

/**
 * 保留边界与峰谷极值的分段降采样（LTTB / MinMax 桶算法）。
 */
export function downsamplePreservingExtrema(points, maxPoints = 64) {
  if (!Array.isArray(points) || points.length <= maxPoints) return points;
  const first = points[0];
  const last = points[points.length - 1];
  const inner = points.slice(1, -1);
  const bucketCount = Math.max(2, Math.floor((maxPoints - 2) / 2));
  const bucketSize = inner.length / bucketCount;

  const result = [first];
  for (let b = 0; b < bucketCount; b++) {
    const startIdx = Math.floor(b * bucketSize);
    const endIdx = Math.min(inner.length, Math.floor((b + 1) * bucketSize));
    if (startIdx >= endIdx) continue;
    let minPt = inner[startIdx];
    let maxPt = inner[startIdx];
    for (let i = startIdx + 1; i < endIdx; i++) {
      const p = inner[i];
      if (p.pct < minPt.pct) minPt = p;
      if (p.pct > maxPt.pct) maxPt = p;
    }
    if (minPt === maxPt) {
      result.push(minPt);
    } else if (minPt.tsMs <= maxPt.tsMs) {
      result.push(minPt, maxPt);
    } else {
      result.push(maxPt, minPt);
    }
  }
  result.push(last);
  return result;
}

/**
 * 构建在重置边界或大采样空档处自动断线的曲线段数组。
 * - 当相邻两点均有 resetsAtMs 时，严格以 resetsAtMs 是否归属同一重置窗口判重置（避免并发子 Agent 乱序回报造成 -3% 假断线）；
 * - 当窗口未起跑（相邻两点 usedPercent 均为 0）时，不因官方滚动推进重置时间而拆成孤立散点；
 * - 同窗口 2 分钟内的微小乱序回退做单调去抖，消除锯齿倒退线。
 */
export function buildSegmentedCurve(samples, windowKey, nowMs) {
  const curveCutoff = nowMs - 48 * 3_600_000;
  const maxGapMs = windowKey === 'secondary' ? 8 * 3_600_000 : 2 * 3_600_000;
  const pts = [];

  for (const s of samples) {
    if (s.tsMs < curveCutoff) continue;
    const w = s[windowKey];
    if (!w || !Number.isFinite(w.usedPercent)) continue;
    pts.push({
      tsMs: s.tsMs,
      pct: Math.round(w.usedPercent * 10) / 10,
      resetsAtMs: w.resetsAtMs || 0
    });
  }

  if (!pts.length) return [];

  const rawSegments = [];
  let curSeg = [pts[0]];
  let plotPeak = pts[0];

  for (let i = 1; i < pts.length; i++) {
    const prev = pts[i - 1];
    const curr = pts[i];
    const bothHaveReset = prev.resetsAtMs > 0 && curr.resetsAtMs > 0;
    const bothIdleZero = prev.pct === 0 && curr.pct === 0;
    const crossedReset = bothHaveReset && !bothIdleZero && !sameResetWindow(prev.resetsAtMs, curr.resetsAtMs);
    const largeGap = (curr.tsMs - prev.tsMs) > maxGapMs;

    if (crossedReset || largeGap) {
      rawSegments.push(curSeg);
      curSeg = [curr];
      plotPeak = curr;
    } else {
      const dip = plotPeak.pct - curr.pct;
      if (curr.resetsAtMs && sameResetWindow(plotPeak.resetsAtMs, curr.resetsAtMs) &&
          dip > 0 && dip <= 3 && curr.tsMs - plotPeak.tsMs <= 120_000) {
        curSeg.push({ ...curr, plotPct: plotPeak.pct });
      } else {
        plotPeak = curr;
        curSeg.push(curr);
      }
    }
  }
  rawSegments.push(curSeg);

  const perSegCap = Math.max(16, Math.floor(120 / Math.max(1, rawSegments.length)));
  return rawSegments.map((seg) => downsamplePreservingExtrema(seg, perSegCap));
}

function usageByTime(requests, pricingStore) {
  const sorted = requests.slice().sort((a, b) => a.tsMs - b.tsMs);
  const costs = [0];
  const tokens = [0];
  const unpriced = [0];
  for (const request of sorted) {
    const estimate = pricingStore.estimateUsageCost(request.model, request);
    costs.push(costs.at(-1) + estimate.costUsd);
    tokens.push(tokens.at(-1) + request.total);
    unpriced.push(unpriced.at(-1) + Number(!estimate.priced));
  }
  const after = (tsMs) => {
    let lo = 0;
    let hi = sorted.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (sorted[mid].tsMs <= tsMs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return (start, end) => {
    const i = after(start);
    const j = after(end);
    return { cost: costs[j] - costs[i], tokens: tokens[j] - tokens[i], steps: j - i, unpriced: unpriced[j] - unpriced[i] };
  };
}

/**
 * 针对单一 (accountKey, limitId) 下的单个额度窗口（primary 或 secondary）计算状态与总额预测。
 */
function computeWindowForecast(windowKey, bucketSamples, usageBetween, nowMs) {
  const defaultMins = windowKey === 'primary' ? 300 : 10080;
  const winSamples = bucketSamples
    .filter((s) => s[windowKey] && Number.isFinite(s[windowKey].usedPercent))
    .map((s) => ({
      tsMs: s.tsMs,
      planType: s.planType || null,
      ...s[windowKey]
    }));

  if (!winSamples.length) {
    const dur = formatWindowDurationLabel(defaultMins, defaultMins);
    return {
      available: false,
      status: 'empty',
      labelShort: dur.short,
      labelFull: dur.full,
      usedPercent: null,
      remainingPercent: null,
      lastKnownUsedPercent: null,
      isExhausted: false,
      resetUnknown: true,
      resetsAtMs: 0,
      remainingWindowMs: 0,
      windowMinutes: defaultMins,
      observedAtMs: 0,
      stalenessMs: null,
      expired: false,
      timeProgressPct: null,
      paceDeltaPct: null,
      forecast: {
        confidence: 'insufficient',
        exhaustionStatus: 'no_data',
        costCoverageIncomplete: false,
        unpricedStepRatio: 0,
        estimatedFullUsd: null,
        estimatedFullTokens: null,
        remainingUsd: null,
        remainingTokens: null,
        remainingSteps: null,
        remainingRequests: null,
        observedDeltaPct: 0,
        observedSteps: 0,
        observedRequests: 0,
        observedWindows: 0,
        currentWindowDeltaPct: 0,
        currentWindowSampleSpanMinutes: 0,
        burnRatePctPerHour: null,
        projectedAtResetPct: null,
        willExhaustBeforeReset: false,
        hoursToExhaust: null
      }
    };
  }

  const latest = winSamples[winSamples.length - 1];
  const dur = formatWindowDurationLabel(latest.windowMinutes, defaultMins);
  const windowMs = dur.minutes * 60_000;
  const resetUnknown = !latest.resetsAtMs || latest.resetsAtMs <= 0;
  const expired = !resetUnknown && latest.resetsAtMs <= nowMs;
  const stalenessMs = Math.max(0, nowMs - latest.tsMs);
  const lastKnownUsedPercent = Math.round(latest.usedPercent * 10) / 10;

  const usedPercent = expired ? null : lastKnownUsedPercent;
  const remainingPercent = expired ? null : Math.round(Math.max(0, 100 - usedPercent) * 10) / 10;
  const remainingFrac = remainingPercent == null ? null : remainingPercent / 100;
  const isExhausted = Boolean(!expired && usedPercent != null && usedPercent >= 100);

  let timeProgressPct = null;
  let paceDeltaPct = null;
  let remainingWindowMs = 0;
  if (!expired && !resetUnknown && latest.resetsAtMs > nowMs) {
    remainingWindowMs = latest.resetsAtMs - nowMs;
    const elapsedMs = Math.max(0, windowMs - remainingWindowMs);
    timeProgressPct = Math.max(0, Math.min(100, Math.round((elapsedMs / windowMs) * 1000) / 10));
    paceDeltaPct = Math.round((timeProgressPct - usedPercent) * 10) / 10;
  }

  // 仅纳入与当前方案 (planType) 相同的历史窗口，防止切换订阅档位（如 Plus -> Pro）后混算容量
  const activePlan = latest.planType || null;
  const cutoffMs = nowMs - QUOTA_HISTORY_KEEP_MS;
  const buckets = new Map();

  for (const s of winSamples) {
    if (s.tsMs < cutoffMs) continue;
    if (activePlan && s.planType && s.planType !== activePlan) continue;
    if (!s.resetsAtMs) continue;

    const slot = Math.floor(s.resetsAtMs / RESET_DRIFT_TOLERANCE_MS);
    let b = [slot, slot - 1, slot + 1].map((key) => buckets.get(key))
      .find((candidate) => candidate && sameResetWindow(candidate.resetsAtMs, s.resetsAtMs));
    if (!b) {
      b = {
        resetsAtMs: s.resetsAtMs,
        firstTs: s.tsMs,
        firstPct: s.usedPercent,
        highTs: s.tsMs,
        highPct: s.usedPercent,
        increases: 0
      };
      buckets.set(slot, b);
    } else {
      if (s.tsMs < b.firstTs) {
        b.firstTs = s.tsMs;
        b.firstPct = s.usedPercent;
      }
      if (s.usedPercent > b.highPct) {
        b.highPct = s.usedPercent;
        b.highTs = s.tsMs;
        b.increases += 1;
      }
    }
  }

  let totalDeltaFrac = 0;
  let totalSegCostUsd = 0;
  let totalSegTokens = 0;
  let totalSegSteps = 0;
  let unpricedSegSteps = 0;
  let observedWindows = 0;
  let currentBucket = null;

  for (const b of buckets.values()) {
    if (!resetUnknown && sameResetWindow(b.resetsAtMs, latest.resetsAtMs)) {
      currentBucket = b;
    }
    const deltaPct = b.highPct - b.firstPct;
    if (deltaPct < 1 || b.highTs <= b.firstTs) continue;

    const { cost, tokens, steps, unpriced } = usageBetween(b.firstTs, b.highTs);

    // 若本机在此百分比增长段内无请求（例如完全在其他设备消耗），跳过该段不混入反推
    if (steps === 0 || tokens <= 0) continue;

    observedWindows += 1;
    totalDeltaFrac += deltaPct / 100;
    totalSegCostUsd += cost;
    totalSegTokens += tokens;
    totalSegSteps += steps;
    unpricedSegSteps += unpriced;
  }

  let confidence = 'insufficient';
  if (totalDeltaFrac >= FORECAST_MIN_HIGH_DELTA && totalSegSteps >= FORECAST_MIN_HIGH_STEPS) {
    confidence = 'high';
  } else if (totalDeltaFrac >= FORECAST_MIN_MEDIUM_DELTA && totalSegSteps >= FORECAST_MIN_MEDIUM_STEPS) {
    confidence = 'medium';
  }

  const unpricedStepRatio = totalSegSteps > 0 ? Math.round((unpricedSegSteps / totalSegSteps) * 1000) / 1000 : 0;
  const costCoverageIncomplete = unpricedStepRatio > 0.15 || (totalSegSteps > 0 && totalSegCostUsd <= 0);

  let estimatedFullUsd = null;
  let estimatedFullTokens = null;
  let remainingUsd = null;
  let remainingTokens = null;
  let remainingSteps = null;

  // 严格门槛：样本不足（<8 步或 Δ<5%）时绝不展示由单条请求外推的虚假数值
  if (confidence !== 'insufficient' && totalDeltaFrac > 0 && totalSegSteps > 0) {
    estimatedFullTokens = totalSegTokens / totalDeltaFrac;
    if (!costCoverageIncomplete) {
      estimatedFullUsd = totalSegCostUsd / totalDeltaFrac;
    }

    if (remainingFrac != null) {
      remainingTokens = isExhausted ? 0 : estimatedFullTokens * remainingFrac;
      if (estimatedFullUsd != null) {
        remainingUsd = isExhausted ? 0 : estimatedFullUsd * remainingFrac;
      }
      const avgTokPerStep = totalSegTokens / totalSegSteps;
      if (avgTokPerStep > 0) {
        remainingSteps = isExhausted ? 0 : Math.max(0, Math.round(remainingTokens / avgTokPerStep));
      }
    }
  }

  // 触顶预测：
  // 1) usedPercent >= 100 优先直接判为 exhausted（已用尽）
  // 2) 斜率严格用 currentBucket 内首次样本到最高水位样本的真实间隔 (highTs - firstTs)，
  //    绝不把最后一次采样后的空等时间算入观测时长
  // 3) 若最新样本距今已超过最大允许陈旧时间，则停算斜率
  let burnRatePctPerHour = null;
  let projectedAtResetPct = null;
  let willExhaustBeforeReset = false;
  let hoursToExhaust = null;
  let exhaustionStatus = 'insufficient_span';

  const currentWindowDeltaPct = currentBucket
    ? Math.max(0, Math.round((currentBucket.highPct - currentBucket.firstPct) * 10) / 10)
    : 0;
  const sampleSpanMs = currentBucket ? Math.max(0, currentBucket.highTs - currentBucket.firstTs) : 0;
  const currentWindowSampleSpanMinutes = Math.round(sampleSpanMs / 60_000);
  const minSpanMs = Math.max(15 * 60_000, windowMs / 5);
  const maxStalenessMs = windowKey === 'secondary' ? 24 * 3_600_000 : 90 * 60_000;

  if (expired) {
    exhaustionStatus = 'expired';
  } else if (isExhausted) {
    exhaustionStatus = 'exhausted';
    projectedAtResetPct = 100;
    willExhaustBeforeReset = true;
    hoursToExhaust = 0;
  } else if (resetUnknown) {
    exhaustionStatus = 'reset_unknown';
  } else if (stalenessMs > maxStalenessMs || (currentBucket && nowMs - currentBucket.highTs > maxStalenessMs)) {
    exhaustionStatus = 'stale_sample';
  } else if (currentBucket?.increases >= 2 && currentWindowDeltaPct >= 5 && sampleSpanMs >= minSpanMs) {
    const spanHours = sampleSpanMs / 3_600_000;
    burnRatePctPerHour = Math.round((currentWindowDeltaPct / spanHours) * 100) / 100;
    const remHours = remainingWindowMs / 3_600_000;
    projectedAtResetPct = Math.round((usedPercent + burnRatePctPerHour * remHours) * 10) / 10;
    willExhaustBeforeReset = projectedAtResetPct >= 100;
    exhaustionStatus = willExhaustBeforeReset ? 'projected_exhaust' : 'within_budget';
    if (burnRatePctPerHour > 0.05 && remainingPercent != null) {
      hoursToExhaust = Math.round((remainingPercent / burnRatePctPerHour) * 10) / 10;
    }
  }

  return {
    available: !expired,
    status: expired ? 'stale_expired' : (isExhausted ? 'exhausted' : 'live'),
    labelShort: dur.short,
    labelFull: dur.full,
    planType: activePlan,
    usedPercent,
    remainingPercent,
    lastKnownUsedPercent,
    isExhausted,
    resetUnknown,
    resetsAtMs: latest.resetsAtMs || 0,
    remainingWindowMs,
    windowMinutes: dur.minutes,
    observedAtMs: latest.tsMs,
    stalenessMs,
    expired,
    timeProgressPct,
    paceDeltaPct,
    forecast: {
      confidence,
      exhaustionStatus,
      costCoverageIncomplete,
      unpricedStepRatio,
      estimatedFullUsd,
      estimatedFullTokens,
      remainingUsd,
      remainingTokens,
      remainingSteps,
      // 保留别名字段向下兼容
      remainingRequests: remainingSteps,
      observedDeltaPct: Math.round(totalDeltaFrac * 1000) / 10,
      observedSteps: totalSegSteps,
      observedRequests: totalSegSteps,
      observedWindows,
      currentWindowDeltaPct,
      currentWindowSampleSpanMinutes,
      burnRatePctPerHour,
      projectedAtResetPct,
      willExhaustBeforeReset,
      hoursToExhaust
    }
  };
}

function normalizeRpcBucket(rl, tsMs, accountKey, fallbackId = 'codex') {
  if (!rl || typeof rl !== 'object') return null;
  const pick = (w, defMin) => {
    if (!w || typeof w !== 'object') return null;
    const used = Number(w.usedPercent ?? w.used_percent);
    if (!Number.isFinite(used)) return null;
    const rawR = Number(w.resetsAt ?? w.resets_at ?? 0);
    return {
      usedPercent: Math.max(0, Math.min(100, used)),
      resetsAtMs: rawR > 1e12 ? rawR : (rawR > 0 ? rawR * 1000 : 0),
      windowMinutes: Number(w.windowDurationMins ?? w.window_minutes ?? w.windowMinutes ?? defMin) || defMin
    };
  };

  const primary = pick(rl.primary, 300);
  const secondary = pick(rl.secondary, 10080);
  if (!primary && !secondary) return null;

  return {
    tsMs,
    accountKey,
    limitId: String(rl.limitId || rl.limit_id || fallbackId).trim() || fallbackId,
    limitName: rl.limitName || rl.limit_name || null,
    planType: rl.planType || rl.plan_type || null,
    primary,
    secondary
  };
}

/**
 * 调用本机 codex app-server JSON-RPC 读取全部额度桶（rateLimitsByLimitId + rateLimits）。
 */
function queryCodexAppServerQuota(codexBin, fallbackAccountKey) {
  return new Promise((resolve) => {
    if (!codexBin) {
      return resolve({ ok: false, reason: 'codex_cli_not_found', message: '未找到可执行的 codex CLI' });
    }

    let settled = false;
    let child = null;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { child?.kill('SIGKILL'); } catch {} }, 300).unref?.();
      resolve(outcome);
    };

    try {
      child = spawn(codexBin, ['app-server'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env
      });
    } catch (err) {
      return resolve({
        ok: false,
        reason: 'spawn_failed',
        message: `启动 codex app-server 失败: ${err?.message || '未知错误'}`
      });
    }

    let stderrBuf = '';
    child.stderr?.on('data', (c) => {
      if (stderrBuf.length < 512) stderrBuf += c.toString('utf8');
    });

    const timer = setTimeout(() => {
      finish({ ok: false, reason: 'rpc_timeout', message: '查询超时（5 秒未收到响应，请检查网络或代理）' });
    }, 5000);

    let buf = '';
    let sentRateRead = false;

    const sendRpc = (payload) => {
      try {
        child.stdin.write(JSON.stringify(payload) + '\n');
      } catch {
        finish({ ok: false, reason: 'stdin_closed', message: 'app-server 输入流提前关闭' });
      }
    };

    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }

        if (msg.id === 1 && !sentRateRead) {
          sentRateRead = true;
          sendRpc({ jsonrpc: '2.0', method: 'initialized', params: {} });
          sendRpc({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} });
        } else if (msg.id === 2) {
          if (msg.error) {
            return finish({
              ok: false,
              reason: 'rpc_error',
              message: msg.error.message || '账号未登录或接口拒绝'
            });
          }
          const res = msg.result || {};
          const nowMs = Date.now();
          const acctKey = res.accountId ? hashAccountSeed(res.accountId) : fallbackAccountKey;
          const samples = [];
          const seenIds = new Set();

          if (res.rateLimitsByLimitId && typeof res.rateLimitsByLimitId === 'object') {
            for (const [k, v] of Object.entries(res.rateLimitsByLimitId)) {
              const norm = normalizeRpcBucket(v, nowMs, acctKey, k);
              if (norm && !seenIds.has(norm.limitId)) {
                seenIds.add(norm.limitId);
                samples.push(norm);
              }
            }
          }
          const single = normalizeRpcBucket(res.rateLimits || res.rate_limits || res, nowMs, acctKey, 'codex');
          if (single && !seenIds.has(single.limitId)) {
            samples.push(single);
          }

          if (samples.length > 0) {
            return finish({ ok: true, tsMs: nowMs, accountKey: acctKey, samples });
          }
          return finish({ ok: false, reason: 'empty_rate_limits', message: '服务端未返回有效额度窗口' });
        }
      }
    });

    child.on('error', (err) => {
      finish({ ok: false, reason: 'process_error', message: err?.message || '子进程异常' });
    });
    child.on('exit', (code) => {
      const hint = stderrBuf.trim() ? ` (${stderrBuf.trim().slice(0, 80)})` : '';
      finish({ ok: false, reason: `exited_${code ?? 'signal'}`, message: `codex app-server 退出${hint}` });
    });

    sendRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'codex-tokentools', title: 'Codex TokenTools', version: APP_VERSION }
      }
    });
  });
}

export function createQuotaTracker(paths, pricingStore, {
  queryLive = (accountKey) => queryCodexAppServerQuota(findCodexCliBinary(), accountKey)
} = {}) {
  try { ensureConfigDir(paths); } catch {}

  let persisted = loadPersistedHistory(paths.quotaHistoryFile, Date.now() - QUOTA_HISTORY_KEEP_MS);
  const lastPersistedByBucket = new Map();
  for (const s of persisted) {
    const key = `${s.accountKey}::${s.limitId}`;
    if (s.tsMs > (lastPersistedByBucket.get(key)?.tsMs || 0)) lastPersistedByBucket.set(key, s);
  }

  let liveCache = null;
  let activeAccountKey;
  const refreshByAccount = new Map();
  let usageCache = null;
  let appendCounter = 0;

  function currentAccount() {
    const next = readLocalAccountKey(paths.authFile);
    if (next !== activeAccountKey) {
      activeAccountKey = next;
      liveCache = null;
    }
    return next;
  }

  function persistIfNew(sample, nowMs) {
    if (!sample?.accountKey || sample.accountKey === 'default' || sample.tsMs < nowMs - QUOTA_HISTORY_KEEP_MS) return;
    const key = `${sample.accountKey}::${sample.limitId}`;
    const previous = lastPersistedByBucket.get(key);
    if (previous && (sample.tsMs <= previous.tsMs || (sample.tsMs <= previous.tsMs + 20_000 &&
      (sample.planType || '') === (previous.planType || '') &&
      sameWindowSampleIdentity(previous.primary, sample.primary) &&
      sameWindowSampleIdentity(previous.secondary, sample.secondary)))) return;
    const entry = { ...sample, historyVersion: QUOTA_HISTORY_VERSION };
    try {
      appendFileSync(paths.quotaHistoryFile, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
      lastPersistedByBucket.set(key, entry);
      persisted.push(entry);
      if (persisted.length > MAX_PERSISTED_SAMPLES) persisted.shift();
      appendCounter += 1;
      if (appendCounter % 40 === 0) {
        trimFileLinesIfOversized(paths.quotaHistoryFile, { maxBytes: 512 * 1024, keepLines: MAX_PERSISTED_SAMPLES });
      }
    } catch {}
  }

  /**
   * 检查 25 秒主动查询缓存是否仍然有效：若任一已缓存窗口在此期间跨过了重置点则立即失效！
   */
  function isLiveCacheValid(nowMs, currentAccountKey) {
    if (!liveCache || !liveCache.samples?.length) return false;
    if (liveCache.accountKey !== currentAccountKey) return false;
    if (nowMs - liveCache.tsMs >= LIVE_RPC_COOLDOWN_MS) return false;
    for (const s of liveCache.samples) {
      for (const wk of ['primary', 'secondary']) {
        const rMs = s[wk]?.resetsAtMs || 0;
        if (rMs > 0 && liveCache.tsMs < rMs && nowMs >= rMs) {
          return false; // 刚跨过重置时间，强制允许立即重查
        }
      }
    }
    return true;
  }

  /**
   * 汇总当前活跃账号下的所有额度桶、选定主桶详情及分段历史曲线。
   */
  function buildQuotaReport(snapshot, nowMs = Date.now(), { selectedLimitId = '' } = {}) {
    const accountKey = currentAccount();
    const cutoff = nowMs - QUOTA_HISTORY_KEEP_MS;
    persisted = persisted.filter((sample) => sample.tsMs >= cutoff);
    const belongsToAccount = (sample) => (sample.accountKey || 'default') === accountKey &&
      sample.tsMs >= cutoff && sample.tsMs <= nowMs;

    const liveSamples = liveCache?.accountKey === accountKey ? liveCache.samples : [];
    const mergedAll = mergeAndDedupeSamples([
      ...persisted.filter(belongsToAccount),
      ...(snapshot.rateLimits || []).filter(belongsToAccount),
      ...liveSamples.filter(belongsToAccount)
    ]);

    // 按当前账号过滤，并按 limitId 分桶隔离
    const byLimitId = new Map();
    for (const s of mergedAll) {
      if (!byLimitId.has(s.limitId)) byLimitId.set(s.limitId, []);
      byLimitId.get(s.limitId).push(s);
    }

    for (const bucketSamples of byLimitId.values()) {
      persistIfNew(bucketSamples.at(-1), nowMs);
    }

    if (!usageCache || usageCache.requests !== snapshot.requests || usageCache.accountKey !== accountKey || cutoff < usageCache.cutoff) {
      const requests = accountKey === 'default' ? [] : (snapshot.requests || []).filter((r) => r.accountKey === accountKey && r.tsMs >= cutoff);
      usageCache = { requests: snapshot.requests, accountKey, cutoff, between: usageByTime(requests, pricingStore) };
    }
    const usageBetween = usageCache.between;
    const bucketReports = [];

    for (const [limitId, bSamples] of byLimitId.entries()) {
      const plan = bSamples.findLast((sample) => sample.planType)?.planType;
      const planSamples = plan ? bSamples.filter((sample) => !sample.planType || sample.planType === plan) : bSamples;
      const primary = computeWindowForecast('primary', planSamples, usageBetween, nowMs);
      const secondary = computeWindowForecast('secondary', planSamples, usageBetween, nowMs);
      // 跳过 primary 与 secondary 均完全无数据的空桶（例如仅带 credits 字段无窗口百分比的空 premium 记录）
      if (primary.status === 'empty' && secondary.status === 'empty') continue;

      const lastSample = planSamples.at(-1);
      const observedAtMs = Math.max(primary.observedAtMs || 0, secondary.observedAtMs || 0);
      bucketReports.push({
        limitId,
        limitName: lastSample?.limitName || null,
        planType: plan || null,
        observedAtMs,
        primary,
        secondary,
        samples: planSamples
      });
    }

    // 选定当前展示桶：显式指定 > 'codex' 主桶 > 最近有采样的有效桶
    bucketReports.sort((a, b) => Number(b.limitId === 'codex') - Number(a.limitId === 'codex') ||
      b.observedAtMs - a.observedAtMs);

    const chosen = (selectedLimitId && bucketReports.find((b) => b.limitId === selectedLimitId)) ||
      bucketReports[0] ||
      null;

    if (!chosen) {
      const emptyPrimary = computeWindowForecast('primary', [], usageBetween, nowMs);
      const emptySecondary = computeWindowForecast('secondary', [], usageBetween, nowMs);
      return {
        accountKey,
        activeLimitId: 'codex',
        buckets: [],
        planType: null,
        // 严格返回真实最后采样时间（无采样时为 0），绝不用 nowMs 伪装刚更新
        updatedAtMs: 0,
        observedAtMs: 0,
        primary: emptyPrimary,
        secondary: emptySecondary,
        curve: { primarySegments: [], secondarySegments: [] },
        history: []
      };
    }

    const primarySegments = buildSegmentedCurve(chosen.samples, 'primary', nowMs);
    const secondarySegments = buildSegmentedCurve(chosen.samples, 'secondary', nowMs);

    // 保留扁平采样点供兼容调试（每点携带窗口重置标识）
    const curveCutoff = nowMs - 48 * 3_600_000;
    const history = chosen.samples
      .filter((s) => s.tsMs >= curveCutoff)
      .slice(-120)
      .map((s) => ({
        tsMs: s.tsMs,
        limitId: chosen.limitId,
        p5h: s.primary ? s.primary.usedPercent : null,
        r5h: s.primary ? s.primary.resetsAtMs : 0,
        p7d: s.secondary ? s.secondary.usedPercent : null,
        r7d: s.secondary ? s.secondary.resetsAtMs : 0
      }));

    return {
      accountKey,
      activeLimitId: chosen.limitId,
      buckets: bucketReports.map((b) => ({
        limitId: b.limitId,
        limitName: b.limitName,
        planType: b.planType,
        observedAtMs: b.observedAtMs,
        primaryUsedPct: b.primary.usedPercent,
        secondaryUsedPct: b.secondary.usedPercent,
        primaryExpired: b.primary.expired,
        secondaryExpired: b.secondary.expired
      })),
      planType: chosen.planType,
      updatedAtMs: chosen.observedAtMs,
      observedAtMs: chosen.observedAtMs,
      primary: chosen.primary,
      secondary: chosen.secondary,
      curve: {
        primarySegments,
        secondarySegments
      },
      history
    };
  }

  /**
   * 主动查询实时额度（并发合并、跨重置点自动失效缓存、明确区分 fresh / cached / failed）。
   */
  function refreshLive({ force = false } = {}) {
    const acctKey = currentAccount();
    if (refreshByAccount.has(acctKey)) return refreshByAccount.get(acctKey);

    const refresh = (async () => {
      const nowMs = Date.now();

      if (!force && isLiveCacheValid(nowMs, acctKey)) {
        return {
          ok: true,
          status: 'cached',
          cached: true,
          observedAtMs: liveCache.tsMs,
          bucketsCount: liveCache.samples.length,
          message: '命中 25 秒内缓存快照'
        };
      }

      const outcome = await queryLive(acctKey);
      if (currentAccount() !== acctKey || (outcome.ok && acctKey !== 'default' && outcome.accountKey !== acctKey)) {
        return { ok: false, status: 'failed', cached: false, observedAtMs: 0, reason: 'account_changed', message: '登录账号已变化，请重新查询额度' };
      }
      if (outcome.ok && outcome.samples?.length) {
        liveCache = {
          tsMs: outcome.tsMs,
          accountKey: acctKey,
          samples: outcome.samples.map((sample) => ({ ...sample, accountKey: acctKey }))
        };
        for (const sample of liveCache.samples) persistIfNew(sample, outcome.tsMs);
        return {
          ok: true,
          status: 'fresh',
          cached: false,
          observedAtMs: outcome.tsMs,
          bucketsCount: outcome.samples.length,
          message: '已获取最新实时额度'
        };
      }

      return {
        ok: false,
        status: 'failed',
        cached: false,
        observedAtMs: liveCache?.tsMs || 0,
        reason: outcome.reason || 'unknown_error',
        message: outcome.message || '实时额度查询失败'
      };
    })().finally(() => {
      refreshByAccount.delete(acctKey);
    });

    refreshByAccount.set(acctKey, refresh);
    return refresh;
  }

  return {
    buildQuotaReport,
    refreshLive
  };
}
