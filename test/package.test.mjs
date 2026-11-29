// Package consistency guards: the npm name, the bundle patch row and the
// published file whitelist must agree. Renaming the package (e.g. adding an
// npm scope) without touching cordis.patch.yml silently breaks installs, so
// this file pins them together.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')

test('bundle patch name matches package.json name', () => {
  const match = patch.match(/^\s*name:\s*'([^']+)'\s*$/m)
  assert.ok(match, 'cordis.patch.yml should declare a quoted name')
  assert.equal(match[1], pkg.name, 'patch name must mirror package.json, scope included')
})

test('package identity stays on the scoped release line', () => {
  assert.equal(pkg.name, '@xian-yu-zhao/dsh-context-manager')
  assert.equal(pkg.publishConfig && pkg.publishConfig.access, 'public', 'scoped packages must publish as public')
  assert.equal(pkg.publishConfig && pkg.publishConfig.registry, 'https://registry.npmjs.org/')
})

test('version is plain semver', () => {
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
})

test('files whitelist covers every runtime entry and the entry exists', () => {
  const required = [
    'index.js',
    'client.js',
    'core.js',
    'cordis.patch.yml',
    'icon.svg',
    'docs',
    'README.md',
    'CHANGELOG.md',
    'LICENSE'
  ]
  for (const entry of required) {
    assert.ok(pkg.files.includes(entry), entry + ' is missing from package.json files')
    assert.ok(existsSync(join(root, entry)), entry + ' does not exist on disk')
  }
  assert.ok(pkg.files.includes('locale/*.json'), 'locale/*.json is missing from package.json files')
  assert.ok(
    readdirSync(join(root, 'locale')).some((name) => name.endsWith('.json')),
    'locale/ holds no locale json'
  )
  assert.equal(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch, './cordis.patch.yml')
})
