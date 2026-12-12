/**
 * The bubblewrap sandbox gate.
 *
 * bin/omp-sandbox sets `OMP_SANDBOX=1` with bwrap `--setenv`. Inside the
 * sandbox the wrapper owns credential isolation and `$HOME/.config` is not
 * writable for this extension's scratch files, so the deny config and the
 * neutral GnuPG home go under a per-run tmpfs path instead.
 */

/** Where the sandbox bind writes its scratch files; /tmp is a per-run tmpfs. */
export const SANDBOX_STATE_DIR = "/tmp/commit-as-me";

/** True when this process runs inside the bubblewrap sandbox. */
export function isSandboxMode(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.OMP_SANDBOX === "1";
}
