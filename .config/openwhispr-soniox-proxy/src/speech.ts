import { config } from "./config.ts";
import { badRequestError } from "./errors.ts";

const AUDIO_FORMATS: Record<string, { soniox: string; contentType: string }> = {
  mp3: { soniox: "mp3", contentType: "audio/mpeg" },
  opus: { soniox: "opus", contentType: "audio/opus" },
  aac: { soniox: "aac", contentType: "audio/aac" },
  flac: { soniox: "flac", contentType: "audio/flac" },
  wav: { soniox: "wav", contentType: "audio/wav" },
  pcm: { soniox: "pcm_s16le", contentType: "audio/pcm" },
};

export type SpeechInput = {
  text: string;
  voice: string;
  language: string;
  audioFormat: string;
  contentType: string;
  speed?: number;
  sampleRate?: number;
  bitrate?: number;
};

const SAMPLE_RATES = [8000, 16000, 24000, 44100, 48000];
const BITRATES = [32000, 64000, 96000, 128000, 192000, 256000, 320000];

const readOptionalNumber = (
  value: unknown,
  field: string,
  min?: number,
  max?: number,
): number | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw badRequestError(`'${field}' must be a finite number`);
  }
  if ((min !== undefined && value < min) || (max !== undefined && value > max)) {
    throw badRequestError(`'${field}' must be between ${min} and ${max}`);
  }
  return value;
};

const readOptionalChoice = (
  value: unknown,
  field: string,
  allowed: readonly number[],
): number | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !allowed.includes(value)) {
    throw badRequestError(`'${field}' must be one of ${allowed.join(", ")}`);
  }
  return value;
};

/**
 * Parse an OpenAI-compatible /v1/audio/speech body into a Soniox TTS request.
 * OpenAI voice names are not Soniox voices, so callers should send a Soniox
 * voice (e.g. "Adrian") or set SONIOX_TTS_VOICE.
 */
export function parseSpeechRequest(body: unknown): SpeechInput {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw badRequestError("Request body must be a JSON object");
  }
  // Object-ness is checked above; every field read below is validated.
  const input = body as Record<string, unknown>;

  const rawText = input.input ?? input.text;
  if (typeof rawText !== "string" || rawText.trim() === "") {
    throw badRequestError("Missing non-empty 'input' field");
  }

  const rawFormat =
    typeof input.response_format === "string" ? input.response_format.trim().toLowerCase() : "mp3";
  const format = AUDIO_FORMATS[rawFormat];
  if (!format) {
    throw badRequestError(
      `'response_format' must be one of ${Object.keys(AUDIO_FORMATS).join(", ")}`,
    );
  }

  const rawVoice = typeof input.voice === "string" ? input.voice.trim() : "";
  const rawLanguage = typeof input.language === "string" ? input.language.trim() : "";

  return {
    text: rawText,
    voice: rawVoice || config.SONIOX_TTS_VOICE,
    language: rawLanguage || config.SONIOX_TTS_LANGUAGE,
    audioFormat: format.soniox,
    contentType: format.contentType,
    speed: readOptionalNumber(input.speed, "speed", 0.7, 1.3),
    sampleRate: readOptionalChoice(input.sample_rate, "sample_rate", SAMPLE_RATES),
    bitrate: readOptionalChoice(input.bitrate, "bitrate", BITRATES),
  };
}
