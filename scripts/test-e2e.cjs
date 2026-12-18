const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const root = path.resolve(process.argv[2] || 'out/renderer')
const server = http.createServer((req, res) => {
  const name = new URL(req.url, 'http://localhost').pathname
  if (name === '/favicon.ico') return res.writeHead(204).end()
  if (!/^\/(index\.html|assets\/[\w.-]+)$/.test(name)) return res.writeHead(404).end()
  fs.readFile(path.join(root, name), (error, data) => {
    if (error) return res.writeHead(404).end()
    const types = { js: 'text/javascript', css: 'text/css', html: 'text/html', woff2: 'font/woff2' }
    res.setHeader('content-type', types[name.split('.').pop()] || 'application/octet-stream')
    res.end(data)
  })
})
server.listen(0, '127.0.0.1', async () => {
  const env = { ...process.env, PULT_TEST_URL: 'http://127.0.0.1:' + server.address().port + '/index.html' }
  try {
    await Promise.all(['screens', 'workspace', 'jitter'].map(async name => {
      const out = path.resolve(root, '../test/e2e', name)
      fs.mkdirSync(out, { recursive: true })
      const code = await new Promise((resolve, reject) => {
        spawn(process.execPath, ['test/e2e-' + name + '.cjs', out], { env, stdio: 'inherit', timeout: 120000 })
          .once('error', reject).once('close', resolve)
      })
      console.log(name, code)
      if (code !== 0) process.exitCode = 1
    }))
  } finally { server.close() }
})
