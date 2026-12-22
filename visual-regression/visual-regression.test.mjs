import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import process from 'node:process'
import test from 'node:test'
import { PNG } from 'pngjs'
import { access } from '../functional-test/index.mjs'
import { compare } from './compare.mjs'
import { publish } from './publish.mjs'

test('ready preview uses the approved base SHA, enforces pixel tolerance and reports before failing', async (t) => {
  const previous = process.cwd()
  const root = await mkdtemp(join(tmpdir(), 'visual-regression-'))
  process.chdir(root)
  t.after(async () => {
    process.chdir(previous)
    await rm(root, { recursive: true, force: true })
  })
  const launch = process.env.VISUAL_TEST_CHROME
    ? { executablePath: process.env.VISUAL_TEST_CHROME }
    : {}
  const cookie = 'SNAPENVS_PREVIEW=snft_' + 'x'.repeat(43)
  let pixelsWide = 0
  const server = createServer((req, res) => {
    if (req.headers.cookie !== cookie || req.url === '/error') return res.writeHead(403).end()
    res.setHeader('Content-Type', 'text/html')
    res.end(
      `<body style="margin:0"><div style="background:red;height:240px;width:${req.url === '/' ? pixelsWide : 0}px"></div></body>`,
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise((resolve) => server.close(resolve)))

  const git = (...args) =>
    execFileSync('git', ['-C', 'visual-base', ...args], { encoding: 'utf8' }).trim()
  await mkdir('visual-base')
  git('init', '-q')
  const commit = () => {
    git('add', '.')
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.test',
      'commit',
      '--allow-empty',
      '-qm',
      'fixture',
    )
    return git('rev-parse', 'HEAD')
  }
  const settings = {
    routes: ['/', '/static'],
    width: 320,
    height: 240,
    reference: 'main',
    tolerancePercent: 1.25,
  }
  const env = {
    GITHUB_ENV: join(root, 'env'),
    GITHUB_STATE: join(root, 'state'),
    INPUT_ATTEMPT: 'request-id',
    INPUT_PROJECT: 'test-project',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.actions.githubusercontent.com/token',
    ARTIFACT_ID: '12345',
  }
  const base = commit()
  let sent
  const transport = async (url, options) => {
    if (String(url).startsWith(env.ACTIONS_ID_TOKEN_REQUEST_URL))
      return Response.json({ value: 'oidc' })
    assert.equal(url, 'https://snapenvs.com/api/v1/ci/functional-test/access')
    sent = JSON.parse(options.body)
    return Response.json(
      sent.release
        ? { released: true }
        : {
            applicationCookie: cookie,
            previewUrl: `http://127.0.0.1:${server.address().port}`,
            visualRegression: settings,
            visualBaseSha: base,
            generation: 7,
            commitSha: 'b'.repeat(40),
          },
    )
  }
  await access(false, env, transport)
  for (const line of (await readFile(env.GITHUB_ENV, 'utf8')).trim().split('\n')) {
    const i = line.indexOf('=')
    env[line.slice(0, i)] = line.slice(i + 1)
  }
  assert.equal(env.SNAPENVS_VISUAL_BASE_SHA, base)
  const first = await compare(env, launch)
  assert.deepEqual(
    first.pages.map((p) => p.state),
    ['NO_BASELINE', 'NO_BASELINE'],
  )
  assert.deepEqual(await readdir('visual-report/before'), [])
  await publish(env, transport)
  assert.equal(sent.release, true)
  assert.equal(sent.visualReport.artifactId, env.ARTIFACT_ID)
  assert.equal(sent.attempt, env.INPUT_ATTEMPT)
  assert.equal(sent.identity, 'oidc')
  assert.ok(!JSON.stringify(sent).includes(cookie))
  const folder = 'visual-base/.snapenvs/visual-regression/main'
  await mkdir(folder, { recursive: true })
  for (const { file } of first.pages)
    await copyFile('visual-report/after/' + file, join(folder, file))
  env.SNAPENVS_VISUAL_BASE_SHA = commit()
  // A modified local reference cannot change the pinned PNG.
  await writeFile(join(folder, first.pages[0].file), 'invalid')
  await rename('visual-report', 'first')

  pixelsWide = 4
  const exact = await compare(env, launch)
  assert.deepEqual(
    exact.pages.map((p) => p.changedPixels),
    [960, 0],
  )
  await publish(env, transport)
  await rename('visual-report', 'exact')

  pixelsWide = 5
  const changed = await compare(env, launch)
  assert.deepEqual(
    changed.pages.map((p) => p.changedPixels),
    [1200, 0],
  )
  await assert.rejects(publish(env, transport), /Visual regression failed/)
  assert.equal(sent.visualReport.pages[0].changedPixels, 1200)
  const html = await readFile('visual-report/index.html', 'utf8')
  assert.match(html, /Over tolerance/)
  for (const dir of ['before', 'after', 'diff']) {
    const path = dir + '/' + first.pages[0].file
    assert.ok(html.includes(path))
    const image = PNG.sync.read(await readFile('visual-report/' + path))
    assert.equal(image.width, settings.width)
    if (dir === 'diff') assert.equal(image.data.readUInt32BE(), 0xe00058ff)
  }
  assert.ok(!html.includes(cookie))
  await rename('visual-report', 'changed')

  env.SNAPENVS_VISUAL_REGRESSION = JSON.stringify({
    settings: { ...settings, routes: ['//elsewhere.invalid'] },
  })
  await assert.rejects(compare(env, launch), /Invalid visual regression request/)
  env.SNAPENVS_VISUAL_REGRESSION = JSON.stringify({
    settings: { ...settings, routes: ['/error', '/'] },
  })
  env.SNAPENVS_VISUAL_BASE_SHA = commit()
  const errors = await compare(env, launch)
  assert.deepEqual(
    errors.pages.map((p) => p.state),
    ['ERROR', 'ERROR'],
  )
  await assert.rejects(publish(env, transport), /Visual regression failed/)
})
