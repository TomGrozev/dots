/**
 * Sandbox-mode gate and the fixed paths the sandbox wrapper (bin/omp-sandbox)
 * stages for the extension.
 *
 * Everything the extension does differently inside the bubblewrap sandbox is
 * gated on `OMP_SANDBOX === "1"`, which the wrapper sets with bwrap `--setenv`.
 * Outside the sandbox (devcontainer, agent pod, plain omp with
 * `OMP_NO_SANDBOX=1`) this module's constants are never used.
 */
import { join } from "node:path";

/** The wrapper-provided view of bot material, all under a sandbox-private /run. */
export const SANDBOX_VIEW_DIR = "/run/gbi";

/** Sandbox-private writable base for the git/gh shim (`/tmp` is a per-run tmpfs). */
export const SANDBOX_SHIM_BASE = "/tmp/gbi-shim";

/** True when this process runs inside the bubblewrap sandbox. */
export function isSandboxMode(env: NodeJS.ProcessEnv = process.env): boolean {
	return env.OMP_SANDBOX === "1";
}

/** The host broker's grant socket: set by the wrapper, defaulted for a failed
 * broker so the shim names an unreachable path instead of an empty socket. */
export function sandboxGrantSocket(env: NodeJS.ProcessEnv = process.env): string {
	return env.GBI_GRANT_SOCK ?? join(SANDBOX_VIEW_DIR, "grant.sock");
}
