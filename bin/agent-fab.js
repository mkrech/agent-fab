#!/usr/bin/env node
// Entry point of the agent-fab command. Node does not strip TypeScript types in files under
// node_modules, so an installed package runs the build in dist/; a checkout (also through
// npm link, whose path Node resolves to the checkout) runs the sources directly.
// Before anything else: an older Node would fail on the TypeScript or on the board's OpenTUI
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 26 || (major === 26 && minor < 4)) {
  console.error(`agent-fab needs Node >= 26.4, this is ${process.version}`);
  process.exit(1);
}
const installed = import.meta.url.includes("/node_modules/");
await import(installed ? "../dist/bin/agent-fab.js" : "./agent-fab.ts");
