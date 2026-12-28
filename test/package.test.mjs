// Package consistency guards: the npm name, the bundle patch row, the client
// module loader id, the docs' version references and the published file
// whitelist must agree. Renaming the package (e.g. adding an npm scope)
// without touching cordis.patch.yml or the `__ModuleLoader__.load({ id })`
// silently breaks installs or the client half (that is what happened to the
// 1.8.0 npm tarball), so this file pins them together.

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

test('client module loader id equals the full package name', () => {
  const client = readFileSync(join(root, 'client.js'), 'utf8')
  const load = client.match(/__ModuleLoader__\.load\(\{\s*id:\s*(['"])([^'"]+)\1/)
  assert.ok(load, 'client.js should register through window.__ModuleLoader__.load with a string id')
  assert.equal(load[2], pkg.name, 'loader id must be the full package name, scope included')
})

test('README version line matches package.json', () => {
  const readme = readFileSync(join(root, 'README.md'), 'utf8')
  const match = readme.match(/Version:\s*`([^`]+)`/)
  assert.ok(match, 'README metadata should declare a Version')
  assert.equal(match[1], pkg.version, 'README Version must equal package.json version')
})

test('README.en.md version line and install examples match package.json', () => {
  const readme = readFileSync(join(root, 'README.en.md'), 'utf8')
  const match = readme.match(/Version:\s*`([^`]+)`/)
  assert.ok(match, 'README.en.md metadata should declare a Version')
  assert.equal(match[1], pkg.version, 'README.en.md Version must equal package.json version')
  assert.ok(readme.includes(`@xian-yu-zhao/dsh-context-manager@${pkg.version}`), 'README.en.md install example must use current version')
})

test('CHANGELOG documents the current version', () => {
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
  assert.ok(changelog.includes('## ' + pkg.version), 'CHANGELOG needs a "## ' + pkg.version + '" section')
})

test('files whitelist covers every runtime entry and the entry exists', () => {
  const required = [
    'index.js',
    'client.js',
    'config.js',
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
