# Contributing

How changes get from an idea to a running server. The architecture and the rules that must hold are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Agents (and people) start with [AGENTS.md](AGENTS.md): the standing rules every change must respect.

## What does not belong here

Search plugins, lists of download sites, links to content, and anything about one person's setup: names, addresses, keys, logs. `test/publicRepo.test.js` catches the common cases.

## Branches and pull requests

- `main` is what the PC runs. Nothing is pushed to it directly.
- Work on a branch named `<type>/<short-topic>`, for example `feat/tailscale-identity` or `fix/plex-delete-409`.
- Open a pull request. CI must be green before it is merged.
- Merge with **Squash and merge**, so each pull request is one commit on `main` and its title becomes the changelog entry.

## Commit and PR titles

[Conventional Commits](https://www.conventionalcommits.org/): `type(scope): summary`, in the imperative, under 72 characters.

| Type | Use for | In the changelog |
|---|---|---|
| `feat` | something a user can see or do | Features |
| `fix` | a bug fix | Fixes |
| `perf` | faster, no behaviour change | Performance |
| `refactor`, `test`, `docs`, `build`, `ci`, `chore` | everything else | hidden |

Scopes in use: `access`, `ui`, `tv`, `plex`, `jellyfin`, `downloads`, `catalog`, `system`, `setup`, `deploy`, `deps`.

A breaking change (a config key renamed, a route removed) adds `!` after the type and says what to do in the PR's **Operator notes**.

## Checks

`npm run check` runs ESLint, the type check and the tests. CI also runs:

| Job | What it catches |
|---|---|
| Dependency audit | known vulnerabilities in runtime dependencies |
| Secret scan | API keys, tokens and passwords anywhere in git history |
| PowerShell parse and encoding | syntax errors and non-ASCII characters in `.ps1` files |
| Browser tests and screenshots | a page that breaks in Chrome: console errors, sideways scrolling, the welcome guide, focus, the offline banner |
| Conventional PR title | titles the changelog cannot sort |
| Setup test (clean Windows) | installer regressions; runs only when setup files change |

`npm run check:all` runs all of this on your own computer, except the title and the setup test.

## Review

- Somebody who did not write the change reviews it, in a checkout of its own. An agent's change is reviewed by a new agent, not by the one that wrote it.
- A finding names the steps that lead to it, in the way Jarvis is really used. No steps, no finding.
- Fix the rule that was broken everywhere it is broken, not only where it was noticed.
- If something is not needed for what the change is for, remove it instead of repairing it.
- A fix comes with a test that fails without it.

## Releases and deploys

The Release workflow keeps a pull request open titled `chore(main): release x.y.z` with the changelog so far. Merging it tags the release.

On the PC, `scripts\update.ps1` deploys the newest commit on `main` whose CI passed, checks the server's health and rolls back by itself if the new version does not come up.

## Dependencies

Dependabot opens grouped update PRs on Saturdays. Review the changelog of anything in the `runtime` group before merging. Actions are pinned to a commit SHA with the version in a comment; Dependabot updates both.
