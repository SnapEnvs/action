import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { auditPreview } from '../lighthouse/runner.mjs'

test('real Chrome audits two private pages and keeps the cookie off other origins', async (t) => {
  const applicationCookie = 'SNAPENVS_PREVIEW=snft_' + 'x'.repeat(43)
  const requests = []
  const thirdParty = []
  const server = createServer((req, res) => {
    if (req.headers.host.startsWith('localhost:')) {
      thirdParty.push(req.headers.cookie)
      res.writeHead(200, { 'Content-Type': 'text/css' }).end('p {color: black}')
      return
    }
    if (req.headers.cookie !== applicationCookie) return res.writeHead(403).end('Private')
    requests.push(req.url)
    if (req.url === '/robots.txt')
      return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('User-agent: *\nAllow: /')
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
      <html lang="en"><head><title>Private example</title>
      <meta name="viewport" content="width=device-width, initial-scale=1">
      <meta name="description" content="Private example page">
      <link rel="stylesheet" href="http://localhost:${server.address().port}/example.css">
      </head><body><main><h1>Example</h1><p>Private page</p></main></body></html>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const routes = ['/', '/checkout']
  const report = await auditPreview({
    previewUrl: 'http://127.0.0.1:' + server.address().port,
    applicationCookie,
    routes,
  })
  assert.deepEqual(
    report.pages.map((p) => p.route),
    routes,
  )
  assert.ok(thirdParty.length >= 2 && thirdParty.every((cookie) => !cookie))
  for (const { route, scores } of report.pages) {
    assert.ok(requests.includes(route))
    assert.deepEqual(Object.keys(scores), ['performance', 'accessibility', 'seo', 'bestPractices'])
    for (const score of Object.values(scores))
      assert.ok(Number.isInteger(score) && score >= 0 && score <= 100)
    t.diagnostic(JSON.stringify({ route, scores }))
  }
  assert.ok(!JSON.stringify(report).includes('snft_'))
})
