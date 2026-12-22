import { randomUUID } from 'node:crypto'

export const platform = 'linux/amd64'

function importFailure(detail) {
  if (/manifest unknown|not found|name unknown/i.test(detail)) return 'missing'
  if (
    /digest mismatch|unexpected media type|invalid|unexpected EOF|unexpected end of JSON|unsupported (?:manifest|media) type|failed to unmarshal|checksum/i.test(
      detail,
    )
  )
    return 'invalid'
  return 'unavailable'
}

function progress(metrics) {
  const layers = new Map()
  const reused = new Set()
  let importer, exporter
  return (line) => {
    const vertex = /^#(\d+) (.*)$/.exec(line)
    if (!vertex) return
    const [, id, text] = vertex
    if (text.startsWith('importing cache manifest from ')) importer = id
    if (text.startsWith('exporting cache to registry')) exporter = id
    if (id === importer) {
      if (text.startsWith('ERROR:')) metrics.cache = importFailure(text)
      const done = /^DONE (\d+(?:\.\d+)?)s$/.exec(text)
      if (done && metrics.cache === 'unknown') metrics.cache = 'imported'
      if (done) metrics.importMs = Math.round(Number(done[1]) * 1000)
    } else if (id === exporter && /ERROR|ignoring error/i.test(text)) {
      metrics.cacheWrite = 'failed'
    }
    const step =
      /^\[([\w.-]+(?: [\w.-]+)* )?(\d+\/\d+)\] (RUN|COPY|ADD|WORKDIR|ENV|LABEL|USER|EXPOSE|ARG|CMD|ENTRYPOINT|SHELL|VOLUME|ONBUILD|STOPSIGNAL|HEALTHCHECK)\b/.exec(
        text,
      )
    if (step) layers.set(id, `${step[1] ?? ''}${step[2]} ${step[3]}`.slice(0, 100))
    if (text === 'CACHED' && reused.size < 128 && layers.has(id) && !reused.has(id)) {
      reused.add(id)
      metrics.reusedSteps.push(layers.get(id))
    }
  }
}

export async function buildImage({
  exec,
  args,
  options,
  cacheRef,
  noCache,
  login,
  metrics,
  now,
  requestedPlatform,
}) {
  if (!cacheRef && !noCache) {
    const start = now()
    try {
      await exec(
        'docker',
        ['build', ...(requestedPlatform ? ['--platform', requestedPlatform] : []), ...args],
        options,
      )
    } finally {
      metrics.buildMs = now() - start
    }
    return
  }

  const builder = `snapenvs-${randomUUID()}`
  const privateOptions = { ...options, quiet: true }
  const start = now()
  const build = [
    'buildx',
    'build',
    '--builder',
    builder,
    '--load',
    '--pull',
    '--platform',
    requestedPlatform ?? platform,
    '--progress',
    'plain',
  ]
  let initialized = false
  metrics.cache = noCache ? 'bypassed' : 'unknown'
  try {
    await exec(
      'docker',
      ['buildx', 'create', '--name', builder, '--driver', 'docker-container', '--bootstrap'],
      privateOptions,
    )
    initialized = true
    if (!noCache) await login()
    await exec(
      'docker',
      [
        ...build,
        ...(noCache
          ? ['--no-cache']
          : [
              '--cache-from',
              `type=registry,ref=${cacheRef}`,
              '--cache-to',
              `type=registry,ref=${cacheRef},mode=max,image-manifest=true,oci-mediatypes=true,ignore-error=true`,
            ]),
        ...args,
      ],
      { ...privateOptions, onLine: progress(metrics) },
    )
    if (metrics.cache === 'imported' && metrics.reusedSteps.length) metrics.cache = 'hit'
    if (metrics.cache !== 'hit') metrics.reusedSteps = []
  } catch (failure) {
    const detail = String(failure.output || failure.message)
    if (
      !initialized ||
      noCache ||
      /process .* did not complete successfully: exit code|Dockerfile parse error/i.test(detail)
    )
      throw failure
    metrics.cache = importFailure(detail)
    metrics.reusedSteps = []
    await exec('docker', [...build, '--no-cache', ...args], privateOptions)
  } finally {
    metrics.buildMs = now() - start
    await exec('docker', ['buildx', 'rm', builder], privateOptions).catch(() =>
      console.warn('SnapEnvs could not remove the temporary Docker builder.'),
    )
  }
}

export function describeBuild(row) {
  const fields = [`${row.service} (${row.platform}, ${row.phase})`]
  if (row.cache === 'skipped') fields.push('build skipped')
  else fields.push(`cache ${row.cache}`)
  if (row.importMs != null) fields.push(`cache manifest ${row.importMs} ms`)
  if (row.buildMs != null) fields.push(`build ${row.buildMs} ms`)
  if (row.publishMs != null) fields.push(`publish ${row.publishMs} ms`)
  if (row.cacheWrite === 'failed') fields.push('cache export failed')
  if (row.digest) fields.push(row.digest)
  if (row.reusedSteps.length) fields.push(`cached steps: ${row.reusedSteps.join(', ')}`)
  return fields.join(' · ')
}
