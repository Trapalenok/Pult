// Run after npm test (three tests rely on the generated CommonJS fixtures).
const { buildSync } = require('esbuild')
const { readdirSync, mkdirSync, copyFileSync } = require('node:fs')
const { resolve, dirname } = require('node:path')
const { spawnSync } = require('node:child_process')
const exe = process.env.PULT_LEGACY_ELECTRON || require(resolve('.build-2012/node_modules/electron'))
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_OVERRIDE_DIST_PATH: dirname(exe) }
const run = args => spawnSync(exe, args, { env, encoding: 'utf8', timeout: 90000 })
const version = run(['-p', 'process.versions.electron']).stdout?.trim()
if (version !== require('../legacy-2012/edition.json').electron) throw new Error('Unexpected Legacy Electron ' + version)
console.log('Electron', version)
const dir = 'out/test/legacy'
mkdirSync(dir + '/fixtures', { recursive: true })
copyFileSync('test/fixtures/dsa-signatures.json', dir + '/fixtures/dsa-signatures.json')
for (const name of readdirSync('test').filter(file => file.endsWith('.mjs'))) {
  const file = 'test/' + name
  const raw = ['config-transfer.mjs', 'monitor.mjs', 'direct-remote.mjs', 'host-management.mjs', 'vm-placement.mjs'].includes(name)
  const outfile = dir + '/' + name
  if (!raw) buildSync({
    entryPoints: [file], outfile, platform: 'node', target: 'node16.17', format: 'esm',
    bundle: true, packages: 'external', alias: { '@shared': resolve('src/shared') }
  })
  const r = run([raw ? file : outfile])
  console.log('LEGACY', name, r.status)
  if (r.status !== 0) {
    console.error(r.error || '', r.stdout, r.stderr)
    process.exitCode = 1
  }
}
