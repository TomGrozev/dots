import { config } from "./config.ts";

export type ModelFamily = "stt" | "tts";

type CacheEntry = {
  model: string;
  expiresAt: number;
};

const PATHS: Record<ModelFamily, string> = {
  stt: "/models",
  tts: "/tts-models",
};

const ID_PATTERNS: Record<ModelFamily, RegExp> = {
  stt: /^stt-async-v(\d+)$/,
  tts: /^tts-rt-v(\d+)$/,
};

const cache = new Map<ModelFamily, CacheEntry>();
const inFlight = new Map<ModelFamily, Promise<string>>();

/**
 * Pick the highest-numbered active model id for a family. Soniox returns
 * aliases beside live models, so the numeric suffix is the only stable way to
 * tell which version is newest.
 */
export function pickLatestModel(
  models: readonly unknown[],
  family: ModelFamily,
): string | null {
  const pattern = ID_PATTERNS[family];
  let latest: { id: string; version: number } | null = null;

  for (const entry of models) {
    if (typeof entry !== "object" || entry === null || !("id" in entry)) continue;
    if (typeof entry.id !== "string") continue;
    const rawId = entry.id;
    const id = rawId.trim().toLowerCase();
    const match = pattern.exec(id);
    if (!match) continue;
    const version = Number(match[1]);
    if (!Number.isSafeInteger(version)) continue;
    if (!latest || version > latest.version) latest = { id, version };
  }

  return latest?.id ?? null;
}

/**
 * The model the proxy will use right now, without making a network call.
 * Used for the advertised model list and startup logging.
 */
export function currentModel(family: ModelFamily): string {
  const pinned = family === "stt" ? config.SONIOX_MODEL : config.SONIOX_TTS_MODEL;
  if (pinned) return pinned;
  return (
    cache.get(family)?.model ??
    (family === "stt" ? config.SONIOX_MODEL_FALLBACK : config.SONIOX_TTS_MODEL_FALLBACK)
  );
}

/**
 * Return the newest model for `family`, discovering it with the caller's API
 * key when no model is pinned. Results are cached for MODEL_CACHE_TTL_MS; a
 * failed lookup caches the fallback for MODEL_RETRY_MS so a down API is not hit
 * on every dictation.
 */
export async function resolveModel(
  family: ModelFamily,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  const pinned = family === "stt" ? config.SONIOX_MODEL : config.SONIOX_TTS_MODEL;
  if (pinned) return pinned;

  const now = Date.now();
  const cached = cache.get(family);
  if (cached && cached.expiresAt > now) return cached.model;

  const pending = inFlight.get(family);
  if (pending) return pending;

  const fallback =
    family === "stt" ? config.SONIOX_MODEL_FALLBACK : config.SONIOX_TTS_MODEL_FALLBACK;
  const request = (async (): Promise<string> => {
    try {
      const res = await fetchFn(`${config.SONIOX_API_BASE}${PATHS[family]}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        // A hung lookup must not stall OpenWhispr's test-connection probe.
        signal: AbortSignal.timeout(config.MODEL_DISCOVERY_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload: unknown = await res.json();
      const models =
        typeof payload === "object" &&
        payload !== null &&
        "models" in payload &&
        Array.isArray(payload.models)
          ? payload.models
          : [];
      const latest = pickLatestModel(models, family);
      if (!latest) throw new Error("no matching model in response");
      cache.set(family, {
        model: latest,
        expiresAt: Date.now() + config.MODEL_CACHE_TTL_MS,
      });
      return latest;
    } catch (err) {
      console.warn(
        `[soniox-proxy] ${family} model discovery failed; using ${fallback}`,
        err instanceof Error ? err.message : err,
      );
      cache.set(family, {
        model: fallback,
        expiresAt: Date.now() + config.MODEL_RETRY_MS,
      });
      return fallback;
    } finally {
      inFlight.delete(family);
    }
  })();

  inFlight.set(family, request);
  return request;
}
