import test from 'node:test'
import assert from 'node:assert/strict'
// Resolve the shared helpers next to this test file: a static specifier would
// have to be a literal, and an absolute file URL breaks on any other checkout.
const {
  AUTO_PLACEHOLDER_PREFIX,
  AUTO_PRUNE_DEFAULTS,
  autoPlaceholderText,
  autoPruneConfig,
  autoRuleSummary,
  collectToolNames,
  formatAutoBrief,
  formatAutoPreview,
  formatAutoStatus,
  formatBatches,
  isAutoPlaceholder,
  planAutoPrune,
} = await import(new URL('../core.js', import.meta.url).href)

const textBlock = (value) => [{ type: 'text', text: value }]
const ev = (seq, type, turn, data, extra = {}) => ({
  seq, type, time: 1700000000000 + seq, data: { turn, step: 0, ...data }, surfaceOp: 'append', ...extra,
})
const call = (seq, turn, callId, name, args = {}) => ({
  seq, type: 'tool/call', time: 1700000000000 + seq, data: { turn, step: 0, callId, name, arguments: JSON.stringify(args) },
})
const result = (seq, turn, callId, content, extra = {}) => ev(seq, 'tool/result', turn, {
  message: { id: `r${seq}`, role: 'tool', content, toolCallId: callId, isError: false, ...extra.message },
  ...(extra.error === undefined ? {} : { error: extra.error }),
})
const big = (chars, ch = 'x') => [{ type: 'text', text: ch.repeat(chars) }]
const cfg = (over = {}) => ({ ...autoPruneConfig({}), enabled: true, ...over })

// ------------------------------------------------------------------ config

test('autoPruneConfig: defaults enable auto-prune with conservative thresholds', () => {
  const config = autoPruneConfig(undefined)
  assert.deepEqual(config, {
    enabled: true,
    keepRecentTurns: 1,
    minChars: 1000,
    preserveErrors: true,
    preserveNonText: true,
    excludedTools: ['skill', 'write', 'edit', 'task'],
    placeholderPreviewChars: 80,
  })
  assert.equal(AUTO_PRUNE_DEFAULTS.enabled, true)
})

test('autoPruneConfig: valid overrides pass through, excludedTools replaces the default list', () => {
  const config = autoPruneConfig({
    autoPrune: {
      enabled: true,
      keepRecentTurns: 2,
      minChars: 2000,
      preserveErrors: false,
      preserveNonText: false,
      excludedTools: ['skill'],
      placeholderPreviewChars: 0,
    },
  })
  assert.equal(config.enabled, true)
  assert.equal(config.keepRecentTurns, 2)
  assert.equal(config.minChars, 2000)
  assert.equal(config.preserveErrors, false)
  assert.equal(config.preserveNonText, false)
  assert.deepEqual(config.excludedTools, ['skill'])
  assert.equal(config.placeholderPreviewChars, 0)
})

test('autoPruneConfig: invalid values fall back to defaults and warn', () => {
  const warnings = []
  const config = autoPruneConfig({
    autoPrune: {
      enabled: 'yes',
      keepRecentTurns: -1,
      minChars: 12.5,
      preserveErrors: 1,
      preserveNonText: 'no',
      excludedTools: 'skill',
      placeholderPreviewChars: 99999,
    },
  }, { warn: (message) => warnings.push(message) })
  assert.equal(config.enabled, true, 'an invalid enabled value falls back to the new default (on)')
  assert.equal(config.keepRecentTurns, 1)
  assert.equal(config.minChars, 1000)
  assert.equal(config.preserveErrors, true)
  assert.equal(config.preserveNonText, true)
  assert.deepEqual(config.excludedTools, ['skill', 'write', 'edit', 'task'])
  assert.equal(config.placeholderPreviewChars, 80)
  assert.equal(warnings.length, 7)
  assert.ok(warnings.every((line) => line.includes('autoPrune.')), warnings.join('\n'))
})

// --------------------------------------------------------- tool names / text

test('collectToolNames: maps callId to name from tool/call events, tolerates malformed logs', () => {
  const names = collectToolNames([
    call(1, 1, 'c1', 'read'),
    null,
    { seq: 2, type: 'tool/call', data: {} },
    call(3, 1, 'c2', 'pwsh'),
    call(4, 1, 'c1', ''),
  ])
  assert.equal(names.get('c1'), 'read', 'empty later name never overwrites a valid one')
  assert.equal(names.get('c2'), 'pwsh')
  assert.equal(collectToolNames(undefined).size, 0)
})

test('autoPlaceholderText: names turn, tool, size and preview; truncates on code points', () => {
  const line = autoPlaceholderText({ turn: 2, tool: 'read', charsBefore: 14820, tokensBefore: 3705, text: 'x'.repeat(500), previewChars: 0 })
  assert.equal(line, `${AUTO_PLACEHOLDER_PREFIX} · turn 2 · read · 14820 chars ≈ 3705 tok]`)
  const withPreview = autoPlaceholderText({ turn: 3, tool: '', charsBefore: 50, tokensBefore: 13, text: '  hello\nworld  ', previewChars: 7 })
  const lines = withPreview.split('\n')
  assert.equal(lines.length, 2)
  assert.ok(lines[0].includes('· tool ·'), 'missing tool name falls back to tool')
  assert.equal(lines[1], 'head: hello w…')
  const emoji = autoPlaceholderText({ turn: 1, tool: 'read', charsBefore: 10, tokensBefore: 3, text: '😀😀😀😀', previewChars: 2 })
  assert.equal(emoji.split('\n')[1], 'head: 😀😀…', 'surrogate pairs are never split')
})

test('isAutoPlaceholder: recognises string and single-text-block placeholders only', () => {
  const prefix = AUTO_PLACEHOLDER_PREFIX
  assert.equal(isAutoPlaceholder(result(1, 1, 'c1', `${prefix} · turn 1 · read · 10 chars ≈ 3 tok]`)), true)
  assert.equal(isAutoPlaceholder(result(1, 1, 'c1', textBlock(`${prefix} · turn 1 · read]`))), true)
  assert.equal(isAutoPlaceholder(result(1, 1, 'c1', big(500))), false)
  assert.equal(isAutoPlaceholder(result(1, 1, 'c1', [...textBlock('x'), ...textBlock(`${prefix} second`)] )), false, 'two blocks are not a placeholder')
  assert.equal(isAutoPlaceholder({ type: 'assistant/message', data: { message: { content: `${prefix} x` } } }), false)
  assert.equal(isAutoPlaceholder(undefined), false)
})

// ---------------------------------------------------------------- planner

test('planAutoPrune: disabled or no eligible turn returns nothing', () => {
  const events = [call(1, 1, 'c1', 'read'), result(2, 1, 'c1', big(2000))]
  assert.deepEqual(planAutoPrune(events, { currentTurn: 3, config: { ...cfg(), enabled: false } }), {
    targetMaxTurn: -1, protectedTurns: [], cutoffTurn: -1, candidates: [],
  })
  assert.deepEqual(planAutoPrune(events, { currentTurn: 2, config: cfg({ keepRecentTurns: 1 }) }).candidates, [],
    'turn 2 request still keeps turn 1 (the only finished tool-bearing turn so far)')
})

test('planAutoPrune: keepRecentTurns boundary — keep=1 at turn 4 prunes turns 1 and 2 only', () => {
  const events = [
    call(1, 1, 'c1', 'read'), result(2, 1, 'c1', big(2000)),
    call(3, 2, 'c2', 'pwsh'), result(4, 2, 'c2', big(2000)),
    call(5, 3, 'c3', 'grep'), result(6, 3, 'c3', big(2000)),
  ]
  const plan = planAutoPrune(events, {
    currentTurn: 4,
    config: cfg({ keepRecentTurns: 1, minChars: 1000 }),
    toolNames: collectToolNames(events),
  })
  assert.equal(plan.targetMaxTurn, 2, 'cutoff is protected turn 3, so turn 2 is the newest eligible')
  assert.deepEqual(plan.protectedTurns, [3])
  assert.deepEqual(plan.candidates.map((item) => item.seq), [2, 4])
  assert.deepEqual(plan.candidates.map((item) => item.tool), ['read', 'pwsh'])
  assert.ok(plan.candidates[0].placeholderText.includes('turn 1 · read · 2000 chars'))
  assert.ok(plan.candidates[0].placeholderText.includes('head: xxxx'))
  assert.ok(plan.candidates[0].freedTokens > 0)
  assert.deepEqual(plan.candidates[0].placeholderContent, [{ type: 'text', text: plan.candidates[0].placeholderText }])
})

test('planAutoPrune: keepRecentTurns=0 clears the completed turn at the next turn start', () => {
  const events = [
    call(1, 1, 'c1', 'read'), result(2, 1, 'c1', big(2000)),
    call(3, 2, 'c2', 'read'), result(4, 2, 'c2', big(2000)),
  ]
  const plan = planAutoPrune(events, {
    currentTurn: 3,
    config: cfg({ keepRecentTurns: 0, minChars: 1000 }),
    toolNames: collectToolNames(events),
  })
  assert.equal(plan.targetMaxTurn, 2)
  assert.deepEqual(plan.candidates.map((item) => item.seq), [2, 4])
})

test('planAutoPrune (option B): pure-chat, empty/aborted and manually-cleared turns do not occupy keep slots', () => {
  // Turn 1 and turn 3 have tool results; turn 2 is pure chat and turn 4 aborted before any tool result.
  const events = [
    call(1, 1, 'c1', 'read'), result(2, 1, 'c1', big(2000)),
    { seq: 3, type: 'assistant/message', data: { turn: 2, step: 0 } },
    call(4, 3, 'c3', 'grep'), result(5, 3, 'c3', big(2000)),
    { seq: 6, type: 'user/message', data: { turn: 4, step: 0 } },
  ]
  const keepOne = planAutoPrune(events, {
    currentTurn: 5, config: cfg({ keepRecentTurns: 1, minChars: 1000 }), toolNames: collectToolNames(events),
  })
  assert.deepEqual(keepOne.protectedTurns, [3], 'turn 3 is the newest tool-bearing turn; empty turn 4 does not displace it')
  assert.deepEqual(keepOne.candidates.map((item) => item.seq), [2])

  // Once turn 3 is pruned into placeholders, it must still count as a protected turn so the
  // window never slides onto the next tool-bearing turn by itself.
  const placeholderTurn3 = result(20, 3, 'c3', textBlock(`${AUTO_PLACEHOLDER_PREFIX} · turn 3 · grep · 2000 chars ≈ 500 tok]`))
  const afterPass = planAutoPrune([...events.filter((e) => e.seq !== 5), placeholderTurn3], {
    currentTurn: 5, config: cfg({ keepRecentTurns: 1, minChars: 1000 }), toolNames: collectToolNames(events),
  })
  assert.deepEqual(afterPass.protectedTurns, [3], 'placeholders keep their turn inside the window')
  assert.deepEqual(afterPass.candidates.map((item) => item.seq), [2], 'turn 1 is outside the window and not yet pruned; protected turn 3 stays untouched')
})

test('planAutoPrune: maxCandidates bounds one pass and leaves the rest for later requests', () => {
  const events = []
  for (let i = 1; i <= 6; i += 1) {
    events.push(call(i * 2 - 1, 1, `c${i}`, 'read'))
    events.push(result(i * 2, 1, `c${i}`, big(2000)))
  }
  const toolNames = collectToolNames(events)
  const bounded = planAutoPrune(events, {
    currentTurn: 3,
    config: cfg({ keepRecentTurns: 0, minChars: 1000 }),
    toolNames,
    maxCandidates: 2,
  })
  assert.deepEqual(bounded.candidates.map((item) => item.seq), [2, 4], 'a pass writes at most maxCandidates placeholders')
  const full = planAutoPrune(events, { currentTurn: 3, config: cfg({ keepRecentTurns: 0 }), toolNames })
  assert.equal(full.candidates.length, 6, 'without the bound the same surface still yields every candidate')
})

test('planAutoPrune: string content stays a string placeholder; unknown tools or callIds are skipped (fail closed)', () => {
  const events = [call(1, 1, 'c1', 'read'), result(2, 1, 'c1', 'y'.repeat(1500))]
  const plan = planAutoPrune(events, { currentTurn: 3, config: cfg({ keepRecentTurns: 0, minChars: 1000 }), toolNames: collectToolNames(events) })
  assert.equal(plan.candidates.length, 1)
  assert.equal(plan.candidates[0].tool, 'read')
  assert.equal(typeof plan.candidates[0].placeholderContent, 'string')
  assert.ok(plan.candidates[0].placeholderContent.startsWith(AUTO_PLACEHOLDER_PREFIX))
  const unknownTool = planAutoPrune([result(4, 1, 'c9', 'z'.repeat(1500))], {
    currentTurn: 3, config: cfg({ keepRecentTurns: 0, minChars: 1000 }), toolNames: new Map(),
  })
  assert.equal(unknownTool.candidates.length, 0, 'a tool name that cannot be resolved is never pruned')
  const namedButNoCall = planAutoPrune([result(6, 1, '', 'w'.repeat(1500), { message: { toolName: 'read' } })], {
    currentTurn: 3, config: cfg({ keepRecentTurns: 0, minChars: 1000 }), toolNames: new Map(),
  })
  assert.equal(namedButNoCall.candidates.length, 0, 'without a toolCallId a restore could not be pinned, so it is kept')
})

test('planAutoPrune: thresholds — below minChars is kept, exactly minChars is a candidate', () => {
  const events = [
    call(1, 1, 'c1', 'read'), result(2, 1, 'c1', big(999)),
    call(3, 1, 'c2', 'read'), result(4, 1, 'c2', big(1000)),
  ]
  const plan = planAutoPrune(events, {
    currentTurn: 2,
    config: cfg({ keepRecentTurns: 0, minChars: 1000 }),
    toolNames: collectToolNames(events),
  })
  assert.deepEqual(plan.candidates.map((item) => item.seq), [4])
})

test('planAutoPrune: skips errors (when preserved), excluded tools, non-text blocks, placeholders and pinned calls', () => {
  const placeholder = result(10, 1, 'c6', textBlock(`${AUTO_PLACEHOLDER_PREFIX} · turn 1 · read · 5000 chars ≈ 1250 tok]`))
  const events = [
    call(1, 1, 'c1', 'read'), result(2, 1, 'c1', big(2000), { message: { isError: true } }),
    call(3, 1, 'c2', 'skill'), result(4, 1, 'c2', big(2000)),
    call(5, 1, 'c3', 'read'), result(6, 1, 'c3', [{ type: 'text', text: 'z'.repeat(2000) }, { type: 'image', source: {} }]),
    placeholder,
    call(7, 1, 'c4', 'grep'), result(8, 1, 'c4', big(2000)),
    call(9, 1, 'c5', 'pwsh'), result(10, 1, 'c5', big(2000)),
  ]
  const base = { currentTurn: 2, config: cfg({ keepRecentTurns: 0, minChars: 1000 }), toolNames: collectToolNames(events) }
  const kept = planAutoPrune(events, { ...base, pinnedCallIds: new Set(['c4']) })
  assert.deepEqual(kept.candidates.map((item) => item.callId), ['c5'], 'only the plain pwsh result survives the filters')
  // Each switch flips exactly its own filter back on.
  const errorsKept = planAutoPrune(events, { ...base, config: { ...base.config, preserveErrors: false }, pinnedCallIds: new Set() })
  assert.deepEqual(errorsKept.candidates.map((item) => item.callId).sort(), ['c1', 'c4', 'c5'])
  const nonTextIncluded = planAutoPrune(events, { ...base, config: { ...base.config, preserveNonText: false }, pinnedCallIds: new Set() })
  assert.ok(nonTextIncluded.candidates.some((item) => item.callId === 'c3'), 'non-text blocks may be pruned only when explicitly allowed')
  const noExclusions = planAutoPrune(events, { ...base, config: { ...base.config, excludedTools: [] }, pinnedCallIds: new Set() })
  assert.ok(noExclusions.candidates.some((item) => item.callId === 'c2'), 'skill is pruned only when removed from excludedTools')
})

test('planAutoPrune: error object on the payload counts as an error and is preserved', () => {
  const events = [call(1, 1, 'c1', 'pwsh'), result(2, 1, 'c1', big(2000), { error: { name: 'ToolError', code: 'E_FAIL' } })]
  const plan = planAutoPrune(events, { currentTurn: 2, config: cfg({ keepRecentTurns: 0 }), toolNames: collectToolNames(events) })
  assert.equal(plan.candidates.length, 0)
})

// ---------------------------------------------------------------- formats

test('formatAutoBrief / formatAutoStatus: quiet one-liner and detailed on-demand output', () => {
  const config = autoPruneConfig({})
  assert.equal(formatAutoBrief({ enabled: false, config }), '自动清理：关')
  const brief = formatAutoBrief({ enabled: true, config, count: 3, freedTokens: 4567 })
  assert.equal(brief, '自动清理：开 · 留 1 个有工具结果的轮 · ≥1000 字 · 已清 3 条 ≈4,567 tok')
  assert.equal(formatAutoBrief({ enabled: true, config }), '自动清理：开 · 留 1 个有工具结果的轮 · ≥1000 字')
  const off = formatAutoStatus({ enabled: false, config })
  assert.ok(off.includes('自动清理：关'), off)
  assert.ok(off.includes('/ctxmgr auto on'), off)
  const on = formatAutoStatus({
    enabled: true,
    config,
    override: true,
    count: 2,
    freedTokens: 2500,
    lockedCount: 1,
    restoredProtectedCount: 0,
    recent: [
      { placeholderSeq: 41, turn: 2, tool: 'read', charsBefore: 12000, freedTokens: 1800 },
      { placeholderSeq: 42, turn: 2, appliedTurn: 3, appliedStep: 1, tool: 'pwsh', charsBefore: 4000, freedTokens: 700 },
    ],
  })
  assert.ok(on.includes('本会话覆盖了补丁默认值'), on)
  assert.ok(on.includes('手动锁定 1 条、恢复保护 0 个工具调用'), on)
  assert.ok(on.includes('#41 · 原 turn 2 → 清理时 turn/step 未知（旧记录未记） · read · 12000 chars ≈1800 tok'), on)
  assert.ok(on.includes('#42 · 原 turn 2 → 清理时 turn 3 step 1 · pwsh · 4000 chars ≈700 tok'), on)
  assert.ok(on.includes('/ctxmgr auto preview'), on)
  assert.ok(on.includes('豁免 skill, write, edit, task'), on)
})

test('formatAutoPreview: lists candidates with seq/tool/size and explains an empty plan', () => {
  const config = autoPruneConfig({})
  const empty = formatAutoPreview({ targetMaxTurn: 1, candidates: [] }, config)
  assert.ok(empty.includes('下一轮没有符合条件的工具结果'), empty)
  const plan = {
    targetMaxTurn: 1,
    candidates: Array.from({ length: 17 }, (_, i) => ({
      seq: i + 1, turn: 1, tool: 'read', charsBefore: 2000, freedTokens: 450,
    })),
  }
  const out = formatAutoPreview(plan, config)
  assert.ok(out.includes('符合条件的候选共 17 条'), out)
  assert.ok(out.includes('单次请求最多清理 40 条') === false, '17 items fit in one 40-item pass')
  assert.ok(out.includes('下一轮请求将清理这 17 条'), out)
  assert.ok(out.includes('#1 turn 1 · read · 原文 2000 字 → 约省 450 tok'), out)
  assert.ok(out.includes('…另 2 条本轮候选未展开'), out)
  assert.ok(out.includes('预览不改动任何内容'), out)
  // With more than one pass's capacity, the preview says so instead of promising 150 in one turn.
  const bigPlan = { targetMaxTurn: 1, candidates: Array.from({ length: 50 }, (_, i) => ({ seq: i + 1, turn: 1, tool: 'read', charsBefore: 2000, freedTokens: 450 })) }
  const bigOut = formatAutoPreview(bigPlan, config)
  assert.ok(bigOut.includes('单次请求最多清理 40 条（剩余 10 条后续分批处理）'), bigOut)
})

test('autoRuleSummary: reports the active rules compactly', () => {
  const summary = autoRuleSummary(autoPruneConfig({}))
  assert.equal(summary, '保留最近 1 轮 · ≥1000 字 · 错误结果保留 · 豁免 skill, write, edit, task')
  const noExcluded = autoRuleSummary(autoPruneConfig({ autoPrune: { excludedTools: [], preserveErrors: false, keepRecentTurns: 2, minChars: 500 } }))
  assert.equal(noExcluded, '保留最近 2 轮 · ≥500 字 · 错误结果也清 · 无豁免工具')
})

test('formatBatches: auto-prune rows are labelled in tool results, not messages', () => {
  const out = formatBatches([{
    recordSeq: 300,
    batchId: 'auto1234bbbb2222',
    op: 'auto-prune',
    seqs: [10, 11],
    tombstoneSeqs: [20, 21],
    count: 2,
    estimatedFreedTokens: 900,
    result: 'applied',
  }])
  assert.ok(out.includes('auto1234 · auto-prune · 2 条工具结果 · ≈900 tok · 成功'), out)
})
