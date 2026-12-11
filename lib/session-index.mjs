/**
 * Codex 会话 rollout-*.jsonl 字节偏移增量索引与多端聚合统计引擎
 * 核心特性：
 * 1) 真正增量追尾：为每个文件保存 (dev, ino, byteOffset, remainder, utf8Decoder)，活跃 54MiB 大文件追加时仅读取新增字节；截断或 inode 变化时自动重建
 * 2) 扫描优先级：超过文件上限时优先保留全部活跃 sessions/ 文件，再按真实 mtime 选取归档，并在概览暴露覆盖范围
 * 3) 多段合并：同一 threadId 跨多份 rollout 文件时，按时间戳合并去重请求、压缩事件与轮次，完整还原最新上下文与最近 16 步
 * 4) 严谨口径：保留 last_usage_includes_reasoning 原始语义；仅提供累计值时按同会话差值计算单步用量并处理重置；未知来源归为 unknown；同名聊天存在歧义时拒绝猜测
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { hashAccountSeed, QUOTA_HISTORY_KEEP_MS } from './paths.mjs';
import { querySqliteReadOnly } from './sqlite-reader.mjs';

const MAX_SCAN_FILES = 1500;
const CHUNK_BYTES = 256 * 1024; // 256 KiB 分块流式读取，避免大文件一次性占用堆内存
const DAY_MS = 86_400_000;

function walkJsonlFiles(rootDir, isArchived, out = []) {
  if (!rootDir || !existsSync(rootDir)) return out;
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = join(rootDir, ent.name);
    if (ent.isDirectory()) {
      walkJsonlFiles(full, isArchived, out);
    } else if (ent.isFile() && ent.name.endsWith('.jsonl')) {
      out.push({ path: full, isArchived });
    }
  }
  return out;
}

/**
 * 严格按显式线索归类来源：desktop | vscode | cli | unknown
 * 无法识别的来源保留为 unknown，不再默认归入 desktop。
 */
export function classifySource(originator, source) {
  const orig = String(originator || '').trim().toLowerCase();
  if (orig) {
    if (orig.includes('desktop') || orig === 'chatgpt') return 'desktop';
    if (orig.includes('vscode') || orig.includes('cursor') || orig.includes('windsurf')) return 'vscode';
    if (orig.includes('cli') || orig.includes('exec') || orig.includes('tui')) return 'cli';
  }
  if (typeof source === 'string') {
    const s = source.trim().toLowerCase();
    if (s === 'cli' || s === 'exec' || s === 'tui') return 'cli';
    if (s === 'desktop') return 'desktop';
    // 注意：Codex Desktop 内部协议中 source 可能写为 "vscode"，此时若 originator 为空则不能草率定为 desktop，归为 vscode 或 unknown
    if (s === 'vscode' && !orig) return 'unknown';
  }
  return 'unknown';
}

function parseIsoMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    return ts > 1e12 ? ts : ts * 1000;
  }
  if (typeof ts === 'string' && ts) {
    const ms = Date.parse(ts);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function normalizeRateLimits(raw, tsMs) {
  if (!raw || typeof raw !== 'object') return null;
  const pickWin = (w, defaultMins) => {
    if (!w || typeof w !== 'object') return null;
    const used = Number(w.used_percent ?? w.usedPercent);
    if (!Number.isFinite(used)) return null;
    const resetsRaw = Number(w.resets_at ?? w.resetsAt ?? 0);
    const resetsAtMs = resetsRaw > 1e12 ? resetsRaw : (resetsRaw > 0 ? resetsRaw * 1000 : 0);
    const windowMinutes = Number(w.window_minutes ?? w.windowMinutes ?? w.windowDurationMins ?? defaultMins) || defaultMins;
    return {
      usedPercent: Math.max(0, Math.min(100, used)),
      resetsAtMs,
      windowMinutes
    };
  };

  const primary = pickWin(raw.primary, 300);
  const secondary = pickWin(raw.secondary, 10080);
  if (!primary && !secondary) return null;

  return {
    tsMs,
    limitId: String(raw.limit_id || raw.limitId || 'codex').trim() || 'codex',
    limitName: raw.limit_name || raw.limitName || null,
    planType: raw.plan_type || raw.planType || null,
    primary,
    secondary
  };
}

function readUsageFields(u) {
  if (!u || typeof u !== 'object') return null;
  if (u.input_tokens == null && u.output_tokens == null && u.total_tokens == null) return null;
  const count = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  };
  const input = count(u.input_tokens);
  const cached = Math.min(input, count(u.cached_input_tokens));
  const cacheWrite = count(u.cache_write_input_tokens);
  const output = count(u.output_tokens);
  const reasoning = count(u.reasoning_output_tokens);
  const total = count(u.total_tokens ?? (input + output));
  return { input, cached, cacheWrite, output, reasoning, total };
}

const USAGE_FIELDS = ['input', 'cached', 'cacheWrite', 'output', 'reasoning', 'total'];

function sameUsageFields(a, b, offset) {
  return USAGE_FIELDS.every((field) => a[field] === b[field] + (offset?.[field] || 0));
}

export function countOutputTokens(step) {
  return step.output + (step.reasoningMode === 'separate_additive' ? step.reasoning : 0);
}

/**
 * 解析推理 Token 与输出 Token 的包含关系：
 * - included_in_output：明确 last_usage_includes_reasoning=true 且 output >= reasoning，可拆为互斥段 (output-reasoning) + reasoning
 * - separate_additive：明确 last_usage_includes_reasoning=false 且 total === input + output + reasoning，推理独立于 output 累加
 * - separate_unverified：标记未知或语义不满足互斥拆分，构成图仅画 input + output，推理量单独展示不混加
 * - none：无推理输出
 */
export function classifyReasoningSemantics(stepUsage, includesReasoningFlag) {
  const { input, output, reasoning, total } = stepUsage;
  if (!reasoning || reasoning <= 0) {
    return {
      includesReasoning: includesReasoningFlag,
      reasoningMode: 'none',
      visibleOutput: output,
      effectiveTotal: input + output
    };
  }
  if (includesReasoningFlag === true && output >= reasoning) {
    return {
      includesReasoning: true,
      reasoningMode: 'included_in_output',
      visibleOutput: output - reasoning,
      effectiveTotal: input + output
    };
  }
  if (includesReasoningFlag === false && total === input + output + reasoning) {
    return {
      includesReasoning: false,
      reasoningMode: 'separate_additive',
      visibleOutput: output,
      effectiveTotal: input + output + reasoning
    };
  }
  return {
    includesReasoning: includesReasoningFlag,
    reasoningMode: 'separate_unverified',
    visibleOutput: output,
    effectiveTotal: input + output
  };
}

function createFileParseState(filePath, st, isArchived) {
  return {
    filePath,
    isArchived,
    dev: st.dev,
    ino: st.ino,
    byteOffset: 0,
    mtimeMs: st.mtimeMs,
    size: st.size,
    decoder: new StringDecoder('utf8'),
    remainder: '',
    lineIndex: 0,
    droppedLines: 0,
    readErrors: 0,
    lastReadError: null,

    threadId: '',
    hasOwnMeta: false,
    hasReplayedMeta: false,
    accountKey: 'default',
    activeTurnId: '',
    originator: '',
    sourceRaw: '',
    isSubagent: false,
    parentThreadId: null,
    cwd: '',
    currentModel: 'unknown',
    firstTsMs: 0,
    lastTsMs: 0,

    prevTotalUsage: null,
    prevTotalSig: '',
    pendingUsageTiming: null,
    stepTriggerMs: 0,
    // trigger：工具返回/用户消息/回合开始/压缩结束确认的起点；fallback：仅上一步结束时刻的兜底起点
    stepTriggerKind: 'none',
    firstOutputMs: 0,
    lastTaskStartMs: 0,
    lastTaskEndMs: 0,
    waitingForToolOutput: false,
    turnClosed: false,

    compactionEvents: [],
    compactionUsageIds: new Set(),
    compactionUsage: {},
    userTurnEvents: [],
    requests: [],
    rateLimits: [],
    latestContext: null
  };
}

function recordUserTurn(state, tsMs, turnId = state.activeTurnId, authoritative = false) {
  if (tsMs > 0 && !state.isSubagent) {
    state.userTurnEvents.push({ tsMs, turnId: typeof turnId === 'string' ? turnId : '', authoritative });
  }
}

function startStep(state, tsMs, kind = 'trigger') {
  state.stepTriggerMs = tsMs;
  state.stepTriggerKind = tsMs > 0 ? kind : 'none';
  state.firstOutputMs = 0;
}

// 当前起点只是「上一步结束」的兜底值时，新的回合/输入记录应取而代之
function lacksConfirmedStart(state) {
  return !state.stepTriggerMs || state.stepTriggerKind === 'fallback';
}

function applyResponseItem(state, type, role, tsMs, isPreamble) {
  if (type === 'function_call_output' || type === 'custom_tool_call_output') {
    state.waitingForToolOutput = false;
    if (tsMs > 0) startStep(state, tsMs);
  } else if (type === 'message' && role === 'user' && tsMs > 0 && !isPreamble) {
    if (!state.hasReplayedMeta) recordUserTurn(state, tsMs);
    // task_started 是同一轮更稳定的起点；旧格式日志没有它，或当前只是上一步的兜底起点时，用输入记录开新步
    if (!state.hasReplayedMeta && lacksConfirmedStart(state)) startStep(state, tsMs);
  } else if (type === 'function_call' || type === 'custom_tool_call') {
    state.waitingForToolOutput = true;
    if (tsMs > 0 && !state.firstOutputMs) state.firstOutputMs = tsMs;
  } else if ((type === 'message' && role === 'assistant') || type === 'agent_message' || type === 'reasoning') {
    if (tsMs > 0 && !state.firstOutputMs) state.firstOutputMs = tsMs;
  }
}

const CONTEXT_PREAMBLE_RE = /^(?:# AGENTS\.md instructions(?:\s|$)|<environment_context>)/;
const ENCODED_CONTEXT_PREAMBLE_RE = /"text"\s*:\s*"\s*(?:# AGENTS\.md instructions(?:\\[rn]|\s|")|<environment_context>)/;

function recordCompaction(state, responseId, windowId, tsMs) {
  state.compactionEvents.push({ tsMs, key: responseId || windowId || `ts_${tsMs || state.lineIndex}` });
  if (state.latestContext) state.latestContext.compactions = state.compactionEvents.length;

  // 压缩发生在回合中间时，压缩前那次请求的步起点不能继续沿用，否则压缩耗时会算进
  // 压缩后的首个请求。以压缩结束时刻作为新的步边界，保证之后的首个请求耗时可信。
  startStep(state, tsMs);

  const pending = state.pendingUsageTiming;
  if (!responseId || pending?.responseId !== responseId) return;
  pending.isCompaction = true;
  if (state.compactionUsageIds.has(responseId)) return;
  state.compactionUsageIds.add(responseId);
  // token_usage_record 的线程累计包含这笔压缩用量，token_count 的累计可能排除它。
  for (const field of USAGE_FIELDS) {
    state.compactionUsage[field] = (state.compactionUsage[field] || 0) + pending.usage[field];
  }
}

/**
 * 处理单行 JSONL 事件，更新增量文件状态机。
 */
function processRolloutLine(state, line, fallbackMtimeMs) {
  state.lineIndex += 1;
  line = line.trimStart();
  if (!line) return;
  if (line[0] !== '{') {
    state.droppedLines += 1;
    return;
  }

  // 快速识别顶层 compacted / context_compacted 事件（免对超大 replacement_history 做全量 JSON.parse）。
  // 只在前 420 字符里、且位于首批 payload 之前的顶层字段区域匹配，避免把消息正文里引用的
  // {"type":"compacted"} 误判成压缩事件。
  const head = line.slice(0, 420);
  const payloadAt = head.indexOf('"payload"');
  const topLevelHead = payloadAt > 0 ? head.slice(0, payloadAt) : head;
  if (/"type"\s*:\s*"(compacted|context_compacted|thread_compacted)"/.test(topLevelHead)) {
    const tsMatch = head.match(/"timestamp"\s*:\s*"([^"]+)"/);
    const cTs = tsMatch ? parseIsoMs(tsMatch[1]) : 0;
    // 识别大段 replacement_history 之后的标识，无需反序列化整行。
    const keyAt = line.lastIndexOf('"compaction_response_id"');
    const responseId = keyAt < 0 ? '' : line.slice(keyAt, keyAt + 512).match(/^"compaction_response_id"\s*:\s*"([^"]+)"/)?.[1];
    const windowAt = line.lastIndexOf('"window_id"');
    const windowId = windowAt < 0 ? '' : line.slice(windowAt, windowAt + 512).match(/^"window_id"\s*:\s*"([^"]+)"/)?.[1];
    recordCompaction(state, responseId, windowId, cTs || fallbackMtimeMs);
    if (cTs > 0) {
      if (!state.firstTsMs) state.firstTsMs = cTs;
      state.lastTsMs = Math.max(state.lastTsMs, cTs);
    }
    return;
  }

  // 快速处理顶层 response_item（仅需首部 timestamp + payload.type/role，免对几十 KB~十几 MB 的工具输出/消息做 JSON.parse，同时不漏计大体积工具返回时间点）
  if (/"type"\s*:\s*"response_item"/.test(head)) {
    const tsMatch = head.match(/"timestamp"\s*:\s*"([^"]+)"/);
    const tsMs = tsMatch ? parseIsoMs(tsMatch[1]) : 0;
    if (tsMs > 0) {
      if (!state.firstTsMs) state.firstTsMs = tsMs;
      if (tsMs > state.lastTsMs) state.lastTsMs = tsMs;
    }
    const payloadIdx = head.indexOf('"payload"');
    const pHead = payloadIdx !== -1 ? head.slice(payloadIdx) : head;
    const ptMatch = pHead.match(/"type"\s*:\s*"([^"]+)"/);
    const pt = ptMatch ? ptMatch[1] : '';
    const role = pt === 'message' ? pHead.match(/"role"\s*:\s*"([^"]+)"/)?.[1] : '';
    const isPreamble = role === 'user' && ENCODED_CONTEXT_PREAMBLE_RE.test(pHead);
    applyResponseItem(state, pt, role, tsMs, isPreamble);
    return;
  }

  const probe = line.length <= 8192 ? line : head;
  const isRelevant =
    probe.includes('"token_count"') ||
    probe.includes('"token_usage_record"') ||
    probe.includes('"session_meta"') ||
    probe.includes('"turn_context"') ||
    probe.includes('"task_started"') ||
    probe.includes('"task_complete"') ||
    probe.includes('"turn_aborted"') ||
    probe.includes('"user_message"') ||
    (probe.includes('"item_completed"') && probe.includes('"UserMessage"')) ||
    probe.includes('compact');
  if (!isRelevant) return;

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    state.droppedLines += 1;
    return;
  }

  const tsMs = parseIsoMs(obj.timestamp);
  if (tsMs > 0) {
    if (!state.firstTsMs) state.firstTsMs = tsMs;
    if (tsMs > state.lastTsMs) state.lastTsMs = tsMs;
  }

  const type = obj.type;
  if (type === 'compacted' || type === 'context_compacted') {
    recordCompaction(state, obj.payload?.compaction_response_id, obj.payload?.window_id, tsMs || fallbackMtimeMs);
    return;
  }

  const payload = obj.payload;
  if (!payload || typeof payload !== 'object') return;

  if (type === 'session_meta') {
    if (typeof payload.id !== 'string' || !payload.id) return;
    const creatorKey = typeof payload.creator_account_id === 'string' ? hashAccountSeed(payload.creator_account_id) : 'default';
    if (state.hasOwnMeta) {
      if (state.threadId !== payload.id) state.hasReplayedMeta = true;
      else if (creatorKey !== 'default') state.accountKey = creatorKey;
      return;
    }
    state.hasOwnMeta = true;
    state.threadId = payload.id;
    state.accountKey = creatorKey;
    if (typeof payload.originator === 'string' && payload.originator) state.originator = payload.originator;
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd;
    if (payload.source !== undefined) state.sourceRaw = payload.source;
    if (payload.source && typeof payload.source === 'object' && payload.source.subagent) {
      state.isSubagent = true;
      state.parentThreadId = payload.source.subagent?.thread_spawn?.parent_thread_id || null;
    }
    return;
  }

  if (type === 'turn_context') {
    if (typeof payload.model === 'string' && payload.model) state.currentModel = payload.model;
    if (typeof payload.cwd === 'string' && payload.cwd) state.cwd = payload.cwd;
    return;
  }

  if (type === 'token_usage_record') {
    const usage = readUsageFields(payload.usage);
    // 该记录先于 token_count，期间工具可能返回。先保存已完成调用的时间窗，仍由 token_count 计量。
    if (usage && tsMs > 0) {
      state.pendingUsageTiming = {
        responseId: typeof payload.response_id === 'string' ? payload.response_id : '',
        usage,
        totalUsage: readUsageFields(payload.thread_token_usage),
        stepTriggerMs: state.stepTriggerMs,
        firstOutputMs: state.firstOutputMs,
        endMs: tsMs
      };
    }
    return;
  }

  if (type === 'response_item') {
    const firstText = Array.isArray(payload.content) ? payload.content.find((part) => typeof part?.text === 'string')?.text : '';
    applyResponseItem(state, payload.type, payload.role, tsMs, CONTEXT_PREAMBLE_RE.test(firstText?.trimStart() || ''));
    return;
  }

  if (type === 'event_msg') {
    const pt = payload.type;
    if (payload.thread_id && state.threadId && payload.thread_id !== state.threadId) return;
    if (pt === 'item_completed' && payload.item?.type === 'UserMessage') {
      recordUserTurn(state, parseIsoMs(payload.started_at_ms) || tsMs, payload.turn_id || state.activeTurnId, true);
      return;
    }
    if (pt === 'user_message') {
      if (!CONTEXT_PREAMBLE_RE.test(String(payload.message || '').trimStart())) {
        recordUserTurn(state, tsMs, payload.turn_id || state.activeTurnId, true);
        if (tsMs > 0 && lacksConfirmedStart(state)) startStep(state, tsMs);
      }
      return;
    }
    if (pt === 'task_started') {
      state.waitingForToolOutput = false;
      if (tsMs > 0) {
        state.hasReplayedMeta = false;
        state.turnClosed = false;
        state.lastTaskStartMs = tsMs;
        state.activeTurnId = typeof payload.turn_id === 'string' ? payload.turn_id : '';
        startStep(state, tsMs);
      }
      return;
    }
    if (pt === 'task_complete' || pt === 'turn_aborted') {
      state.waitingForToolOutput = false;
      if (!payload.turn_id || payload.turn_id === state.activeTurnId) state.activeTurnId = '';
      if (tsMs > 0) state.lastTaskEndMs = tsMs;
      // 回合结束后不能再把「上一步结束」当作下一步的兜底起点，否则空闲时间会被算进下一条请求
      state.turnClosed = true;
      if (state.stepTriggerKind === 'fallback') startStep(state, 0, 'none');
      return;
    }
    if (pt === 'context_compacted' || pt === 'compacted' || pt === 'thread_compacted') {
      state.compactionEvents.push({ tsMs: tsMs || fallbackMtimeMs, key: `ev_${tsMs || state.lineIndex}` });
      if (state.latestContext) state.latestContext.compactions = state.compactionEvents.length;
      if (tsMs > 0) startStep(state, tsMs);
      return;
    }
    if (pt === 'token_count') {
      const rl = normalizeRateLimits(payload.rate_limits, tsMs || fallbackMtimeMs);
      if (rl) state.rateLimits.push({ ...rl, accountKey: state.accountKey });

      const info = payload.info;
      if (!info || typeof info !== 'object') return;

      const totalFields = readUsageFields(info.total_token_usage);
      const lastFields = readUsageFields(info.last_token_usage);
      const incFlag = typeof info.last_usage_includes_reasoning === 'boolean'
        ? info.last_usage_includes_reasoning
        : null;

      if (totalFields) {
        const sig = `${totalFields.input}:${totalFields.cached}:${totalFields.output}:${totalFields.reasoning}:${totalFields.total}`;
        if (totalFields.total > 0 && sig === state.prevTotalSig) {
          // 完全重复的累计快照，直接跳过不重复计步
          return;
        }
        state.prevTotalSig = sig;
      }

      let stepUsage = null;
      let contextInputUsed = 0;

      if (lastFields) {
        stepUsage = lastFields;
        contextInputUsed = lastFields.input;
        if (totalFields) state.prevTotalUsage = totalFields;
      } else if (totalFields) {
        // 兼容仅含累计值 total_token_usage 的日志：按同会话差值计算单步增量，并处理计数器重置
        const prev = state.prevTotalUsage;
        if (
          !prev ||
          totalFields.total < prev.total ||
          totalFields.input < prev.input ||
          totalFields.output < prev.output
        ) {
          stepUsage = { ...totalFields };
        } else {
          const dIn = Math.max(0, totalFields.input - prev.input);
          const dCached = Math.min(dIn, Math.max(0, totalFields.cached - prev.cached));
          const dWrite = Math.max(0, totalFields.cacheWrite - prev.cacheWrite);
          const dOut = Math.max(0, totalFields.output - prev.output);
          const dReas = Math.max(0, totalFields.reasoning - prev.reasoning);
          const dTot = Math.max(dIn + dOut, totalFields.total - prev.total);
          stepUsage = { input: dIn, cached: dCached, cacheWrite: dWrite, output: dOut, reasoning: dReas, total: dTot };
        }
        contextInputUsed = stepUsage.input;
        state.prevTotalUsage = totalFields;
      }

      if (!stepUsage || (stepUsage.input === 0 && stepUsage.output === 0 && stepUsage.reasoning === 0)) {
        return;
      }

      const rSem = classifyReasoningSemantics(stepUsage, incFlag);
      const contextWindow = Math.max(0, Number(info.model_context_window || 0));
      const reqTs = tsMs || fallbackMtimeMs;
      const pendingTiming = state.pendingUsageTiming;
      state.pendingUsageTiming = null;
      const matchedTiming = pendingTiming && !pendingTiming.isCompaction &&
        pendingTiming.endMs >= pendingTiming.stepTriggerMs && pendingTiming.endMs <= reqTs &&
        sameUsageFields(stepUsage, pendingTiming.usage) &&
        (!totalFields || !pendingTiming.totalUsage || sameUsageFields(pendingTiming.totalUsage, totalFields) ||
          (state.compactionUsageIds.size > 0 && sameUsageFields(pendingTiming.totalUsage, totalFields, state.compactionUsage)));
      const timing = matchedTiming ? pendingTiming : state;
      const hasLegacyBoundary = !pendingTiming && state.firstOutputMs >= state.stepTriggerMs && state.stepTriggerMs > 0;
      const callEndMs = matchedTiming ? pendingTiming.endMs : (hasLegacyBoundary ? tsMs : 0);
      const { stepTriggerMs, firstOutputMs } = timing;
      const durationMs = stepTriggerMs > 0 && callEndMs > stepTriggerMs ? callEndMs - stepTriggerMs : 0;
      const ttftMs = durationMs && firstOutputMs > stepTriggerMs && firstOutputMs <= callEndMs
        ? firstOutputMs - stepTriggerMs : 0;

      const reqRecord = {
        tsMs: reqTs,
        threadId: state.threadId || state.filePath,
        accountKey: state.accountKey,
        isSubagent: state.isSubagent,
        sourceBucket: classifySource(state.originator, state.sourceRaw),
        model: state.currentModel,
        input: stepUsage.input,
        cached: stepUsage.cached,
        fresh: Math.max(0, stepUsage.input - stepUsage.cached),
        cacheWrite: stepUsage.cacheWrite,
        output: stepUsage.output,
        visibleOutput: rSem.visibleOutput,
        reasoning: stepUsage.reasoning,
        includesReasoning: rSem.includesReasoning,
        reasoningMode: rSem.reasoningMode,
        total: rSem.effectiveTotal,
        contextWindow,
        stepStartMs: stepTriggerMs,
        generationEndMs: matchedTiming ? callEndMs : 0,
        durationMs,
        ttftMs
      };

      state.requests.push(reqRecord);
      state.latestContext = {
        tsMs: reqTs,
        model: state.currentModel,
        contextUsed: contextInputUsed,
        contextWindow,
        lastStepInput: stepUsage.input,
        cached: stepUsage.cached,
        fresh: Math.max(0, stepUsage.input - stepUsage.cached),
        output: stepUsage.output,
        visibleOutput: rSem.visibleOutput,
        reasoning: stepUsage.reasoning,
        includesReasoning: rSem.includesReasoning,
        reasoningMode: rSem.reasoningMode,
        lastStepTotal: rSem.effectiveTotal,
        cacheHitRate: stepUsage.input > 0 ? stepUsage.cached / stepUsage.input : 0,
        compactions: state.compactionEvents.length
      };

      // 下一步起点：既不能覆盖已确认的新起点，也要在没有显式边界时用上一步结束时刻兜底。
      // 1) 配对成功且期间没有新起点 → 推进到本步结束；
      // 2) 配对失败但拿到用量记录：起点仍是该记录的起点时才推进，否则说明记录已属下一步；
      // 3) 完全没有用量记录：只有空/兜底起点才推进，已确认的起点一律保留，避免迟到记录覆盖它。
      // 回合结束后不再兜底，免得把空闲时间算进下一条请求。
      const canAdvanceStart = matchedTiming
        ? state.stepTriggerMs === stepTriggerMs
        : pendingTiming
          ? state.stepTriggerMs === pendingTiming.stepTriggerMs
          : lacksConfirmedStart(state);
      if (canAdvanceStart && !state.turnClosed) {
        startStep(state, matchedTiming ? callEndMs : reqTs, 'fallback');
      }
    }
  }
}

/**
 * 增量读取文件从 state.byteOffset 到 st.size 的新增字节，仅解析新增完整行。
 */
async function updateFileParseState(prev, filePath, st, isArchived, openRolloutFile) {
  const replaced = !prev || prev.ino !== st.ino || prev.dev !== st.dev || st.size < prev.byteOffset;
  const state = replaced ? createFileParseState(filePath, st, isArchived) : prev;
  if (!replaced && st.size === state.byteOffset && st.mtimeMs === state.mtimeMs) {
    return { state, changed: false };
  }

  const prevOffset = state.byteOffset;
  const mtimeChanged = state.mtimeMs !== st.mtimeMs;
  state.mtimeMs = st.mtimeMs;
  state.size = st.size;

  if (st.size > state.byteOffset) {
    let file;
    try {
      file = await openRolloutFile(filePath, 'r');
      const opened = await file.stat();
      if (opened.ino !== st.ino || opened.dev !== st.dev || opened.size < prevOffset) {
        throw Object.assign(new Error('Rollout changed during scan'), { code: 'ROLLOUT_CHANGED' });
      }
      const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, st.size - state.byteOffset));

      while (state.byteOffset < st.size) {
        const toRead = Math.min(buf.length, st.size - state.byteOffset);
        const { bytesRead } = await file.read(buf, 0, toRead, state.byteOffset);
        if (bytesRead <= 0) break;

        const text = state.remainder + state.decoder.write(buf.subarray(0, bytesRead));
        let start = 0;
        let nlIdx = text.indexOf('\n', start);
        while (nlIdx !== -1) {
          let line = text.slice(start, nlIdx);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          try { processRolloutLine(state, line, st.mtimeMs); } catch { state.droppedLines += 1; }
          start = nlIdx + 1;
          nlIdx = text.indexOf('\n', start);
        }
        state.remainder = text.slice(start);
        // 每个已处理块连同 UTF-8 解码状态一起提交，下一次读取失败也不会重复追加记录。
        state.byteOffset += bytesRead;
      }
    } catch (err) {
      state.readErrors += 1;
      state.lastReadError = err?.code || 'ROLLOUT_READ_ERROR';
    } finally {
      await file?.close().catch(() => {});
    }
  }

  if (!state.threadId) {
    const match = filePath.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
    state.threadId = match ? match[1] : filePath;
  }
  return { state, changed: replaced || mtimeChanged || state.byteOffset !== prevOffset };
}

function mergeUserTurns(events) {
  const keyed = new Map();
  const unkeyed = [];
  for (const event of events) {
    if (!event.turnId) {
      unkeyed.push(event);
      continue;
    }
    const known = keyed.get(event.turnId);
    if (!known || (event.authoritative && !known.authoritative) ||
        (event.authoritative === known.authoritative && event.tsMs < known.tsMs)) {
      keyed.set(event.turnId, event);
    }
  }
  const exact = [...keyed.values()].map((event) => event.tsMs).sort((a, b) => a - b);
  const legacy = [];
  let nextExact = 0;
  for (const { tsMs } of unkeyed.sort((a, b) => a.tsMs - b.tsMs)) {
    while (exact[nextExact] < tsMs - 80) nextExact += 1;
    if (exact[nextExact] <= tsMs + 80 || tsMs - (legacy.at(-1) ?? -Infinity) <= 80) continue;
    legacy.push(tsMs);
  }
  return exact.concat(legacy).sort((a, b) => a - b);
}

function mergeRequestsByTime(unchanged, updated) {
  const merged = [];
  let updateIdx = 0;
  for (const request of unchanged) {
    while (updated[updateIdx]?.tsMs <= request.tsMs) merged.push(updated[updateIdx++]);
    merged.push(request);
  }
  return merged.concat(updated.slice(updateIdx));
}

/**
 * 将同一 threadId 关联的一份或多份 rollout 文件状态合并去重为完整会话视图。
 */
function mergeThreadSegments(segments, meta) {
  const sortedSegs = segments.slice().sort((a, b) => (a.firstTsMs || a.mtimeMs) - (b.firstTsMs || b.mtimeMs));
  const latestSeg = sortedSegs[sortedSegs.length - 1];

  const reqSeen = new Set();
  const mergedRequests = [];
  const compactSeen = new Set();
  const userEvents = [];

  let originator = '';
  let sourceBucket = 'unknown';
  let isSubagent = false;
  let parentThreadId = null;
  let cwd = '';
  let model = 'unknown';
  let firstTsMs = 0;
  let lastTsMs = 0;
  let maxMtimeMs = 0;

  for (const seg of sortedSegs) {
    if (seg.originator) originator = seg.originator;
    const sb = classifySource(seg.originator, seg.sourceRaw);
    if (sb !== 'unknown') sourceBucket = sb;
    if (seg.isSubagent) {
      isSubagent = true;
      if (seg.parentThreadId) parentThreadId = seg.parentThreadId;
    }
    if (seg.cwd) cwd = seg.cwd;
    if (seg.currentModel && seg.currentModel !== 'unknown') model = seg.currentModel;
    const fTs = seg.firstTsMs || seg.mtimeMs;
    const lTs = seg.lastTsMs || seg.mtimeMs;
    if (!firstTsMs || fTs < firstTsMs) firstTsMs = fTs;
    if (lTs > lastTsMs) lastTsMs = lTs;
    if (seg.mtimeMs > maxMtimeMs) maxMtimeMs = seg.mtimeMs;

    for (const r of seg.requests) {
      const key = `${r.tsMs}:${r.input}:${r.cached}:${r.output}:${r.reasoning}`;
      if (reqSeen.has(key)) continue;
      reqSeen.add(key);
      mergedRequests.push({
        ...r,
        threadId: latestSeg.threadId,
        sourceBucket: sourceBucket !== 'unknown' ? sourceBucket : r.sourceBucket
      });
    }

    for (const c of seg.compactionEvents) {
      compactSeen.add(c.key);
    }

    for (const event of seg.userTurnEvents) userEvents.push(event);
  }

  mergedRequests.sort((a, b) => a.tsMs - b.tsMs);
  const userTurnTimestamps = isSubagent ? [] : mergeUserTurns(userEvents);

  const compactions = compactSeen.size;

  // 从时间最新的有效片段提取 latestContext，并注入合并后的压缩总次数
  let latestContext = null;
  for (let i = sortedSegs.length - 1; i >= 0; i--) {
    if (sortedSegs[i].latestContext) {
      if (!latestContext || sortedSegs[i].latestContext.tsMs >= latestContext.tsMs) {
        latestContext = {
          ...sortedSegs[i].latestContext,
          compactions
        };
      }
    }
  }

  const now = Date.now();
  const activityUntilMs = latestSeg.lastTaskStartMs > latestSeg.lastTaskEndMs
    ? Math.max(latestSeg.lastTaskStartMs, maxMtimeMs) + 120_000 : 0;
  const taskOpen = now < activityUntilMs;
  const isWaitingTool = Boolean(taskOpen && latestSeg.waitingForToolOutput);

  return {
    threadId: latestSeg.threadId,
    segmentCount: sortedSegs.length,
    title: meta?.title || '',
    cwd: cwd || meta?.cwd || '',
    model: model !== 'unknown' ? model : (meta?.model || 'unknown'),
    originator,
    sourceBucket,
    isSubagent,
    parentThreadId,
    firstTsMs,
    lastTsMs,
    mtimeMs: maxMtimeMs,
    isRunning: taskOpen,
    isWaitingTool,
    activityUntilMs,
    compactions,
    userTurns: userTurnTimestamps.length,
    userTurnTimestamps,
    latestContext,
    requests: mergedRequests,
    recentSteps: mergedRequests.slice(-16)
  };
}

/**
 * 解析时间范围起点：
 * - week：本地自然周（本周一 00:00:00 至今），与每日柱状图的自然日口径严格一致
 * - 7d：滚动过去 168 小时
 * - today：今日 00:00:00 至今
 * - 5h：过去 5 小时
 * - 30d：过去 30 天
 * - all：全部已扫描记录
 */
export function resolveRangeStartMs(range, nowMs) {
  if (range === '5h') return nowMs - 5 * 3_600_000;
  if (range === 'today') {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  if (range === 'week') {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    const day = d.getDay(); // 0=周日, 1=周一 ... 6=周六
    const diffToMonday = day === 0 ? 6 : day - 1;
    d.setDate(d.getDate() - diffToMonday);
    return d.getTime();
  }
  if (range === '7d') return nowMs - 7 * DAY_MS;
  if (range === '30d') return nowMs - 30 * DAY_MS;
  return 0; // 'all'
}

export function createSessionIndex(paths, pricingStore, { openRolloutFile = open } = {}) {
  const fileCache = new Map();
  let titleMap = new Map();
  let lastTitleSyncMs = 0;
  let lastScanMs = 0;
  let nextQuotaPruneMs = 0;
  let inFlightScan = null;
  let queuedForceScan = null;

  let cachedRequests = [];
  let cachedRateLimits = [];
  let cachedThreads = new Map();
  let cachedObservedModels = [];
  let cachedCoverage = {
    totalDiscoveredFiles: 0,
    scannedFiles: 0,
    activeFiles: 0,
    archivedFiles: 0,
    cappedByFileLimit: false,
    earliestEventMs: 0,
    latestEventMs: 0,
    droppedLines: 0,
    readErrors: 0,
    statErrors: 0,
    lastReadError: null
  };

  async function refreshThreadTitles(force = false) {
    const now = Date.now();
    if (!force && now - lastTitleSyncMs < 15_000) return [];
    lastTitleSyncMs = now;
    const rows = await querySqliteReadOnly(
      paths.stateDbFile,
      'SELECT id, title, name, cwd, model, updated_at FROM threads ORDER BY updated_at DESC LIMIT 800'
    );
    if (!rows.length) return [];
    const next = new Map();
    for (const r of rows) {
      if (r?.id) {
        next.set(String(r.id), {
          title: String(r.name || r.title || '').trim(),
          cwd: String(r.cwd || ''),
          model: String(r.model || '')
        });
      }
    }
    const changed = [];
    for (const [id, meta] of next) {
      const prev = titleMap.get(id);
      if (meta.title !== prev?.title || meta.cwd !== prev?.cwd || meta.model !== prev?.model) changed.push(id);
    }
    for (const id of titleMap.keys()) {
      if (!next.has(id)) changed.push(id);
    }
    titleMap = next;
    return changed;
  }

  async function runScanInternal({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - lastScanMs < 900 && cachedThreads.size > 0) {
      return getSnapshot();
    }
    lastScanMs = now;

    const rawDiscovered = [
      ...walkJsonlFiles(paths.sessionsDir, false),
      ...walkJsonlFiles(paths.archivedSessionsDir, true)
    ];

    // 先 stat 获取真实 mtimeMs，优先保留全部活跃 sessions/ 文件，其余按 mtime 倒序挑选最新文件
    const withStats = [];
    const failedStatPaths = new Set();
    for (const entry of rawDiscovered) {
      try {
        const st = statSync(entry.path);
        withStats.push({ ...entry, st });
      } catch {
        failedStatPaths.add(entry.path);
      }
    }

    withStats.sort((a, b) => {
      if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
      return b.st.mtimeMs - a.st.mtimeMs;
    });

    const selected = withStats.length > MAX_SCAN_FILES
      ? withStats.slice(0, MAX_SCAN_FILES)
      : withStats;

    const activePaths = new Set();
    const dirtyThreadIds = new Set();
    let filesChanged = false;
    let activeCount = 0;
    let archivedCount = 0;

    for (const item of selected) {
      activePaths.add(item.path);
      if (item.isArchived) archivedCount += 1;
      else activeCount += 1;

      const prev = fileCache.get(item.path);
      const prevThreadId = prev?.threadId;
      const { state, changed: fileChanged } = await updateFileParseState(prev, item.path, item.st, item.isArchived, openRolloutFile);
      if (fileChanged || !prev) {
        fileCache.set(item.path, state);
        if (prevThreadId) dirtyThreadIds.add(prevThreadId);
        dirtyThreadIds.add(state.threadId);
        filesChanged = true;
      }
    }

    for (const [fp, state] of fileCache) {
      if (!activePaths.has(fp) && !failedStatPaths.has(fp)) {
        fileCache.delete(fp);
        dirtyThreadIds.add(state.threadId);
        filesChanged = true;
      }
    }

    if (now >= nextQuotaPruneMs) {
      const quotaCutoff = now - QUOTA_HISTORY_KEEP_MS;
      for (const state of fileCache.values()) {
        const retained = state.rateLimits.filter((sample) => sample.tsMs >= quotaCutoff);
        if (retained.length < state.rateLimits.length) {
          state.rateLimits = retained;
          filesChanged = true;
        }
      }
      nextQuotaPruneMs = now + 3600_000;
    }

    for (const id of await refreshThreadTitles(force)) {
      if (cachedThreads.has(id)) dirtyThreadIds.add(id);
    }

    if (dirtyThreadIds.size) {
      const byThread = new Map();
      for (const st of fileCache.values()) {
        const tid = st.threadId;
        if (!dirtyThreadIds.has(tid)) continue;
        if (!byThread.has(tid)) byThread.set(tid, []);
        byThread.get(tid).push(st);
      }

      const threads = new Map(cachedThreads);
      const updated = [];
      for (const id of dirtyThreadIds) threads.delete(id);
      for (const [tid, segs] of byThread.entries()) {
        const merged = mergeThreadSegments(segs, titleMap.get(tid));
        threads.set(tid, merged);
        for (const request of merged.requests) updated.push(request);
      }

      updated.sort((a, b) => a.tsMs - b.tsMs);
      cachedRequests = mergeRequestsByTime(cachedRequests.filter((r) => !dirtyThreadIds.has(r.threadId)), updated);
      cachedThreads = threads;
      cachedObservedModels = [...new Set(cachedRequests.map((r) => r.model).filter((model) => model && model !== 'unknown'))];
    }

    if (filesChanged) {
      const rateLimits = new Map();
      for (const state of fileCache.values()) {
        for (const rl of state.rateLimits) {
          const key = JSON.stringify([rl.accountKey, rl.limitId, rl.planType, rl.tsMs, rl.primary, rl.secondary]);
          rateLimits.set(key, rl);
        }
      }
      cachedRateLimits = [...rateLimits.values()].sort((a, b) => a.tsMs - b.tsMs);
    }

    const coverage = {
      totalDiscoveredFiles: rawDiscovered.length,
      scannedFiles: selected.length,
      activeFiles: activeCount,
      archivedFiles: archivedCount,
      cappedByFileLimit: withStats.length > MAX_SCAN_FILES,
      maxScanFiles: MAX_SCAN_FILES,
      earliestEventMs: cachedRequests[0]?.tsMs || 0,
      latestEventMs: cachedRequests.at(-1)?.tsMs || 0,
      droppedLines: 0,
      readErrors: 0,
      statErrors: failedStatPaths.size,
      lastReadError: null
    };
    for (const state of fileCache.values()) {
      coverage.droppedLines += state.droppedLines;
      coverage.readErrors += state.readErrors;
      if (state.lastReadError) coverage.lastReadError = state.lastReadError;
    }
    cachedCoverage = coverage;
    return getSnapshot();
  }

  /**
   * 并发合并扫描：多个窗口或请求同时触发时复用同一次进行中的扫描任务。
   */
  function scan(opts = {}) {
    if (inFlightScan) {
      if (opts?.force) {
        if (!queuedForceScan) {
          const rescan = () => {
            queuedForceScan = null;
            return scan({ force: true });
          };
          queuedForceScan = inFlightScan.then(rescan, rescan);
        }
        return queuedForceScan;
      }
      return inFlightScan;
    }
    inFlightScan = runScanInternal(opts).finally(() => {
      inFlightScan = null;
    });
    return inFlightScan;
  }

  function getSnapshot() {
    return {
      requests: cachedRequests,
      rateLimits: cachedRateLimits,
      threads: cachedThreads,
      observedModels: cachedObservedModels,
      coverage: cachedCoverage
    };
  }

  /**
   * 定位当前对话线程（带明确匹配状态，杜绝同名聊天歧义串台）：
   * 返回 { thread, matchStatus }
   * matchStatus: 'blank' | 'matched_id' | 'matched_title' | 'ambiguous' | 'unmatched' | 'fallback'
   */
  function resolveActiveThreadWithStatus({ threadId = '', title = '', isBlank = false, strict = false } = {}) {
    if (isBlank) return { thread: null, matchStatus: 'blank' };

    const cleanId = String(threadId || '').trim();
    if (cleanId) {
      const hit = cachedThreads.get(cleanId) || null;
      return { thread: hit, matchStatus: hit ? 'matched_id' : 'unmatched' };
    }

    const cleanTitle = String(title || '').trim();
    if (cleanTitle) {
      const exactMatches = [];
      const fuzzyMatches = [];
      for (const th of cachedThreads.values()) {
        if (th.isSubagent || !th.title) continue;
        if (th.title === cleanTitle) {
          exactMatches.push(th);
        } else if (th.title.includes(cleanTitle) || cleanTitle.includes(th.title)) {
          fuzzyMatches.push(th);
        }
      }

      if (exactMatches.length === 1) {
        return { thread: exactMatches[0], matchStatus: 'matched_title' };
      }
      if (exactMatches.length > 1) {
        if (strict) return { thread: null, matchStatus: 'ambiguous' };
        exactMatches.sort((a, b) => b.lastTsMs - a.lastTsMs);
        return { thread: exactMatches[0], matchStatus: 'fallback' };
      }

      if (fuzzyMatches.length === 1) {
        return { thread: fuzzyMatches[0], matchStatus: 'matched_title' };
      }
      if (fuzzyMatches.length > 1) {
        if (strict) return { thread: null, matchStatus: 'ambiguous' };
        fuzzyMatches.sort((a, b) => b.lastTsMs - a.lastTsMs);
        return { thread: fuzzyMatches[0], matchStatus: 'fallback' };
      }

      return { thread: null, matchStatus: 'unmatched' };
    }

    if (strict) return { thread: null, matchStatus: 'unmatched' };

    let bestDesktop = null;
    let bestAny = null;
    for (const th of cachedThreads.values()) {
      if (th.isSubagent || !th.latestContext) continue;
      if (th.sourceBucket === 'desktop' && (!bestDesktop || th.lastTsMs > bestDesktop.lastTsMs)) {
        bestDesktop = th;
      }
      if (!bestAny || th.lastTsMs > bestAny.lastTsMs) {
        bestAny = th;
      }
    }
    const chosen = bestDesktop || bestAny || null;
    return { thread: chosen, matchStatus: chosen ? 'fallback' : 'unmatched' };
  }

  function resolveActiveThread(opts = {}) {
    return resolveActiveThreadWithStatus(opts).thread;
  }

  function matchesSourceFilter(sourceBucket, source, mergeCliSources) {
    if (!mergeCliSources && sourceBucket !== 'desktop') return false;
    if (source === 'desktop') return sourceBucket === 'desktop';
    if (source === 'cli') return sourceBucket === 'cli' || sourceBucket === 'vscode';
    if (source === 'unknown') return sourceBucket === 'unknown';
    return true; // 'all'
  }

  /**
   * 汇总「概览」页 KPI、未定价模型覆盖提示、近 7 天三段柱状图（缓存输入 + 新增输入 + 模型输出）与模型拆解明细。
   */
  function buildOverview({ range = 'week', source = 'all', mergeCliSources = true, nowMs = Date.now() } = {}) {
    const startMs = resolveRangeStartMs(range, nowMs);
    const filtered = [];
    const sessionSet = new Set();

    for (const r of cachedRequests) {
      if (r.tsMs < startMs || r.tsMs > nowMs) continue;
      if (!matchesSourceFilter(r.sourceBucket, source, mergeCliSources)) continue;
      filtered.push(r);
      sessionSet.add(r.threadId);
    }

    // 提问轮数以提问时间为准，也计入尚未完成模型调用的用户轮次。
    let totalUserTurns = 0;
    for (const th of cachedThreads.values()) {
      if (!matchesSourceFilter(th.sourceBucket, source, mergeCliSources)) continue;
      for (let i = th.userTurnTimestamps.length - 1; i >= 0; i--) {
        const tsMs = th.userTurnTimestamps[i];
        if (tsMs < startMs) break;
        if (tsMs > nowMs) continue;
        totalUserTurns += 1;
        sessionSet.add(th.threadId);
      }
    }

    let totalRequests = 0;
    let totalInput = 0;
    let totalCached = 0;
    let totalOutput = 0;
    let totalReasoning = 0;
    let totalEffectiveTokens = 0;
    let totalCostUsd = 0;
    let totalSavedUsd = 0;
    let unpricedRequests = 0;
    let unpricedTokens = 0;
    const unpricedModelSet = new Set();
    let timedTokens = 0;
    let timedDurationMs = 0;

    const byModel = new Map();

    for (const r of filtered) {
      const est = pricingStore.estimateUsageCost(r.model, r);
      totalRequests += 1;
      totalInput += r.input;
      totalCached += r.cached;
      totalOutput += r.output;
      totalReasoning += r.reasoning;
      totalEffectiveTokens += r.total;
      totalCostUsd += est.costUsd;
      totalSavedUsd += est.savedUsd;
      if (!est.priced) {
        unpricedRequests += 1;
        unpricedTokens += est.unpricedTokens;
        unpricedModelSet.add(r.model);
      }
      let row = byModel.get(r.model);
      if (!row) {
        row = {
          model: r.model,
          priced: est.priced,
          priceStatus: est.rate.priceStatus,
          requests: 0,
          input: 0,
          cached: 0,
          output: 0,
          reasoning: 0,
          totalTokens: 0,
          costUsd: 0,
          savedUsd: 0,
          timedTokens: 0,
          timedDurationMs: 0
        };
        byModel.set(r.model, row);
      }
      row.requests += 1;
      row.input += r.input;
      row.cached += r.cached;
      row.output += r.output;
      row.reasoning += r.reasoning;
      row.totalTokens += r.total;
      row.costUsd += est.costUsd;
      row.savedUsd += est.savedUsd;
      const output = countOutputTokens(r);
      if (r.durationMs > 0 && output > 0) {
        timedTokens += output;
        timedDurationMs += r.durationMs;
        row.timedTokens += output;
        row.timedDurationMs += r.durationMs;
      }
    }

    const models = Array.from(byModel.values())
      .map((m) => ({
        model: m.model,
        priced: m.priced,
        priceStatus: m.priceStatus,
        requests: m.requests,
        input: m.input,
        cached: m.cached,
        output: m.output,
        reasoning: m.reasoning,
        totalTokens: m.totalTokens,
        cacheHitRate: m.input > 0 ? m.cached / m.input : 0,
        avgTps: m.timedDurationMs ? Math.round(m.timedTokens * 10_000 / m.timedDurationMs) / 10 : 0,
        costUsd: m.priced ? m.costUsd : null,
        savedUsd: m.priced ? m.savedUsd : null
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens);

    // 近 7 天每日柱状图（按本地自然日，含今天，严格拆为 缓存输入 / 新增输入 / 模型输出 三段）
    const trendDays = [];
    const todayStart = new Date(nowMs);
    todayStart.setHours(0, 0, 0, 0);
    const weekdayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

    for (let offset = 6; offset >= 0; offset--) {
      const dayStartMs = todayStart.getTime() - offset * DAY_MS;
      const dayEndMs = dayStartMs + DAY_MS;
      const d = new Date(dayStartMs);
      let cachedTok = 0;
      let freshTok = 0;
      let outTok = 0;
      let costUsd = 0;
      let reqCount = 0;

      for (const r of cachedRequests) {
        if (r.tsMs < dayStartMs || r.tsMs >= dayEndMs) continue;
        if (!matchesSourceFilter(r.sourceBucket, source, mergeCliSources)) continue;
        cachedTok += r.cached;
        freshTok += r.fresh;
        const extraReas = r.reasoningMode === 'separate_additive' ? r.reasoning : 0;
        outTok += r.output + extraReas;
        costUsd += pricingStore.estimateUsageCost(r.model, r).costUsd;
        reqCount += 1;
      }

      trendDays.push({
        label: offset === 0 ? '今天' : weekdayNames[d.getDay()],
        date: `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
        cachedTokens: cachedTok,
        freshTokens: freshTok,
        outputTokens: outTok,
        totalTokens: cachedTok + freshTok + outTok,
        costUsd,
        requests: reqCount
      });
    }

    return {
      range,
      rangeStartMs: startMs,
      source,
      coverage: cachedCoverage,
      pricingMeta: pricingStore.meta,
      totals: {
        requests: totalRequests, // 模型调用步数
        userTurns: totalUserTurns,
        sessions: sessionSet.size,
        inputTokens: totalInput,
        cachedTokens: totalCached,
        freshTokens: Math.max(0, totalInput - totalCached),
        outputTokens: totalOutput,
        reasoningTokens: totalReasoning,
        totalTokens: totalEffectiveTokens,
        cacheHitRate: totalInput > 0 ? totalCached / totalInput : 0,
        avgTps: timedDurationMs ? Math.round(timedTokens * 10_000 / timedDurationMs) / 10 : 0,
        avgTpsNote: '可测请求的总输出 Token ÷ 总请求耗时',
        costUsd: totalCostUsd,
        savedUsd: totalSavedUsd,
        pricedRequests: totalRequests - unpricedRequests,
        unpricedRequests,
        unpricedTokens,
        unpricedModels: Array.from(unpricedModelSet)
      },
      trendDays,
      models
    };
  }

  return {
    scan,
    getSnapshot,
    resolveActiveThread,
    resolveActiveThreadWithStatus,
    buildOverview
  };
}
