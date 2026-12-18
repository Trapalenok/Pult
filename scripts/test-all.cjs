const { spawnSync } = require('node:child_process')
const scripts = require('../package.json').scripts
const failures = []
for (const name of Object.keys(scripts).filter(n => n.startsWith('test:') && n !== 'test:e2e')) {
  const result = spawnSync(process.execPath, [process.env.npm_execpath, 'run', name], {
    stdio: 'inherit', timeout: 120000
  })
  console.log('RESULT', name, result.status)
  if (result.status !== 0) failures.push(name)
}
if (failures.length) {
  console.error('Failed:', ...failures)
  process.exitCode = 1
}
