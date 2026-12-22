import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright'
import { PNG } from 'pngjs'
import { apiOrigin } from '../client.mjs'

const commitSha = /^[a-f0-9]{40}$/
const generationNumber = /^\d+$/
const referenceName = /^[a-z0-9][a-z0-9_-]{0,47}$/
const previewPath = /^(?!.*\/\.{1,2}(?:\/|$))\/(?!\/)[A-Za-z0-9._~/-]*$/

function fileName(route, { width, height }) {
  const key = createHash('sha256').update(route).digest('hex').slice(0, 16)
  return `${width}x${height}-${key}.png`
}

// Read a blob at the pinned commit, never a symlink or executable from the checkout.
function baseline(baseSha, reference, file) {
  const path = `.snapenvs/visual-regression/${reference}/${file}`
  const entry = execFileSync('git', ['-C', 'visual-base', 'ls-tree', '-l', baseSha, '--', path], {
    encoding: 'utf8',
  })
  if (!entry) return null
  const [mode, type, id, size] = entry.split(/\s+/)
  const limit = 20 * 1024 * 1024
  const regularFile = mode === '100644' && type === 'blob'
  if (!regularFile || Number(size) > limit) throw new Error('Invalid reference file.')
  return execFileSync('git', ['-C', 'visual-base', 'cat-file', 'blob', id], { maxBuffer: limit })
}

export function difference(before, after, { width, height }) {
  // Reject a stale or oversized reference before decoding it.
  if (before.readUInt32BE(16) !== width || before.readUInt32BE(20) !== height)
    throw new Error('The reference viewport is incorrect.')
  const reference = PNG.sync.read(before)
  const actual = PNG.sync.read(after)
  if (actual.width !== width || actual.height !== height)
    throw new Error('Unexpected screenshot dimensions.')
  const diff = new PNG({ width, height })
  let changedPixels = 0
  for (let i = 0; i < actual.data.length; i += 4) {
    if (reference.data.readUInt32BE(i) !== actual.data.readUInt32BE(i)) {
      changedPixels++
      diff.data.writeUInt32BE(0xe00058ff, i)
    } else {
      const gray = 195 + Math.floor((actual.data[i] + actual.data[i + 1] + actual.data[i + 2]) / 13)
      diff.data.writeUInt32BE(gray * 0x1010100 + 255, i)
    }
  }
  return { changedPixels, diff: PNG.sync.write(diff) }
}

async function capture(browser, origin, cookie, route, { width, height }) {
  const url = new URL(route, origin)
  if (url.origin !== origin) throw new Error('Unexpected preview route.')
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: 1,
    colorScheme: 'light',
    reducedMotion: 'reduce',
    locale: 'en-US',
    timezoneId: 'UTC',
    serviceWorkers: 'block',
  })
  try {
    const [name, value] = cookie.split('=')
    await context.addCookies([
      { name, value, url: origin + '/', httpOnly: true, secure: url.protocol === 'https:' },
    ])
    await context.route('**/*', (request) =>
      new URL(request.request().url()).origin === origin ? request.continue() : request.abort(),
    )
    const page = await context.newPage()
    page.setDefaultTimeout(30000)
    const response = await page.goto(url.href, { waitUntil: 'load' })
    if (!response?.ok() || new URL(page.url()).origin !== origin)
      throw new Error('Preview route unavailable.')
    return await page.screenshot({ animations: 'disabled', caret: 'hide' })
  } finally {
    await context.close()
  }
}

export async function compare(env = process.env, launchOptions = {}) {
  const { settings } = JSON.parse(env.SNAPENVS_VISUAL_REGRESSION)
  const base = env.SNAPENVS_VISUAL_BASE_SHA
  const head = env.SNAPENVS_TEST_SHA
  const generation = env.SNAPENVS_TEST_GENERATION
  const origin = apiOrigin(env.SNAPENVS_PREVIEW_URL)
  const { routes, width, height, reference, tolerancePercent } = settings
  const pinned = commitSha.test(base) && commitSha.test(head) && generationNumber.test(generation)
  const validReference = referenceName.test(reference)
  if (!pinned || !validReference || routes.some((route) => !previewPath.test(route)))
    throw new Error('Invalid visual regression request.')
  const output = 'visual-report'
  await mkdir(output)
  for (const folder of ['before', 'after', 'diff']) await mkdir(join(output, folder))
  const pages = []
  const browser = await chromium.launch(launchOptions)
  try {
    for (const route of routes) {
      const file = fileName(route, settings)
      try {
        const after = await capture(browser, origin, env.SNAPENVS_PREVIEW_COOKIE, route, settings)
        await writeFile(join(output, 'after', file), after)
        const before = baseline(base, reference, file)
        if (!before) {
          pages.push({ route, state: 'NO_BASELINE', file })
          continue
        }
        const { changedPixels, diff } = difference(before, after, settings)
        await writeFile(join(output, 'before', file), before)
        await writeFile(join(output, 'diff', file), diff)
        pages.push({ route, state: 'COMPARED', file, changedPixels })
      } catch {
        // Navigation errors can contain private URLs. Keep them out of logs and artifacts.
        pages.push({ route, state: 'ERROR' })
      }
    }
  } finally {
    await browser.close()
  }
  const report = { base, head, generation, width, height, reference, tolerancePercent, pages }
  await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2))
  await writeFile(join(output, 'index.html'), html(report))
  return report
}

export function exceeded(changedPixels, { width, height, tolerancePercent }) {
  return changedPixels * 1_000_000 > width * height * Math.round(tolerancePercent * 10_000)
}

function html(report) {
  const { width, height, tolerancePercent, reference, base, head, generation, pages } = report
  const sections = pages.map(({ route, state, file, changedPixels }) => {
    const heading = `<h2>${route}</h2>`
    if (state === 'ERROR')
      return (
        heading + '<p>Capture or comparison failed. Check route access and reference format.</p>'
      )
    const image = (folder, label) =>
      `<figure><figcaption>${label}</figcaption><a href="${folder}/${file}"><img alt="${label}" src="${folder}/${file}"></a></figure>`
    const after = image('after', 'After')
    if (state === 'NO_BASELINE')
      return heading + '<p>First reference required</p><section>' + after + '</section>'
    const percent = ((100 * changedPixels) / (width * height)).toFixed(4)
    return (
      heading +
      `<p>${exceeded(changedPixels, report) ? 'Over tolerance' : 'Within tolerance'} · ${changedPixels} changed pixels (${percent}%)</p>
      <section>${image('before', 'Before')}${after}${image('diff', 'Difference')}</section>`
    )
  })
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
    <title>SnapEnvs visual regression</title>
    <style>body{font:16px system-ui;color:#202438;margin:3vw;overflow-wrap:anywhere}section{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr));gap:18px}figure{margin:0}img{width:100%;border:1px solid #ccc}h2{border-top:1px solid #ccc;padding-top:1em}figcaption{margin-bottom:.6em}</style>
    <main><h1>Visual regression</h1><p>${width} × ${height} · tolerance ${tolerancePercent}% · generation ${generation}</p>
    <p>Base <code>${base}</code><br>Head <code>${head}</code></p>
    <p>Review the images in <code>after/</code>. Commit approved PNGs with their original names to <code>.snapenvs/visual-regression/${reference}/</code> on the base branch.</p>
    ${sections.join('')}</main></html>`
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await compare()
