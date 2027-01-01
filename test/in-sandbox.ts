// A sandbox provider has to mark every process inside its sandbox with SANDBOX_PROCESS_MARKER. Tests
// that start a sandbox themselves, or that need private run directories under /tmp outside the run's
// temporary folder, cannot work inside one: they skip there with a reason that says so, and run as
// before outside.

import { SANDBOX_PROCESS_MARKER } from "../src/exec/process-group.ts";

const IN_SANDBOX = process.env[SANDBOX_PROCESS_MARKER] !== undefined;

/** Skip reason for tests that cannot work inside a sandbox; false outside, for node:test options */
export const SKIP_IN_SANDBOX = IN_SANDBOX
  ? "inside a sandbox: this test starts a sandbox or needs private directories under /tmp, which a sandbox closes"
  : false;
