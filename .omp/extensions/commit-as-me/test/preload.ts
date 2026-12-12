/**
 * Test preload: these tests run on the host even when the shell that starts
 * them is a sandboxed agent shell. An ambient sandbox variable would put every
 * `createDefault()` call on the sandbox branch. Sandbox behaviour is exercised
 * explicitly with `createDefault({ sandbox: true })`.
 */
delete process.env.OMP_SANDBOX;
