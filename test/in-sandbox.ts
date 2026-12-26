// srt sets SANDBOX_RUNTIME=1 in every process inside a sandbox. Tests that start a sandbox
// themselves, or that need private run directories under /tmp outside the run's temporary folder,
// cannot work inside one: they skip there with a reason that says so, and run as before outside.

/** True when the tests run inside a sandbox (srt sets SANDBOX_RUNTIME=1) */
export const IN_SANDBOX = process.env.SANDBOX_RUNTIME === "1";

/** Skip reason for tests that cannot work inside a sandbox; false outside, for node:test options */
export const SKIP_IN_SANDBOX = IN_SANDBOX
  ? "inside a sandbox: this test starts a sandbox or needs private directories under /tmp, which a sandbox closes"
  : false;
