import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAudit } from '../lighthouse/index.mjs'
import { access } from '../functional-test/index.mjs'
import { pageScores, previewCookie, routeUrls } from '../lighthouse/runner.mjs'

const origin = new URL('https://preview.example.test')
const applicationCookie = '__Host-SnapEnvsPreview=snft_' + 'x'.repeat(43)
const grant = { previewUrl: origin.origin, applicationCookie, routes: ['/'] }
const page = {
  route: '/',
  scores: { performance: 87, accessibility: 90, seo: 93, bestPractices: 85 },
}

test('accepts only distinct paths on the preview and host-only test grants', () => {
  assert.deepEqual(
    routeUrls(origin, ['/', '/cart/item-1/']).map((u) => u.pathname),
    ['/', '/cart/item-1/'],
  )
  for (const paths of [
    [],
    ['/', '/'],
    ['//other.test'],
    ['/\\other.test'],
    ['/a/../b'],
    ['/a?q=x'],
    ['/a#token'],
    ['/__snapenvs/redeem'],
    ['/%2f'],
    ['https://other.test'],
    [null],
  ]) {
    assert.throws(() => routeUrls(origin, paths))
  }
  const cookie = previewCookie(origin, applicationCookie)
  assert.equal(cookie.url, origin.href)
  assert.ok(cookie.httpOnly && cookie.secure && !cookie.domain)
  assert.throws(() => previewCookie(origin, applicationCookie + '\n'))
  assert.throws(() =>
    previewCookie(origin, applicationCookie.replace('__Host-SnapEnvsPreview', 'SNAPENVS_PREVIEW')),
  )
})

test('discards private data and rejects redirects, HTTP errors and incomplete scores', () => {
  const lhr = {
    mainDocumentUrl: origin.href,
    finalDisplayedUrl: origin.href,
    audits: { 'http-status-code': { score: 1 }, screenshot: { data: applicationCookie } },
    categories: {
      performance: { score: 0.87 },
      accessibility: { score: 0.9 },
      seo: { score: 0.93 },
      'best-practices': { score: 0.85 },
    },
  }
  assert.deepEqual(pageScores(origin, lhr), page)
  for (const patch of [
    { finalDisplayedUrl: 'https://other.test' },
    { mainDocumentUrl: origin.href + 'login' },
    { runtimeError: { code: 'NO_FCP' } },
    { audits: { 'http-status-code': { score: 0 } } },
    { categories: { ...lhr.categories, seo: { score: null } } },
  ])
    assert.throws(() => pageScores(origin, { ...lhr, ...patch }))
})

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'snapenvs-lighthouse-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = {
    INPUT_PROJECT: 'project',
    INPUT_ATTEMPT: 'attempt',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.actions.githubusercontent.com/oidc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'job-secret',
    GITHUB_STATE: join(dir, 'state'),
    GITHUB_ENV: join(dir, 'env'),
  }
  const requests = []
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, 'error')
    if (url instanceof URL) {
      assert.equal(url.searchParams.get('audience'), 'https://snapenvs.com/functional-tests')
      return Response.json({ value: 'signed-' + requests.length })
    }
    assert.equal(url, 'https://snapenvs.com/api/v1/ci/functional-test/access')
    const body = JSON.parse(options.body)
    assert.equal(body.identity, 'signed-' + requests.length)
    requests.push(body)
    return Response.json(body.release ? { released: true, passed: false } : grant)
  }
  return { requests, env, fetchImpl }
}

test('submits scores on release, respects the server gate and never exports the cookie', async (t) => {
  const { requests, env, fetchImpl } = await fixture(t)
  const passed = await runAudit(env, fetchImpl, async (input) => {
    assert.deepEqual(input, grant)
    return { pages: [page] }
  })
  assert.equal(passed, false)
  assert.equal(requests[0].kind, 'LIGHTHOUSE')
  assert.deepEqual(requests[1], {
    project: 'project',
    attempt: 'attempt',
    identity: 'signed-1',
    release: true,
    kind: 'LIGHTHOUSE',
    lighthouseReport: { pages: [page] },
  })
  assert.equal(await readFile(env.GITHUB_STATE, 'utf8'), 'claimed=true\nclaimed=false\n')
  await assert.rejects(readFile(env.GITHUB_ENV), { code: 'ENOENT' })
})

test('post step can revoke an interrupted audit without a report or the browser session', async (t) => {
  const { requests, env, fetchImpl } = await fixture(t)
  await assert.rejects(
    runAudit(env, fetchImpl, async () => {
      throw new Error('interrupted')
    }),
  )
  assert.equal(await readFile(env.GITHUB_STATE, 'utf8'), 'claimed=true\n')
  await access(true, { ...env, STATE_claimed: 'true' }, fetchImpl)
  assert.deepEqual(requests[1], {
    project: 'project',
    attempt: 'attempt',
    identity: 'signed-1',
    release: true,
  })
})
