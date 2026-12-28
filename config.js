/**
 * Cordis `Config` schema for dsh-context-manager 2.x.
 *
 * The plugin is installed as a `link:` package in the DSH profile, so its real
 * directory sits outside the profile's `node_modules` and none of the Host's
 * packages (`@deepseek-ai/schemastery`, `@deepseek-ai/cordis`, ...) resolve by
 * bare name from here. This module therefore has no static third-party or core
 * import: it asks for `@deepseek-ai/schemastery` at module load, first by bare
 * name (a dev checkout that installed the same package the Host uses, so ESM
 * returns the shared instance) and then from the running Host's own runtime
 * directory, which the packaged Desktop passes as `process.argv[2]` — the same
 * anchor `index.js` already uses for the session-store helpers. Only when
 * neither is reachable does it accept an unscoped `schemastery` package.
 *
 * When no Schemastery implementation can be reached (plain Node, a CLI test,
 * an unusual host) `Config` is exported as `undefined`. Cordis then skips
 * validation and hands the raw patch config to `apply`, which is exactly how
 * 1.x behaved, so the plugin keeps working without a form.
 *
 * Why Schemastery instead of a hand-written Standard Schema: Cordis itself
 * only needs `~standard.validate`, but DSH's visible configuration form and
 * browser-synced values recognise native Schemastery graphs only
 * (`Symbol.for('schemastery')`, `type`, `meta`, `dict`, `toJSON()`), and only
 * top-level `.volatile()` fields take part. The two top-level fields below
 * are therefore volatile as whole values:
 *
 *  - `autoPrune` is a Volatile reference to the complete, defaulted object;
 *  - `syncTranscript` is a Volatile reference to a boolean.
 *
 * At activation `apply` gets these references, not plain values, so it must
 * call `plainConfigOf(config)` before reading them. The same helper also passes
 * ordinary config objects through unchanged (unit tests, hosts without
 * Schemastery, the 1.x fallback).
 *
 * Live updates: a Volatile reference only exposes `get()`; it has no subscribe
 * method. When a volatile-only edit is committed the Loader emits
 * `loader/volatile-update` on this plugin's context with the changed paths
 * (for example `[['autoPrune'], ['syncTranscript']]`) after the references
 * already hold the new immutable snapshots. `ctx.on('loader/volatile-update',
 * handler)` inside `apply` is the supported way to react (re-stamp the
 * syncTranscript session mirror, refresh caches), or simply call
 * `plainConfigOf(config)` again on each use.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AUTO_KEEP_TURNS_LIMIT, AUTO_PRUNE_DEFAULTS } from './core.js'

/** Defaults for the complete plugin config, matching `AUTO_PRUNE_DEFAULTS`. */
export const CONFIG_DEFAULTS = Object.freeze({
  autoPrune: AUTO_PRUNE_DEFAULTS,
  syncTranscript: true,
})

/**
 * Inclusive integer ranges accepted for the numeric auto-prune settings.
 * They mirror `autoPruneConfig()` in core.js; keep both in sync.
 */
export const AUTO_PRUNE_LIMITS = Object.freeze({
  keepRecentTurns: AUTO_KEEP_TURNS_LIMIT,
  minChars: Object.freeze({ min: 1, max: 10_000_000 }),
  placeholderPreviewChars: Object.freeze({ min: 0, max: 2000 }),
})

/** Build the native Schemastery schema from a Schemastery-compatible `Schema`. */
export function createConfigSchema(Schema) {
  if (typeof Schema !== 'function' || typeof Schema.object !== 'function'
    || typeof Schema.boolean !== 'function' || typeof Schema.number !== 'function'
    || typeof Schema.array !== 'function' || typeof Schema.string !== 'function') {
    throw new TypeError('context-manager: createConfigSchema() needs a schemastery-compatible Schema')
  }
  if (typeof Schema.boolean().volatile !== 'function') {
    throw new TypeError('context-manager: createConfigSchema() needs a Schemastery version with .volatile() support')
  }
  const z = Schema
  const integer = (key) => z.number().step(1)
    .min(AUTO_PRUNE_LIMITS[key].min)
    .max(AUTO_PRUNE_LIMITS[key].max)
    .default(AUTO_PRUNE_DEFAULTS[key])

  const autoPrune = z.object({
    enabled: z.boolean()
      .default(AUTO_PRUNE_DEFAULTS.enabled)
      .description('请求前清理旧工具结果。默认开启，可用 /ctxmgr auto on|off 覆盖当前会话。'),
    keepRecentTurns: integer('keepRecentTurns')
      .description('保留最近多少个有工具结果的已结束轮次（纯文字/空轮不占名额）。设为 0 时，刚结束的工具结果在下一次请求也可纳入候选；可用 /ctxmgr auto turns <0-50> 覆盖当前会话。'),
    minChars: integer('minChars')
      .description('只清理文本字符数达到此阈值的工具结果。'),
    preserveErrors: z.boolean()
      .default(AUTO_PRUNE_DEFAULTS.preserveErrors)
      .description('跳过失败或标记为错误的工具结果。'),
    preserveNonText: z.boolean()
      .default(AUTO_PRUNE_DEFAULTS.preserveNonText)
      .description('跳过包含图片等非文本内容的工具结果。'),
    excludedTools: z.array(z.string())
      .default([...AUTO_PRUNE_DEFAULTS.excludedTools])
      .description('不自动清理这些工具的结果。自定义列表替换默认列表。'),
    placeholderPreviewChars: integer('placeholderPreviewChars')
      .description('占位符中保留的原文预览字数；设为 0 不展示预览。'),
  })
    .default({})
    .description('自动清理旧工具结果。未设置的字段使用默认值。')
    .volatile()

  return z.object({
    autoPrune,
    syncTranscript: z.boolean()
      .default(CONFIG_DEFAULTS.syncTranscript)
      .description('让聊天转录跟随模型上下文，隐藏已移出的原行并显示召回卡。默认开启。')
      .volatile(),
  }).description('会话上下文管理：自动清理与转录同步。')
}

/**
 * Unwrap Volatile references (`{ get() }`) produced by Schemastery's volatile
 * schema into plain JSON-shaped values. Plain config objects pass through.
 * @param config the raw or resolved plugin config.
 */
export function plainConfigOf(config) {
  if (config === null || typeof config !== 'object') return config
  if (typeof config.get === 'function') return plainConfigOf(config.get())
  if (Array.isArray(config)) return config.map((item) => plainConfigOf(item))
  return Object.fromEntries(Object.entries(config).map(([key, value]) => [key, plainConfigOf(value)]))
}

/**
 * Load a Schemastery implementation without a declared dependency.
 *
 * Candidate order:
 *  1. bare `@deepseek-ai/schemastery` (a dev checkout with dependencies, so
 *     the Host and the plugin share one ESM module instance);
 *  2. `@deepseek-ai/schemastery` from the Host runtime directory
 *     `process.argv[2]` (packaged Desktop and bundled runtimes);
 *  3. bare unscoped `schemastery` (checkouts that installed the plain package);
 *  4. unscoped `schemastery` from the runtime directory (unscoped layouts).
 * Every attempt is contained: a missing or incompatible candidate just falls
 * through to the next one.
 */
async function loadSchemastery() {
  const runtimeDir = process.argv[2]
  const anchored = typeof runtimeDir === 'string' && runtimeDir.length > 0
  /** @returns the Schema function from one candidate, or undefined. */
  const probe = async (specifier) => {
    try {
      const mod = await import(specifier)
      const Schema = mod.default ?? mod
      return typeof Schema === 'function' ? Schema : undefined
    } catch {
      return undefined
    }
  }
  // 1. The Host's own package, resolved bare (dev checkouts with dependencies).
  const shared = await probe('@deepseek-ai/schemastery')
  if (shared !== undefined) return shared
  // 2. The Host's own package from the packaged runtime directory.
  if (anchored) {
    for (const parts of [
      ['@deepseek-ai', 'schemastery', 'lib', 'index.mjs'],
      ['@deepseek-ai', 'schemastery', 'lib', 'index.cjs'],
    ]) {
      const Schema = await probe(pathToFileURL(join(runtimeDir, 'node_modules', ...parts)).href)
      if (Schema !== undefined) return Schema
    }
  }
  // 3. An unrelated unscoped copy is only a last resort: its volatile behavior
  //    could differ from the Host's Schemastery.
  const plain = await probe('schemastery')
  if (plain !== undefined) return plain
  if (anchored) {
    for (const parts of [
      ['schemastery', 'lib', 'index.mjs'],
      ['schemastery', 'lib', 'index.cjs'],
    ]) {
      const Schema = await probe(pathToFileURL(join(runtimeDir, 'node_modules', ...parts)).href)
      if (Schema !== undefined) return Schema
    }
  }
  return undefined
}

/**
 * The Cordis Config schema, or `undefined` when no Schemastery is reachable
 * (1.x-compatible fallback: raw config reaches `apply` unchanged).
 */
export const Config = await (async () => {
  const Schema = await loadSchemastery()
  if (Schema === undefined) return undefined
  try {
    return createConfigSchema(Schema)
  } catch {
    /* a foreign or partial Schemastery copy must not break plugin loading */
    return undefined
  }
})()
