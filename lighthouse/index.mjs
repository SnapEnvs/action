import { execFileSync } from 'node:child_process'
import { appendFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { requestAccess } from '../functional-test/index.mjs'
import { auditPreview } from './runner.mjs'

export async function runAudit(env = process.env, fetchImpl = fetch, audit = auditPreview) {
  const grant = await requestAccess({ release: false, kind: 'LIGHTHOUSE' }, env, fetchImpl)
  const lighthouseReport = await audit(grant)
  const result = await requestAccess(
    { release: true, kind: 'LIGHTHOUSE', lighthouseReport },
    env,
    fetchImpl,
  )
  if (result.released !== true) throw new Error('Could not confirm release.')
  await appendFile(env.GITHUB_STATE, 'claimed=false\n')
  return result.passed === true
}

async function main() {
  // Resolve only the distribution's locked dependencies, before claiming access.
  execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: import.meta.dirname,
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
    timeout: 120000,
  })
  if (!(await runAudit())) {
    console.error('Lighthouse scores below minimum. See the private SnapEnvs report.')
    process.exitCode = 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    // Browser and network errors can include URLs, page content and credentials.
    console.error(
      'Lighthouse audit failed. Check the workflow, preview access and configured paths.',
    )
    process.exitCode = 1
  })
