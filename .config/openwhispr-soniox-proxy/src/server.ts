// Vendored from alumpe/openwhispr-soniox-proxy @ a063bf7 (MIT; see LICENSE).
// Local changes: GET /v1/models, because OpenWhispr's "Test Connection" probes
// it before accepting a Custom transcription endpoint; upstream only served
// POST /v1/audio/transcriptions. SONIOX_REGION picks the regional API domain.
// The proxy also serves POST /v1/audio/speech and discovers the newest Soniox
// STT/TTS model instead of pinning a version.
import { config } from "./config.ts";
import { extractApiKey } from "./form.ts";
import { handleRequest, SPEECH_PATH, TRANSCRIPTION_PATH } from "./handler.ts";
import { currentModel, resolveModel } from "./models.ts";

const MODELS_PATH = "/v1/models";

const server = Bun.serve({
  port: config.PORT,
  hostname: config.HOST,
  fetch: async (req) => {
    const { pathname } = new URL(req.url);
    if (req.method === "GET" && pathname === MODELS_PATH) {
      // A key lets the list reflect Soniox's newest model, so the app's picker
      // follows releases too. Without one, advertise the fallback.
      const apiKey = extractApiKey(req);
      if (apiKey) await resolveModel("stt", apiKey);
      return Response.json({
        object: "list",
        data: [{ id: currentModel("stt"), object: "model", owned_by: "soniox" }],
      });
    }
    return handleRequest(req);
  },
});

console.log(
  `[soniox-proxy] region=${config.SONIOX_REGION} upstream=${config.SONIOX_API_BASE} ` +
    `tts=${config.SONIOX_TTS_API_BASE} listening on http://${server.hostname}:${server.port} ` +
    `(${TRANSCRIPTION_PATH}, ${SPEECH_PATH}, ${MODELS_PATH}; ` +
    `stt=${config.SONIOX_MODEL ?? `auto→${config.SONIOX_MODEL_FALLBACK}`}, ` +
    `tts=${config.SONIOX_TTS_MODEL ?? `auto→${config.SONIOX_TTS_MODEL_FALLBACK}`})`,
);
