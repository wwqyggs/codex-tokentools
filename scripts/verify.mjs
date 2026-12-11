#!/usr/bin/env node
/**
 * codex-tokentools 全量静态检查与六大核心回归测试集（npm run check / npm test）
 * 覆盖：
 * 0) 全部 JS 模块、Shell 脚本以及动态生成的内嵌/独立前端脚本语法校验
 * 1) 额度回归：多桶隔离 (codex vs premium)、跨重置 4s 同百分比样本保留、有效采样时长斜率 vs 空等、100% 已用尽、设计门槛 (≥8步 & Δ≥5%)、重置与断档断线及峰值保留
 * 2) 口径与持久化回归：last_usage_includes_reasoning (true/false/null)、仅累计值差值 (100->180=180) 与重置、未知模型 unpriced 不伪造金额、只读目录写盘失败时内存态零污染
 * 3) 会话与速率回归：增量追尾和读取失败恢复、分段与派生会话、标题刷新、按时间计轮和请求平均速率
 * 4) 前端交互回归：保留 CSS 新草稿，价格页只读显示官网美元单价
 * 5) CDP 与协议回归：Runtime.evaluate 抛异常判为未挂载并退避重试恢复、隔离执行世界 contextId 校验拦截非受信上下文、stop() 触发清理钩子、RFC6455 分片消息与穿插 Ping 重组
 * 6) 安装与运维回归：Exec=env 前缀参数注入位置、大小写 NO_PROXY 合并、自定义端口贯通、拼错 --keep-setting 中止防误删、PID cmdline 防误杀、用户手工编辑 .desktop 原位解包保留
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs';
import { open } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';

import { APP_VERSION, checkNodeVersion, hashAccountSeed, resolvePaths } from '../lib/paths.mjs';
import { createSettingsStore } from '../lib/settings.mjs';
import { createPricingStore } from '../lib/pricing.mjs';
import { classifyReasoningSemantics, classifySource, countOutputTokens, createSessionIndex } from '../lib/session-index.mjs';
import { createSpeedTracker } from '../lib/speed-tracker.mjs';
import {
  buildSegmentedCurve,
  createQuotaTracker,
  downsamplePreservingExtrema,
  mergeAndDedupeSamples
} from '../lib/quota-tracker.mjs';
import {
  createCdpManager,
  createWsFrameParser,
  isAllowedBridgeRequest,
  isCodexUiTarget
} from '../lib/cdp-client.mjs';
import {
  decomposeCommandTokens,
  injectCdpArgsAfterBinary,
  rewriteDesktopContent,
  stopVerifiedDaemon,
  unwrapDesktopContent,
  waitForExitingCodexSingleton
} from '../lib/desktop-entry.mjs';
import { buildInjectedClientScript, buildStandalonePageHtml } from '../ui/injected-hud.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function logPass(name) {
  console.log(`  ✓ ${name}`);
}

async function runStaticChecks() {
  console.log('[0/6] 静态语法与生成脚本检查...');
  const nodeVer = checkNodeVersion();
  assert.equal(nodeVer.ok, true, `Node version too old: ${nodeVer.version}`);

  const jsDirs = ['bin', 'lib', 'ui', 'scripts'];
  let jsCount = 0;
  for (const dir of jsDirs) {
    const fullDir = join(ROOT, dir);
    if (!existsSync(fullDir)) continue;
    for (const f of readdirSync(fullDir)) {
      if (f.endsWith('.mjs') || f.endsWith('.js')) {
        execFileSync(process.execPath, ['--check', join(fullDir, f)], { stdio: 'pipe' });
        jsCount += 1;
      }
    }
  }

  const shFiles = [
    join(ROOT, 'install.sh'),
    join(ROOT, 'uninstall.sh'),
    join(ROOT, 'bin/codex-tokentools-launch.sh'),
    join(ROOT, 'bin/codex-tokentools.sh')
  ];
  for (const sh of shFiles) {
    execFileSync('sh', ['-n', sh], { stdio: 'pipe' });
  }

  const injectedJs = buildInjectedClientScript({ apiBase: 'http://127.0.0.1:19231', version: APP_VERSION });
  new Function(injectedJs);
  const standaloneHtml = buildStandalonePageHtml({ apiBase: '', version: APP_VERSION, authToken: 'tok_test' });
  const m = standaloneHtml.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(m && m[1], 'Standalone script tag missing');
  new Function(m[1]);
  assert.ok(standaloneHtml.includes('const API_BASE = "";'), 'Standalone HTML must use relative same-origin API_BASE');

  logPass(`通过 ${jsCount} 个 JS 模块、${shFiles.length} 个 Shell 脚本及内嵌/独立双前端包语法检查`);
}

async function runSuite1Quota() {
  console.log('[1/6] 回归组 1：多额度桶隔离、跨重置去重、真实样本斜率、门槛与分段极值曲线...');
  const tmp = mkdtempSync(join(tmpdir(), 'ctt-s1-'));
  try {
    const accountId = 'quota-fixture-account';
    const accountKey = hashAccountSeed(accountId);
    const makeQuota = (sub) => {
      const p = resolvePaths({ HOME: tmp, CODEX_HOME: join(tmp, '.codex'), CODEX_TOKENTOOLS_DIR: join(tmp, '.cfg-' + sub) });
      mkdirSync(dirname(p.authFile), { recursive: true });
      writeFileSync(p.authFile, JSON.stringify({ account_id: accountId }));
      const tracker = createQuotaTracker(p, createPricingStore(p));
      return { buildQuotaReport: (snapshot, nowMs) => tracker.buildQuotaReport({
        requests: snapshot.requests.map((request) => ({ ...request, accountKey })),
        rateLimits: snapshot.rateLimits.map((sample) => ({ ...sample, accountKey }))
      }, nowMs) };
    };
    const now = 1_750_000_000_000;

    // 1A: 不同 limitId 严禁互相覆盖（主桶 codex=20%，另一桶 premium=80% -> 主 HUD 保持 20%）
    const repMulti = makeQuota('1a').buildQuotaReport({
      requests: [],
      rateLimits: [
        {
          tsMs: now - 5000,
          limitId: 'codex',
          planType: 'plus',
          primary: { usedPercent: 20, resetsAtMs: now + 3600_000, windowMinutes: 300 },
          secondary: { usedPercent: 45, resetsAtMs: now + 86400_000, windowMinutes: 10080 }
        },
        {
          tsMs: now - 1000,
          limitId: 'premium',
          planType: 'plus',
          primary: { usedPercent: 80, resetsAtMs: now + 3600_000, windowMinutes: 300 },
          secondary: null
        }
      ]
    }, now);
    assert.equal(repMulti.activeLimitId, 'codex');
    assert.equal(repMulti.primary.usedPercent, 20, 'Primary codex bucket must NOT be overwritten by premium bucket');
    assert.equal(repMulti.buckets.length, 2);

    // 1B: 重置前后相隔 4 秒且同为 5% 的两条样本（resetsAtMs 不同）绝不能被去重误删
    const deduped = mergeAndDedupeSamples([
      {
        tsMs: now - 6000,
        accountKey: 'acct_a',
        limitId: 'codex',
        planType: 'plus',
        primary: { usedPercent: 5, resetsAtMs: now - 2000, windowMinutes: 300 },
        secondary: null
      },
      {
        tsMs: now - 2000,
        accountKey: 'acct_a',
        limitId: 'codex',
        planType: 'plus',
        primary: { usedPercent: 5, resetsAtMs: now + 18000_000 - 2000, windowMinutes: 300 },
        secondary: null
      }
    ]);
    assert.equal(deduped.length, 2, 'Post-reset sample with new resetsAtMs must not be deduplicated away');

    // 1C: 两次真实采样只隔 1 分钟，再空等 19 分钟 -> 有效跨度仍是 1 分钟 (<10 分钟)，不得产生虚假斜率
    const repIdleGap = makeQuota('1c').buildQuotaReport({
      requests: [],
      rateLimits: [
        { tsMs: now - 20 * 60_000, limitId: 'codex', primary: { usedPercent: 10, resetsAtMs: now + 3 * 3600_000, windowMinutes: 300 } },
        { tsMs: now - 19 * 60_000, limitId: 'codex', primary: { usedPercent: 18, resetsAtMs: now + 3 * 3600_000, windowMinutes: 300 } }
      ]
    }, now);
    assert.equal(repIdleGap.primary.forecast.currentWindowSampleSpanMinutes, 1);
    assert.equal(repIdleGap.primary.forecast.burnRatePctPerHour, null, 'Idle time after last sample must not count toward span');

    const ofWindow = (minutesAgo, usedPercent) => ({
      tsMs: now - minutesAgo * 60_000,
      limitId: 'codex',
      primary: { usedPercent, resetsAtMs: now + 4 * 3600_000, windowMinutes: 300 }
    });
    const burst = makeQuota('1c-burst').buildQuotaReport({ requests: [], rateLimits: [ofWindow(11, 0), ofWindow(1, 11)] }, now);
    assert.equal(burst.primary.forecast.exhaustionStatus, 'insufficient_span');
    const sustained = makeQuota('1c-sustained').buildQuotaReport({
      requests: [], rateLimits: [ofWindow(90, 0), ofWindow(45, 12), ofWindow(1, 24)]
    }, now);
    assert.ok(sustained.primary.forecast.burnRatePctPerHour > 0, 'Sustained samples still give a projection');

    // 1D: 已用 100% 时即使斜率低也必须优先判为 exhausted（已用尽），绝不能提示余量够用
    const repExhausted = makeQuota('1d').buildQuotaReport({
      requests: [],
      rateLimits: [
        { tsMs: now - 120 * 60_000, limitId: 'codex', primary: { usedPercent: 95, resetsAtMs: now + 3600_000, windowMinutes: 300 } },
        { tsMs: now - 10 * 60_000,  limitId: 'codex', primary: { usedPercent: 100, resetsAtMs: now + 3600_000, windowMinutes: 300 } }
      ]
    }, now);
    assert.equal(repExhausted.primary.isExhausted, true);
    assert.equal(repExhausted.primary.status, 'exhausted');
    assert.equal(repExhausted.primary.forecast.exhaustionStatus, 'exhausted');
    assert.equal(repExhausted.primary.forecast.willExhaustBeforeReset, true);

    // 1E: 单条本机请求 (<8 步) 不得外推出具体金额和剩余次数；满 8 步且 Δ>=5% 才给出预测
    const oneStepReqs = [{ tsMs: now - 5 * 60_000, model: 'gpt-6.2-sol', input: 20000, cached: 10000, output: 1000, total: 21000 }];
    const repSingle = makeQuota('1e').buildQuotaReport({
      requests: oneStepReqs,
      rateLimits: [
        { tsMs: now - 15 * 60_000, limitId: 'codex', primary: { usedPercent: 10, resetsAtMs: now + 3600_000, windowMinutes: 300 } },
        { tsMs: now - 1 * 60_000,  limitId: 'codex', primary: { usedPercent: 20, resetsAtMs: now + 3600_000, windowMinutes: 300 } }
      ]
    }, now);
    assert.equal(repSingle.primary.forecast.confidence, 'insufficient');
    assert.equal(repSingle.primary.forecast.estimatedFullUsd, null);
    assert.equal(repSingle.primary.forecast.remainingSteps, null);

    const tenStepReqs = Array.from({ length: 10 }, (_, i) => ({
      tsMs: now - (12 - i) * 60_000,
      model: 'gpt-6.2-sol',
      input: 20000,
      cached: 10000,
      output: 1000,
      total: 21000
    }));
    const repMedium = makeQuota('1e2').buildQuotaReport({
      requests: tenStepReqs,
      rateLimits: [
        { tsMs: now - 15 * 60_000, limitId: 'codex', primary: { usedPercent: 10, resetsAtMs: now + 3600_000, windowMinutes: 300 } },
        { tsMs: now - 1 * 60_000,  limitId: 'codex', primary: { usedPercent: 20, resetsAtMs: now + 3600_000, windowMinutes: 300 } }
      ]
    }, now);
    assert.equal(repMedium.primary.forecast.confidence, 'medium');
    assert.ok(repMedium.primary.forecast.estimatedFullUsd > 0);
    assert.equal(repMedium.primary.forecast.remainingSteps, 80);

    // 1F: 曲线在重置边界处自动断线；同窗口并发子 Agent 抖动（61% -> 58% -> 66%）不误切碎段，且降采样保留 97% 尖峰
    const segSamples = [
      { tsMs: now - 4 * 3600_000, primary: { usedPercent: 20, resetsAtMs: now - 2 * 3600_000 } },
      { tsMs: now - 3 * 3600_000, primary: { usedPercent: 61, resetsAtMs: now - 2 * 3600_000 } },
      { tsMs: now - 3 * 3600_000 + 2000, primary: { usedPercent: 58, resetsAtMs: now - 2 * 3600_000 } },
      { tsMs: now - 3 * 3600_000 + 8000, primary: { usedPercent: 88, resetsAtMs: now - 2 * 3600_000 } },
      { tsMs: now - 1 * 3600_000, primary: { usedPercent: 12, resetsAtMs: now + 3 * 3600_000 } },
      { tsMs: now - 1800_000,     primary: { usedPercent: 34, resetsAtMs: now + 3 * 3600_000 } }
    ];
    const segs = buildSegmentedCurve(segSamples, 'primary', now);
    assert.equal(segs.length, 2, 'Curve must break across reset boundary without splintering on same-window jitter');
    assert.equal(segs[0][2].pct, 58, 'The chart inspector must retain the observed value');
    assert.equal(segs[0][2].plotPct, 61, 'The short same-window dip may be smoothed only on the curve');
    const unknownReset = buildSegmentedCurve([
      { tsMs: now - 3000, primary: { usedPercent: 5 } }, { tsMs: now - 1000, primary: { usedPercent: 0 } }
    ], 'primary', now);
    assert.deepEqual(unknownReset[0].map((p) => p.plotPct ?? p.pct), [5, 0]);

    const denseWithSpike = Array.from({ length: 120 }, (_, i) => ({
      tsMs: now - (120 - i) * 60_000,
      pct: i === 63 ? 97.5 : 30,
      resetsAtMs: now + 3600_000
    }));
    const down = downsamplePreservingExtrema(denseWithSpike, 20);
    assert.ok(down.some((p) => p.pct === 97.5), 'Peak-preserving downsampler must retain 97.5% spike');

    const accountPaths = resolvePaths({ HOME: tmp, CODEX_HOME: join(tmp, '.codex-accounts'), CODEX_TOKENTOOLS_DIR: join(tmp, '.cfg-accounts') });
    const switchAccount = (id) => writeFileSync(accountPaths.authFile, JSON.stringify({ account_id: id }));
    mkdirSync(dirname(accountPaths.authFile), { recursive: true });
    mkdirSync(accountPaths.configDir, { recursive: true });
    const realNow = Date.now();
    const idA = 'quota-account-a';
    const idB = 'quota-account-b';
    const keyA = hashAccountSeed(idA);
    const keyB = hashAccountSeed(idB);
    const accountSample = (key, minutesAgo, usedPercent) => ({
      accountKey: key,
      tsMs: realNow - minutesAgo * 60_000,
      limitId: 'codex',
      primary: { usedPercent, resetsAtMs: realNow + 3600_000, windowMinutes: 300 }
    });
    writeFileSync(accountPaths.quotaHistoryFile, JSON.stringify(accountSample(keyB, 0, 99)) + '\n');
    let resolveQuota;
    const tracker = createQuotaTracker(accountPaths, createPricingStore(accountPaths), {
      queryLive: () => new Promise((resolve) => { resolveQuota = resolve; })
    });
    const accountData = {
      rateLimits: [accountSample(keyA, 2, 54), accountSample(keyB, 20, 10), accountSample(keyB, 1, 30), accountSample('default', 0, 98)],
      requests: tenStepReqs.map((request, i) => ({ ...request, tsMs: realNow - (15 - i) * 60_000, accountKey: keyA }))
    };
    switchAccount(idA);
    const liveA = tracker.refreshLive({ force: true });
    resolveQuota({ ok: true, tsMs: realNow, accountKey: keyA, samples: [accountSample(keyA, 0, 75)] });
    assert.equal((await liveA).ok, true);
    assert.equal(tracker.buildQuotaReport(accountData, realNow).primary.usedPercent, 75);
    const delayedA = tracker.refreshLive({ force: true });
    switchAccount(idB);
    const reportB = tracker.buildQuotaReport(accountData, realNow);
    assert.equal(reportB.accountKey, keyB);
    assert.equal(reportB.primary.usedPercent, 30, 'Previous account, unverified history and unassigned samples must stay isolated');
    assert.equal(reportB.primary.forecast.confidence, 'insufficient', 'Other accounts cannot contribute forecast steps');
    resolveQuota({ ok: true, tsMs: realNow, accountKey: keyA, samples: [accountSample(keyA, 0, 85)] });
    assert.equal((await delayedA).reason, 'account_changed', 'An in-flight result must not cross an account switch');

    logPass('多额度桶隔离、4s 跨重置保留、有效样本斜率、100% 耗尽、8步门槛与断线峰值曲线全部通过');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function runSuite2TokensPricingPersistence() {
  console.log('[2/6] 回归组 2：两种推理标记、累计值回退差值、未定价模型诚实统计与写盘失败一致性...');
  // 2A: 推理标记双口径
  const semTrue = classifyReasoningSemantics({ input: 1000, output: 400, reasoning: 150, total: 1400 }, true);
  assert.equal(semTrue.reasoningMode, 'included_in_output');
  assert.equal(semTrue.visibleOutput, 250);
  assert.equal(semTrue.effectiveTotal, 1400);

  const semFalseAdd = classifyReasoningSemantics({ input: 1000, output: 400, reasoning: 150, total: 1550 }, false);
  assert.equal(semFalseAdd.reasoningMode, 'separate_additive');
  assert.equal(semFalseAdd.visibleOutput, 400);
  assert.equal(semFalseAdd.effectiveTotal, 1550);

  const semFalseAmbig = classifyReasoningSemantics({ input: 1000, output: 400, reasoning: 150, total: 1400 }, false);
  assert.equal(semFalseAmbig.reasoningMode, 'separate_unverified');
  assert.equal(semFalseAmbig.effectiveTotal, 1400);

  const tmp = mkdtempSync(join(tmpdir(), 'ctt-s2-'));
  try {
    const codexHome = join(tmp, '.codex');
    const sessDir = join(codexHome, 'sessions/2026/12/09');
    const cfgDir = join(tmp, '.cfg');
    mkdirSync(sessDir, { recursive: true });

    // 2B: 缺少单步 last_token_usage 时，连续两个累计值 100 和 180（含重复 180）总计应为 180 而非 280
    const rolloutCum = join(sessDir, 'rollout-cum-01a258cd-0000-7000-8000-000000000001.jsonl');
    writeFileSync(rolloutCum, [
      JSON.stringify({ timestamp: '2026-12-09T01:00:00Z', type: 'session_meta', payload: { id: 'tid-cum-1', originator: 'Codex Desktop' } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:01Z', type: 'turn_context', payload: { model: 'gpt-6.2-sol' } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:05Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 } } } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:06Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 80, cached_input_tokens: 0, output_tokens: 20, total_tokens: 100 } } } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:10Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 140, cached_input_tokens: 60, output_tokens: 40, total_tokens: 180 } } } }),
      // 再加一个未知模型请求验证 unpriced 统计
      JSON.stringify({ timestamp: '2026-12-09T01:00:12Z', type: 'turn_context', payload: { model: 'mystery-unpriced-model-v9' } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:15Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 50, total_tokens: 550 } } } })
    ].join('\n') + '\n');

    const paths = resolvePaths({ HOME: tmp, CODEX_HOME: codexHome, CODEX_TOKENTOOLS_DIR: cfgDir });
    const settings = createSettingsStore(paths);
    const pricing = createPricingStore(paths);
    const index = createSessionIndex(paths, pricing);

    await index.scan({ force: true });
    const ov = index.buildOverview({ range: 'all', source: 'all' });
    const solRow = ov.models.find((m) => m.model === 'gpt-6.2-sol');
    assert.equal(solRow.totalTokens, 180, `Cumulative 100 -> 180 must total 180, got ${solRow.totalTokens}`);
    assert.equal(solRow.requests, 2);

    const mysteryRow = ov.models.find((m) => m.model === 'mystery-unpriced-model-v9');
    assert.equal(mysteryRow.priced, false, 'Unknown model must be marked unpriced');
    assert.equal(mysteryRow.costUsd, null);
    assert.equal(ov.totals.unpricedRequests, 1);
    assert.equal(ov.totals.unpricedTokens, 550);

    // 2C: 只读目录导致写盘失败时，内存态不得提前改变（杜绝内存与磁盘分裂）
    const beforeFx = settings.get().fxRate;
    chmodSync(cfgDir, 0o500);
    try {
      assert.throws(() => settings.update({ fxRate: 9.99 }));
      assert.equal(settings.get().fxRate, beforeFx, 'Memory settings must not mutate when disk write fails');
      assert.throws(() => pricing.updateRates({ 'gpt-6.2-sol': { input: 99, cached: 9, output: 199 } }));
      assert.equal(pricing.getRate('gpt-6.2-sol').isCustom, false, 'Memory pricing must not mutate when disk write fails');
    } finally {
      chmodSync(cfgDir, 0o700);
    }

    logPass('推理双口径、累计值 100->180=180、未知模型未定价标注及写盘失败内存零污染全部通过');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function runSuite3SessionsAndSpeed() {
  console.log('[3/6] 回归组 3：字节偏移追尾、分段与派生会话、提问轮数和请求平均速率...');
  assert.equal(classifySource('', ''), 'unknown');
  assert.equal(classifySource('SomeThirdPartyAgent', 'custom'), 'unknown');
  assert.equal(classifySource('Codex Desktop', 'vscode'), 'desktop');

  const tmp = mkdtempSync(join(tmpdir(), 'ctt-s3-'));
  try {
    const codexHome = join(tmp, '.codex');
    const sessDir = join(codexHome, 'sessions/2026/12/09');
    mkdirSync(sessDir, { recursive: true });

    // 同一 threadId 拆成两份分段 rollout 文件
    const seg1 = join(sessDir, 'rollout-2026-12-09T01-00-00-tid-multi.jsonl');
    const seg2 = join(sessDir, 'rollout-2026-12-09T02-00-00-tid-multi.jsonl');
    writeFileSync(seg1, [
      JSON.stringify({ timestamp: '2026-12-09T01:00:00Z', type: 'session_meta', payload: { id: 'tid-multi', originator: 'Codex Desktop' } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:01Z', type: 'turn_context', payload: { model: 'gpt-6.2-astra' } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:02Z', type: 'compacted', payload: { window_id: 'w1' } }),
      JSON.stringify({ timestamp: '2026-12-09T01:00:05Z', type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 272000, last_token_usage: { input_tokens: 10000, cached_input_tokens: 8000, output_tokens: 300, total_tokens: 10300 } } } })
    ].join('\n') + '\n');

    writeFileSync(seg2, [
      JSON.stringify({ timestamp: '2026-12-09T02:00:00Z', type: 'session_meta', payload: { id: 'tid-multi', originator: 'Codex Desktop' } }),
      JSON.stringify({ timestamp: '2026-12-09T02:00:01Z', type: 'turn_context', payload: { model: 'gpt-6.2-astra' } }),
      JSON.stringify({ timestamp: '2026-12-09T02:00:03Z', type: 'compacted', payload: { window_id: 'w2' } }),
      JSON.stringify({ timestamp: '2026-12-09T02:00:08Z', type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 272000, last_token_usage: { input_tokens: 22000, cached_input_tokens: 20000, output_tokens: 400, total_tokens: 22400 } } } })
    ].join('\n') + '\n');

    const paths = resolvePaths({ HOME: tmp, CODEX_HOME: codexHome, CODEX_TOKENTOOLS_DIR: join(tmp, '.cfg') });
    const pricing = createPricingStore(paths);
    const index = createSessionIndex(paths, pricing);
    const speed = createSpeedTracker(paths);

    await index.scan({ force: true });
    const mergedTh = index.resolveActiveThread({ threadId: 'tid-multi', strict: true });
    assert.ok(mergedTh);
    assert.equal(mergedTh.segmentCount, 2);
    assert.equal(mergedTh.compactions, 2, 'Compactions across both rollout files must be merged');
    assert.equal(mergedTh.recentSteps.length, 2, 'Recent steps across both rollout files must be merged');
    assert.equal(mergedTh.latestContext.contextUsed, 22000);

    // 增量追尾追加一行新事件（甚至先写半行再补齐换行！）
    appendFileSync(seg2, '{"timestamp":"2026-12-09T02:05:00Z","type":"event_msg","payload":{"type":"token_count",');
    await index.scan({ force: true });
    assert.equal(index.resolveActiveThread({ threadId: 'tid-multi', strict: true }).recentSteps.length, 2, 'Partial unfinished EOF line must wait cleanly');

    appendFileSync(seg2, '"info":{"model_context_window":272000,"last_token_usage":{"input_tokens":31000,"cached_input_tokens":29000,"output_tokens":500,"total_tokens":31500}}}}\n');
    await index.scan({ force: true });
    const updatedTh = index.resolveActiveThread({ threadId: 'tid-multi', strict: true });
    assert.equal(updatedTh.recentSteps.length, 3);
    assert.equal(updatedTh.latestContext.contextUsed, 31000);

    const sp = await speed.measureThread(updatedTh);
    assert.equal(sp.method, 'none', 'Steps without a request boundary are unavailable');

    // 工具返回可能夹在同一次调用的用量记录和 token_count 之间。
    const firstUsage = { input_tokens: 100, output_tokens: 60, total_tokens: 160 };
    const secondUsage = { input_tokens: 120, output_tokens: 40, total_tokens: 160 };
    const cumulativeUsage = { input_tokens: 220, output_tokens: 100, total_tokens: 320 };
    const timingLog = join(sessDir, 'rollout-2026-12-09T02-10-00-tid-tool-timing.jsonl');
    const timingEvents = [
      ['00', 'session_meta', { id: 'tid-tool-timing', originator: 'Codex Desktop' }],
      ['00', 'event_msg', { type: 'task_started' }],
      ['01', 'response_item', { type: 'message', role: 'assistant' }],
      ['03', 'response_item', { type: 'custom_tool_call' }],
      ['04', 'token_usage_record', { usage: firstUsage, thread_token_usage: firstUsage }],
      ['04.001', 'response_item', { type: 'custom_tool_call_output' }],
      ['04.002', 'event_msg', { type: 'token_count', info: { last_token_usage: firstUsage, total_token_usage: firstUsage } }],
      ['04.003', 'event_msg', { type: 'token_count', info: { last_token_usage: firstUsage, total_token_usage: firstUsage } }],
      ['05', 'response_item', { type: 'message', role: 'assistant' }],
      ['07', 'token_usage_record', { usage: secondUsage, thread_token_usage: cumulativeUsage }],
      ['07.002', 'event_msg', { type: 'token_count', info: { last_token_usage: secondUsage, total_token_usage: cumulativeUsage } }]
    ];
    const timingLines = timingEvents.map(([time, type, payload]) => JSON.stringify({
      timestamp: `2026-12-09T02:10:${time}Z`, type, payload
    }) + '\n');
    writeFileSync(timingLog, timingLines.slice(0, 6).join(''));
    await index.scan({ force: true });
    assert.equal(index.resolveActiveThread({ threadId: 'tid-tool-timing', strict: true }).recentSteps.length, 0);
    appendFileSync(timingLog, timingLines.slice(6).join(''));
    await index.scan({ force: true });
    const timedThread = index.resolveActiveThread({ threadId: 'tid-tool-timing', strict: true });
    assert.equal(timedThread.recentSteps.length, 2, 'Usage timing records and repeated counts must not add extra steps');
    const [finishedStep, nextStep] = timedThread.recentSteps;
    assert.equal(finishedStep.tsMs, Date.parse('2026-12-09T02:10:04.002Z'), 'Quota sampling keeps the token_count timestamp');
    assert.equal(finishedStep.generationEndMs, Date.parse('2026-12-09T02:10:04Z'));
    assert.equal(finishedStep.durationMs, 4000);
    assert.equal(finishedStep.ttftMs, 1000);
    assert.equal(nextStep.stepStartMs, Date.parse('2026-12-09T02:10:04.001Z'), 'Next call starts at the tool result');
    assert.equal(nextStep.ttftMs, 999);
    const timedSpeed = await speed.measureThread(timedThread);
    assert.deepEqual(timedSpeed.history.map((step) => step.tps), [15, 13.3]);

    const sample = await speed.measureThread({
      threadId: 'sample-throughput',
      recentSteps: [{ output: 323, durationMs: 10638 }, { output: 90, durationMs: 100 }, { output: 23, durationMs: 0 }]
    });
    assert.deepEqual(sample.history.map((step) => [step.tps, step.method]), [[30.4, 'request_average'], [900, 'request_average'], [0, 'none']]);
    const weighted = index.buildOverview({ range: 'all', nowMs: Date.parse('2026-12-09T02:20:00Z') });
    assert.equal(weighted.totals.avgTps, 14.3, 'Only measured requests contribute tokens and total time');

    const compactionTimingLog = join(sessDir, 'rollout-compaction-timing.jsonl');
    const makeUsage = (input, output) => ({ input_tokens: input, output_tokens: output, total_tokens: input + output });
    const emit = (time, type, payload) => JSON.stringify({ timestamp: `2026-12-09T02:16:${time}Z`, type, payload }) + '\n';
    const count = (time, usage, total) => emit(time, 'event_msg', {
      type: 'token_count', info: { last_token_usage: usage, total_token_usage: total }
    });
    const compactionOne = makeUsage(448702, 3361);
    const compactionTwo = makeUsage(200000, 1000);
    const stepOne = makeUsage(290813, 410);
    const stepTwo = makeUsage(1000, 50);
    const stepThree = makeUsage(500, 60);
    writeFileSync(compactionTimingLog, [
      emit('00', 'session_meta', { id: 'tid-compaction-timing' }),
      // 压缩一（回合开始前）：token_usage_record 的线程累计包含压缩用量，token_count 的累计不含
      emit('01', 'token_usage_record', { response_id: 'compaction-1', usage: compactionOne, thread_token_usage: compactionOne }),
      emit('01.010', 'compacted', { replacement_history: ['x'.repeat(280 * 1024)], compaction_response_id: 'compaction-1' }),
      emit('01.011', 'compacted', { compaction_response_id: 'compaction-1' }),
      count('01.020', makeUsage(0, 0), makeUsage(0, 0)),
      emit('02', 'event_msg', { type: 'task_started', turn_id: 'turn-1' }),
      emit('10.930', 'response_item', { type: 'custom_tool_call' }),
      emit('11.174', 'token_usage_record', { response_id: 'req-1', usage: stepOne, thread_token_usage: makeUsage(739515, 3771) }),
      count('11.947', stepOne, makeUsage(290813, 410)),
      // 请求二前没有任何显式边界（无用户消息/工具返回），只能以上一步结束时刻兜底
      emit('12.000', 'response_item', { type: 'reasoning' }),
      emit('19.000', 'token_usage_record', { response_id: 'req-2', usage: stepTwo, thread_token_usage: makeUsage(740515, 3821) }),
      count('19.010', stepTwo, makeUsage(291813, 460)),
      // 压缩二发生在回合中间，紧随其后是全 0 用量的 token_count
      emit('20.000', 'token_usage_record', { response_id: 'compaction-2', usage: compactionTwo, thread_token_usage: makeUsage(940515, 4821) }),
      emit('20.010', 'compacted', { compaction_response_id: 'compaction-2', window_id: 'window-2' }),
      count('20.020', makeUsage(0, 0), makeUsage(0, 0)),
      emit('21.500', 'response_item', { type: 'reasoning' }),
      emit('28.000', 'token_usage_record', { response_id: 'req-3', usage: stepThree, thread_token_usage: makeUsage(941015, 4881) }),
      count('28.010', stepThree, makeUsage(292313, 520)),
      // 无法用已确认压缩量解释的累计偏差：不得伪造耗时
      emit('29.000', 'token_usage_record', { response_id: 'req-4', usage: makeUsage(1000, 10), thread_token_usage: makeUsage(999999, 9999) }),
      count('29.010', makeUsage(1000, 10), makeUsage(293313, 530))
    ].join(''));
    await index.scan({ force: true });
    const compactedThread = index.resolveActiveThread({ threadId: 'tid-compaction-timing' });
    assert.equal(compactedThread.compactions, 2, 'Duplicate compaction rows dedupe by response id; two distinct compactions count twice');
    const compactionSteps = compactedThread.recentSteps;
    assert.equal(compactionSteps[0].stepStartMs, Date.parse('2026-12-09T02:16:02.000Z'));
    assert.equal(compactionSteps[0].durationMs, 9174, 'Confirmed compaction offset must recover post-compaction request timing');
    assert.equal(compactionSteps[0].ttftMs, 8930);
    assert.equal(compactionSteps[1].stepStartMs, Date.parse('2026-12-09T02:16:11.174Z'), 'A step without an explicit boundary must start at the previous step end');
    assert.equal(compactionSteps[1].durationMs, 7826, 'Fallback boundary must keep same-turn consecutive requests measurable');
    assert.equal(compactionSteps[1].ttftMs, 826);
    assert.equal(compactionSteps[2].stepStartMs, Date.parse('2026-12-09T02:16:20.010Z'), 'Mid-turn compaction must reset the step boundary');
    assert.equal(compactionSteps[2].durationMs, 7990, 'Compaction time must not be charged to the following request');
    assert.equal(compactionSteps[2].ttftMs, 1490);
    assert.equal(compactionSteps[3].durationMs, 0, 'Unexplained cumulative mismatch must not fabricate a duration');
    assert.equal(compactionSteps[3].stepStartMs, Date.parse('2026-12-09T02:16:28.000Z'));
    assert.equal(countOutputTokens({ output: 100, reasoning: 40, reasoningMode: 'separate_additive' }), 140);
    assert.equal(countOutputTokens({ output: 100, reasoning: 40, reasoningMode: 'included_in_output' }), 100);
    const compactedSpeed = await speed.measureThread(compactedThread);
    assert.equal(compactedSpeed.method, 'none');
    assert.equal(compactedSpeed.lastMeasured.tps, 7.5);
    const deepSteps = [
      { output: 100, durationMs: 2000 },
      ...Array.from({ length: 13 }, () => ({ output: 50, durationMs: 0 }))
    ];
    const deepSpeed = await speed.measureThread({ threadId: 'deep-window', recentSteps: deepSteps });
    assert.equal(deepSpeed.method, 'none');
    assert.equal(deepSpeed.history.length, 12);
    assert.equal(deepSpeed.lastMeasured?.tps, 50, 'Last measured value must be found beyond the 12-step chart window');

    // 迟到的旧用量记录不得覆盖已确认的下一步起点（工具返回 05.0 → 下一请求 12.9 = 7.9s）
    const lateBoundaryLog = join(sessDir, 'rollout-late-boundary.jsonl');
    const lateAt = (time, type, payload) => JSON.stringify({ timestamp: `2026-12-09T02:21:${time}Z`, type, payload }) + '\n';
    writeFileSync(lateBoundaryLog, [
      lateAt('00', 'session_meta', { id: 'tid-late-boundary' }),
      lateAt('00.500', 'event_msg', { type: 'task_started', turn_id: 'late-turn' }),
      lateAt('04.000', 'token_usage_record', { response_id: 'late-1', usage: makeUsage(1000, 100), thread_token_usage: makeUsage(1000, 100) }),
      lateAt('05.000', 'response_item', { type: 'custom_tool_call_output' }),
      // 旧请求的 token_count 迟到（09.9 才写出）且用量对不上，不能把 05.0 的工具返回起点改成 09.9
      lateAt('09.900', 'event_msg', { type: 'token_count', info: { last_token_usage: makeUsage(960, 90), total_token_usage: makeUsage(1960, 190) } }),
      lateAt('12.900', 'token_usage_record', { response_id: 'late-2', usage: makeUsage(500, 60), thread_token_usage: makeUsage(1500, 160) }),
      lateAt('12.910', 'event_msg', { type: 'token_count', info: { last_token_usage: makeUsage(500, 60), total_token_usage: makeUsage(1500, 160) } })
    ].join(''));
    await index.scan({ force: true });
    const lateThread = index.resolveActiveThread({ threadId: 'tid-late-boundary' });
    const lateStep = lateThread.recentSteps.at(-1);
    assert.equal(lateStep.stepStartMs, Date.parse('2026-12-09T02:21:05.000Z'), 'Late usage record must not overwrite a confirmed tool-return start');
    assert.equal(lateStep.durationMs, 7900, 'Rate must stay based on the tool-return boundary (12.9s - 5.0s)');

    // 旧格式日志没有 task_started：用户消息切回合后，不能把上一条请求结束后的空闲算进新请求
    const oldTurnLog = join(sessDir, 'rollout-old-turn.jsonl');
    const oldAt = (time, type, payload) => JSON.stringify({ timestamp: `2026-12-09T02:${time}Z`, type, payload }) + '\n';
    writeFileSync(oldTurnLog, [
      oldAt('22:00.000', 'session_meta', { id: 'tid-old-turn' }),
      oldAt('22:01.000', 'token_usage_record', { response_id: 'old-1', usage: makeUsage(400, 40), thread_token_usage: makeUsage(400, 40) }),
      oldAt('22:01.010', 'event_msg', { type: 'token_count', info: { last_token_usage: makeUsage(400, 40), total_token_usage: makeUsage(400, 40) } }),
      oldAt('23:30.000', 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '下一个问题' }] }),
      oldAt('23:40.000', 'token_usage_record', { response_id: 'old-2', usage: makeUsage(300, 30), thread_token_usage: makeUsage(700, 70) }),
      oldAt('23:40.010', 'event_msg', { type: 'token_count', info: { last_token_usage: makeUsage(300, 30), total_token_usage: makeUsage(700, 70) } })
    ].join(''));
    await index.scan({ force: true });
    const oldTurnThread = index.resolveActiveThread({ threadId: 'tid-old-turn' });
    const oldTurnStep = oldTurnThread.recentSteps.at(-1);
    assert.equal(oldTurnStep.stepStartMs, Date.parse('2026-12-09T02:23:30.000Z'), 'Old-format user message must open a new turn instead of reusing the previous fallback');
    assert.equal(oldTurnStep.durationMs, 10000, 'Cross-turn idle time must not be charged to the new request');

    const parentLog = join(sessDir, 'rollout-parent.jsonl');
    const childLog = join(sessDir, 'rollout-child.jsonl');
    const row = (date, type, payload) => JSON.stringify({ timestamp: date, type, payload }) + '\n';
    const user = (date, id, turnId) => row(date, 'event_msg', {
      type: 'item_completed', thread_id: id, turn_id: turnId, item: { type: 'UserMessage', id: turnId }
    });
    const usage = (date, input) => row(date, 'event_msg', {
      type: 'token_count', info: { last_token_usage: { input_tokens: input, output_tokens: 20 } }
    });
    writeFileSync(parentLog,
      row('2026-12-08T01:00:00Z', 'session_meta', { id: 'parent', originator: 'Codex Desktop', creator_account_id: 'parent-account' }) +
      user('2026-12-08T01:01:00Z', 'parent', 'yesterday') +
      row('2026-12-09T02:17:00Z', 'event_msg', { type: 'task_started', turn_id: 'today' }) +
      row('2026-12-09T02:17:00.100Z', 'response_item', { type: 'message', role: 'user', content: [{ text: '# AGENTS.md instructions\nFixture' }] }) +
      row('2026-12-09T02:17:01Z', 'response_item', { type: 'message', role: 'user', content: [{ text: 'Fixture user request' }] }) +
      user('2026-12-09T02:17:03Z', 'parent', 'today') +
      user('2026-12-09T02:17:04Z', 'parent', 'today') +
      '{"type":"event_msg","payload":{"type":"token_count",\n' + usage('2026-12-09T02:17:05Z', 123));
    writeFileSync(childLog, row('2026-12-09T02:18:00Z', 'session_meta', {
      id: 'child', originator: 'Codex Desktop', creator_account_id: 'child-account', source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } }
    }) + row('2026-12-09T02:18:00.001Z', 'session_meta', { id: 'parent', source: 'vscode', creator_account_id: 'parent-account' }) +
      user('2026-12-09T02:18:00.100Z', 'parent', 'today') + usage('2026-12-09T02:18:04Z', 345));
    const forked = await index.scan({ force: true });
    const parent = forked.threads.get('parent');
    const child = forked.threads.get('child');
    assert.equal(parent.isSubagent, false);
    assert.equal(child.parentThreadId, 'parent');
    assert.equal(parent.latestContext.contextUsed, 123);
    assert.equal(child.latestContext.contextUsed, 345);
    assert.equal(child.requests[0].accountKey, hashAccountSeed('child-account'));
    assert.equal(child.userTurns, 0);
    assert.equal(parent.userTurns, 2);
    assert.equal(index.buildOverview({ range: '5h', nowMs: Date.parse('2026-12-09T02:20:00Z') }).totals.userTurns, 1);
    assert.equal(forked.coverage.droppedLines, 1);
    assert.equal(forked.threads.get('tid-tool-timing'), timedThread, 'An unchanged thread must retain its existing index');

    const writeTitle = (title) => execFileSync('python3', ['-c', [
      'import sqlite3, sys',
      'db = sqlite3.connect(sys.argv[1])',
      'db.execute("CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, title TEXT, name TEXT, cwd TEXT, model TEXT, updated_at INTEGER)")',
      'db.execute("INSERT OR REPLACE INTO threads VALUES (?, ?, ?, ?, ?, ?)", ("parent", sys.argv[2], "", "", "", 1))',
      'db.commit()'
    ].join('\n'), paths.stateDbFile, title]);
    writeTitle('原会话名');
    await index.scan({ force: true });
    assert.equal(index.resolveActiveThread({ threadId: 'parent' }).title, '原会话名');
    writeTitle('新会话名');
    await index.scan({ force: true });
    assert.equal(index.resolveActiveThread({ title: '新会话名', strict: true }).threadId, 'parent');

    const resumable = join(sessDir, 'rollout-resumable.jsonl');
    writeFileSync(resumable, row('2026-12-09T02:19:00Z', 'session_meta', { id: 'resumable' }) +
      usage('2026-12-09T02:19:01Z', 101) + row('2026-12-09T02:19:02Z', 'unrelated', { pad: 'x'.repeat(300 * 1024) }) +
      usage('2026-12-09T02:19:03Z', 202));
    const offsets = [];
    const readIndex = createSessionIndex(paths, pricing, {
      openRolloutFile: async (path, mode) => {
        const handle = await open(path, mode);
        if (path !== resumable) return handle;
        return {
          stat: () => handle.stat(), close: () => handle.close(),
          read(buffer, offset, length, position) {
            offsets.push(position);
            if (offsets.length === 2) throw Object.assign(new Error('Synthetic read failure'), { code: 'EIO' });
            return handle.read(buffer, offset, length, position);
          }
        };
      }
    });
    const interrupted = await readIndex.scan({ force: true });
    assert.equal(interrupted.threads.get('resumable').requests.length, 1);
    assert.equal(interrupted.coverage.lastReadError, 'EIO');
    const resumed = await readIndex.scan({ force: true });
    assert.equal(resumed.threads.get('resumable').requests.length, 2);
    assert.equal(offsets[1], offsets[2], 'Read must resume at the last committed byte offset');

    // 两个同名聊天在无 UUID 严格模式下必须返回 ambiguous 而非任选其一
    const snap = index.getSnapshot();
    snap.threads.set('dup-1', { ...updatedTh, threadId: 'dup-1', title: '同名周报', isSubagent: false, lastTsMs: 100 });
    snap.threads.set('dup-2', { ...updatedTh, threadId: 'dup-2', title: '同名周报', isSubagent: false, lastTsMs: 200 });
    snap.threads.set('uniq-1', { ...updatedTh, threadId: 'uniq-1', title: '唯一项目复盘', isSubagent: false, lastTsMs: 300 });

    const amb = index.resolveActiveThreadWithStatus({ title: '同名周报', strict: true });
    assert.equal(amb.thread, null);
    assert.equal(amb.matchStatus, 'ambiguous');

    const uniq = index.resolveActiveThreadWithStatus({ title: '唯一项目复盘', strict: true });
    assert.equal(uniq.thread?.threadId, 'uniq-1');
    assert.equal(uniq.matchStatus, 'matched_title');

    const blank = index.resolveActiveThreadWithStatus({ isBlank: true, strict: true });
    assert.equal(blank.thread, null);
    assert.equal(blank.matchStatus, 'blank');

    logPass('增量追尾与读取恢复、会话归属、标题刷新、提问轮数和请求平均速率全部通过');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

async function runSuite4UiDraftVersioning() {
  console.log('[4/6] 回归组 4：CSS 草稿保护与只读官网价目表...');
  const js = buildInjectedClientScript({ apiBase: 'http://127.0.0.1:19231', version: APP_VERSION });
  assert.ok(js.includes('ui.cssDraftVer === submitVer'), 'CSS draft version guard missing');
  assert.ok(!js.includes('/api/pricing'), 'Read-only pricing UI must not send pricing updates');

  const tmp = mkdtempSync(join(tmpdir(), 'ctt-official-pricing-'));
  try {
    const pricing = createPricingStore(resolvePaths({ HOME: tmp, CODEX_TOKENTOOLS_DIR: tmp }));
    pricing.updateRates({
      'gpt-6.2-sol': { input: 919, cached: 929, output: 939 },
      'codex-auto-review': { input: 949, cached: 959, output: 969 }
    });
    const models = pricing.listModels(['gpt-6.2-sol', 'codex-auto-review']);
    const official = models.find((model) => model.id === 'gpt-6.2-sol').officialPricing;
    assert.equal(pricing.getRate('gpt-6.2-sol').input, 919);
    assert.deepEqual(official, {
      input: 2, cached: 0.1, output: 10,
      sourceUrl: 'https://developers.openai.com/api/docs/models/gpt-6.2-sol'
    });
    assert.equal(models.find((model) => model.id === 'codex-auto-review').officialPricing, null);

    const panel = { innerHTML: '' };
    const renderStart = js.indexOf('  function renderPricingTab(');
    const renderEnd = js.indexOf('  function renderSettingsTab(', renderStart);
    assert.ok(renderStart >= 0 && renderEnd > renderStart);
    runInNewContext(js.slice(renderStart, renderEnd) + '\nrenderPricingTab();', {
      ui: { state: { pricing: { models }, settings: { currency: 'CNY', fxRate: 7.25 } } },
      esc: String,
      updateHtml: (el, html) => { el.innerHTML = html; },
      $: (selector) => {
        assert.equal(selector, '#ctt-panel-pricing');
        return panel;
      }
    });
    assert.match(panel.innerHTML, /USD/);
    assert.match(panel.innerHTML, />0\.10?</);
    assert.match(panel.innerHTML, /codex-auto-review/);
    assert.match(panel.innerHTML, /—/);
    assert.doesNotMatch(panel.innerHTML, /<input\b|汇率|CNY|919|929|939|949|959|969/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 提交旧版 CSS 后，保存回包不能清除后续输入。
  const uiSim = {
    cssDirty: false,
    cssDraftVer: 0,
    cssDraft: null
  };

  // 1) 用户输入第一版 CSS
  uiSim.cssDraft = 'body { color: red; }';
  uiSim.cssDirty = true;
  uiSim.cssDraftVer += 1;
  const submitCssVer = uiSim.cssDraftVer;

  // 2) 保存请求发出尚未返回时，用户继续输入第二版 CSS
  let resolveSave;
  const savePromise = new Promise((r) => { resolveSave = r; });
  uiSim.cssDraft = 'body { color: blue; font-size: 14px; }';
  uiSim.cssDraftVer += 1;

  resolveSave({ ok: true });
  await savePromise;
  if (uiSim.cssDraftVer === submitCssVer) {
    uiSim.cssDirty = false;
    uiSim.cssDraft = null;
  }
  assert.equal(uiSim.cssDirty, true, 'Newer CSS draft typed during save must stay dirty');
  assert.equal(uiSim.cssDraft, 'body { color: blue; font-size: 14px; }', 'Newer CSS text must not be cleared');

  logPass('保存期间保留 CSS 新草稿，价格页只读显示官网美元单价');
}

async function runSuite5CdpAndWs() {
  console.log('[5/6] 回归组 5：CDP 异常识别与重试恢复、隔离执行世界校验、停用清理及 WS 分片重组...');
  assert.equal(isCodexUiTarget({ type: 'page', url: 'app://-/index.html', webSocketDebuggerUrl: 'ws://127.0.0.1/p' }), true);
  const detachedUrl = 'app://-/detached-window.html?initialRoute=%2Fdetached-window';
  assert.equal(isCodexUiTarget({ type: 'page', url: detachedUrl, webSocketDebuggerUrl: 'ws://127.0.0.1/p' }), true);
  assert.equal(isCodexUiTarget({ type: 'page', url: 'app://-/index.html?initialRoute=%2Flocal%2Fthread-1', webSocketDebuggerUrl: 'ws://127.0.0.1/p' }), true);
  assert.equal(isCodexUiTarget({ type: 'page', url: 'app://-/index.html?initialRoute=%2Favatar-overlay', webSocketDebuggerUrl: 'ws://127.0.0.1/p' }), false);
  assert.equal(isCodexUiTarget({ type: 'page', url: 'app://-/settings.html', webSocketDebuggerUrl: 'ws://127.0.0.1/p' }), false);
  assert.equal(isCodexUiTarget({ type: 'page', url: 'https://chatgpt.com/', webSocketDebuggerUrl: 'ws://127.0.0.1/p' }), false);
  assert.equal(isAllowedBridgeRequest('GET', '/api/telemetry?strict=1'), true);
  assert.equal(isAllowedBridgeRequest('POST', '/api/unknown'), false);

  // 5A: RFC6455 分片帧（3 个分片 + 中间穿插一个 Ping 控制帧，总长 > 65KB）完整重组测试
  const largeObj = { hello: 'world', pad: 'A'.repeat(70000) };
  const fullBuf = Buffer.from(JSON.stringify(largeObj), 'utf8');
  const part1 = fullBuf.subarray(0, 20000);
  const part2 = fullBuf.subarray(20000, 50000);
  const part3 = fullBuf.subarray(50000);

  const makeServerFrame = (fin, opcode, payload) => {
    const len = payload.length;
    let head;
    if (len < 126) {
      head = Buffer.from([(fin ? 0x80 : 0x00) | opcode, len]);
    } else {
      head = Buffer.alloc(4);
      head[0] = (fin ? 0x80 : 0x00) | opcode;
      head[1] = 126;
      head.writeUInt16BE(len, 2);
    }
    return Buffer.concat([head, payload]);
  };

  let receivedText = null;
  let pingCount = 0;
  const parseWs = createWsFrameParser({
    onTextMessage: (t) => { receivedText = t; },
    onPing: () => { pingCount += 1; }
  });
  parseWs(makeServerFrame(false, 0x01, part1));
  parseWs(makeServerFrame(true, 0x09, Buffer.from('ping'))); // 分片途中穿插控制帧
  parseWs(makeServerFrame(false, 0x00, part2));
  parseWs(makeServerFrame(true, 0x00, part3));
  assert.equal(pingCount, 1);
  assert.equal(receivedText, fullBuf.toString('utf8'), 'Fragmented >65KB WebSocket message must reassemble cleanly');

  // 5B: 模拟隔离世界不可用、脚本抛异常和随后恢复，再检查桥接来源与停用清理。
  let attempt = 0;
  let isolationAttempt = 0;
  const bridgeBindings = [];
  let cleanupCalled = false;
  let bindingsRemoved = 0;
  let apiCalledCount = 0;
  let lastMockWs = null;
  let failDiscovery = false;
  let resolveOldCall;
  let oldReplyCount = 0;

  const mockOpenWs = () => {
    const handlers = { open: [], message: [], close: [], error: [] };
    const ws = {
      addEventListener: (ev, fn) => handlers[ev].push(fn),
      emit: (ev, data) => handlers[ev].forEach((fn) => fn(data)),
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.method === 'Page.getFrameTree') {
          queueMicrotask(() => ws.emit('message', { data: JSON.stringify({ id: msg.id, result: { frameTree: { frame: { id: 'F_MAIN', url: detachedUrl } } } }) }));
        } else if (msg.method === 'Page.createIsolatedWorld') {
          isolationAttempt += 1;
          const reply = isolationAttempt === 1
            ? { id: msg.id, error: { message: 'Isolated world unavailable' } }
            : { id: msg.id, result: { executionContextId: 77 } };
          queueMicrotask(() => ws.emit('message', { data: JSON.stringify(reply) }));
        } else if (msg.method === 'Runtime.addBinding') {
          bridgeBindings.push(msg.params);
          queueMicrotask(() => ws.emit('message', { data: JSON.stringify({ id: msg.id, result: {} }) }));
        } else if (msg.method === 'Runtime.removeBinding') {
          bindingsRemoved += 1;
          queueMicrotask(() => ws.emit('message', { data: JSON.stringify({ id: msg.id, result: {} }) }));
        } else if (msg.method === 'Runtime.evaluate') {
          if (String(msg.params?.expression || '').includes('__codexTokenToolsCleanup')) {
            cleanupCalled = msg.params?.contextId === 77;
            queueMicrotask(() => ws.emit('message', { data: JSON.stringify({ id: msg.id, result: { result: { value: true } } }) }));
          } else if (String(msg.params?.expression || '').includes('__cttBridgeResolve')) {
            if (msg.params.expression.includes('oldReplyMarker')) oldReplyCount += 1;
            queueMicrotask(() => ws.emit('message', { data: JSON.stringify({ id: msg.id, result: {} }) }));
          } else {
            attempt += 1;
            if (attempt === 1) {
              // 第一次注入故意返回脚本异常
              queueMicrotask(() => ws.emit('message', {
                data: JSON.stringify({ id: msg.id, result: { exceptionDetails: { text: 'ReferenceError: simulated' } } })
              }));
            } else {
              queueMicrotask(() => ws.emit('message', {
                data: JSON.stringify({ id: msg.id, result: { result: { value: { ok: true, mounted: true } } } })
              }));
            }
          }
        } else {
          queueMicrotask(() => ws.emit('message', { data: JSON.stringify({ id: msg.id, result: {} }) }));
        }
      },
      close() {
        ws.emit('close', {});
      }
    };
    lastMockWs = ws;
    queueMicrotask(() => ws.emit('open', {}));
    return ws;
  };

  const cdp = createCdpManager({
    paths: { cdpHost: '127.0.0.1', cdpPort: 19229, httpHost: '127.0.0.1', httpPort: 19231 },
    authToken: 'secret',
    getInjectedScript: () => '(() => ({ ok: true, mounted: true }))()',
    fetchTargetsFn: async () => {
      if (failDiscovery) throw Object.assign(new Error('CDP discovery unavailable'), { code: 'ECONNREFUSED' });
      return [{ id: 'T1', type: 'page', url: detachedUrl, webSocketDebuggerUrl: 'ws://127.0.0.1/t1' }];
    },
    openWsFn: mockOpenWs,
    invokeApiFn: async (_host, _port, _token, _method, path) => {
      apiCalledCount += 1;
      if (path.endsWith('?state=slow')) return new Promise((resolve) => { resolveOldCall = resolve; });
      return { ok: true };
    }
  });

  await cdp.scanTargets();
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(cdp.getStatus().connected, false, 'Isolation failure must prevent mounting');
  assert.deepEqual(bridgeBindings, [], 'Isolation failure must never register a global bridge');

  await cdp.scanTargets({ forceRetry: true });
  await new Promise((r) => setTimeout(r, 40));
  const stAfterFail = cdp.getStatus();
  assert.equal(stAfterFail.connected, false, 'Script exception must NOT report connected=true');
  assert.equal(stAfterFail.hudMounted, 0);
  assert.equal(stAfterFail.pendingRetries, 1);

  // 退避后重试恢复成功
  await cdp.scanTargets({ forceRetry: true });
  await new Promise((r) => setTimeout(r, 40));
  const stAfterRecover = cdp.getStatus();
  assert.equal(stAfterRecover.connected, true, 'Retry must recover and mount HUD');
  assert.equal(stAfterRecover.hudMounted, 1);
  assert.equal(bridgeBindings.length, 2);
  assert.ok(bridgeBindings.every((binding) => binding.executionContextName === 'codex-tokentools'));

  // 来自主世界 (contextId=1 != 77) 的伪造桥接调用必须被拦截
  lastMockWs.emit('message', {
    data: JSON.stringify({
      method: 'Runtime.bindingCalled',
      params: { name: '__cttBridgeSend', executionContextId: 1, payload: JSON.stringify({ reqId: 'bad', method: 'GET', path: '/api/state' }) }
    })
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(apiCalledCount, 0, 'Bridge call from untrusted executionContextId must be blocked');

  // 来自隔离世界 (contextId=77) 的合法调用放行
  lastMockWs.emit('message', {
    data: JSON.stringify({
      method: 'Runtime.bindingCalled',
      params: { name: '__cttBridgeSend', executionContextId: 77, payload: JSON.stringify({ reqId: 'good', method: 'GET', path: '/api/telemetry' }) }
    })
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(apiCalledCount, 1);

  failDiscovery = true;
  await cdp.scanTargets();
  assert.equal(cdp.getStatus().lastError, 'ECONNREFUSED');
  assert.equal(cdp.getStatus().hudMounted, 1, 'Temporary discovery errors must leave working HUD sessions attached');
  failDiscovery = false;

  lastMockWs.emit('message', { data: JSON.stringify({
    method: 'Runtime.bindingCalled',
    params: { name: '__cttBridgeSend', executionContextId: 77, payload: JSON.stringify({ reqId: 'old', method: 'GET', path: '/api/telemetry?state=slow' }) }
  }) });
  lastMockWs.emit('message', { data: JSON.stringify({ method: 'Page.frameNavigated', params: { frame: { id: 'F_MAIN', url: detachedUrl } } }) });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(cdp.getStatus().hudMounted, 1, 'Re-mount must work when CDP reuses the same context ID');
  assert.ok(bindingsRemoved >= 2);
  resolveOldCall({ oldReplyMarker: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(oldReplyCount, 0, 'A late reply from the prior mount must not target the reused context');

  const closed = lastMockWs;
  closed.emit('close', {});
  await cdp.scanTargets();
  assert.equal(lastMockWs, closed, 'Normal socket closure must enter the same backoff as other failures');
  assert.equal(cdp.getStatus().pendingRetries, 1);
  await cdp.scanTargets({ forceRetry: true });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(cdp.getStatus().hudMounted, 1);

  await cdp.stop();
  assert.equal(cleanupCalled, true, 'stop() must invoke __codexTokenToolsCleanup in isolated world');

  logPass('CDP 异常退避恢复、隔离世界 contextId 鉴权、停用实时清理与 >65KB 分片 WS 重组全部通过');
}

async function runSuite6InstallerLifecycle() {
  console.log('[6/6] 回归组 6：Exec=env 参数注入位置、大小写 NO_PROXY 合并、端口贯通、防误删/防误杀与快捷方式保留...');
  // 6A: Exec=env -u BAD FOO=1 "/opt/Codex App/Codex.AppImage" --flag %U -> CDP 参数必须插在真实二进制之后而非 env 之后
  const dec = decomposeCommandTokens(['env', '-u', 'BAD', 'FOO=1', '/opt/Codex App/Codex.AppImage', '--flag', '%U']);
  assert.deepEqual(dec.envPrefix, ['env', '-u', 'BAD', 'FOO=1']);
  assert.equal(dec.execBin, '/opt/Codex App/Codex.AppImage');
  const inj = injectCdpArgsAfterBinary(['env', 'FOO=1', '/usr/bin/chatgpt', '--ozone-platform=wayland', '%U'], 19444);
  assert.deepEqual(inj.argv, [
    'env', 'FOO=1', '/usr/bin/chatgpt',
    '--remote-debugging-port=19444', '--remote-debugging-address=127.0.0.1',
    '--ozone-platform=wayland', '%U'
  ]);

  // 原命令已含 --remote-debugging-port=19888 时不重复追加且返回 effectiveCdpPort=19888
  const injExisting = injectCdpArgsAfterBinary(['/usr/bin/chatgpt', '--remote-debugging-port=19888', '%U'], 19229);
  assert.equal(injExisting.effectiveCdpPort, 19888);
  assert.equal(injExisting.argv.filter((x) => x.includes('remote-debugging-port')).length, 1);

  // 6A2: 致命异常必须同步留痕，并保留 Node 默认的非零退出（不得吞掉异常假装健康）
  const crashDir = mkdtempSync(join(tmpdir(), 'ctt-crash-'));
  const crashModule = pathToFileURL(join(ROOT, 'lib/crash-log.mjs')).href;
  const runCrashCase = async (name, triggerLine) => {
    const logFile = join(crashDir, `${name}.log`);
    const code = [
      `import { installCrashMonitor } from ${JSON.stringify(crashModule)};`,
      `installCrashMonitor(${JSON.stringify(logFile)});`,
      triggerLine,
      'setTimeout(() => { console.log("survived"); }, 200);'
    ].join('\n');
    const run = await new Promise((resolveCrash) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('close', (exitCode, signal) => resolveCrash({ exitCode, signal, out, err }));
    });
    const logged = existsSync(logFile) ? readFileSync(logFile, 'utf8') : '';
    return { ...run, logged };
  };
  try {
    const rejectionRun = await runCrashCase('rejection', "Promise.reject(new Error('boom-rejection'));");
    assert.notEqual(rejectionRun.exitCode, 0, 'Unhandled rejection must keep the default non-zero exit');
    assert.ok(!rejectionRun.out.includes('survived'), 'Process must not keep running after an unhandled rejection');
    assert.match(rejectionRun.logged, /unhandledRejection: Error: boom-rejection/, 'Unhandled rejection must be logged synchronously');

    const exceptionRun = await runCrashCase('exception', "setTimeout(() => { throw new Error('boom-throw'); }, 10);");
    assert.notEqual(exceptionRun.exitCode, 0, 'Uncaught exception must keep the default non-zero exit');
    assert.ok(!exceptionRun.out.includes('survived'), 'Process must not keep running after an uncaught exception');
    assert.match(exceptionRun.logged, /uncaughtException: Error: boom-throw/, 'Uncaught exception must be logged synchronously');
  } finally {
    rmSync(crashDir, { recursive: true, force: true });
  }

  // 6B: PID 重用保护 — 把当前测试进程 PID 写入 daemon.pid，stopVerifiedDaemon 必须识别出不是 codex-tokentoolsd 并拒绝发信号
  const fakeHome = mkdtempSync(join(tmpdir(), 'ctt-s6-'));
  try {
    const pidFile = join(fakeHome, 'test.pid');
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, app: 'codex-tokentoolsd' }));
    const stopRes = stopVerifiedDaemon(pidFile);
    assert.equal(stopRes.status, 'not_our_process', 'Must refuse to kill non-daemon PID');
    assert.equal(existsSync(pidFile), false);

    // 6C: 沙盒完整安装（含自定义端口 + Exec=env + 空格路径脚本）、NO_PROXY 大小写合并、拼错参数防误删与用户编辑保留
    const binSpaceDir = join(fakeHome, 'My Apps');
    mkdirSync(binSpaceDir, { recursive: true });
    const mockCodexBin = join(binSpaceDir, 'Mock Codex.sh');
    writeFileSync(mockCodexBin, '#!/bin/sh\nprintf "NO_PROXY=%s\\nno_proxy=%s\\nARGS=%s\\n" "$NO_PROXY" "$no_proxy" "$*"\n', { mode: 0o755 });

    const appsDir = join(fakeHome, '.local/share/applications');
    mkdirSync(appsDir, { recursive: true });
    const dtFile = join(appsDir, 'chatgpt.desktop');
    writeFileSync(dtFile, [
      '[Desktop Entry]',
      'Name=ChatGPT',
      `Exec=env FOO=bar "${mockCodexBin}" --proxy-server=http://127.0.0.1:8888 %U`,
      `TryExec="${mockCodexBin}"`,
      'Actions=new-win;',
      '',
      '[Desktop Action new-win]',
      'Name=New Window',
      `Exec="${mockCodexBin}" --new-window`
    ].join('\n') + '\n');

    const envInstall = {
      ...process.env,
      HOME: fakeHome,
      XDG_DATA_HOME: join(fakeHome, '.local/share'),
      XDG_CONFIG_HOME: join(fakeHome, '.config')
    };

    execFileSync('sh', [join(ROOT, 'install.sh'), '--cdp-port', '19529', '--http-port', '19531'], {
      env: envInstall,
      stdio: 'pipe'
    });

    // 验证自定义端口已写入元数据，且升级时不传端口参数会继承 19531，传新端口 19532 会覆盖
    const meta1 = readFileSync(join(fakeHome, '.config/codex-tokentools/install-meta.env'), 'utf8');
    assert.ok(meta1.includes("HTTP_PORT='19531'") && meta1.includes("CDP_PORT='19529'"));

    // 模拟升级中途失败（在已安装目录放入旧版哨兵文件，将 applications 目录临时设为只读导致 desktop 写入失败），验证旧版本与旧元数据被自动回滚！
    const sentinelFile = join(fakeHome, '.local/share/codex-tokentools/.v1-sentinel');
    writeFileSync(sentinelFile, 'keep-v1\n');
    chmodSync(appsDir, 0o500);
    let upgradeAborted = false;
    try {
      execFileSync('sh', [join(ROOT, 'install.sh'), '--http-port', '19599'], {
        env: envInstall,
        stdio: 'pipe'
      });
    } catch {
      upgradeAborted = true;
    } finally {
      chmodSync(appsDir, 0o700);
    }
    assert.equal(upgradeAborted, true, 'Upgrade with unwritable applications dir must fail');
    assert.equal(existsSync(sentinelFile), true, 'Rollback must restore previous installation directory intact');
    const metaAfterRollback = readFileSync(join(fakeHome, '.config/codex-tokentools/install-meta.env'), 'utf8');
    assert.ok(metaAfterRollback.includes("HTTP_PORT='19531'"), 'Rollback must restore previous install-meta.env');

    // 验证包装器合并大写 NO_PROXY 与小写 no_proxy，且把 CDP 参数放在真实二进制之后而非 env 之后
    const launchOut = execFileSync(join(fakeHome, '.local/bin/codex-tokentools-launch'), ['--extra'], {
      env: { ...envInstall, NO_PROXY: 'corp.internal', no_proxy: 'git.local', CODEX_TOKENTOOLS_NODE: process.execPath },
      encoding: 'utf8'
    });
    // 立即清理包装器脱离 scope 启动的测试守护进程（短暂等待 pid 文件落盘以免孤儿滞留）
    const testPidFile = join(fakeHome, '.config/codex-tokentools/daemon.pid');
    for (let i = 0; i < 15 && !existsSync(testPidFile); i++) {
      await new Promise((r) => setTimeout(r, 80));
    }
    execFileSync(join(fakeHome, '.local/bin/codex-tokentools'), ['stop'], { env: envInstall, stdio: 'pipe' });

    // 6D: 回归验证 SingletonLock 退出收尾等待（防关后再开需点两下）
    const codexProfileDir = join(fakeHome, '.config/Codex');
    mkdirSync(codexProfileDir, { recursive: true });
    // 1) 无锁文件直接零阻塞通过
    const noLockRes = await waitForExitingCodexSingleton({ userDataDir: codexProfileDir });
    assert.equal(noLockRes.waited, false);
    assert.equal(noLockRes.reason, 'no_lock');

    // 2) 模拟正在 350ms 后退出的旧进程：若判定为活跃 UI 则不等待；若判定为无 UI/无 app-server 则等待其自然退出
    const dyingChild = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 350);'], { stdio: 'ignore' });
    const lockPath = join(codexProfileDir, 'SingletonLock');
    symlinkSync(`${hostname()}-${dyingChild.pid}`, lockPath);
    try {
      const activeUiRes = await waitForExitingCodexSingleton({
        userDataDir: codexProfileDir,
        minAgeMs: 0,
        matchCmdRe: null,
        probeCdpFn: async () => 'has_ui',
        hasAppServerFn: () => true,
        hasVisibleWindowFn: () => false
      });
      assert.equal(activeUiRes.waited, false);
      assert.equal(activeUiRes.reason, 'active_ui');

      const visibleWinRes = await waitForExitingCodexSingleton({
        userDataDir: codexProfileDir,
        minAgeMs: 0,
        matchCmdRe: null,
        probeCdpFn: async () => 'unreachable',
        hasAppServerFn: () => false,
        hasVisibleWindowFn: () => true
      });
      assert.equal(visibleWinRes.waited, false);
      assert.equal(visibleWinRes.reason, 'visible_window');

      const stillBootingRes = await waitForExitingCodexSingleton({
        userDataDir: codexProfileDir,
        minAgeMs: 60_000,
        matchCmdRe: null,
        probeCdpFn: async () => 'no_ui',
        hasAppServerFn: () => false,
        hasVisibleWindowFn: () => false
      });
      assert.equal(stillBootingRes.waited, false);
      assert.equal(stillBootingRes.reason, 'still_starting');

      const waitedRes = await waitForExitingCodexSingleton({
        userDataDir: codexProfileDir,
        minAgeMs: 0,
        passiveWaitMs: 1200,
        pollMs: 50,
        maxWaitMs: 3000,
        matchCmdRe: null,
        probeCdpFn: async () => 'no_ui',
        hasAppServerFn: () => false,
        hasVisibleWindowFn: () => false
      });
      assert.equal(waitedRes.waited, true, 'Must wait for exiting SingletonLock owner to release lock');
      assert.equal(waitedRes.nudged, false, 'Naturally exiting process must not need SIGTERM');
      assert.equal(waitedRes.exited, true, 'Must observe exiting owner finish cleanly');
    } finally {
      try { dyingChild.kill('SIGKILL'); } catch {}
      rmSync(lockPath, { force: true });
    }

    // 3) 模拟关窗且 app-server 已停后仍卡死在后台不退出的旧进程：被动等待超时后温和发 SIGTERM 帮助收尾退出
    const hungChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
    symlinkSync(`${hostname()}-${hungChild.pid}`, lockPath);
    try {
      const hungRes = await waitForExitingCodexSingleton({
        userDataDir: codexProfileDir,
        minAgeMs: 0,
        passiveWaitMs: 150,
        nudgeWaitMs: 2000,
        maxWaitMs: 2500,
        pollMs: 40,
        matchCmdRe: null,
        probeCdpFn: async () => 'unreachable',
        hasAppServerFn: () => false,
        hasVisibleWindowFn: () => false
      });
      assert.equal(hungRes.waited, true);
      assert.equal(hungRes.nudged, true, 'Hung shutdown process must receive graceful SIGTERM');
      assert.equal(hungRes.exited, true, 'Hung shutdown process must exit cleanly after SIGTERM');
    } finally {
      try { hungChild.kill('SIGKILL'); } catch {}
      rmSync(lockPath, { force: true });
    }

    assert.ok(launchOut.includes('corp.internal') && launchOut.includes('git.local') && launchOut.includes('127.0.0.1'), 'Both NO_PROXY and no_proxy entries must be merged');
    assert.ok(launchOut.includes('ARGS=--remote-debugging-port=19529 --remote-debugging-address=127.0.0.1 --proxy-server=http://127.0.0.1:8888 --extra'), `Unexpected launch args: ${launchOut}`);

    // 写入用户设置，然后故意拼错卸载参数 --keep-setting -> 必须报错退出且保留配置目录！
    const userSettingsFile = join(fakeHome, '.config/codex-tokentools/settings.json');
    writeFileSync(userSettingsFile, '{"currency":"USD"}\n');
    let typoRejected = false;
    try {
      execFileSync('sh', [join(ROOT, 'uninstall.sh'), '--keep-setting'], { env: envInstall, stdio: 'pipe' });
    } catch {
      typoRejected = true;
    }
    assert.equal(typoRejected, true, 'Misspelled flag --keep-setting must abort uninstall');
    assert.equal(existsSync(userSettingsFile), true, 'Abort on misspelled flag must preserve user settings');

    // 模拟用户在安装后手工修改了 chatgpt.desktop 的 Name=，执行卸载应原位剥离包装并保留用户的 Name=
    const editedDt = readFileSync(dtFile, 'utf8').replace('Name=ChatGPT', 'Name=My Edited Codex');
    writeFileSync(dtFile, editedDt);

    execFileSync('sh', [join(ROOT, 'uninstall.sh'), '--keep-settings'], { env: envInstall, stdio: 'pipe' });
    assert.equal(existsSync(userSettingsFile), true, '--keep-settings must preserve settings.json');
    const afterUninstallDt = readFileSync(dtFile, 'utf8');
    assert.ok(afterUninstallDt.includes('Name=My Edited Codex'), 'User post-install edits to .desktop must be preserved');
    assert.ok(!afterUninstallDt.includes('codex-tokentools-launch'), 'Plugin wrapper must be cleanly unwrapped');

    // 验证 rewrite + unwrap 纯函数对称性
    const sample = '[Desktop Entry]\nExec=env A=1 /usr/bin/chatgpt --flag %U\n';
    const rw = rewriteDesktopContent(sample, { launchPath: '/x/codex-tokentools-launch' });
    const uw = unwrapDesktopContent(rw, { launchPath: '/x/codex-tokentools-launch' });
    assert.equal(uw, sample);

    logPass('env 前缀、大小写 NO_PROXY 合并、端口贯通、拼写错误防误删、PID 防误杀与用户快捷方式编辑保留全部通过');
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
}

async function main() {
  console.log('============================================================');
  console.log('  codex-tokentools 自动化检查与回归测试套件');
  console.log('============================================================');
  await runStaticChecks();
  await runSuite1Quota();
  await runSuite2TokensPricingPersistence();
  await runSuite3SessionsAndSpeed();
  await runSuite4UiDraftVersioning();
  await runSuite5CdpAndWs();
  await runSuite6InstallerLifecycle();
  console.log('============================================================');
  console.log('  ALL CHECKS & 6 REGRESSION SUITES PASSED!');
  console.log('============================================================');
}

main().catch((err) => {
  console.error('\n[VERIFY FAILED]', err);
  process.exit(1);
});
