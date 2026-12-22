import { writeFile, mkdir, appendFile, mkdtemp, realpath, rm, readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { buildImage, describeBuild, platform as defaultPlatform } from './build-cache.mjs'
import { tmpdir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { buildEvidence, compositionSummary, servesRevision } from './selective-build.mjs'
import { createClient, redact } from './client.mjs'
export { apiOrigin } from './client.mjs'

const imagePattern = /^[a-zA-Z0-9][a-zA-Z0-9./:_-]{0,220}@sha256:[a-f0-9]{64}$/

function buildArguments(args = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length > 40)
    throw new Error('Invalid build arguments.')
  return Object.entries(args).map(([name, value]) => {
    if (
      !/^[a-zA-Z_][a-zA-Z0-9_]{0,79}$/.test(name) ||
      typeof value !== 'string' ||
      value.length > 2000 ||
      /[\0\r\n]/.test(value) ||
      /^(?:secret|addon|environment):/.test(value)
    )
      throw new Error('Build arguments must be literal single-line values.')
    return [name, value]
  })
}
function keycloakDockerfile(providers, sourceImage) {
  if (
    !providers ||
    !imagePattern.test(providers.baseImage ?? '') ||
    !/^\/[a-zA-Z0-9_/-]+$/.test(providers.path ?? '') ||
    providers.path.includes('..') ||
    providers.path.endsWith('/') ||
    !imagePattern.test(sourceImage)
  )
    throw new Error('Invalid Keycloak provider build recipe.')
  return `FROM ${sourceImage} AS providers
FROM ${providers.baseImage}
COPY --from=providers --chown=1000:0 ${providers.path}/*.jar /opt/keycloak/providers/
ENV KC_DB=postgres KC_HEALTH_ENABLED=true KC_METRICS_ENABLED=true
RUN /opt/keycloak/bin/kc.sh build
`
}
const servicePattern = /^[a-z][a-z0-9-]{0,30}$/
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function parseImages(value) {
  const images = Object.create(null)
  for (const line of value
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean)) {
    const separator = line.indexOf('=')
    const name = line.slice(0, separator)
    const image = line.slice(separator + 1)
    if (separator < 1 || !servicePattern.test(name) || !imagePattern.test(image) || name in images)
      throw new Error('Use one unique service=image@sha256:digest entry per line.')
    images[name] = image
  }
  return images
}

export async function repositoryPath(root, value) {
  if (
    typeof value !== 'string' ||
    !/^[a-zA-Z0-9_./-]+$/.test(value) ||
    isAbsolute(value) ||
    value.split('/').includes('..')
  )
    throw new Error('Build paths must stay inside the repository.')
  const path = await realpath(join(root, value))
  const difference = relative(await realpath(root), path)
  if (difference === '..' || difference.startsWith('../') || isAbsolute(difference))
    throw new Error('Build paths must stay inside the repository, including symlinks.')
  return path
}

async function dockerConfigDirectory(environment) {
  const workspace = await realpath(environment.GITHUB_WORKSPACE)
  for (const root of new Set([environment.RUNNER_TEMP, tmpdir(), '/var/tmp'])) {
    if (!root) continue
    const directory = await realpath(root).catch(() => null)
    if (!directory) continue
    const path = relative(workspace, directory)
    if (path === '..' || path.startsWith('../') || isAbsolute(path))
      return mkdtemp(join(directory, 'snapenvs-docker-'))
  }
  throw new Error('Docker authentication requires a temporary directory outside the checkout.')
}

export async function execute(command, args, options = {}) {
  const marker = randomUUID()
  console.log(`::stop-commands::${marker}`)
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let output = ''
      const consume = (data) => {
        const value = data.toString()
        output = (output + value).slice(-20000)
        if (!options.quiet) process.stdout.write(value)
      }
      if (options.onLine) {
        for (const input of [child.stdout, child.stderr])
          createInterface({ input, crlfDelay: Infinity }).on('line', options.onLine)
      }
      child.stdout.on('data', consume)
      child.stderr.on('data', consume)
      child.on('error', reject)
      child.on('close', (code) =>
        code === 0
          ? resolve(output)
          : reject(
              Object.assign(new Error(`${command} failed with exit code ${code}.`), { output }),
            ),
      )
      child.stdin.on('error', () => {})
      child.stdin.end(options.input ?? '')
    })
  } finally {
    console.log(`::${marker}::`)
  }
}

export async function runAction({
  environment = process.env,
  fetchImpl = fetch,
  exec = execute,
  sleep = pause,
  now = Date.now,
} = {}) {
  const images = parseImages(environment.INPUT_IMAGES || '')
  const build = Object.keys(images).length === 0
  const forceFull = environment['INPUT_FORCE-FULL-BUILD'] || 'false'
  if (!['true', 'false'].includes(forceFull) || (!build && forceFull === 'true'))
    throw new Error('force-full-build requires build mode and a boolean value.')
  const wait = environment.INPUT_WAIT ?? 'true'
  const waitSeconds = Number(environment['INPUT_WAIT-SECONDS'] || 600)
  const waitInterval = Number(environment['INPUT_WAIT-INTERVAL'] || 2)
  if (
    !['true', 'false'].includes(wait) ||
    !Number.isInteger(waitSeconds) ||
    waitSeconds < 1 ||
    waitSeconds > 3600 ||
    !Number.isInteger(waitInterval) ||
    waitInterval < 1 ||
    waitInterval > 30
  )
    throw new Error(
      'wait must be true or false; wait-seconds must be between 1 and 3600; wait-interval must be between 1 and 30.',
    )
  const { projectId, secrets, exchange, request } = createClient({
    environment,
    fetchImpl,
    sleep,
    now,
    purpose: build ? 'PIPELINE' : 'DEPLOY',
  })
  let buildRequestId
  if (environment.GITHUB_EVENT_NAME === 'workflow_dispatch' && environment.GITHUB_EVENT_PATH) {
    const event = JSON.parse(await readFile(environment.GITHUB_EVENT_PATH, 'utf8'))
    buildRequestId = event.inputs?.snapenvs_request || undefined
    if (
      buildRequestId &&
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(buildRequestId)
    )
      throw new Error('The SnapEnvs build request ID must be a UUID.')
  }
  async function skipped(reason, summary) {
    console.log(reason)
    const outputs = { 'deployment-skipped': 'true' }
    if (summary) {
      outputs['build-skipped'] = String(summary.skipped)
      await writeSummary(reason, summary)
    }
    if (environment.GITHUB_OUTPUT)
      for (const [key, value] of Object.entries(outputs))
        await appendFile(environment.GITHUB_OUTPUT, `${key}=${value}\n`)
    return outputs
  }
  async function writeSummary(state, summary) {
    if (!environment.GITHUB_STEP_SUMMARY) return
    const escaped = summary.text
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
    await appendFile(
      environment.GITHUB_STEP_SUMMARY,
      `### SnapEnvs preview\n\n${state}\n\n<pre>${escaped}</pre>\n`,
    )
  }
  const plan = await request('/github/plan', {
    ...(buildRequestId ? { buildRequestId } : {}),
    ...(build ? { selectiveBuild: true } : {}),
    ...(forceFull === 'true' ? { forceFull: true } : {}),
  })
  if (
    (plan.repositoryId != null && plan.repositoryId !== environment.GITHUB_REPOSITORY_ID) ||
    plan.commitSha !== environment.GITHUB_SHA ||
    `refs/heads/${plan.branch}` !== environment.GITHUB_REF
  )
    throw new Error('The execution plan does not match this GitHub revision.')
  if (plan.buildSkipped === true) {
    return skipped('Image build skipped for this revision.', {
      skipped: true,
      text: `Reusing SnapEnvs build plan ${plan.reusedPlanId}.`,
    })
  }
  plan.services = plan.artifacts ?? plan.services
  if (
    !Array.isArray(plan.services) ||
    !plan.services.length ||
    plan.services.some((service) => !servicePattern.test(service.name)) ||
    new Set(plan.services.map((service) => service.name)).size !== plan.services.length
  )
    throw new Error('SnapEnvs returned an invalid artifact plan.')
  const dockerBuilds = []
  async function report(status, logs) {
    if (dockerBuilds.length && environment.GITHUB_STEP_SUMMARY) {
      const summary = dockerBuilds.map(describeBuild).join('\n')
      await appendFile(
        environment.GITHUB_STEP_SUMMARY,
        `### Docker builds\n\n\`\`\`text\n${summary}\n\`\`\`\n`,
      ).catch(() => console.warn('SnapEnvs could not write the GitHub build summary.'))
    }
    try {
      await request('/build-reports', {
        projectId,
        repository: plan.repository,
        branch: plan.branch,
        commitSha: plan.commitSha,
        sequence: plan.sequence,
        status,
        ...(dockerBuilds.some((row) => row.cache !== 'disabled') && { dockerBuilds }),
        logs: redact(logs, secrets).slice(-20000),
      })
    } catch {
      console.warn(`SnapEnvs could not record the ${status.toLowerCase()} build report.`)
    }
  }
  let decisions
  if (build) {
    const dockerConfig = await dockerConfigDirectory(environment)
    const childEnvironment = { ...environment, DOCKER_CONFIG: dockerConfig }
    for (const name of Object.keys(childEnvironment))
      if (
        name.startsWith('ACTIONS_') ||
        name.startsWith('INPUT_') ||
        ['GH_TOKEN', 'GITHUB_TOKEN'].includes(name)
      )
        delete childEnvironment[name]
    try {
      const registry = await request('/registry')
      if (
        !/^[a-zA-Z0-9][a-zA-Z0-9.:-]*$/.test(registry.host) ||
        !registry.imagePrefix?.startsWith(`${registry.host}/`)
      )
        throw new Error('SnapEnvs returned an invalid registry address.')
      const options = { cwd: environment.GITHUB_WORKSPACE, env: childEnvironment }
      const selective = plan.selectiveBuild
      const platform = selective?.platform ?? defaultPlatform
      let activeCredential
      async function login(force = false) {
        const credential = await exchange(force)
        if (selective && !force && credential === activeCredential) return
        await exec(
          'docker',
          ['login', registry.host, '--username', registry.username, '--password-stdin'],
          { ...options, input: credential, quiet: true },
        )
        activeCredential = credential
      }
      if (selective) {
        if (
          plan.repositoryId !== environment.GITHUB_REPOSITORY_ID ||
          !['linux/amd64', 'linux/arm64'].includes(selective.platform) ||
          plan.services.some(({ name }) => !Object.hasOwn(selective.artifacts, name))
        )
          throw new Error('Invalid repository or platform in selective build plan.')
        const evidence = await buildEvidence(
          plan,
          environment.GITHUB_WORKSPACE,
          forceFull === 'true',
        )
        if (!evidence.forceFull && !evidence.incomplete) {
          for (const { name } of plan.services) {
            const candidate = selective.artifacts[name].candidate
            if (!candidate) continue
            if (
              !candidate.image.startsWith(`${registry.imagePrefix}/${name}@`) ||
              !imagePattern.test(candidate.image)
            )
              throw new Error(`Unauthorized candidate image for ${name}.`)
            await login()
            try {
              await exec('docker', ['manifest', 'inspect', candidate.image], {
                ...options,
                quiet: true,
              })
            } catch {
              evidence.unavailable.push(name)
            }
          }
        }
        decisions = await request('/github/impact', evidence)
      }
      for (const service of plan.services) {
        if (selective) {
          const decision = decisions[service.name]
          if (
            !service.noCache &&
            decision?.decision === 'REUSE' &&
            decision.candidate?.image &&
            decision.candidate.image === selective.artifacts[service.name].candidate?.image
          ) {
            images[service.name] = decision.candidate.image
            dockerBuilds.push({
              service: service.name,
              phase: 'image',
              platform,
              cache: 'skipped',
              reusedSteps: [],
              digest: decision.candidate.image.split('@')[1],
            })
            continue
          }
          if (decision?.decision !== 'BUILD')
            throw new Error(`Invalid impact decision for ${service.name}.`)
        }
        if (
          service.cacheRepository &&
          (!/^s-[0-9a-f-]{36}\/p-[0-9a-f-]{36}\/cache\/[a-f0-9]{64}\/linux-(?:amd64|arm64)\/[a-z][a-z0-9-]{0,30}$/.test(
            service.cacheRepository,
          ) ||
            !service.cacheRepository.endsWith(`/${platform.replace('/', '-')}/${service.name}`))
        )
          throw new Error('Invalid build cache repository in the build plan.')
        for (const phase of service.keycloakProviders ? ['providers', 'runtime'] : ['image']) {
          const deriving = phase === 'runtime'
          const context = deriving
            ? join(dockerConfig, `keycloak-${service.name}`)
            : await repositoryPath(environment.GITHUB_WORKSPACE, service.context)
          const dockerfile = deriving
            ? join(context, 'Dockerfile')
            : await repositoryPath(environment.GITHUB_WORKSPACE, service.dockerfile)
          if (deriving) {
            await mkdir(context, { recursive: true })
            await writeFile(
              dockerfile,
              keycloakDockerfile(service.keycloakProviders, images[service.name]),
            )
          }
          if (!/^(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79})?$/.test(service.target))
            throw new Error('Invalid Docker build target.')
          const tag = `${registry.imagePrefix}/${service.name}:run-${plan.id}`
          const metrics = {
            service: service.name,
            phase,
            platform,
            cache: 'disabled',
            reusedSteps: [],
          }
          dockerBuilds.push(metrics)
          await buildImage({
            exec,
            options,
            login,
            now,
            metrics,
            requestedPlatform: selective?.platform,
            noCache: service.noCache === true,
            cacheRef:
              service.cacheRepository && `${registry.host}/${service.cacheRepository}:${phase}`,
            args: [
              '--file',
              dockerfile,
              '--tag',
              tag,
              ...(!deriving && service.target ? ['--target', service.target] : []),
              ...buildArguments(deriving ? {} : service.args).flatMap(([name, value]) => [
                '--build-arg',
                `${name}=${value}`,
              ]),
              context,
            ],
          })
          const publishing = now()
          try {
            // A running Docker push retains its login credentials. Restart only the push
            // after authentication failure, keeping the built image and uploaded layers.
            for (let attempt = 0; ; attempt++) {
              await login(attempt > 0)
              try {
                await exec('docker', ['push', tag], options)
                break
              } catch (failure) {
                const detail = String(failure.output || failure.message || '')
                if (
                  attempt >= 2 ||
                  !/unauthorized: authentication required|authentication required|token has expired/i.test(
                    detail,
                  )
                )
                  throw failure
                await sleep(1000 * (attempt + 1))
              }
            }
            const digests = JSON.parse(
              await exec('docker', ['image', 'inspect', tag, '--format', '{{json .RepoDigests}}'], {
                ...options,
                quiet: true,
              }),
            )
            const image = digests.find(
              (value) =>
                value.startsWith(`${registry.imagePrefix}/${service.name}@`) &&
                imagePattern.test(value),
            )
            if (!image)
              throw new Error(`The published image digest is missing for ${service.name}.`)
            images[service.name] = image
            metrics.digest = image.split('@')[1]
          } finally {
            metrics.publishMs = now() - publishing
          }
        }
      }
      if (selective) {
        for (const [name, image] of Object.entries(images)) {
          await login()
          try {
            await exec('docker', ['manifest', 'inspect', image], { ...options, quiet: true })
          } catch {
            throw new Error(
              `Cannot compose the preview: required image for ${name} is unavailable: ${image}`,
            )
          }
        }
      }
    } catch (failure) {
      await report('FAILED', failure.output || failure.message || 'The image build failed.')
      throw new Error(redact(failure.message, secrets))
    } finally {
      await rm(dockerConfig, { recursive: true, force: true })
    }
  }
  const missing = plan.services.filter(({ name }) => !images[name]).map(({ name }) => name)
  if (missing.length)
    throw new Error(`Cannot compose the preview. Missing required images: ${missing.join(', ')}`)
  if (
    Object.keys(images).sort().join(',') !==
    plan.services
      .map((service) => service.name)
      .sort()
      .join(',')
  )
    throw new Error(
      'Provide an image for every service and build artifact in this repository configuration.',
    )
  const summary = decisions ? compositionSummary(plan, decisions, images) : null
  await report(
    summary?.skipped ? 'SKIPPED' : 'SUCCEEDED',
    summary
      ? summary.text
      : build
        ? 'All configured artifacts were built and published.\n' +
          Object.entries(images)
            .map(([service, image]) => `${service}: ${image}`)
            .join('\n')
        : 'Published images supplied by the pipeline for deployment.\n' +
          Object.entries(images)
            .map(([service, image]) => `${service}: ${image}`)
            .join('\n'),
  )
  const accepted = await request('/github/releases', { runId: plan.id, images })
  if (accepted.reason === 'PR_PREVIEW_INACTIVE' && accepted.deploymentSkipped === true) {
    return skipped('The pull request no longer requests this deployment.', summary)
  }
  let result = accepted.environment
  if (!result?.id) throw new Error('SnapEnvs returned no environment.')
  if (accepted.deploymentSkipped === true)
    console.warn(
      '::warning title=SnapEnvs preview::Release published. Deployment was skipped for this environment.',
    )
  if (wait === 'true' && !accepted.deploymentSkipped) {
    const generation = accepted.deploymentGeneration
    if (!Number.isSafeInteger(generation) || generation < 1)
      throw new Error('SnapEnvs returned no accepted deployment generation.')
    const deadline = now() + waitSeconds * 1000
    while (result.observedState !== 'RUNNING' || result.observedGeneration < generation) {
      if (result.generation > generation)
        throw new Error('This deployment was superseded by a newer revision.')
      if (result.observedState === 'FAILED')
        throw new Error(redact(result.lastError || 'Deployment failed.', secrets))
      if (now() >= deadline)
        throw new Error('Timed out waiting for readiness. Inspect the environment in SnapEnvs.')
      await sleep(waitInterval * 1000)
      result = await request(`/environments/${result.id}`)
    }
    if (result.generation > generation)
      throw new Error('This deployment was superseded by a newer revision.')
  }
  if (summary && environment.GITHUB_STEP_SUMMARY) {
    if (accepted.previewServices) {
      const { included, omitted } = accepted.previewServices
      summary.text += `\nIncluded services · ${included.join(', ') || 'None'}`
      summary.text += `\nOmitted services · ${omitted.join(', ') || 'None'}`
    }
    const observed =
      !accepted.deploymentSkipped &&
      result.observedState === 'RUNNING' &&
      result.generation === accepted.deploymentGeneration &&
      result.observedGeneration === result.generation &&
      servesRevision(result, plan, images, accepted.previewServices)
    const state = observed
      ? `Serving ${plan.commitSha} at generation ${result.generation}.`
      : accepted.deploymentSkipped
        ? 'Deployment skipped.'
        : 'Release accepted. Serving revision unconfirmed.'
    await writeSummary(state, summary)
  }
  const outputs = {
    ...(summary
      ? {
          'build-skipped': String(summary.skipped),
          composition: JSON.stringify({
            projectId,
            repositoryId: plan.repositoryId,
            commitSha: plan.commitSha,
            runId: plan.id,
            githubRunId: environment.GITHUB_RUN_ID,
            githubRunAttempt: environment.GITHUB_RUN_ATTEMPT,
            environmentId: result.id,
            generation: accepted.deploymentGeneration,
            services: accepted.serviceArtifacts,
            previewServices: accepted.previewServices,
            artifacts: accepted.composition,
          }),
        }
      : { 'build-skipped': 'false' }),
    'environment-id': result.id,
    'preview-url': result.previewUrl || '',
    'configuration-revision': String(plan.revision),
    'deployment-skipped': String(accepted.deploymentSkipped === true),
  }
  if (environment.GITHUB_OUTPUT) {
    for (const [key, value] of Object.entries(outputs)) {
      const delimiter = randomUUID()
      await appendFile(environment.GITHUB_OUTPUT, `${key}<<${delimiter}\n${value}\n${delimiter}\n`)
    }
  }
  console.log(`SnapEnvs: ${result.observedState}; configuration revision ${plan.revision}.`)
  return outputs
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runAction().catch((error) => {
    console.error(`SnapEnvs: ${error.message}`)
    process.exitCode = 1
  })
}
