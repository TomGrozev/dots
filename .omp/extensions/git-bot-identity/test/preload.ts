/**
 * Test preload: the extension's own tests run on the host, even when the shell
 * that launches them is a sandboxed agent shell. Ambient sandbox variables
 * would otherwise put every `createDefault()` call on the sandbox branch.
 * Sandbox behaviour is exercised explicitly with `createDefault({ sandbox: true,
 * grantSock })`.
 */
delete process.env.OMP_SANDBOX;
delete process.env.GBI_GRANT_SOCK;
