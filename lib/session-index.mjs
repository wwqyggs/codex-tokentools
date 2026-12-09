/**
 * Codex 会话 rollout-*.jsonl 字节偏移增量索引与多端聚合统计引擎
 * 核心特性：
 * 1) 真正增量追尾：为每个文件保存 (dev, ino, byteOffset, remainder, utf8Decoder)，活跃 54MiB 大文件追加时仅读取新增字节；截断或 inode 变化时自动重建
 * 2) 扫描优先级：超过文件上限时优先保留全部活跃 sessions/ 文件，再按真实 mtime 选取归档，并在概览暴露覆盖范围
 * 3) 多段合并：同一 threadId 跨多份 rollout 文件时，按时间戳合并去重请求、压缩事件与轮次，完整还原最新上下文与最近 16 步
 * 4) 严谨口径：保留 last_usage_includes_reasoning 原始语义；仅提供累计值时按同会话差值计算单步用量并处理重置；未知来源归为 unknown；同名聊天存在歧义时拒绝猜测
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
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
  const input = Math.max(0, Number(u.input_tokens || 0));
  const cached = Math.min(input, Math.max(0, Number(u.cached_input_tokens || 0)));
  const cacheWrite = Math.max(0, Number(u.cache_write_input_tokens || 0));
  const output = Math.max(0, Number(u.output_tokens || 0));
  const reasoning = Math.max(0, Number(u.reasoning_output_tokens || 0));
  const total = Math.max(0, Number(u.total_tokens ?? (input + output)));
  return { input, cached, cacheWrite, output, reasoning, total };
}

function sameUsageFields(a, b) {
  return a.input === b.input && a.cached === b.cached && a.cacheWrite === b.cacheWrite &&
    a.output === b.output && a.reasoning === b.reasoning && a.total === b.total;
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

    threadId: '',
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
    firstOutputMs: 0,
    firstVisibleMsgMs: 0,
    lastTaskStartMs: 0,
    lastTaskEndMs: 0,
    waitingForToolOutput: false,

    compactionEvents: [],
    userTurnTimestamps: [],
    requests: [],
    rateLimits: [],
    latestContext: null
  };
}

/**
 * 处理单行 JSONL 事件，更新增量文件状态机。
 */
function processRolloutLine(state, line, fallbackMtimeMs) {
  state.lineIndex += 1;
  if (!line || line[0] !== '{') return;

  // 快速识别顶层 compacted / context_compacted 事件（免对超大 replacement_history 做全量 JSON.parse）
  const head = line.slice(0, 420);
  if (/"type"\s*:\s*"(compacted|context_compacted)"/.test(head)) {
    const tsMatch = head.match(/"timestamp"\s*:\s*"([^"]+)"/);
    const cTs = tsMatch ? parseIsoMs(tsMatch[1]) : 0;
    const idMatch = line.slice(0, 2048).match(/"(compaction_response_id|window_id)"\s*:\s*"([^"]+)"/);
    const key = idMatch ? idMatch[2] : `ts_${cTs || state.lineIndex}`;
    state.compactionEvents.push({ tsMs: cTs || fallbackMtimeMs, key });
    if (cTs > 0) {
      if (!state.firstTsMs) state.firstTsMs = cTs;
      state.lastTsMs = Math.max(state.lastTsMs, cTs);
    }
    if (state.latestContext) {
      state.latestContext.compactions = state.compactionEvents.length;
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
    if (pt === 'function_call_output' || pt === 'custom_tool_call_output') {
      state.waitingForToolOutput = false;
      if (tsMs > 0) {
        state.stepTriggerMs = tsMs;
        state.firstOutputMs = 0;
        state.firstVisibleMsgMs = 0;
      }
    } else if (pt === 'message') {
      const roleMatch = pHead.match(/"role"\s*:\s*"([^"]+)"/);
      const role = roleMatch ? roleMatch[1] : '';
      if (role === 'user' && tsMs > 0) {
        state.userTurnTimestamps.push(tsMs);
        state.stepTriggerMs = tsMs;
        state.firstOutputMs = 0;
        state.firstVisibleMsgMs = 0;
      } else if (role === 'assistant' && tsMs > 0) {
        if (!state.firstOutputMs) state.firstOutputMs = tsMs;
        if (!state.firstVisibleMsgMs) state.firstVisibleMsgMs = tsMs;
      }
    } else if (pt === 'function_call' || pt === 'custom_tool_call') {
      state.waitingForToolOutput = true;
      if (tsMs > 0 && !state.firstOutputMs) state.firstOutputMs = tsMs;
    } else if (pt === 'agent_message') {
      if (tsMs > 0) {
        if (!state.firstOutputMs) state.firstOutputMs = tsMs;
        if (!state.firstVisibleMsgMs) state.firstVisibleMsgMs = tsMs;
      }
    } else if (pt === 'reasoning') {
      if (tsMs > 0 && !state.firstOutputMs) state.firstOutputMs = tsMs;
    }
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
    probe.includes('compact');
  if (!isRelevant) return;

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return;
  }

  const tsMs = parseIsoMs(obj.timestamp);
  if (tsMs > 0) {
    if (!state.firstTsMs) state.firstTsMs = tsMs;
    if (tsMs > state.lastTsMs) state.lastTsMs = tsMs;
  }

  const type = obj.type;
  if (type === 'compacted' || type === 'context_compacted') {
    const cid = obj.payload?.compaction_response_id || obj.payload?.window_id || `ts_${tsMs || state.lineIndex}`;
    state.compactionEvents.push({ tsMs: tsMs || fallbackMtimeMs, key: String(cid) });
    if (state.latestContext) {
      state.latestContext.compactions = state.compactionEvents.length;
    }
    return;
  }

  const payload = obj.payload;
  if (!payload || typeof payload !== 'object') return;

  if (type === 'session_meta') {
    if (typeof payload.id === 'string' && payload.id) state.threadId = payload.id;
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
        usage,
        totalUsage: readUsageFields(payload.thread_token_usage),
        stepTriggerMs: state.stepTriggerMs,
        firstOutputMs: state.firstOutputMs,
        firstVisibleMsgMs: state.firstVisibleMsgMs,
        endMs: tsMs
      };
    }
    return;
  }

  if (type === 'response_item') {
    const pt = payload.type;
    if (pt === 'function_call_output' || pt === 'custom_tool_call_output') {
      state.waitingForToolOutput = false;
      if (tsMs > 0) {
        state.stepTriggerMs = tsMs;
        state.firstOutputMs = 0;
        state.firstVisibleMsgMs = 0;
      }
    } else if (pt === 'message' && payload.role === 'user') {
      if (tsMs > 0) {
        state.userTurnTimestamps.push(tsMs);
        state.stepTriggerMs = tsMs;
        state.firstOutputMs = 0;
        state.firstVisibleMsgMs = 0;
      }
    } else if (pt === 'function_call' || pt === 'custom_tool_call') {
      state.waitingForToolOutput = true;
      if (tsMs > 0 && !state.firstOutputMs) state.firstOutputMs = tsMs;
    } else if (pt === 'agent_message' || (pt === 'message' && payload.role === 'assistant')) {
      if (tsMs > 0) {
        if (!state.firstOutputMs) state.firstOutputMs = tsMs;
        if (!state.firstVisibleMsgMs) state.firstVisibleMsgMs = tsMs;
      }
    } else if (pt === 'reasoning') {
      if (tsMs > 0 && !state.firstOutputMs) state.firstOutputMs = tsMs;
    }
    return;
  }

  if (type === 'event_msg') {
    const pt = payload.type;
    if (pt === 'user_message') {
      if (tsMs > 0) state.userTurnTimestamps.push(tsMs);
      return;
    }
    if (pt === 'task_started') {
      state.waitingForToolOutput = false;
      if (tsMs > 0) {
        state.lastTaskStartMs = tsMs;
        state.stepTriggerMs = tsMs;
        state.firstOutputMs = 0;
        state.firstVisibleMsgMs = 0;
      }
      return;
    }
    if (pt === 'task_complete' || pt === 'turn_aborted') {
      state.waitingForToolOutput = false;
      if (tsMs > 0) state.lastTaskEndMs = tsMs;
      return;
    }
    if (pt === 'context_compacted' || pt === 'compacted' || pt === 'thread_compacted') {
      state.compactionEvents.push({ tsMs: tsMs || fallbackMtimeMs, key: `ev_${tsMs || state.lineIndex}` });
      if (state.latestContext) state.latestContext.compactions = state.compactionEvents.length;
      return;
    }
    if (pt === 'token_count') {
      const rl = normalizeRateLimits(payload.rate_limits, tsMs || fallbackMtimeMs);
      if (rl) state.rateLimits.push(rl);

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
      const matchedTiming = pendingTiming &&
        pendingTiming.endMs >= pendingTiming.stepTriggerMs && pendingTiming.endMs <= reqTs &&
        sameUsageFields(stepUsage, pendingTiming.usage) &&
        (!totalFields || !pendingTiming.totalUsage || sameUsageFields(totalFields, pendingTiming.totalUsage));
      const timing = matchedTiming ? pendingTiming : state;
      const callEndMs = matchedTiming ? pendingTiming.endMs : reqTs;
      const { stepTriggerMs, firstVisibleMsgMs, firstOutputMs } = timing;

      const rawDurMs = stepTriggerMs > 0 && callEndMs > stepTriggerMs
        ? Math.min(300_000, callEndMs - stepTriggerMs)
        : 0;
      const hasVisibleMsg = stepTriggerMs > 0 && firstVisibleMsgMs > stepTriggerMs && firstVisibleMsgMs <= callEndMs;
      const rawTtftMs = hasVisibleMsg
        ? Math.min(60_000, firstVisibleMsgMs - stepTriggerMs)
        : (stepTriggerMs > 0 && firstOutputMs > stepTriggerMs && firstOutputMs <= callEndMs
            ? Math.min(60_000, firstOutputMs - stepTriggerMs)
            : 0);
      const genDurMs = firstOutputMs > 0 && callEndMs > firstOutputMs
        ? Math.max(150, callEndMs - firstOutputMs)
        : rawDurMs;
      const fallbackTps = stepUsage.output > 0 && genDurMs >= 150
        ? Math.min(450, stepUsage.output / (genDurMs / 1000))
        : 0;

      const reqRecord = {
        tsMs: reqTs,
        threadId: state.threadId || state.filePath,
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
        stepStartMs: stepTriggerMs || (callEndMs - rawDurMs),
        generationEndMs: matchedTiming ? callEndMs : 0,
        durationMs: rawDurMs,
        ttftMs: rawTtftMs,
        ttftType: hasVisibleMsg ? 'first_visible_token' : (rawTtftMs > 0 ? 'first_event_est' : 'none'),
        fallbackTps: Math.round(fallbackTps * 10) / 10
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

      // 工具返回在完成记录后已开启下一步，迟到的 token_count 不得覆盖该起点。
      if (!matchedTiming || state.stepTriggerMs === stepTriggerMs) {
        state.stepTriggerMs = callEndMs;
        state.firstOutputMs = 0;
        state.firstVisibleMsgMs = 0;
      }
    }
  }
}

/**
 * 增量读取文件从 state.byteOffset 到 st.size 的新增字节，仅解析新增完整行。
 */
function updateFileParseState(prev, filePath, st, isArchived) {
  let state = prev;
  if (!state || state.ino !== st.ino || state.dev !== st.dev || st.size < state.byteOffset) {
    state = createFileParseState(filePath, st, isArchived);
  } else if (st.size === state.byteOffset && st.mtimeMs === state.mtimeMs) {
    return { state, changed: false };
  }

  state.mtimeMs = st.mtimeMs;
  state.size = st.size;

  if (st.size > state.byteOffset) {
    let fd = null;
    try {
      fd = openSync(filePath, 'r');
      const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, st.size - state.byteOffset));
      let pos = state.byteOffset;

      while (pos < st.size) {
        const toRead = Math.min(buf.length, st.size - pos);
        const bytesRead = readSync(fd, buf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;

        const text = state.remainder + state.decoder.write(buf.subarray(0, bytesRead));
        let start = 0;
        let nlIdx = text.indexOf('\n', start);
        while (nlIdx !== -1) {
          let line = text.slice(start, nlIdx);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          processRolloutLine(state, line, st.mtimeMs);
          start = nlIdx + 1;
          nlIdx = text.indexOf('\n', start);
        }
        state.remainder = text.slice(start);
      }
      state.byteOffset = pos;
    } catch {
      return { state: prev || state, changed: false };
    } finally {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
    }
  }

  if (!state.threadId) {
    const match = filePath.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
    state.threadId = match ? match[1] : filePath;
  }
  for (const r of state.requests) {
    if (r.threadId === filePath) r.threadId = state.threadId;
  }

  return { state, changed: true };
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
  const userTurnSorted = [];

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

    for (const ut of seg.userTurnTimestamps) {
      userTurnSorted.push(ut);
    }
  }

  mergedRequests.sort((a, b) => a.tsMs - b.tsMs);
  userTurnSorted.sort((a, b) => a - b);

  // 去重相邻 80ms 内的重复用户消息事件
  let userTurns = 0;
  let lastUt = -Infinity;
  for (const ut of userTurnSorted) {
    if (ut - lastUt > 80) {
      userTurns += 1;
      lastUt = ut;
    }
  }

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
  const taskOpen = latestSeg.lastTaskStartMs > latestSeg.lastTaskEndMs &&
    (now - Math.max(latestSeg.lastTaskStartMs, maxMtimeMs) < 120_000);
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
    compactions,
    userTurns,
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

export function createSessionIndex(paths, pricingStore) {
  const fileCache = new Map();
  let titleMap = new Map();
  let lastTitleSyncMs = 0;
  let lastScanMs = 0;
  let inFlightScan = null;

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
    latestEventMs: 0
  };

  async function refreshThreadTitles(force = false) {
    const now = Date.now();
    if (!force && now - lastTitleSyncMs < 15_000) return false;
    lastTitleSyncMs = now;
    const rows = await querySqliteReadOnly(
      paths.stateDbFile,
      'SELECT id, title, name, cwd, model, updated_at FROM threads ORDER BY updated_at DESC LIMIT 800'
    );
    if (!rows.length) return false;
    const next = new Map();
    for (const r of rows) {
      if (r?.id) {
        next.set(String(r.id), {
          title: String(r.name || r.title || '').trim(),
          cwd: String(r.cwd || ''),
          model: String(r.model || ''),
          updatedAt: Number(r.updated_at || 0)
        });
      }
    }
    const sizeChanged = next.size !== titleMap.size;
    titleMap = next;
    return sizeChanged;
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
    for (const entry of rawDiscovered) {
      try {
        const st = statSync(entry.path);
        withStats.push({ ...entry, st });
      } catch {}
    }

    withStats.sort((a, b) => {
      if (a.isArchived !== b.isArchived) return a.isArchived ? 1 : -1;
      return b.st.mtimeMs - a.st.mtimeMs;
    });

    const selected = withStats.length > MAX_SCAN_FILES
      ? withStats.slice(0, MAX_SCAN_FILES)
      : withStats;

    const activePaths = new Set();
    let changed = false;
    let activeCount = 0;
    let archivedCount = 0;

    for (const item of selected) {
      activePaths.add(item.path);
      if (item.isArchived) archivedCount += 1;
      else activeCount += 1;

      const prev = fileCache.get(item.path);
      const { state, changed: fileChanged } = updateFileParseState(prev, item.path, item.st, item.isArchived);
      if (fileChanged || !prev) {
        fileCache.set(item.path, state);
        changed = true;
      }
    }

    for (const fp of fileCache.keys()) {
      if (!activePaths.has(fp)) {
        fileCache.delete(fp);
        changed = true;
      }
    }

    const titlesChanged = await refreshThreadTitles(changed);

    if (changed || titlesChanged || cachedThreads.size === 0) {
      const byThread = new Map();
      const rls = [];
      const rlSeen = new Set();

      for (const st of fileCache.values()) {
        const tid = st.threadId || st.filePath;
        if (!byThread.has(tid)) byThread.set(tid, []);
        byThread.get(tid).push(st);

        for (const rl of st.rateLimits) {
          const rlKey = `${rl.limitId}:${rl.tsMs}:${rl.primary?.usedPercent ?? 'n'}:${rl.primary?.resetsAtMs ?? 0}:${rl.secondary?.usedPercent ?? 'n'}:${rl.secondary?.resetsAtMs ?? 0}`;
          if (rlSeen.has(rlKey)) continue;
          rlSeen.add(rlKey);
          rls.push(rl);
        }
      }

      const reqs = [];
      const threads = new Map();
      const modelSet = new Set();
      let earliestMs = 0;
      let latestMs = 0;

      for (const [tid, segs] of byThread.entries()) {
        const merged = mergeThreadSegments(segs, titleMap.get(tid));
        threads.set(tid, merged);
        for (const r of merged.requests) {
          reqs.push(r);
          if (r.model && r.model !== 'unknown') modelSet.add(r.model);
          if (!earliestMs || r.tsMs < earliestMs) earliestMs = r.tsMs;
          if (r.tsMs > latestMs) latestMs = r.tsMs;
        }
      }

      reqs.sort((a, b) => a.tsMs - b.tsMs);
      rls.sort((a, b) => a.tsMs - b.tsMs);

      cachedRequests = reqs;
      cachedRateLimits = rls;
      cachedThreads = threads;
      cachedObservedModels = Array.from(modelSet);
      cachedCoverage = {
        totalDiscoveredFiles: withStats.length,
        scannedFiles: selected.length,
        activeFiles: activeCount,
        archivedFiles: archivedCount,
        cappedByFileLimit: withStats.length > MAX_SCAN_FILES,
        maxScanFiles: MAX_SCAN_FILES,
        earliestEventMs: earliestMs,
        latestEventMs: latestMs
      };
    }

    return getSnapshot();
  }

  /**
   * 并发合并扫描：多个窗口或请求同时触发时复用同一次进行中的扫描任务。
   */
  function scan(opts = {}) {
    if (inFlightScan) {
      if (opts?.force) {
        return inFlightScan.then(() => runScanInternal({ force: true }));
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
      if (r.tsMs < startMs) continue;
      if (!matchesSourceFilter(r.sourceBucket, source, mergeCliSources)) continue;
      filtered.push(r);
      sessionSet.add(r.threadId);
    }

    // 统计命中的会话总用户提问轮数（在时间范围内按会话统计）
    let totalUserTurns = 0;
    for (const tid of sessionSet) {
      const th = cachedThreads.get(tid);
      if (th) totalUserTurns += th.userTurns || 0;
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
    let tpsSum = 0;
    let tpsCount = 0;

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
      if (r.fallbackTps > 0) {
        tpsSum += r.fallbackTps;
        tpsCount += 1;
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
          tpsSum: 0,
          tpsCount: 0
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
      if (r.fallbackTps > 0) {
        row.tpsSum += r.fallbackTps;
        row.tpsCount += 1;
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
        avgTps: m.tpsCount > 0 ? Math.round((m.tpsSum / m.tpsCount) * 10) / 10 : 0,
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
        avgTps: tpsCount > 0 ? Math.round((tpsSum / tpsCount) * 10) / 10 : 0,
        avgTpsNote: '基于 rollout 单步生成跨度估算',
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
