import test from 'node:test'
import assert from 'node:assert/strict'

const {
  CLEANUP_STRATEGIES,
  CLEANUP_STRATEGY_LABELS,
  buildCleanupGroups,
  formatCleanupPlan,
  formatCleanupRecommendations,
  itemsFromSurface,
  pendingRecallCards,
  planClean,
  planDeletion,
  planGroupedClean,
  recommendCleanup,
} = await import(new URL('../core.js', import.meta.url).href)

const text = (chars) => [{ type: 'text', text: 'x'.repeat(chars) }]
const ev = (seq, type, turn, data, extra = {}) => ({
  seq,
  type,
  time: 1700000000000 + seq,
  data: { turn, step: 0, ...data },
  surfaceOp: 'append',
  ...extra,
})
const user = (seq, turn, chars) => ev(seq, 'user/message', turn, {
  id: `u${seq}`,
  role: 'user',
  content: text(chars),
  source: { kind: 'user' },
})
const asst = (seq, turn, chars, blocks = undefined) => ev(seq, 'assistant/message', turn, {
  message: {
    id: `a${seq}`,
    role: 'assistant',
    content: blocks ?? text(chars),
    source: {},
  },
})
const call = (name, id, args) => ({
  type: 'tool-call',
  id,
  name,
  arguments: typeof args === 'string' ? args : JSON.stringify(args),
})
const asstCalls = (seq, turn, calls, extraBlocks = []) => asst(seq, turn, 0, [...extraBlocks, ...calls])
const tool = (seq, turn, chars, callId) => ev(seq, 'tool/result', turn, {
  message: {
    id: `t${seq}`,
    role: 'tool',
    content: text(chars),
    toolCallId: callId,
    source: {},
  },
})
const tokensOf = (items, seqs) => {
  const bySeq = new Map(items.map((item) => [item.seq, item.tokens ?? 0]))
  return seqs.reduce((sum, seq) => sum + (bySeq.get(seq) ?? 0), 0)
}
const snapshot = (value) => JSON.parse(JSON.stringify(value))

// ------------------------------------------------------------ buildCleanupGroups

test('buildCleanupGroups: a parallel assistant call and all its results form one group', () => {
  const events = [
    user(1, 0, 40),
    asstCalls(2, 1, [
      call('read', 'c1', { file_path: 'src/a.js' }),
      call('read', 'c2', { file_path: 'src/b.js' }),
    ]),
    tool(3, 1, 400, 'c1'),
    tool(4, 1, 400, 'c2'),
    asst(5, 2, 80),
    user(6, 2, 40),
    asst(7, 2, 40),
  ]
  const items = itemsFromSurface(events)
  const built = buildCleanupGroups(events, items, { protectRecent: 2 })
  const group = built.groups.find((entry) => entry.seqs.includes(2))
  assert.ok(group, 'assistant #2 is grouped')
  assert.deepEqual(group.seqs, [2, 3, 4], 'assistant + both parallel results, in surface order')
  assert.deepEqual(group.targetSeqs, [2], 'one target covers the whole parallel call')
  assert.equal(group.seq, 2, 'representative seq is the first target')
  assert.equal(group.count, 3)
  assert.equal(group.tokens, tokensOf(items, [2, 3, 4]), 'unique sum over every member once')
  assert.equal(group.freedTokens, group.tokens)
  assert.deepEqual(group.roles, { assistant: 1, tool: 2 })
  assert.deepEqual(group.runs, [{ startSeq: 2, endSeq: 4, seqs: [2, 3, 4] }])
  assert.equal(group.tombstones, 1)
  assert.equal(group.eligible, true)
  assert.deepEqual(group.blocks, [])
  assert.deepEqual(group.members.map((member) => member.seq), [2, 3, 4])
  assert.ok(group.members.every((member) => Number.isSafeInteger(member.tokens)))
  assert.equal(group.span.startSeq, 2)
  assert.equal(group.span.endSeq, 4)
  assert.equal(group.firstIndex, 1)
  assert.equal(group.lastIndex, 3)
  assert.equal(typeof group.preview, 'string')
  // The representative alone reproduces the full effect through the legacy planner.
  const direct = planDeletion(events, group.seq)
  assert.deepEqual(direct.indices.map((index) => events[index].seq), group.seqs)
  // No user item is ever part of a group.
  for (const entry of built.groups) {
    for (const seq of entry.seqs) assert.ok(![1, 6].includes(seq), `user #${seq} never grouped`)
  }
})

test('buildCleanupGroups: old planClean selected a single item, then planDeletion widened it into a protected recent result', () => {
  const events = [
    user(1, 0, 40),
    asstCalls(2, 1, [call('read', 'c1', { file_path: 'src/a.js' })], [{ type: 'text', text: 'y'.repeat(400) }]),
    user(3, 1, 40),
    asst(4, 2, 400),
    user(5, 2, 40),
    tool(6, 2, 800, 'c1'), // recent tail, but still linked to assistant #2
  ]
  const items = itemsFromSurface(events)
  // Legacy behavior, kept intact: single-item selection misses the later expansion.
  const legacy = planClean(items, 100000, { protectRecent: 2 })
  assert.ok(legacy.chosen.includes(2), 'legacy planClean picks assistant #2')
  const widened = planDeletion(events, 2)
  assert.ok(widened.indices.map((index) => events[index].seq).includes(6), 'planDeletion widens into recent #6')
  // New grouped planner: the whole group is blocked, never selected then widened.
  const built = buildCleanupGroups(events, items, { protectRecent: 2 })
  const group = built.groups.find((entry) => entry.seqs.includes(2))
  assert.deepEqual(group.seqs, [2, 6])
  assert.equal(group.eligible, false)
  const recentBlock = group.blocks.find((block) => block.code === 'recent')
  assert.ok(recentBlock)
  assert.deepEqual(recentBlock.seqs, [6])
  assert.ok(recentBlock.message.includes('#6'))
  const plan = planGroupedClean(events, items, { targetTokens: 100000, protectRecent: 2, minCandidateTokens: 100 })
  assert.ok(!plan.chosen.includes(2), 'the expanded target #2 is never selected')
  assert.ok(!plan.seqs.includes(2) && !plan.seqs.includes(6), 'neither the assistant nor its recent result is planned')
  assert.ok(plan.blocked.some((entry) => entry.seqs.includes(2) && entry.blocks.some((block) => block.code === 'recent')))
  assert.equal(plan.estimatedFreedTokens, tokensOf(items, plan.seqs), 'only fully eligible groups are metered')
  assert.equal(plan.meetsTarget, false)
})

test('buildCleanupGroups: pinning any member blocks the whole group (result or assistant)', () => {
  const events = [
    user(1, 0, 40),
    asstCalls(2, 1, [call('read', 'c1', { file_path: 'src/a.js' })], [{ type: 'text', text: 'y'.repeat(400) }]),
    tool(3, 1, 800, 'c1'),
    asst(4, 2, 80),
    user(5, 2, 40),
    asst(6, 2, 40),
    asst(7, 2, 40),
  ]
  const items = itemsFromSurface(events)
  for (const pinnedSeq of [2, 3]) {
    const built = buildCleanupGroups(events, items, { protectRecent: 2, pinnedSeqs: [pinnedSeq] })
    const group = built.groups.find((entry) => entry.seqs.includes(2))
    assert.equal(group.eligible, false, `pinning #${pinnedSeq} blocks its group`)
    const pinnedBlock = group.blocks.find((block) => block.code === 'pinned')
    assert.ok(pinnedBlock)
    assert.deepEqual(pinnedBlock.seqs, [pinnedSeq])
    assert.ok(built.protectedSeqs.pinned.includes(pinnedSeq))
    const plan = planGroupedClean(events, items, {
      targetTokens: 100000,
      protectRecent: 2,
      pinnedSeqs: new Set([pinnedSeq]),
    })
    assert.ok(!plan.seqs.includes(2) && !plan.seqs.includes(3), 'no seq of a pinned group is planned')
    assert.ok(plan.groups.every((entry) => !entry.seqs.includes(pinnedSeq)))
    assert.ok(plan.blocked.some((entry) => entry.seqs.includes(2)))
  }
  // Pinning an unrelated seq does not block this group.
  const free = buildCleanupGroups(events, items, { protectRecent: 2, pinnedSeqs: [4] })
  assert.equal(free.groups.find((entry) => entry.seqs.includes(2)).eligible, true)
  assert.equal(free.groups.find((entry) => entry.seqs.includes(4)).eligible, false)
})

test('buildCleanupGroups: minCandidateTokens is applied to the unique group total, not each member', () => {
  const events = [
    user(1, 0, 40),
    asstCalls(2, 1, [
      call('read', 'c1', { file_path: 'src/a.js' }),
      call('read', 'c2', { file_path: 'src/b.js' }),
    ]),
    tool(3, 1, 160, 'c1'),
    tool(4, 1, 160, 'c2'),
    asst(5, 1, 30), // 38 tokens
    user(6, 2, 40),
    asst(7, 2, 40),
    asst(8, 2, 40),
  ]
  const items = itemsFromSurface(events)
  const built = buildCleanupGroups(events, items, { protectRecent: 2, minCandidateTokens: 100 })
  const toolGroup = built.groups.find((entry) => entry.seqs.includes(2))
  assert.ok(toolGroup.tokens >= 100, `tool group totals ${toolGroup.tokens}`)
  assert.ok(toolGroup.members.every((member) => member.tokens < 100), 'each member alone is below 100')
  assert.equal(toolGroup.eligible, true, 'a group over the threshold is eligible even when no member alone is')
  const small = built.groups.find((entry) => entry.seqs.includes(5))
  assert.equal(small.eligible, false)
  assert.ok(small.blocks.some((block) => block.code === 'below-min-tokens'))
  const withThreshold = buildCleanupGroups(events, items, { protectRecent: 2, minCandidateTokens: toolGroup.tokens + 1 })
  assert.equal(withThreshold.groups.find((entry) => entry.seqs.includes(2)).eligible, false)
})

test('buildCleanupGroups: a chain of shared call ids is one group with ordered targets that cover it exactly', () => {
  const events = [
    asstCalls(1, 0, [call('read', 'c1', { n: 1 }), call('read', 'c2', { n: 2 })]),
    tool(2, 0, 80, 'c1'),
    tool(3, 0, 80, 'c2'),
    asstCalls(4, 0, [call('read', 'c2', { n: 2 }), call('read', 'c3', { n: 3 })]),
    tool(5, 0, 80, 'c3'),
    asstCalls(6, 0, [call('read', 'c3', { n: 3 }), call('read', 'c4', { n: 4 })]),
    tool(7, 0, 80, 'c4'),
    user(8, 1, 40),
    asst(9, 1, 40),
  ]
  const items = itemsFromSurface(events)
  const built = buildCleanupGroups(events, items, { protectRecent: 2 })
  const group = built.groups.find((entry) => entry.seqs.includes(1))
  assert.deepEqual(group.seqs, [1, 2, 3, 4, 5, 6, 7], 'the whole chain is one indivisible group')
  assert.ok(group.targetSeqs.length > 1, 'no single planDeletion closure covers the chain')
  assert.equal(group.seq, group.targetSeqs[0])
  assert.equal(group.eligible, true)
  assert.ok(group.targetSeqs.includes(3), 'the middle result closure is picked first')
  // Execute the target order against the live surface, re-planning each time.
  let live = events.slice()
  const removed = []
  for (const target of group.targetSeqs) {
    const deletion = planDeletion(live, target)
    assert.equal(deletion.ok, true, `target #${target} is deletable when its turn comes`)
    const seqs = deletion.indices.map((index) => live[index].seq)
    removed.push(...seqs)
    live = live.filter((event, index) => !deletion.indices.includes(index))
  }
  assert.deepEqual(removed.slice().sort((a, b) => a - b), group.seqs, 'targets cover exactly the group, once each')
  assert.ok(live.every((event) => ![1, 2, 3, 4, 5, 6, 7].includes(event.seq)))
  assert.deepEqual(live.map((event) => event.seq), [8, 9], 'protected tail survives')
})

// ------------------------------------------------------------ planGroupedClean

test('planGroupedClean: space / balanced / cache order and the default space strategy', () => {
  assert.deepEqual([...CLEANUP_STRATEGIES], ['space', 'balanced', 'cache'])
  assert.deepEqual(CLEANUP_STRATEGY_LABELS, { space: '空间优先', balanced: '均衡', cache: '缓存优先' })
  // Assistant texts only: tokens are 1000, 100, 300, 200 in surface order.
  const events = [asst(1, 0, 3968), asst(2, 0, 368), asst(3, 0, 1168), asst(4, 0, 768)]
  const items = itemsFromSurface(events)
  assert.deepEqual(items.map((item) => item.tokens), [1000, 100, 300, 200])
  const options = { protectRecent: 0, minCandidateTokens: 100 }
  const space = planGroupedClean(events, items, { ...options, targetTokens: 100000, strategy: 'space' })
  assert.deepEqual(space.chosen, [1, 3, 4, 2], 'space: biggest tokens first')
  const balanced = planGroupedClean(events, items, { ...options, targetTokens: 100000, strategy: 'balanced' })
  // density rank: #1=1,#3=2,#4=3,#2=4; position rank: #4=1,#3=2,#2=3,#1=4
  // rank sums: #3=4,#4=4,#1=5,#2=7; tie #3 before #4 by density.
  assert.deepEqual(balanced.chosen, [3, 4, 1, 2], 'balanced: density rank + tail-position rank')
  const cache = planGroupedClean(events, items, { ...options, targetTokens: 100000, strategy: 'cache' })
  assert.deepEqual(cache.chosen, [4, 3, 2, 1], 'cache: latest surface position first')
  const fallback = planGroupedClean(events, items, { ...options, targetTokens: 1, strategy: 'nonsense' })
  assert.equal(fallback.strategy, 'space', 'unknown strategy falls back to default space')
  assert.equal(fallback.strategyLabel, '空间优先')
  const defaulted = planGroupedClean(events, items, { ...options, targetTokens: 1 })
  assert.equal(defaulted.strategy, 'space', 'default strategy is space')
  assert.deepEqual(defaulted.chosen, [1])
})

test('planGroupedClean: cache orders by surface index, not by seq value (a restored event can carry a larger seq early)', () => {
  // Surface order is [30, 10, 40, 50, 60]; seq 10 sits after seq 30.
  // protectRecent: 2 protects the last two visible items (#50, #60).
  const events = [asst(30, 0, 400), asst(10, 0, 800), user(40, 1, 40), asst(50, 1, 40), asst(60, 1, 40)]
  const items = itemsFromSurface(events)
  assert.deepEqual(items.map((item) => item.seq), [30, 10, 40, 50, 60])
  const options = { protectRecent: 2, minCandidateTokens: 100, strategy: 'cache' }
  const one = planGroupedClean(events, items, { ...options, targetTokens: 1 })
  assert.deepEqual(one.chosen, [10], 'cache picks the group later on the surface (#10 at index 1), not the larger seq #30')
  assert.deepEqual(one.seqs, [10])
  assert.equal(one.impact.firstSeq, 10)
  assert.equal(one.impact.cachePrefixItems, 1, 'the unchanged prefix is #30')
  assert.equal(one.impact.cachePrefixTokens, tokensOf(items, [30]))
  assert.equal(one.impact.cacheInvalidatedTokens, one.totalTokens - tokensOf(items, [30]))
  const all = planGroupedClean(events, items, { ...options, targetTokens: 100000 })
  assert.deepEqual(all.chosen, [10, 30], 'tail-first against surface positions')
  assert.deepEqual(all.seqs, [30, 10], 'plan.seqs stays in surface order, not numeric order')
  assert.equal(all.impact.firstSeq, 30)
  assert.equal(all.impact.cachePrefixItems, 0)
  // A restored (larger) seq at an early surface index must rank as early for balanced too.
  const balanced = planGroupedClean(events, items, { ...options, strategy: 'balanced', targetTokens: 1 })
  assert.equal(balanced.chosen.length, 1)
  assert.ok([10, 30].includes(balanced.chosen[0]))
})

test('planGroupedClean: stops at budget / maxGroups, meets target only when the unique total reaches it', () => {
  const events = [
    user(1, 0, 40),
    asstCalls(2, 1, [call('read', 'c1', { file_path: 'a' }), call('read', 'c2', { file_path: 'b' })]),
    tool(3, 1, 400, 'c1'),
    tool(4, 1, 400, 'c2'),
    asst(5, 2, 400),
    user(6, 2, 40),
    asst(7, 2, 40),
    asst(8, 2, 40),
  ]
  const items = itemsFromSurface(events)
  const options = { protectRecent: 2, minCandidateTokens: 100 }
  const built = buildCleanupGroups(events, items, options)
  const toolGroup = built.groups.find((entry) => entry.seqs.includes(2))
  const textGroup = built.groups.find((entry) => entry.seqs.includes(5))
  assert.ok(toolGroup.tokens > textGroup.tokens)
  const before = snapshot({ events, items })
  const one = planGroupedClean(events, items, { ...options, targetTokens: 1 })
  assert.deepEqual(one.chosen, [2], 'space picks the largest group first')
  assert.deepEqual(one.groups.map((entry) => entry.seq), [2])
  assert.deepEqual(one.seqs, [2, 3, 4])
  assert.equal(one.count, 3)
  assert.equal(one.groupCount, 1)
  assert.equal(one.estimatedFreedTokens, toolGroup.tokens, 'unique sum, not per-item double count')
  assert.deepEqual(one.pricing, [2, 3, 4].map((seq) => ({ seq, tokens: tokensOf(items, [seq]) })))
  assert.equal(one.pricing.reduce((sum, entry) => sum + entry.tokens, 0), one.estimatedFreedTokens)
  assert.equal(one.remainingTokens, one.totalTokens - one.estimatedFreedTokens)
  assert.equal(one.meetsTarget, true)
  assert.equal(one.impact.affectedTokens, one.estimatedFreedTokens)
  assert.deepEqual(one.impact.seqs, [2, 3, 4])
  assert.equal(one.impact.firstSeq, 2)
  assert.equal(one.impact.lastSeq, 4)
  assert.equal(one.impact.tombstones, 1)
  assert.deepEqual(one.impact.runs, [{ startSeq: 2, endSeq: 4, seqs: [2, 3, 4] }])
  assert.deepEqual(one.impact.turns, [1])
  assert.equal(one.impact.turnCount, 1)

  const both = planGroupedClean(events, items, { ...options, targetTokens: 100000 })
  assert.deepEqual(both.chosen, [2, 5], 'both groups in selection order')
  assert.deepEqual(both.seqs, [2, 3, 4, 5])
  assert.equal(both.count, 4)
  assert.equal(both.groupCount, 2)
  assert.equal(both.estimatedFreedTokens, toolGroup.tokens + textGroup.tokens)
  assert.equal(both.meetsTarget, false)
  assert.deepEqual(both.runs, [{ startSeq: 2, endSeq: 5, seqs: [2, 3, 4, 5] }], 'adjacent groups merge into one run')
  assert.equal(both.impact.tombstones, 1)

  const capped = planGroupedClean(events, items, { ...options, targetTokens: 100000, maxGroups: 1 })
  assert.deepEqual(capped.chosen, [2])
  assert.equal(capped.groupCount, 1)
  assert.equal(capped.meetsTarget, false)
  const zero = planGroupedClean(events, items, { ...options, targetTokens: 100000, maxGroups: 0 })
  assert.deepEqual(zero.chosen, [])
  assert.equal(zero.meetsTarget, false)
  const noBudget = planGroupedClean(events, items, { ...options, targetTokens: 0 })
  assert.deepEqual(noBudget.chosen, [])
  assert.equal(noBudget.meetsTarget, true)
  assert.equal(noBudget.impact.cachePrefixItems, items.length, 'no change keeps the whole surface as prefix')
  assert.equal(noBudget.impact.cachePrefixTokens, noBudget.totalTokens)

  assert.deepEqual(snapshot({ events, items }), before, 'planner never mutates events or items')
})

test('planGroupedClean: pinned and protected groups are excluded from chosen and reported in blocked', () => {
  const events = [
    user(1, 0, 40),
    asstCalls(2, 1, [call('read', 'c1', { file_path: 'a' })]),
    tool(3, 1, 800, 'c1'),
    asst(4, 2, 400),
    user(5, 2, 40),
    asst(6, 2, 40),
    asst(7, 2, 40),
  ]
  const items = itemsFromSurface(events)
  const pinned = [3]
  const pinnedBefore = pinned.slice()
  const plan = planGroupedClean(events, items, {
    targetTokens: 100000,
    protectRecent: 2,
    pinnedSeqs: pinned,
    minCandidateTokens: 100,
  })
  assert.deepEqual(pinned, pinnedBefore, 'pinnedSeqs option is not mutated')
  assert.ok(!plan.seqs.includes(2) && !plan.seqs.includes(3), 'pinned tool result keeps its assistant out')
  assert.ok(plan.groups.every((entry) => !entry.seqs.includes(3)))
  assert.ok(plan.chosen.includes(4), 'other eligible groups are still selectable')
  const blocked = plan.blocked.find((entry) => entry.seqs.includes(2))
  assert.ok(blocked)
  assert.ok(blocked.blocks.some((block) => block.code === 'pinned' && block.seqs.includes(3)))
  assert.deepEqual(plan.protection, { protectRecent: 2, pinnedSeqs: [3], minCandidateTokens: 100 })
  // Every selected seq is unique across groups and totals match exactly.
  const flattened = plan.groups.flatMap((group) => group.seqs)
  assert.equal(new Set(flattened).size, flattened.length, 'selected groups never overlap')
  assert.deepEqual(plan.seqs.slice().sort((a, b) => a - b), flattened.slice().sort((a, b) => a - b))
  assert.equal(plan.estimatedFreedTokens, tokensOf(items, plan.seqs))
})

test('buildCleanupGroups: empty or malformed input is reported, not thrown', () => {
  assert.deepEqual(buildCleanupGroups([], []).groups, [])
  assert.deepEqual(planGroupedClean([], []).chosen, [])
  assert.deepEqual(planGroupedClean(undefined, undefined, { targetTokens: 100 }).seqs, [])
  const noAssistants = [user(1, 0, 40), user(2, 1, 40)]
  const items = itemsFromSurface(noAssistants)
  const plan = planGroupedClean(noAssistants, items, { targetTokens: 100 })
  assert.deepEqual(plan.chosen, [])
  assert.equal(plan.totalTokens, tokensOf(items, [1, 2]))
  assert.ok(formatCleanupPlan(plan).includes('没有可选的清理组'))
})

// ------------------------------------------------------------ recommendCleanup

test('recommendCleanup: exact duplicate tool calls suggest the older group only, with an explainable reason', () => {
  const args = { file_path: 'src/a.js', offset: 0, limit: 50 }
  const events = [
    user(1, 0, 40),
    asstCalls(2, 0, [call('read', 'c1', args)]),
    tool(3, 0, 400, 'c1'),
    user(4, 1, 40),
    asstCalls(5, 1, [call('read', 'c2', args)]),
    tool(6, 1, 400, 'c2'),
    user(7, 2, 40),
    asst(8, 2, 40),
    asst(9, 2, 40),
  ]
  const items = itemsFromSurface(events)
  const before = snapshot({ events, items })
  const result = recommendCleanup(events, items)
  assert.equal(result.readOnly, true)
  assert.equal(result.count, 1)
  assert.equal(result.groupCount, 1)
  assert.equal(result.rules.duplicateToolCall, 1)
  assert.equal(result.rules.duplicateText, 0)
  assert.equal(result.rules.sameFileCoverage, 0)
  const hint = result.hints[0]
  assert.equal(hint.rule, 'duplicate-tool-call')
  assert.equal(hint.label, '完全相同的工具调用')
  assert.equal(hint.targetSeq, 2, 'older call')
  assert.equal(hint.keepSeq, 5, 'newer call kept')
  assert.deepEqual(hint.seqs, [2, 3], 'full unique impact of the older group')
  assert.equal(hint.seq, 2)
  assert.equal(hint.tokens, tokensOf(items, [2, 3]))
  assert.equal(hint.freedTokens, hint.tokens)
  assert.equal(hint.count, 2)
  assert.equal(hint.autoDelete, false, 'hints never auto-delete')
  assert.ok(hint.reason.includes('#2') && hint.reason.includes('#5'))
  assert.ok(hint.reason.includes('read'))
  assert.ok(hint.reason.includes('完全相同'))
  assert.deepEqual(hint.relatedSeqs, [5])
  assert.ok(!('alsoRules' in hint), 'identical args are handled by the duplicate-call rule only')
  assert.deepEqual(result.recommendedSeqs, [2])
  assert.deepEqual(result.seqs, [2, 3])
  assert.equal(result.estimatedFreedTokens, hint.tokens)
  assert.deepEqual(snapshot({ events, items }), before, 'recommendCleanup never mutates inputs')
  // Args as different JSON text are not "exactly identical": no duplicate-call
  // hint, while the same-file coverage rule can still fire on the same range.
  const events2 = events.map((event) => {
    if (event.seq !== 5) return event
    return asstCalls(5, 1, [call('read', 'c2', JSON.stringify({ limit: 50, offset: 0, file_path: 'src/a.js' }))])
  })
  const reordered = recommendCleanup(events2, itemsFromSurface(events2))
  assert.equal(reordered.rules.duplicateToolCall, 0, 'argument text differs, so the calls are not exact duplicates')
  assert.equal(reordered.rules.sameFileCoverage, 1, 'same file and same range still counts as covered by the newer read')
  assert.equal(reordered.hints[0].rule, 'same-file-coverage')
})

test('recommendCleanup: same tool name+args with different outputs is not an exact duplicate', () => {
  const events = [
    asstCalls(1, 0, [call('run', 'c1', { cmd: 'status' })]),
    tool(2, 0, 200, 'c1'),
    asstCalls(3, 0, [call('run', 'c2', { cmd: 'status' })]),
    tool(4, 0, 240, 'c2'), // same name+args, different result body
  ]
  const items = itemsFromSurface(events)
  const different = recommendCleanup(events, items, { protectRecent: 0 })
  assert.equal(different.rules.duplicateToolCall, 0, 'output must match as well as name and arguments')
  assert.equal(different.count, 0)
  assert.equal(different.estimatedFreedTokens, 0)
  // Positive control: with the output body equal too, the pair is an exact repeat.
  const sameOutput = [
    asstCalls(1, 0, [call('run', 'c1', { cmd: 'status' })]),
    tool(2, 0, 200, 'c1'),
    asstCalls(3, 0, [call('run', 'c2', { cmd: 'status' })]),
    tool(4, 0, 200, 'c2'),
  ]
  const same = recommendCleanup(sameOutput, itemsFromSurface(sameOutput), { protectRecent: 0 })
  assert.equal(same.rules.duplicateToolCall, 1)
  assert.equal(same.hints[0].targetSeq, 1)
  assert.equal(same.hints[0].keepSeq, 3)
  assert.ok(same.hints[0].reason.includes('参数与输出一致'), same.hints[0].reason)
  // A call whose result is missing cannot prove identical output.
  const missingOutput = [
    asstCalls(1, 0, [call('run', 'c1', { cmd: 'status' })]),
    asstCalls(3, 0, [call('run', 'c2', { cmd: 'status' })]),
    tool(4, 0, 200, 'c2'),
  ]
  assert.equal(recommendCleanup(missingOutput, itemsFromSurface(missingOutput), { protectRecent: 0 }).rules.duplicateToolCall, 0)
})

test('recommendCleanup: same-file coverage stays independent when same-args reads return different outputs', () => {
  const args = { file_path: 'src/a.js', offset: 0, limit: 50 }
  const events = [
    asstCalls(1, 0, [call('read', 'c1', args)]),
    tool(2, 0, 200, 'c1'),
    asstCalls(3, 0, [call('read', 'c2', args)]),
    tool(4, 0, 240, 'c2'), // same call args, but the file content changed
  ]
  const items = itemsFromSurface(events)
  const result = recommendCleanup(events, items, { protectRecent: 0 })
  assert.equal(result.rules.duplicateToolCall, 0, 'different outputs are not exact duplicates')
  assert.equal(result.rules.sameFileCoverage, 1, 'the stale earlier read is still a same-file hint')
  assert.equal(result.count, 1)
  assert.equal(result.hints[0].rule, 'same-file-coverage')
  assert.equal(result.hints[0].targetSeq, 2)
  assert.equal(result.hints[0].keepSeq, 4)
  assert.equal(result.hints[0].autoDelete, false)
  assert.ok(!('alsoRules' in result.hints[0]), 'only the independent same-file rule applies')
})

test('recommendCleanup: exact duplicate assistant text suggests the older message; users and different text are ignored', () => {
  const duplicate = 'same assistant answer '.repeat(5)
  const events = [
    asst(1, 0, 0, [{ type: 'text', text: duplicate }]),
    asst(2, 1, 0, [{ type: 'text', text: 'a different answer' }]),
    asst(3, 2, 0, [{ type: 'text', text: duplicate }]),
    user(4, 3, 0),
    asst(5, 4, 0, [{ type: 'text', text: 'short' }]),
    asst(6, 5, 0, [{ type: 'text', text: 'short' }]),
  ]
  events[3] = { ...events[3], data: { ...events[3].data, content: [{ type: 'text', text: duplicate }] } }
  const items = itemsFromSurface(events)
  const result = recommendCleanup(events, items, { protectRecent: 0, minTextChars: 5 })
  assert.equal(result.rules.duplicateText, 2, 'long duplicate and short duplicate both reported')
  const longHint = result.hints.find((hint) => hint.targetSeq === 1)
  assert.ok(longHint)
  assert.equal(longHint.rule, 'duplicate-text')
  assert.equal(longHint.keepSeq, 3)
  assert.equal(longHint.seq, 1)
  assert.ok(longHint.reason.includes('#1') && longHint.reason.includes('#3'))
  assert.ok(longHint.reason.includes('完全相同'))
  assert.equal(longHint.autoDelete, false)
  assert.ok(result.hints.every((hint) => hint.targetSeq !== 4), 'user text is never recommended')
  const filtered = recommendCleanup(events, items, { protectRecent: 0, minTextChars: 1000 })
  assert.equal(filtered.count, 0)
  assert.equal(filtered.estimatedFreedTokens, 0)
})

test('recommendCleanup: same-file coverage requires the same path and a newer range that covers the older one', () => {
  const events = [
    asstCalls(1, 0, [call('read', 'c1', { file_path: 'src/a.js', offset: 0, limit: 50 })]),
    tool(2, 0, 200, 'c1'),
    asstCalls(3, 0, [call('read', 'c2', { file_path: 'src/a.js', offset: 0, limit: 100 })]),
    tool(4, 0, 400, 'c2'),
    asstCalls(5, 0, [call('read', 'c3', { file_path: 'src/b.js', offset: 0, limit: 500 })]),
    tool(6, 0, 400, 'c3'),
    asstCalls(7, 0, [call('read', 'c4', { file_path: 'src/a.js', offset: 10, limit: 10 })]),
    tool(8, 0, 80, 'c4'),
    asstCalls(9, 0, [call('read', 'c5', { file_path: 'src/a.js', offset: 0, limit: 10 })]),
    tool(10, 0, 80, 'c5'),
  ]
  const items = itemsFromSurface(events)
  const result = recommendCleanup(events, items, { protectRecent: 0 })
  assert.equal(result.rules.sameFileCoverage, 1)
  const hint = result.hints[0]
  assert.equal(hint.rule, 'same-file-coverage')
  assert.equal(hint.label, '同文件读取范围被较新读取覆盖')
  assert.equal(hint.targetSeq, 2, 'older read result')
  assert.equal(hint.keepSeq, 4, 'covering newer read result')
  assert.deepEqual(hint.seqs, [1, 2], 'older assistant + its result')
  assert.ok(hint.reason.includes('src/a.js'))
  assert.ok(hint.reason.includes('L0–L99'), hint.reason)
  assert.ok(hint.reason.includes('L0–L49'), hint.reason)
  assert.equal(hint.autoDelete, false)
  // A later full-file read covers an older finite range.
  const fullRead = [
    asstCalls(1, 0, [call('read', 'c1', { file_path: 'src/a.js', offset: 100, limit: 20 })]),
    tool(2, 0, 200, 'c1'),
    asstCalls(3, 0, [call('read', 'c2', { file_path: 'src/a.js' })]),
    tool(4, 0, 500, 'c2'),
  ]
  const fullItems = itemsFromSurface(fullRead)
  const covered = recommendCleanup(fullRead, fullItems, { protectRecent: 0 })
  assert.equal(covered.count, 1)
  assert.equal(covered.hints[0].rule, 'same-file-coverage')
  assert.equal(covered.hints[0].keepSeq, 4)
  assert.ok(covered.hints[0].reason.includes('全文'), covered.hints[0].reason)
  // A partial older read is not covered by a newer full read in reverse.
  const reverse = [
    asstCalls(1, 0, [call('read', 'c1', { file_path: 'src/a.js' })]),
    tool(2, 0, 500, 'c1'),
    asstCalls(3, 0, [call('read', 'c2', { file_path: 'src/a.js', offset: 0, limit: 10 })]),
    tool(4, 0, 80, 'c2'),
  ]
  assert.equal(recommendCleanup(reverse, itemsFromSurface(reverse), { protectRecent: 0 }).count, 0)
  // Backslashes and forward slashes normalize to the same file path.
  const slashes = [
    asstCalls(1, 0, [call('read', 'c1', { file_path: 'src\\a.js', offset: 0, limit: 20 })]),
    tool(2, 0, 200, 'c1'),
    asstCalls(3, 0, [call('read', 'c2', { file_path: './src/a.js', offset: 0, limit: 40 })]),
    tool(4, 0, 400, 'c2'),
  ]
  const normalized = recommendCleanup(slashes, itemsFromSurface(slashes), { protectRecent: 0 })
  assert.equal(normalized.rules.sameFileCoverage, 1, 'path separators normalize')
})

test('recommendCleanup: protected groups disappear, and a group matching several rules is counted once', () => {
  const events = [
    asstCalls(1, 0, [
      call('read', 'c1', { file_path: 'src/a.js', offset: 0, limit: 50 }),
      call('read', 'c2', { file_path: 'src/b.js', offset: 0, limit: 50 }),
    ]),
    tool(2, 0, 200, 'c1'),
    tool(3, 0, 200, 'c2'),
    asstCalls(4, 0, [
      call('read', 'c3', { file_path: 'src/a.js', offset: 0, limit: 50 }),
      call('read', 'c4', { file_path: 'src/b.js', offset: 0, limit: 100 }),
    ]),
    tool(5, 0, 200, 'c3'),
    tool(6, 0, 400, 'c4'),
  ]
  const items = itemsFromSurface(events)
  const before = snapshot({ events, items })
  const result = recommendCleanup(events, items, { protectRecent: 0 })
  assert.equal(result.count, 1, 'the older group yields one hint')
  assert.equal(result.groupCount, 1)
  const hint = result.hints[0]
  assert.equal(hint.rule, 'duplicate-tool-call', 'higher-priority rule is primary')
  assert.deepEqual(hint.alsoRules, ['same-file-coverage'], 'the other rule is still explained')
  assert.deepEqual(hint.seqs, [1, 2, 3])
  assert.equal(result.estimatedFreedTokens, tokensOf(items, [1, 2, 3]), 'group tokens counted once, not once per rule')
  assert.equal(result.estimatedFreedTokens, hint.tokens)
  assert.deepEqual(result.seqs, [1, 2, 3])
  assert.deepEqual(snapshot({ events, items }), before)

  // Pinning any member of the older group removes the hint entirely.
  for (const pinnedSeq of [1, 2, 3]) {
    const pinned = recommendCleanup(events, items, { protectRecent: 0, pinnedSeqs: [pinnedSeq] })
    assert.equal(pinned.count, 0, `pinning #${pinnedSeq} blocks its group`)
    assert.equal(pinned.estimatedFreedTokens, 0)
    assert.equal(pinned.readOnly, true)
  }
  // A large protectRecent window protects the older group as recent.
  const recent = recommendCleanup(events, items, { protectRecent: 6 })
  assert.equal(recent.count, 0)
})

test('recommendCleanup: empty surface yields no hints and formatted output is explicitly read-only', () => {
  const result = recommendCleanup([], [], { protectRecent: 0 })
  assert.deepEqual(result.hints, [])
  assert.equal(result.count, 0)
  assert.equal(result.groupCount, 0)
  assert.equal(result.estimatedFreedTokens, 0)
  assert.equal(result.readOnly, true)
  const out = formatCleanupRecommendations(result)
  assert.ok(out.includes('规则推荐（只读提示，不会自动删除）'))
  assert.ok(out.includes('没有发现可推荐的清理项'))
  assert.ok(out.includes('不会自动删除'))
})

test('formatCleanupRecommendations: lists rule, affected group, reason, and never promises deletion', () => {
  const events = [
    asstCalls(1, 0, [call('read', 'c1', { file_path: 'src/a.js', offset: 0, limit: 20 })]),
    tool(2, 0, 200, 'c1'),
    asstCalls(3, 0, [call('read', 'c2', { file_path: 'src/a.js', offset: 0, limit: 20 })]),
    tool(4, 0, 200, 'c2'),
  ]
  const items = itemsFromSurface(events)
  const result = recommendCleanup(events, items, { protectRecent: 0 })
  assert.equal(result.count, 1)
  const out = formatCleanupRecommendations(result)
  assert.ok(out.includes('规则推荐（只读提示，不会自动删除）'))
  assert.ok(out.includes('发现 1 条提示，涉及 1 组消息'))
  assert.ok(out.includes('完全相同的工具调用'))
  assert.ok(out.includes('代表 #1'))
  assert.ok(out.includes('影响 #1,#2'))
  assert.ok(out.includes(result.hints[0].reason), out)
  assert.ok(out.includes('不会自动删除'))
  assert.ok(out.includes('不会写入任何记录或台账'))
  assert.ok(out.includes('/ctxmgr delete'))
  assert.ok(!out.includes('确认执行'), 'never prints a confirm-execution line')
})

// ------------------------------------------------------------ formatCleanupPlan

test('formatCleanupPlan: previews strategy, groups, unique impact and protection without deleting anything', () => {
  const events = [
    user(1, 0, 40),
    asstCalls(2, 1, [call('read', 'c1', { file_path: 'src/a.js' })]),
    tool(3, 1, 800, 'c1'),
    asst(4, 2, 400),
    user(5, 2, 40),
    asst(6, 2, 40),
    asst(7, 2, 40),
  ]
  const items = itemsFromSurface(events)
  const plan = planGroupedClean(events, items, {
    targetTokens: 1,
    strategy: 'balanced',
    protectRecent: 2,
    pinnedSeqs: [4],
    minCandidateTokens: 100,
  })
  assert.deepEqual(plan.chosen, [2])
  const out = formatCleanupPlan(plan)
  assert.ok(out.includes('清理计划预览（策略：均衡，目标 ≈1 tokens'))
  assert.ok(out.includes('从 1 个候选组里选中 1 组'))
  assert.ok(out.includes('  #2 工具组 2 条（#2,#3）'))
  assert.ok(out.includes('影响范围：最早 #2，最晚 #3'))
  assert.ok(out.includes('将写入 1 段墓碑'))
  assert.ok(out.includes('缓存尾部：保留未变前缀 1 条'))
  assert.ok(out.includes('清理后剩余'))
  assert.ok(out.includes('策略：'))
  assert.ok(out.includes('保护：用户/上下文消息、最近 2 条、固定 #4 不可入选'))
  assert.ok(out.includes('仅预览，未删除任何消息'))
  assert.ok(!out.includes('确认执行'))

  // All protected: explains why nothing is planned.
  const blockedPlan = planGroupedClean(events, items, {
    targetTokens: 1000,
    protectRecent: 2,
    pinnedSeqs: [2, 4],
    minCandidateTokens: 100,
  })
  assert.deepEqual(blockedPlan.chosen, [])
  const blockedOut = formatCleanupPlan(blockedPlan)
  assert.ok(blockedOut.includes('当前没有可选的清理组'))
  assert.ok(blockedOut.includes('含已固定消息'))
  assert.ok(blockedOut.includes('仅预览，未删除任何消息'))
  assert.ok(!blockedOut.includes('确认执行'))

  // Short of target: reports the gap.
  const shortPlan = planGroupedClean(events, items, {
    targetTokens: 100000,
    protectRecent: 2,
    minCandidateTokens: 100,
  })
  assert.equal(shortPlan.meetsTarget, false)
  const shortOut = formatCleanupPlan(shortPlan)
  assert.ok(shortOut.includes('候选组不够'))
  assert.ok(shortOut.includes('离目标还差'))
  assert.ok(shortOut.includes('可放宽阈值/保护条数或换策略'))
})

test('formatCleanupPlan: tolerates a missing plan and never throws', () => {
  assert.equal(typeof formatCleanupPlan(undefined), 'string')
  assert.ok(formatCleanupPlan(undefined).includes('清理计划预览'))
  assert.equal(typeof formatCleanupRecommendations(undefined), 'string')
  assert.ok(formatCleanupRecommendations(undefined).includes('只读提示'))
})

// ------------------------------------------------------------ shared pending op

test('shared pending queue: lighten records use targetSeq/batchId and fold like delete', () => {
  const pending = (seq, op, targetSeq, batchId) => ({
    seq,
    type: 'plugin:context-manager/pending',
    time: 1700000000000 + seq,
    data: batchId === undefined ? { op, targetSeq } : { op, targetSeq, batchId },
  })
  const ack = (seq, pendingSeq) => ({
    seq,
    type: 'plugin:context-manager/ack',
    time: 1700000000000 + seq,
    data: { pendingSeq },
  })
  const records = [
    pending(10, 'lighten', 3, 'b1'),
    pending(11, 'lighten', 4, 'b1'),
    pending(12, 'delete', 5, 'b1'), // same batch, different op: never folded together
    pending(13, 'lighten', 6), // no batchId: its own pending action
  ]
  const result = pendingRecallCards(records)
  const card = result.cards.get(10)
  assert.ok(card, 'a lighten queue record produces a pending card')
  assert.equal(card.phase, 'pending')
  assert.equal(card.op, 'lighten', 'the pending op is preserved for replay/rendering')
  assert.deepEqual(card.targetSeqs, [3, 4], 'same batch + op folds into one card at the head')
  assert.equal(card.count, 2)
  assert.equal(card.batchId, 'b1')
  assert.equal(result.cards.get(12).op, 'delete', 'different op stays separate')
  assert.equal(result.cards.get(13).op, 'lighten')
  assert.equal(result.cards.get(13).batchId, undefined, 'a record without batchId stays its own action')
  const acked = pendingRecallCards([...records, ack(14, 10)])
  assert.equal(acked.cards.get(10), undefined, 'the acknowledged head record no longer owns a card')
  assert.deepEqual(acked.cards.get(11).targetSeqs, [4], 'the surviving target becomes the new group head')
  assert.equal(acked.cards.get(11).count, 1)
})
