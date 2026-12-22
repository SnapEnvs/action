import { execFile } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const revision = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

async function git(workspace, ...args) {
  const { stdout } = await run('git', args, {
    cwd: workspace,
    encoding: 'buffer',
    timeout: 30000,
    maxBuffer: 1024 * 1024,
  })
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(stdout)
}

async function hasAliasedInput(workspace, artifacts) {
  const checked = new Set()
  for (const { paths } of Object.values(artifacts)) {
    for (const input of paths) {
      let path = workspace
      for (const part of input.split('/')) {
        path = join(path, part)
        if (checked.has(path)) continue
        const stat = await lstat(path).catch((error) => {
          if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
        })
        if (stat?.isSymbolicLink()) return true
        checked.add(path)
      }
    }
  }
  return false
}

export async function buildEvidence(plan, workspace, forceFull) {
  const evidence = {
    runId: plan.id,
    files: Object.create(null),
    forceFull,
    incomplete: false,
    unavailable: [],
  }
  if (
    !revision.test(plan.commitSha) ||
    (await git(workspace, 'rev-parse', 'HEAD')).trim() !== plan.commitSha
  )
    throw new Error('Check out the verified GitHub SHA before building the preview.')
  if (
    await git(
      workspace,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
      '--ignored=matching',
      '--ignore-submodules=none',
    )
  )
    throw new Error('Selective builds require a clean checkout of the verified GitHub SHA.')
  if (forceFull) return evidence
  try {
    const artifacts = plan.selectiveBuild.artifacts
    const origins = new Set(
      Object.values(artifacts).flatMap(({ candidate }) => (candidate ? [candidate.sha] : [])),
    )
    if (
      (await git(workspace, 'rev-parse', '--is-shallow-repository')).trim() !== 'false' ||
      (await hasAliasedInput(workspace, artifacts))
    )
      throw new Error('Incomplete inputs')
    let totalBytes = 0
    for (const sha of origins) {
      if (!revision.test(sha)) throw new Error('Invalid origin revision')
      const diff = await git(
        workspace,
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-relative',
        '--no-renames',
        '--ignore-submodules=none',
        '--name-only',
        '-z',
        sha,
        plan.commitSha,
        '--',
      )
      totalBytes += Buffer.byteLength(diff)
      const files = diff === '' ? [] : diff.slice(0, -1).split('\0')
      if (
        (diff && !diff.endsWith('\0')) ||
        totalBytes > 512000 ||
        files.length > 5000 ||
        files.some((path) => !path || path.length > 4096)
      )
        throw new Error('Incomplete diff')
      evidence.files[sha] = files
    }
  } catch {
    evidence.incomplete = true
    evidence.files = {}
  }
  return evidence
}

export function servesRevision(environment, plan, images, previewServices) {
  const services = environment.spec?.services ?? []
  if (previewServices) {
    const { included, omitted } = previewServices
    const artifacts = plan.selectiveBuild.services
    if (
      !included.length ||
      omitted.some((name) => services.some((service) => service.name === name)) ||
      Object.keys(artifacts).some((name) => included.includes(name) === omitted.includes(name))
    )
      return false
    return included.every((name) =>
      services.some(
        (service) =>
          service.name === name &&
          service.image === images[artifacts[name]] &&
          service.source?.repository === plan.repository &&
          (!service.source.repositoryId || service.source.repositoryId === plan.repositoryId) &&
          service.source.branch === plan.branch &&
          service.source.commitSha === plan.commitSha,
      ),
    )
  }
  if (!services.some((service) => service.source?.repositoryId))
    return environment.commitSha === plan.commitSha
  return Object.entries(plan.selectiveBuild.services).every(([name, artifact]) =>
    services.some(
      (service) =>
        service.name === name &&
        service.image === images[artifact] &&
        service.source?.repositoryId === plan.repositoryId &&
        service.source.branch === plan.branch &&
        service.source.commitSha === plan.commitSha,
    ),
  )
}

export function compositionSummary(plan, decisions, images) {
  const rows = []
  const included = new Set()
  function line(name, artifact) {
    const decision = decisions[artifact]
    const origin = decision.candidate
    rows.push(
      `${name} | ${decision.decision} | ${decision.reason} | ${images[artifact]} | ${origin?.branch ?? plan.branch} @ ${origin?.sha ?? plan.commitSha} (run ${origin?.runId ?? plan.id})`,
    )
    included.add(artifact)
  }
  for (const [name, artifact] of Object.entries(plan.selectiveBuild.services)) line(name, artifact)
  for (const name of Object.keys(decisions)) if (!included.has(name)) line(name, name)
  const skipped = Object.values(decisions).every(({ decision }) => decision === 'REUSE')
  return {
    skipped,
    text: [
      `Requested revision ${plan.commitSha}. ${skipped ? 'Image build skipped.' : 'Image build completed.'}`,
      ...rows,
    ].join('\n'),
  }
}
