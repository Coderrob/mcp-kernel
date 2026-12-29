# Development

## Install and verify

The repository pins Yarn through `packageManager` and the Node major through `.node-version` and `.nvmrc`.

```bash
corepack enable
yarn install --immutable
yarn verify
```

`verify` runs formatting, lint, production and test type checking, source architecture checks, circular dependency detection, unused dependency/export checks, the Rollup build, coverage tests, downstream type/runtime consumer checks, and package file verification. Per-file coverage thresholds are 95% for statements, branches, functions, and lines.

| Command                   | Purpose                                                                                 |
| ------------------------- | --------------------------------------------------------------------------------------- |
| `yarn build`              | Build the ES module, its source map, and bundled declarations.                          |
| `yarn lint`               | Run ESLint with no warnings allowed.                                                    |
| `yarn test`               | Run Vitest with coverage.                                                               |
| `yarn typecheck`          | Check source and test TypeScript.                                                       |
| `yarn verify`             | Run formatting, lint, types, tests, the build, and all package checks.                  |
| `yarn format`             | Apply repository formatting; `yarn format:check` only reports.                          |
| `yarn consumer:check`     | Validate downstream TypeScript and load the built entry point.                          |
| `yarn package:check`      | Validate the npm tarball file allowlist without publishing.                             |
| `yarn architecture:check` | Check source layout, colocated tests, and circular imports.                             |
| `yarn knip`               | Find unused files, exports, and dependencies.                                           |
| `yarn release:prepare`    | Version the pending changelog notes; see [Prepare a release PR](#prepare-a-release-pr). |
| `yarn release:publish`    | Verify and publish to npm; meant for the publishing workflow.                           |

`verify` builds before running tests so its coverage report remains available. Standalone `build` cleans generated distribution and coverage directories. Run `yarn test` after a standalone build when retaining a coverage report is needed. Consumer and package checks require an existing build.

Internal imports reference the module that defines each symbol. Re-exports are limited to `src/index.ts`, the package's public entry point; ESLint enforces this boundary for production source.

## Dependencies

Dependabot checks npm packages, GitHub Actions, and the documentation requirements every Monday. One group combines all three into a single pull request, only one stays open at a time, and a release must be 12 days old before it is proposed. Security updates are not subject to that delay.

For a manual upgrade, use `yarn up <package>@<range>`. Direct upgrades leave transitive versions in place, so refresh those with `yarn up -R '*' '@*/*'` and check the result with `yarn npm audit --all --recursive`. Yarn rejects versions published within the last 24 hours; choose an older release rather than bypassing that gate.

Some packages must stay below their latest major version:

| Package       | Held at | Reason                                                                                            |
| ------------- | ------- | ------------------------------------------------------------------------------------------------- |
| `typescript`  | 5.x     | `madge` and the zero-tolerance ESLint plugin accept only 5.x, and typescript-eslint stops at 6.0. |
| `rollup`      | 4.x     | `rollup-plugin-dts` does not accept 5.x.                                                          |
| `@types/node` | 24.x    | The types match the oldest supported Node.js major version.                                       |

## Documentation

Documentation uses [MkDocs](https://www.mkdocs.org/user-guide/configuration/) with the root `mkdocs.yml` and Markdown files in `docs/`.

Create a Python virtual environment and install the pinned documentation tool:

```bash
python -m venv .venv
# Linux/macOS
.venv/bin/python -m pip install -r requirements-docs.txt
.venv/bin/python -m mkdocs build --strict
.venv/bin/python -m mkdocs serve
```

On Windows, replace `.venv/bin/python` with `.venv/Scripts/python.exe`. The generated `site/` directory is ignored by Git and is excluded from the npm package. The strict build fails on documentation warnings, including broken internal links.

Keep diagrams and the logo in `docs/assets/`. The README uses [how the pieces fit](assets/how-it-fits.svg) and [the tool call steps](assets/tool-call.svg), which are plain SVG files you can edit as text. The [lifecycle visual](assets/tool-lifecycle.png) explains the architecture guide, and the [logo](assets/mcp-kernel-logo.png) appears on the documentation home page. When replacing an asset, check its labels against current behavior, verify readability at documentation width, provide meaningful Markdown alt text, and optimize large binaries. The surrounding Markdown remains the accessible source of operational detail.

## CI and releases

`.github/workflows/ci.yml` runs on pull requests, pushes to `main`, and manual dispatch. It runs `yarn verify` on Linux and Windows, including an npm pack dry run that checks the package file allowlist. CI does not run `npm publish`, including its dry-run mode; publishing belongs to the release workflow. A separate Python job builds the documentation in strict mode. New pushes cancel superseded runs for the same ref.

### Prepare a release PR

In GitHub, open **Actions → Create release PR → Run workflow**, select the default branch, and choose a version increment:

| Selection  | Example from 1.2.3 |
| ---------- | ------------------ |
| `major`    | 2.0.0              |
| `minor`    | 1.3.0              |
| `revision` | 1.2.4              |

While the package is in initial `0.y.z` development, a minor increment can include incompatible changes. Never release an incompatible change as a `revision`, because applications that depend on `^0.y.z` receive it automatically. The changelog must identify each break and how to adapt. Once the public API is stable at `1.0.0`, use a major increment for incompatible API changes.

The workflow updates `package.json`, assigns the Unreleased notes to the new dated version, updates comparison links, and adds a fresh empty Unreleased section. It refreshes the lockfile, runs `yarn verify`, and opens or updates the single `release/next` PR. Rerunning it before merge recalculates the release from the latest default branch. Empty Unreleased sections and malformed version or changelog data fail before either release file is changed.

For local preparation, run `yarn release:prepare revision` (or `major`/`minor`), then `yarn install --mode=update-lockfile` and `yarn verify`. Preparation does not commit, tag, or publish. Continue adding changes to Unreleased after the release PR is merged.

The repository must allow GitHub Actions to create pull requests under **Settings → Actions → General → Workflow permissions**. The release workflow grants write access only to repository contents and pull requests. PR workflows created with `GITHUB_TOKEN` may require a maintainer to approve their run; the release workflow validates the proposed changes before opening the PR. See [GitHub's workflow trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow).

### Publish the merged version

After merging the release PR, publish a GitHub release at the merge commit with a tag formatted `vX.Y.Z_<first seven commit SHA characters>` (for example, `v0.2.0_d11bce2`). `.github/workflows/publish.yml` checks that the version prefix matches `package.json` and the suffix matches the tagged commit before running `yarn release:publish` in the `npm` environment. The release title may remain the plain version, such as `v0.2.0`.

Configure one of these authentication options before publishing:

- **Token:** create an npm granular access token with read/write permission for the package or its scope and the permissions needed for unattended publishing. In GitHub, open **Settings → Environments → npm → Environment secrets** and add it as `NPM_TOKEN`. The publish step maps this secret to `NODE_AUTH_TOKEN`; no token belongs in repository files. The npm account must have permission to publish `@coderrob/mcp-kernel`, and package publishing settings must allow token authentication. See [npm token setup](https://docs.npmjs.com/creating-and-viewing-access-tokens/).
- **Trusted publishing:** configure a GitHub Actions trusted publisher in the npm package settings with owner `Coderrob`, repository `mcp-kernel`, workflow filename `publish.yml`, and environment `npm`. Allow direct `npm publish`. Leave `NPM_TOKEN` unset when using this option; the workflow already grants `id-token: write`. This requires the npm-side trust configuration, not just the workflow file. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/).

The workflow starts when a GitHub release is published; pushing a tag alone does not trigger it. Authentication must be configured before that run. Configure any desired protection rules on the GitHub `npm` environment.

If a publish run fails before npm publication and the tagged commit still matches the release, merge the workflow fix before retrying. A rerun uses the workflow from the original tag and cannot pick up a newer fix on `main`. The manual recovery path uses the current workflow, checks out the existing published release tag, verifies its version and commit suffix, and then publishes:

```bash
gh workflow run publish.yml --ref main -f release_tag=v0.2.0_d11bce2
```

Check the npm registry first so an already-published version is not submitted twice.

`yarn release:publish` runs the full verification suite and publishes with public access and provenance. It is intended for the configured GitHub publishing environment. The command uses `--ignore-scripts` after verification to avoid executing verification twice. Direct `npm publish` still runs the `prepublishOnly` verification hook. There is deliberately no script named `publish`: npm treats that name as a lifecycle hook, which could recursively call publication.
