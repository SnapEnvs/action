# SnapEnvs for GitHub Actions

Build images on your GitHub runner and deploy previews using configuration stored in SnapEnvs. Your application repository needs a Dockerfile and a workflow. It does not need `snapenvs.json`, a copied JavaScript client, cluster credentials or a long-lived SnapEnvs token.

## Set up in SnapEnvs

1. Add the GitHub repository to a project with its immutable repository/owner IDs, trusted branches, base branch and service names.
2. For automatic builds, enable image publication for that repository and choose an enabled default registry space for the organization.
3. Under **Projects → your project → Pipeline**, select the repository. Save build context, Dockerfile, optional build target, port, health path, resources, runtime variables and migration command for every service. Paths are relative to the repository root. Store secrets in the project's Secrets tab and reference them with `secret:NAME`.
4. Configure project add-ons and lifetime in SnapEnvs. Copy the generated workflow into `.github/workflows/preview.yml` in the application repository, including the default branch. Its published workflow reference is pinned to a full commit SHA.

The reusable workflow uses an Ubuntu GitHub-hosted runner billed to the caller. By default each service builds sequentially with Docker, pushes to the SnapEnvs registry, and deploys the resulting immutable digest. No `secrets: inherit` is needed. Your repository/organization's Actions policy must allow this Action and reusable workflow.

## Docker layer cache

The default build uses a fresh BuildKit builder for each artifact and stores intermediate layers in the managed registry. The control API grants cache access to the verified GitHub run and attempt for its project, registry space, immutable repository, branch, trust policy, artifact and platform. Provider and runtime builds use separate cache manifests. Registry storage budgets and retention apply to the cache. The registry publishes each manifest after its blobs, so concurrent exports expose complete snapshots.

BuildKit resolves the current base image with `--pull` and checks each instruction, its inputs and its effective arguments. To reuse dependency installation after changing a class, copy the dependency manifests and resolve dependencies before copying application sources. Remote layer export covers intermediate stage filesystems. Files kept only in Dockerfile cache mounts stay with their builder. Build arguments are for non-secret values. Runtime secrets, the OIDC exchange and the registry login are outside the build context.

In **Environment → Builds → Docker build cache**, select the service and choose **Rebuild without cache**. The dispatch creates a new tracked attempt on the environment's branch. It starts an isolated build for the service's configured artifact, including both phases of a Keycloak provider build when applicable. Services consuming the same named artifact receive its resulting digest. Other selected artifacts use their normal cache. A later GitHub attempt can use the shared cache again.

The GitHub job summary and the SnapEnvs **Builds** history show the platform, cache outcome, builder-reported step numbers and operations, build and publication times, and the published digest. Manifest import time is shown when BuildKit reports it. Build time includes builder startup, import, lazy layer downloads and cache export, which can overlap with compilation. A missing manifest also covers eviction. BuildKit can import a manifest without finding a compatible layer. A selective skip carries the previously verified digest and has no build duration or cache hit. Cache import or export failures allow image publication to continue.

## Use the Action with an existing build

Keep your build and cache steps. Authenticate a custom publisher with the official `registry-auth` companion, then deploy one immutable image per configured service:

```yaml
permissions:
  contents: read
  id-token: write

# Inside your existing job:
steps:
  # ... checkout, tool installation and build steps ...
  - uses: SnapEnvs/action/registry-auth@f531b6996d949e59fd0a2c66807a8eb38b1a044e
    id: registry
    with:
      project: YOUR_PROJECT_UUID
  # ... publish with Docker or crane using the exported DOCKER_CONFIG ...
  # The image path starts with steps.registry.outputs.image-prefix.
  # Pass immutable digests from your publisher to the deployment step.
  - uses: SnapEnvs/action@f531b6996d949e59fd0a2c66807a8eb38b1a044e
    id: preview
    with:
      project: YOUR_PROJECT_UUID
      api-url: https://snapenvs.com
      images: |
        web=${{ steps.build.outputs.web-image }}
        worker=${{ steps.build.outputs.worker-image }}
```

Both Action references must use a published full commit SHA. Each image output must be a complete `registry/path@sha256:<64 hex characters>` reference. For an external registry, keep your own login step; the runtime must have its own pull access. Supplying `images` skips checkout/build/publication in this Action and requests only `DEPLOY` authority. Without `images`, use `actions/checkout` before the Action; Docker is required.

| Input          | Default                | Meaning                                                                       |
| -------------- | ---------------------- | ----------------------------------------------------------------------------- |
| `project`      | required               | SnapEnvs project UUID                                                         |
| `api-url`      | `https://snapenvs.com` | API origin, HTTPS except loopback for local tests                             |
| `images`       | empty                  | One `service=immutable-image` per line; empty builds every configured service |
| `wait`         | `true`                 | Wait for the accepted generation to become ready                              |
| `wait-seconds` | `600`                  | Readiness deadline, 1–3600 seconds                                            |

Outputs: `environment-id`, `preview-url`, `configuration-revision`, `deployment-skipped`. A partial release can be accepted with `deployment-skipped: true` when another required service has not been published yet; this is not a running preview.

## Selective builds

Enable the repository's `selectiveBuild` policy in **Pipeline → Advanced → Build artifacts and add-ons**. The reusable workflow checks out full history. For direct Action use, check out the exact event SHA with `fetch-depth: 0` into a clean workspace. Set the Action or reusable workflow input `force-full-build: true` to rebuild all required images on the configured platform. A new run with this input bypasses whole-plan reuse for a managed PR. Retries within the same run attempt keep the pinned decisions.

For each candidate, the Action compares its producing Git tree with the verified SHA and checks the managed manifest by digest. Missing history selects a full build. New artifacts, changed recipes and unavailable digests select a build for the affected artifact. A successful release always includes all images. An externally supplied `images` release supplies no selective-build provenance.

The Action and reusable workflow expose `build-skipped` when every artifact was reused and `composition` as JSON for selective releases. The composition includes the immutable repository ID, requested commit, run and environment IDs, accepted generation, service-to-artifact mapping and each artifact's decision, reason, image, producing run, branch and SHA. The GitHub App includes these decisions and image origins in the PR summary for the verified head. Check the observed generation before reporting that the requested revision is serving.

With `selectiveBuild.focusedPreview` enabled, SnapEnvs chooses runtime services for managed branch PRs from the full PR diff and transitive dependencies. Declare runtime links under `selectiveBuild.serviceDependencies`, for example `{"web":["api"],"api":["data"]}`. For these deployments the job summary and `composition.previewServices.included` and `.omitted` show the accepted selection. The `services` and `artifacts` mappings remain complete. Named destinations, uncertain changes and forced full builds keep the full composition.

## Registry authentication for custom publishers

`SnapEnvs/action/registry-auth` accepts `project` and `api-url` (default `https://snapenvs.com`). It exchanges GitHub OIDC for `IMAGE_PUBLISH` authority and selects the organization's enabled default registry space. Enable image publication on the configured GitHub source, with the same immutable repository/owner IDs and trusted branch requirements used by the deployment Action.

The companion exports `DOCKER_CONFIG` for subsequent steps and returns `host`, `image-prefix`, `username` and `expires-at`. It never exports the credential as an Action output. Docker and crane read the isolated configuration automatically; no copied API client or stored SnapEnvs token is needed. Existing Docker credentials are preserved. A post action removes the temporary credential directory, including after a failed publication.

Run authentication immediately before publication. The credential is bounded by the GitHub OIDC expiry and at most 15 minutes. It does not refresh in the background: invoke the companion again immediately before a later publication if necessary. Only trusted later steps may read the configuration; do not upload/cache that directory. Registry authentication does not deploy or create a pipeline plan. The deployment Action requests its own `DEPLOY` identity and uses the saved service configuration.

The standalone deployment Action also accepts `wait-interval` from 1 to 30 seconds (default 2). Set `wait-interval: 1` when a faster readiness check is useful. This changes polling only; it does not change application health checks.

## Publish application files over a cached runtime

`SnapEnvs/action/publish-image` provides the fast path for applications that do not need compilation. It installs checksum-pinned crane 0.22.1, appends one deterministic application layer to a remote runtime digest, and pushes an immutable image. It uses the preceding `registry-auth` step's `DOCKER_CONFIG`; it does not request credentials or deploy by itself.

Replace `FULL_PUBLISHED_COMMIT_SHA` below with the same full published Action commit in all three steps:

```yaml
steps:
  # Check out the dispatched commit and run your application's tests first.
  - uses: SnapEnvs/action/registry-auth@FULL_PUBLISHED_COMMIT_SHA
    id: registry
    with:
      project: YOUR_PROJECT_UUID
  - uses: SnapEnvs/action/publish-image@FULL_PUBLISHED_COMMIT_SHA
    id: image
    with:
      image: ${{ steps.registry.outputs.image-prefix }}/app
      files: |
        app
        web
        migrations
        gunicorn.conf.py
        release.json
      env: |
        DEMO_COMMIT=${{ github.sha }}
        DEMO_BRANCH=${{ github.ref_name }}
  - uses: SnapEnvs/action@FULL_PUBLISHED_COMMIT_SHA
    with:
      project: YOUR_PROJECT_UUID
      images: app=${{ steps.image.outputs.image }}
      wait-interval: '1'
```

| Input | Default | Meaning |
| --- | --- | --- |
| `image` | required | Registry repository without a tag or digest |
| `context` | `.` | Source directory inside the checked-out repository |
| `files` | required | One relative file or directory per line, without globs |
| `runtime-key-files` | `Dockerfile`, `requirements.txt` | Ordered runtime build inputs, one per line; must include `Dockerfile` |
| `destination` | `/app` | Application directory inside the image |
| `uid` / `gid` | `10001` / `10001` | Application file ownership |
| `env` | empty | One non-secret `KEY=value` image configuration entry per line |

The Dockerfile must have a `runtime` target that contains the dependencies, user, command and other runtime settings. Application files are copied by this companion, so instructions in subsequent Dockerfile stages are not executed. Pin base images by digest and list **every file used by the runtime target** in `runtime-key-files`. Otherwise dependency changes cannot invalidate the cache. Changing their order also changes the cache key. Cache keys preserve the original light-demo publisher's `Dockerfile`/`requirements.txt` format.

A missing runtime manifest triggers `docker build --platform linux/amd64 --target runtime` and a push once. Authentication or transport failures stop publication instead of rebuilding. Every application release starts from the runtime digest, so layers do not accumulate. Source files are sorted and copied with mode `0644`, the configured ownership and a zero timestamp; executable files, symlinks and arbitrary build steps are outside this fast path. Git metadata, `.env` files and symlinks are rejected; Python bytecode is omitted. Only select files safe to publish: this is an allowlist, not a general secret scanner.

Outputs are `image`, `digest`, `seconds` and `runtime-cache-miss`. JSON log metrics include runtime lookup/build time, layer bytes and push time. `seconds` excludes crane installation; use the entire Action step and workflow timestamps for customer-facing latency. The companion requires Linux amd64, Python 3.12+, curl, tar and Docker for a cache miss; `ubuntu-24.04` supplies these tools. No Python packages, Node packages or copied publisher script are needed in the application repository.

## Trust, retries and lifecycle

Only repository-owned `push` and `workflow_dispatch` jobs on trusted branch refs are accepted. Fork PRs, `pull_request`, `pull_request_target` and tags are rejected. Anyone allowed to push a trusted branch can publish its previews. OIDC binds the run ID, attempt, repository identity, branch and commit; using a reusable workflow is not an additional authorization boundary.

The first plan request pins an immutable service configuration and project lifetime for that run attempt. Retries reuse it and the same server-assigned ordering sequence. Edits during a build apply to the next execution; GitHub **Re-run jobs** creates a new attempt and selects the latest configuration. Repeating the same release is idempotent; submitting different digests for the same attempt is a conflict. Once a newer sequence has been accepted for a repository/branch, an older release cannot replace it. Avoid two independently different releases from the same repository/project in the same GitHub run attempt.

The build plan contains build paths; runtime variables and project secrets are not injected into Docker builds. The existing release/status API can return the environment specification, including variable references, but never resolves project secrets for the runner. Credentials renew before expiry and immediately before publication after a long build. Docker credentials are stored in a temporary isolated directory and removed afterward. A bounded, redacted build failure is reported to SnapEnvs.

Previews expire using the project's lifetime. Sleep, wake and early destruction remain available in SnapEnvs. Automatic PR comments, PR close/delete-branch cleanup, build secrets, remote build contexts, multi-platform builds and custom registry authentication are not provided by the default reusable workflow. Use your own build plus `images` for advanced builds. The standalone Action can run on a trusted runner with Node 24 Action support; automatic build mode requires Linux with Docker and the Buildx plugin with the docker-container driver. The default workflow runs on `ubuntu-24.04`.

## Development

This directory is the distribution source. The application repository's `docs/github-actions.md` describes packaging and publication; `scripts/package-github-integration.mjs` assembles the deployment Action, registry authentication and image publishing companions, tests and reusable workflow without publishing them. Tests run with `npm run test:github` in the application repository, including the Python publisher suite and the isolated standalone distribution tests.

GitHub references: [reusable workflows](https://docs.github.com/en/actions/how-tos/reuse-automations/reuse-workflows), [Action metadata](https://docs.github.com/en/actions/reference/workflows-and-actions/metadata-syntax), [OIDC claims](https://docs.github.com/en/actions/reference/security/oidc).

## Named CI destinations

Choose **CI destination** in the project pipeline page. Automatic branch preview remains the
legacy default. Selecting `dev` or `staging` saves that exact environment ID with the
configuration revision. The official published workflow needs no new input or client update.
Each run keeps its original destination, including retries and configuration edits while it
builds. A destroyed or inaccessible target fails; its name is never used to find a replacement.
Only the selected environment is redeployed. Its private access, wake policy, deadline and
persistent add-ons remain in place. See [named environments](../../docs/named-environments.md).

## Functional checks on ready PR previews

Open **Pipeline → Preview checks → Functional preview test** for the source repository. Set a check name (for example **Checkout test**), a workflow filename, the exact name of the step that must pass, and a deadline in seconds. Select Mailpit if the suite reads the inbox. A versioned QA prerequisite such as `pending-order@1` keeps the suite waiting for that scenario. The repository grant must permit dispatch. The GitHub App needs Actions write, Checks write and Pull requests read on this repository.

Add a separate workflow to the repository's **default branch**. The runner executes that trusted workflow against the ready preview. For example, a team with order and inbox scripts can configure **Find confirmation in Mailpit** as the required step. Use a published full commit of the companion Action distribution in place of the placeholder.

```yaml
name: Checkout suite
on:
  workflow_dispatch:
    inputs:
      snapenvs_request:
        type: string
        required: true
permissions:
  contents: read
  id-token: write
jobs:
  checkout-test:
    runs-on: ubuntu-24.04
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
        with:
          persist-credentials: false
      - name: Preview access
        uses: SnapEnvs/action/functional-test@FULL_PUBLISHED_COMMIT_SHA
        with:
          project: YOUR_PROJECT_UUID
          attempt: ${{ inputs.snapenvs_request }}
      - name: Approve the test order
        run: ./qa/approve-order
      - name: Find confirmation in Mailpit
        run: ./qa/assert-order-email
```

The job receives `SNAPENVS_PREVIEW_URL`, `SNAPENVS_PREVIEW_COOKIE`, `SNAPENVS_TEST_SHA` and `SNAPENVS_TEST_GENERATION`. For a homepage suite, the required step can run `curl --fail --silent --output /dev/null --cookie "$SNAPENVS_PREVIEW_COOKIE" "$SNAPENVS_PREVIEW_URL/"`. With Mailpit enabled, the job also gets `SNAPENVS_MAILPIT_URL` and `SNAPENVS_MAILPIT_COOKIE`. Mailpit machine access permits GET and HEAD. Use each cookie only at its own origin. Send the preview origin in the `Origin` header for POSTs. Correlate email assertions with the order or recipient created by this attempt. Keep cookies and inbox contents out of logs and artifacts. The companion revokes its credentials in its post step. Expiry is enforced by the gateway even if the runner disappears.

SnapEnvs records the current repository ID, open PR, head SHA, generation and image digest and SHA of each service. The Check Run links to a project-authorized report. A check can be selected as a required status check in the repository's merge rules. **Run again** in the project's Pipeline tab starts a fresh suite attempt on the current generation and preserves earlier reports.

## Visual regression on ready PR previews

Open **Pipeline → Preview checks → Visual regression** for a GitHub repository. The GitHub App needs Actions write, Checks write and Pull requests read, and the repository grant must permit dispatch. Visual checks can run alongside functional tests. They have their own results and retries.

1. Use **Install the GitHub Actions workflow** to copy the generated file to `.github/workflows/snapenvs-visual-regression.yml` on the default branch. Pin both `functional-test` and `visual-regression` to the same published Action commit containing these companions. Keep the two step names and the dispatch input intact.
2. Specify up to ten paths, one per line, such as `/` and `/cart`. Use paths without query strings or fragments. Choose a viewport, a reference set such as `desktop`, and the percentage of pixels allowed to change on each route. For example, 0.1% allows 1,024 changed pixels at 1280 × 800.
3. Select **Enable visual regression**. SnapEnvs waits for an open same-repository PR and its current, fully running preview. It pins the PR base commit, head SHA, environment generation and service composition. The customer workflow runs on the trusted default branch. The runner uses an expiring, generation-bound preview cookie and reads reference PNGs from the pinned base commit.
4. Open the **SnapEnvs / Visual regression** check on the PR or select an attempt in **Visual reports**. The project report shows per-route measurements and links to the GitHub artifact. Extract the archive and open `index.html` to review the before, after and highlighted difference images. The artifact also includes `report.json`.

### First references and updates

A missing reference produces a candidate in `after/` and a neutral **BASELINE_REQUIRED** check if all other routes pass. Review the candidate and commit approved PNGs with their original filenames to `.snapenvs/visual-regression/<reference-set>/` on the PR base branch. Use **Run again** in SnapEnvs after those files land. Each filename identifies a route and viewport, so changing the route order preserves references. Use the same process to approve an intentional change. The Action never writes to the repository.

The comparison counts exact pixel differences in the viewport at 1× scale. Exceeding the limit on any route, a failed capture or a malformed reference fails the check. Changes to the PR base or preview during the run invalidate the result. Configuration edits take effect on the next attempt.

Use deterministic synthetic data safe for everyone who can read the repository's Actions artifacts. Screenshots stay in GitHub with a requested 14-day retention. SnapEnvs receives route measurements and the artifact ID. The browser uses a fresh context per route, light mode, UTC, reduced motion and same-origin resources. Host required fonts, scripts and styles on the preview origin.

For a local test, run `npm ci --ignore-scripts` inside `visual-regression/`, then `npx playwright install --only-shell chromium` and `npm test`. Set `VISUAL_TEST_CHROME` to a local Chrome executable to skip the browser download. The test uses a temporary Git repository and a loopback preview.

## Lighthouse audits on ready PR previews

Open **Pipeline → Preview checks → Lighthouse audits** for a GitHub repository. Install the workflow below as
`.github/workflows/snapenvs-lighthouse.yml` on its default branch. Use the full published commit
of a distribution that contains the `lighthouse` companion. The console generates the example
from the project's GitHub workflow pin. The GitHub App needs Actions write, Checks write and
Pull requests read permissions, and the repository grant must allow dispatch.

```yaml
name: SnapEnvs Lighthouse
on:
  workflow_dispatch:
    inputs:
      snapenvs_request:
        type: string
        required: true
permissions:
  id-token: write
jobs:
  lighthouse:
    runs-on: ubuntu-24.04
    timeout-minutes: 15
    steps:
      - name: Lighthouse audit
        uses: SnapEnvs/action/lighthouse@FULL_PUBLISHED_COMMIT_SHA
        with:
          project: YOUR_PROJECT_UUID
          attempt: ${{ inputs.snapenvs_request }}
```

Enter 1 to 10 unique application paths, one per line, for example `/` and `/checkout`.
Use the final path after redirects. Paths support letters, numbers, dots, hyphens,
underscores, tildes and slashes. Query strings, fragments, dot segments and the reserved
`/__snapenvs` area are excluded. Choose **Enable Lighthouse** to start automatic checks.
The initial minimums are 75 for performance, 90 for accessibility, 80 for SEO and 90 for
best practices. Set a minimum to 0 to measure a category without requiring a higher score.

SnapEnvs dispatches one independent **SnapEnvs / Lighthouse** check per ready PR preview
generation. The workflow and step names above are part of the integration. Keep this job
on a trusted branch without checking out PR code. The Action installs locked dependencies
with npm and uses Chrome on the runner. A short-lived, generation-bound cookie opens private
pages in isolated browser contexts. The Action sends only the configured paths and four
integer scores per path to SnapEnvs. It revokes access on submission, with a post step and
expiry as fallbacks. Raw Lighthouse output, screenshots, page content and cookies stay out
of reports and workflow artifacts.

Every route must meet all four minimums. A missing score, failed navigation, redirect or
incomplete report cannot pass. The check links to a project-authorized report with the
original thresholds, scores, revision and service images. Open it from the check, **Audit
reports** or the preview revision. **Run again** uses the latest settings for the current
generation and preserves earlier attempts. Disabling audits keeps past reports and leaves
functional preview tests and their promotion requirements unchanged.
