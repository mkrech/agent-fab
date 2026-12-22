# Agent rules

Follow [CONTRIBUTING.md](CONTRIBUTING.md) and the layout in [docs/development.md](docs/development.md).

Before you finish, check what is easily forgotten:

- A line under `## [Unreleased]` in [CHANGELOG.md](CHANGELOG.md) for every change a user notices.
- The matching page in `docs/` (or the README) for keys and behaviour a user sees.
- A test for every fixed bug, and tests for new behaviour.
- No tests that check the wording of docs, the changelog or this file.
- No new runtime dependencies without discussing them first; pi's own packages are peer dependencies.

Run the checks:

```bash
npm run typecheck
npm run lint
npm test
```

Do not raise the version, publish, or push.
