#!/usr/bin/env node
// Entry point of the agent-fab command. Node does not strip TypeScript types in files under
// node_modules, so an installed package runs the build in dist/; a checkout (also through
// npm link, whose path Node resolves to the checkout) runs the sources directly.
import { checkNode } from "./node-version.js";

// before anything else: an older Node would fail on the TypeScript or on the board's OpenTUI
checkNode();
const installed = import.meta.url.includes("/node_modules/");
await import(installed ? "../dist/bin/agent-fab.js" : "./agent-fab.ts");
