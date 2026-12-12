/**
 * Shared test fixture: a scoped process-env override. Kept to env setup only;
 * assertions stay in the test files.
 */

/**
 * Run `fn` with `pairs` applied to process.env, restoring every touched key
 * afterwards even when `fn` throws. An `undefined` value deletes the key for
 * the duration.
 */
export async function withEnv(
	pairs: Record<string, string | undefined>,
	fn: () => void | Promise<void>,
): Promise<void> {
	const previous = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(pairs)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}
