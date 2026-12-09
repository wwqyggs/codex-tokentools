/**
 * 模型单价表管理与费用/缓存节省计算引擎
 * 严格区分三类价格来源（杜绝未知模型套用模糊猜测价格）：
 * 1) builtin_ref：内置已核对参考折算单价（记录来源与核对日期）
 * 2) custom：保存在本地配置中的自定义单价
 * 3) unpriced：未知或未配置单价的模型（不伪造金额，单独统计未计价 Token 与步数）
 *
 * 持久化一致性：先在克隆副本构造新状态并完成磁盘原子写入，成功后再发布到内存。
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { ensureConfigDir } from './paths.mjs';

export const PRICING_REF_META = Object.freeze({
  updatedAt: '2026-12-09',
  sourceNote: 'OpenAI API Standard 文本基础单价（USD／百万 Token）'
});

/**
 * 已核对的内置参考单价表（USD / 百万 Token）。
 * 不在此表且用户未自定义的新模型将诚实标记为 unpriced，不再模糊前缀套价。
 */
export const BUILTIN_MODEL_PRICING = Object.freeze({
  'gpt-6.2-astra': { input: 2.50, cached: 0.25,  output: 15.00, contextWindow: 272000, ref: 'codex-tier-ref@2026-12' },
  'gpt-6.2-sol':   { input: 1.75, cached: 0.175, output: 10.00, contextWindow: 500000, ref: 'codex-tier-ref@2026-12' },
  'gpt-6.1-terra': { input: 1.25, cached: 0.125, output: 8.00,  contextWindow: 500000, ref: 'codex-tier-ref@2026-12' },
  'gpt-6.1-sol':   { input: 1.50, cached: 0.15,  output: 9.00,  contextWindow: 500000, ref: 'codex-tier-ref@2026-12' },
  'gpt-6-astra':   { input: 2.00, cached: 0.20,  output: 12.00, contextWindow: 272000, ref: 'codex-tier-ref@2026-12' },
  'gpt-6-sol':     { input: 1.50, cached: 0.15,  output: 8.00,  contextWindow: 272000, ref: 'codex-tier-ref@2026-12' },
  'gpt-6-luna':    { input: 0.50, cached: 0.05,  output: 2.50,  contextWindow: 272000, ref: 'codex-tier-ref@2026-12' },
  'gpt-5.6-sol':   { input: 1.50, cached: 0.15,  output: 8.00,  contextWindow: 272000, ref: 'codex-tier-ref@2026-12' },
  'gpt-5.6-terra': { input: 1.00, cached: 0.10,  output: 6.00,  contextWindow: 272000, ref: 'codex-tier-ref@2026-12' },
  'gpt-5.6-luna':  { input: 0.40, cached: 0.04,  output: 2.00,  contextWindow: 272000, ref: 'codex-tier-ref@2026-12' },
  'gpt-5.4':       { input: 2.50, cached: 0.25,  output: 15.00, contextWindow: 272000, ref: 'openai-api@2026-12' },
  'gpt-5.3-codex': { input: 1.75, cached: 0.175, output: 14.00, contextWindow: 272000, ref: 'openai-api@2026-12' },
  'gpt-5.2-codex': { input: 1.75, cached: 0.175, output: 14.00, contextWindow: 272000, ref: 'openai-api@2026-12' },
  'gpt-5.1-codex': { input: 1.25, cached: 0.125, output: 10.00, contextWindow: 272000, ref: 'openai-api@2026-12' },
  'gpt-5-codex':   { input: 1.25, cached: 0.125, output: 10.00, contextWindow: 272000, ref: 'openai-api@2026-12' },
  'gpt-5-mini':    { input: 0.25, cached: 0.025, output: 2.00,  contextWindow: 272000, ref: 'openai-api@2026-12' },
  'gpt-reserve':   { input: 2.50, cached: 0.25,  output: 15.00, contextWindow: 272000, ref: 'codex-tier-ref@2026-12' },
  'o3':            { input: 2.00, cached: 0.50,  output: 8.00,  contextWindow: 200000, ref: 'openai-api@2026-12' },
  'o4-mini':       { input: 1.10, cached: 0.275, output: 4.40,  contextWindow: 200000, ref: 'openai-api@2026-12' }
});

// 官网模型页的 Standard 文本基础单价，单位为 USD / 百万 Token。
// 按模型 ID 精确匹配，旧版折算单价和用户配置留给用量统计。
const OFFICIAL_API_RATES = Object.freeze({
  'gpt-6.2-astra': [8, 0.40, 40],
  'gpt-6.2-sol':   [2, 0.10, 10],
  'gpt-6.1-terra': [1, 0.05, 5],
  'gpt-6.1-sol':   [2, 0.10, 10],
  'gpt-6-astra':   [10, 1, 50],
  'gpt-6-sol':     [2, 0.20, 10],
  'gpt-6-luna':    [0.10, 0.01, 0.50],
  'gpt-5.6-sol':   [5, 0.50, 30],
  'gpt-5.6-terra': [2, 0.20, 12],
  'gpt-5.6-luna':  [0.20, 0.02, 1.20],
  'gpt-5.4':       [2.50, 0.25, 15],
  'gpt-5.3-codex': [1.75, 0.175, 14],
  'gpt-5.2-codex': [1.75, 0.175, 14],
  'gpt-5.1-codex': [1.25, 0.125, 10],
  'gpt-5-codex':   [1.25, 0.125, 10],
  'gpt-5-mini':    [0.25, 0.025, 2],
  'o3':            [2, 0.50, 8],
  'o4-mini':       [1.10, 0.275, 4.40]
});

function lookupOfficialPricing(modelId) {
  const key = modelId.toLowerCase();
  if (!Object.hasOwn(OFFICIAL_API_RATES, key)) return null;
  const [input, cached, output] = OFFICIAL_API_RATES[key];
  return { input, cached, output, sourceUrl: 'https://developers.openai.com/api/docs/models/' + key };
}

export const DEFAULT_CONTEXT_WINDOW = 272000;

function atomicWrite(filePath, content) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, filePath);
  } catch (err) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function loadCachedModelsMeta(modelsCacheFile) {
  const result = new Map();
  if (!modelsCacheFile || !existsSync(modelsCacheFile)) return result;
  try {
    const raw = JSON.parse(readFileSync(modelsCacheFile, 'utf8'));
    const list = Array.isArray(raw?.models) ? raw.models : (Array.isArray(raw) ? raw : []);
    for (const m of list) {
      const slug = typeof m?.slug === 'string' ? m.slug.trim() : (typeof m?.id === 'string' ? m.id.trim() : '');
      if (!slug) continue;
      const ctx = Number(m?.context_window || m?.max_context_window || 0);
      result.set(slug, {
        slug,
        displayName: typeof m?.display_name === 'string' && m.display_name ? m.display_name : slug,
        contextWindow: Number.isFinite(ctx) && ctx > 0 ? ctx : DEFAULT_CONTEXT_WINDOW
      });
    }
  } catch {}
  return result;
}

/**
 * 严格精确查找内置参考单价（仅忽略大小写，不再做前缀模糊猜测）。
 */
export function lookupBuiltinRate(modelId, cachedMetaMap = null) {
  const rawId = String(modelId || '').trim();
  const key = rawId.toLowerCase();
  const metaCtx = cachedMetaMap?.get(rawId)?.contextWindow || cachedMetaMap?.get(key)?.contextWindow;
  const hit = Object.hasOwn(BUILTIN_MODEL_PRICING, key) ? BUILTIN_MODEL_PRICING[key] : null;
  if (!hit) {
    return {
      isPriced: false,
      priceStatus: 'unpriced',
      input: null,
      cached: null,
      output: null,
      ref: null,
      contextWindow: metaCtx || DEFAULT_CONTEXT_WINDOW
    };
  }
  return {
    isPriced: true,
    priceStatus: 'builtin_ref',
    input: hit.input,
    cached: hit.cached,
    output: hit.output,
    ref: hit.ref,
    contextWindow: metaCtx || hit.contextWindow
  };
}

function sanitizeRateEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const input = Number(entry.input);
  const cached = Number(entry.cached);
  const output = Number(entry.output);
  if (!Number.isFinite(input) || input < 0 || !Number.isFinite(cached) || cached < 0 || !Number.isFinite(output) || output < 0) {
    return null;
  }
  return {
    input: Math.round(input * 10000) / 10000,
    cached: Math.round(cached * 10000) / 10000,
    output: Math.round(output * 10000) / 10000
  };
}

export function createPricingStore(paths) {
  try { ensureConfigDir(paths); } catch {}

  let overrides = {};
  if (existsSync(paths.pricingFile)) {
    try {
      const parsed = JSON.parse(readFileSync(paths.pricingFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          const clean = sanitizeRateEntry(v);
          if (clean) overrides[k] = clean;
        }
      }
    } catch {}
  }

  let cachedModels = loadCachedModelsMeta(paths.modelsCacheFile);
  let lastMetaRefresh = Date.now();

  function refreshMetaIfStale() {
    const now = Date.now();
    if (now - lastMetaRefresh > 60_000) {
      cachedModels = loadCachedModelsMeta(paths.modelsCacheFile);
      lastMetaRefresh = now;
    }
  }

  function getRate(modelId) {
    refreshMetaIfStale();
    const id = String(modelId || 'unknown').trim() || 'unknown';
    const base = lookupBuiltinRate(id, cachedModels);
    const ov = Object.hasOwn(overrides, id)
      ? overrides[id]
      : (Object.hasOwn(overrides, id.toLowerCase()) ? overrides[id.toLowerCase()] : null);

    if (ov) {
      return {
        ...base,
        ...ov,
        isPriced: true,
        isCustom: true,
        priceStatus: 'custom',
        ref: 'user-custom'
      };
    }
    return {
      ...base,
      isCustom: false
    };
  }

  /**
   * 计算单步请求的参考费用与缓存节省（USD）。
   * 若模型处于 unpriced 状态，则不伪造金额（返回 priced=false, costUsd=0, unpricedTokens>0）。
   * 当 reasoningMode === 'separate_additive' 时，推理 Token 与输出单价同口径计费。
   */
  function estimateUsageCost(modelId, usage) {
    const rate = getRate(modelId);
    const input = Math.max(0, Number(usage?.input || 0));
    const cached = Math.min(input, Math.max(0, Number(usage?.cached || 0)));
    const freshInput = Math.max(0, input - cached);
    const output = Math.max(0, Number(usage?.output || 0));
    const extraReasoning = usage?.reasoningMode === 'separate_additive'
      ? Math.max(0, Number(usage?.reasoning || 0))
      : 0;
    const totalTok = input + output + extraReasoning;

    if (!rate.isPriced) {
      return {
        priced: false,
        costUsd: 0,
        savedUsd: 0,
        unpricedTokens: totalTok,
        rate
      };
    }

    const billedOutput = output + extraReasoning;
    const costUsd = (freshInput * rate.input + cached * rate.cached + billedOutput * rate.output) / 1_000_000;
    const savedUsd = (cached * Math.max(0, rate.input - rate.cached)) / 1_000_000;
    return {
      priced: true,
      costUsd,
      savedUsd,
      unpricedTokens: 0,
      rate
    };
  }

  function listModels(observedModelIds = []) {
    refreshMetaIfStale();
    const seen = new Set();
    const rows = [];

    const add = (id) => {
      const cleanId = String(id || '').trim();
      if (!cleanId || cleanId === 'unknown' || seen.has(cleanId)) return;
      seen.add(cleanId);
      const rate = getRate(cleanId);
      const builtin = lookupBuiltinRate(cleanId, cachedModels);
      const meta = cachedModels.get(cleanId);
      rows.push({
        id: cleanId,
        displayName: meta?.displayName || cleanId,
        officialPricing: lookupOfficialPricing(cleanId),
        contextWindow: rate.contextWindow,
        isPriced: rate.isPriced,
        isCustom: rate.isCustom,
        priceStatus: rate.priceStatus, // 'builtin_ref' | 'custom' | 'unpriced'
        ref: rate.ref,
        input: rate.input,
        cached: rate.cached,
        output: rate.output,
        builtinInput: builtin.input,
        builtinCached: builtin.cached,
        builtinOutput: builtin.output
      });
    };

    for (const id of observedModelIds) add(id);
    for (const id of cachedModels.keys()) add(id);
    for (const id of Object.keys(overrides)) add(id);

    return rows;
  }

  /**
   * 增量更新自定义单价：仅写入实际修改项（entry === null 表示移除单个模型的自定义覆盖），
   * 先完成磁盘原子写入，成功后再替换内存态。
   */
  function updateRates(ratesPatch) {
    if (!ratesPatch || typeof ratesPatch !== 'object') return { ...overrides };
    const next = { ...overrides };
    let changed = false;

    for (const [modelId, entry] of Object.entries(ratesPatch)) {
      const id = String(modelId || '').trim();
      if (!id) continue;
      if (entry === null) {
        if (Object.hasOwn(next, id) || Object.hasOwn(next, id.toLowerCase())) {
          delete next[id];
          delete next[id.toLowerCase()];
          changed = true;
        }
        continue;
      }
      const clean = sanitizeRateEntry(entry);
      if (!clean) {
        const err = new Error(`模型 ${id} 的单价无效（必须为非负数值）`);
        err.code = 'INVALID_MODEL_PRICE';
        throw err;
      }
      next[id] = clean;
      changed = true;
    }

    if (changed) {
      atomicWrite(paths.pricingFile, JSON.stringify(next, null, 2) + '\n');
      overrides = next;
    }
    return { ...overrides };
  }

  function resetRates() {
    atomicWrite(paths.pricingFile, '{}\n');
    overrides = {};
    return {};
  }

  return {
    meta: PRICING_REF_META,
    getRate,
    estimateUsageCost,
    listModels,
    updateRates,
    resetRates,
    getOverrides: () => ({ ...overrides })
  };
}
