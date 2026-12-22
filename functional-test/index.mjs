import { appendFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { apiOrigin, githubIdentity } from '../client.mjs'

export async function requestAccess({ release, kind, lighthouseReport, visualReport }, env, fetchImpl) {
  const base = apiOrigin(env['INPUT_API-URL'] || 'https://snapenvs.com')
  const identity = await githubIdentity(env, fetchImpl, 'https://snapenvs.com/functional-tests')
  const response = await fetchImpl(base + '/api/v1/ci/functional-test/access', {
    method: 'POST',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({
      project: env.INPUT_PROJECT,
      attempt: env.INPUT_ATTEMPT,
      identity,
      release,
      visualReport,
      kind,
      lighthouseReport,
    }),
  })
  if (!response.ok)
    throw new Error(
      `Preview access request failed (HTTP ${response.status}). See the project test report.`,
    )
  if (!release) await appendFile(env.GITHUB_STATE, 'claimed=true\n')
  if (!release || lighthouseReport) return response.json()
}

export async function access(release, env = process.env, fetchImpl = fetch) {
  if (release && env.STATE_claimed !== 'true') return
  const result = await requestAccess({ release, kind: env.INPUT_KIND || undefined }, env, fetchImpl)
  if (release) return
  const values = {
    SNAPENVS_PREVIEW_URL: result.previewUrl,
    SNAPENVS_TEST_SHA: result.commitSha,
    SNAPENVS_TEST_GENERATION: String(result.generation),
  }
  if (result.visualRegression) {
    if (!/^[0-9a-f]{40}$/.test(result.visualBaseSha)) throw new Error('Invalid PR base revision.')
    values.SNAPENVS_VISUAL_BASE_SHA = result.visualBaseSha
    values.SNAPENVS_VISUAL_REGRESSION = JSON.stringify({
      settings: result.visualRegression,
      project: env.INPUT_PROJECT,
      attempt: env.INPUT_ATTEMPT,
      apiUrl: env['INPUT_API-URL'],
    })
  }
  for (const [prefix, cookie] of [
    ['PREVIEW', result.applicationCookie],
    ['MAILPIT', result.mailpitCookie],
  ]) {
    if (prefix === 'MAILPIT' && !cookie && !result.mailpitUrl) continue
    if (
      typeof cookie !== 'string' ||
      !/^(?:__Host-SnapEnvsPreview|SNAPENVS_PREVIEW)=snft_[A-Za-z0-9_-]{43}$/.test(cookie)
    )
      throw new Error('Invalid test access response.')
    console.log('::add-mask::' + cookie.split('=')[1])
    values[`SNAPENVS_${prefix}_COOKIE`] = cookie
  }
  if (result.mailpitUrl) values.SNAPENVS_MAILPIT_URL = result.mailpitUrl
  for (const [key, value] of Object.entries(values)) {
    if (typeof value !== 'string' || !value || /[\r\n]/.test(value))
      throw new Error('Invalid test metadata.')
    await appendFile(env.GITHUB_ENV, `${key}=${value}\n`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  access(false).catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
