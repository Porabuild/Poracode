# Contributing to Poracode

Thanks for thinking about contributing! Bug reports, docs fixes, new providers, and features are all welcome.

By contributing, you agree your work is licensed under the [Apache License 2.0](../LICENSE).

## Before you start

- For anything non-trivial, [open an issue](https://github.com/Porabuild/Poracode/issues/new/choose) first so we can align on scope.
- Search [existing issues](https://github.com/Porabuild/Poracode/issues) and [PRs](https://github.com/Porabuild/Poracode/pulls) to avoid duplicates.

## Local setup

You'll need Node `>= 26.13.0` (see `.nvmrc`) and the Bun preview pinned in `package.json#packageManager`.
Run `node scripts/setup-bun.mjs --run install --frozen-lockfile` to bootstrap the pinned Bun and install dependencies. The pinned preview provides the built-in checker, linter, and formatter.

```bash
git clone https://github.com/<your-username>/poracode.git
cd poracode
node scripts/setup-bun.mjs --run install --frozen-lockfile
node scripts/setup-bun.mjs --run run dev
```

Handy scripts:

| Script             | What it does                             |
| ------------------ | ---------------------------------------- |
| `bun run dev`      | Run the Electron app in dev mode         |
| `bun run checks`   | Check formatting, lint and types         |
| `bun run fmt`      | Format with Bun                          |
| `bun run test`     | Run tests affected by local changes      |
| `bun run test:all` | Run the full test suite (`vitest`)       |
| `bun run verify`   | Run fresh checks and the full test suite |
| `bun run build`    | Build renderer + Electron bundles        |

Checks and desktop renderer builds cache automatically; `verify` and CI run fresh. Use `bun run checks --force` or `bun run build --force` to rerun those tasks.

Use `bun run lint --fix` for lint fixes. `dev:electron` launches the app against an existing renderer server; `dev:runtime` only watches and rebuilds the host bundles. `typecheck:tsc` remains available to compare with the TypeScript 7 compiler.

### Windows and WSL development

For WSL-backed forge requests from a Windows development build, install and initialize a default WSL distro first (`wsl --install`, then launch the distro once and finish its Linux user setup). Inside that distro, install Rust via rustup and the Linux build tools (`sudo apt-get install build-essential cmake perl musl-tools`). The pinned workspace toolchain is in `native/rust-toolchain.toml`. On `bun run dev`, the launcher builds the forge HTTP helper for the default distro's architecture when no suitable binary is staged. It keeps the app launchable when WSL or the Rust/musl toolchain is unavailable, and logs that WSL forge requests will be unavailable until the helper is prepared. To retry after setup, run `node scripts/prepare-forge-http.mjs --build-in-wsl` from the checkout.

Release packaging does not build in WSL: CI stages the Linux x64 and arm64 musl helpers from their native Linux runners, then validates both artifacts on Windows before packaging.

## Pull request flow

1. Fork the repo and branch from the latest `master`. Name the branch `123-short-slug` when it fixes issue #123, otherwise `<type>/short-slug` (for example `fix/sidebar-pending-identity`).
2. Keep the change scoped to one thing.
3. Write commit subjects and the PR title as [Conventional Commits](https://www.conventionalcommits.org/): `type(scope): subject`, imperative, lowercase, no trailing period, 72 characters or fewer. Prefix the issue number when there is one: `#123 fix(sidebar): show worktree identity while pending`.
4. Before pushing, follow the [verification guide](../.agents/skills/verify/SKILL.md). For ordinary edits run `bun run checks` and `bun run test --since origin/master` (use the upstream base ref for a fork). Shared runtime, IPC, native/Rust, migration, dependency, build or test configuration changes need `bun run verify`. Keep the commit hooks enabled.
5. Open a PR against `master` and fill in the template. Start the body with `Closes #123` when it resolves an issue. Add screenshots when they help review a visible UI change (before/after when existing UI looks different), and list only the checks you actually ran.
6. Resolve blocking review threads and let the required checks finish. When a merge queue is active, it tests the PR together with earlier entries against the latest base. Wait for GitHub to confirm the merge.

Update your branch for conflicts, integration fixes or a strict direct-merge requirement. Avoid repeated base merges while the queue is handling integration. Agents follow the same flow through the skills in `.agents/skills/`.

## Code style & deeper docs

Bun reads `.oxlintrc.json`, `.oxlintrc.type-aware.json`, and `.oxfmtrc.json` as the source of truth for lint and formatting rules. For architecture, agent adapters, UI patterns, and editing rules, read [`AGENTS.md`](../AGENTS.md) and `.agents/docs/`; please skim the relevant one before changing those areas.

## Reporting issues

Use the [issue templates](https://github.com/Porabuild/Poracode/issues/new/choose). Include OS, Poracode version, the agent(s) involved, and reproduction steps.

For security issues, don't open a public issue. See [SECURITY.md](SECURITY.md).

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).
