#!/bin/sh
# Checks for agent-fab runs on agent-fab itself. Runs in the run's worktree, which has no node_modules.
set -e
# install only when needed: a fix round uses the same worktree again
if [ ! -d node_modules ] || [ package-lock.json -nt node_modules/.package-lock.json ]; then
  npm ci --no-audit --no-fund
fi
npm run typecheck
npm run lint
# npm test takes the run's environment variables out itself: with them the tests take themselves for the agent of a run
npm test
npm run build
