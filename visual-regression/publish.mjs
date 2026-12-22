import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { requestAccess } from '../functional-test/index.mjs'
import { exceeded } from './compare.mjs'

// Upload evidence before failing the step, including for routes without a reference.
export async function publish(env = process.env, fetchImpl = fetch) {
  const { project, attempt, apiUrl } = JSON.parse(env.SNAPENVS_VISUAL_REGRESSION)
  const report = JSON.parse(await readFile('visual-report/report.json', 'utf8'))
  const pages = report.pages.map(({ route, state, changedPixels }) => ({
    route,
    state,
    changedPixels,
  }))
  await requestAccess(
    {
      release: true,
      kind: 'VISUAL_REGRESSION',
      visualReport: { artifactId: env.ARTIFACT_ID, pages },
    },
    {
      ...env,
      INPUT_PROJECT: project,
      INPUT_ATTEMPT: attempt,
      'INPUT_API-URL': apiUrl,
    },
    fetchImpl,
  )
  if (
    pages.some(
      (p) => p.state === 'ERROR' || (p.state === 'COMPARED' && exceeded(p.changedPixels, report)),
    )
  )
    throw new Error('Visual regression failed. Review the visual report artifact.')
  if (pages.some((p) => p.state === 'NO_BASELINE'))
    console.log(
      'Review the first screenshots and commit approved references to the PR base branch.',
    )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await publish()
