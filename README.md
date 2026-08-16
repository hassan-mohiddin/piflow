<p align="center">
  <a href="https://github.com/hassan-mohiddin/piflow"><strong>PiFlow</strong></a>
</p>
<p align="center">
  <a href="https://discord.com/invite/3cU7Bz4UPx"><img alt="Discord" src="https://img.shields.io/badge/discord-community-5865F2?style=flat-square&logo=discord&logoColor=white" /></a>
  <a href="https://www.npmjs.com/package/@hassangameryt/piflow"><img alt="npm" src="https://img.shields.io/npm/v/@hassangameryt/piflow?style=flat-square" /></a>
</p>

# PiFlow Agent Harness

PiFlow is an independently released coding-agent CLI built from the PiFlow upstream project. It keeps upstream library package identities while owning its launcher, state, synchronization, and release artifacts.

* **[@hassangameryt/piflow](packages/coding-agent)**: Interactive PiFlow coding agent CLI
* **[@earendil-works/pi-agent-core](packages/agent)**: Agent runtime with tool calling and state management
* **[@earendil-works/pi-ai](packages/ai)**: Unified multi-provider LLM API (OpenAI, Anthropic, Google, …)

To learn more about PiFlow:

* [Visit the PiFlow repository](https://github.com/hassan-mohiddin/piflow)
* [Read the local documentation](packages/coding-agent/docs/index.md), but you can also ask the agent to explain itself

## All Packages

| Package | Description |
|---------|-------------|
| **[@earendil-works/pi-telemetry](packages/telemetry)** | Vendor-neutral telemetry contracts, reference adapter, conformance tests, and typed schemas |
| **[@earendil-works/pi-ai](packages/ai)** | Unified multi-provider LLM API (OpenAI, Anthropic, Google, etc.) |
| **[@earendil-works/pi-agent-core](packages/agent)** | Agent runtime with tool calling and state management |
| **[@hassangameryt/piflow](packages/coding-agent)** | Interactive PiFlow coding agent CLI |
| **[@earendil-works/pi-tui](packages/tui)** | Terminal UI library with differential rendering |

For Slack/chat automation and workflows see [earendil-works/pi-chat](https://github.com/earendil-works/pi-chat).

## Permissions & Containerization

PiFlow does not include a built-in permission system for restricting filesystem, process, network, or credential access. By default, it runs with the permissions of the user and process that launched it.

If you need stronger boundaries, containerize or sandbox Pi. See [packages/coding-agent/docs/containerization.md](packages/coding-agent/docs/containerization.md) for three patterns:

- **Gondolin extension**: keep `piflow` and provider auth on the host while routing built-in tools and `!` commands into a local Linux micro-VM.
- **Plain Docker**: run the whole `piflow` process in a local container for simple isolation.
- **OpenShell**: run the whole `piflow` process in a policy-controlled sandbox.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution guidelines and [AGENTS.md](AGENTS.md) for project-specific rules (for both humans and agents).  Longer term plans for PiFlow can also be found in [RFCs](https://rfc.earendil.com/keyword/pi/).

## Development

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
npm run build         # Refresh model data, then build all packages
npm run build:offline # Rebuild using existing model data without network access
npm run check         # Lint, format, and type check
./test.sh            # Run tests (skips LLM-dependent tests without API keys)
./pi-test.sh         # Run piflow from sources (can be run from any directory)
```

### Local PiFlow development

Build the coding-agent workspace, then run the checkout through the PiFlow development launcher:

```bash
npm run build --workspace=@hassangameryt/piflow
npm run piflow:dev -- --version
```

The launcher uses `~/.piflow-dev/agent` for global settings, sessions, package resources, and
managed caches. It refuses state roots that overlap released PiFlow (`~/.piflow/agent`) or
official Pi (`~/.pi/agent`), clears inherited model and session selectors, and disables the
released PiFlow self-update path. Project `.piflow/` resources remain shared with the current
checkout and are not claimed to be isolated by this launcher.

Use the released PiFlow invocation for host updates. Local development and released PiFlow are
separate invocations; running the development launcher does not replace the released executable.

### PiFlow-owned launcher and import

The checkout-owned launcher uses the released-state root and never inherits the local-development
state or the old `FREEFLOW_RUNTIME` marker:

```bash
./bin/piflow --version
./bin/piflow import --from ~/.pi/agent
```

Import is transactional and writes `piflow-import-receipt.json`. It preserves the target's sessions
and run history, keeps npm/Git package specifications unchanged, copies referenced absolute local
packages with stable identities, and leaves credentials unchanged unless `--include-credentials`
is supplied. A pre-import target backup is retained for recovery. The previous Freeflow-owned
launcher and import tooling have been removed. Freeflow retains policy and exact-commit snapshot
generation; PiFlow owns launch, import, host updates, isolated state, and upstream synchronization.

### Freeflow development source and clean installs

For local Freeflow integration, refresh a committed snapshot in the Freeflow repository with
`npm run snapshot:refresh`; do not use an uncommitted Freeflow working tree as a release source. A
clean-install test should use a fresh checkout or release and temporary state/package-cache roots.
It does not require deleting official Pi state or migration rollback evidence.

### Upstream synchronization and release promotion

The scheduled or manually dispatched `Upstream Sync` workflow checks the canonical Pi release tags, prepares an isolated synchronization, runs verification, and opens or updates a `piflow/upstream/...` pull request. It never merges `main` or publishes a release automatically. A reviewed PR can be handled in either of two ways through `Release Promotion` (the supported upstream merge path; do not use the normal GitHub merge button):

- `merge-only`, leaving `main` intentionally unreleased so additional PiFlow changes can be added;
- `merge-and-release`, merging the approved PR and releasing that resulting commit.

After a merge-only adoption, use `Release Promotion` with `release-current-main` to release the current `main`, including subsequent PiFlow changes. Select the `patch` or `minor` product-version bump explicitly. Release publication is called as a reusable workflow only after exact tag/main validation; it is not triggered by pushing a tag alone.

## Building standalone binaries from release source

GitHub releases include a versioned source archive covered by the release's `SHA256SUMS` file. Extract it and run the same build script used for PiFlow standalone binaries:

```bash
VERSION="<release-version>"
tar -xzf "piflow-${VERSION}-source.tar.gz"
cd "piflow-${VERSION}"
./scripts/build-binaries.sh --offline-model-data --platform linux-x64 --out "$PWD/out"
```

The source archive includes the generated provider model data used for the release. `--offline-model-data` builds with that snapshot instead of refreshing it from live provider catalogs. The script still installs dependencies, builds the monorepo, compiles the Bun executable, and stages its runtime assets. Package maintainers who provide dependencies separately can pass `--skip-install --skip-deps`.

## Supply-chain hardening

We treat npm dependency changes as reviewed code changes.

- Direct external dependencies are pinned to exact versions. Internal workspace packages remain version-ranged.
- `.npmrc` sets `save-exact=true` and `min-release-age=2` to avoid same-day dependency releases during npm resolution.
- `package-lock.json` is the dependency ground truth. Pre-commit blocks accidental lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1` is set.
- `npm run check` verifies pinned direct deps, native TypeScript import compatibility, and the generated coding-agent shrinkwrap.
- The published CLI package includes `packages/coding-agent/npm-shrinkwrap.json`, generated from the root lockfile, to pin transitive deps for npm users.
- Release smoke tests use `npm run release:local` to build, pack, and create isolated npm and Bun installs outside the repo before tagging a release.
- Local release installs, documented npm installs, and `piflow update --self` use `--ignore-scripts` where supported.
- CI installs with `npm ci --ignore-scripts`, and a scheduled GitHub workflow runs `npm audit --omit=dev` plus `npm audit signatures --omit=dev`.
- Shrinkwrap generation has an explicit allowlist for dependency lifecycle scripts; new lifecycle-script deps fail checks until reviewed.

## Share your OSS coding agent sessions

If you use PiFlow or other coding agents for open source work, please share your sessions.

Public OSS session data helps improve coding agents with real-world tasks, tool use, failures, and fixes instead of toy benchmarks.

For the full explanation, see [this post on X](https://x.com/badlogicgames/status/2037811643774652911).

To publish sessions, use [`badlogic/pi-share-hf`](https://github.com/badlogic/pi-share-hf). Read its README.md for setup instructions. All you need is a Hugging Face account, the Hugging Face CLI, and `pi-share-hf`.

You can also watch [this video](https://x.com/badlogicgames/status/2041151967695634619), where I show how I publish my `pi-mono` sessions.

I regularly publish my own `pi-mono` work sessions here:

- [badlogicgames/pi-mono on Hugging Face](https://huggingface.co/datasets/badlogicgames/pi-mono)

## License

MIT

PiFlow is an independent distribution and does not use the upstream Pi website or release channel.
