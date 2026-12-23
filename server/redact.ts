const SENSITIVE_KEY_PATTERN =
  /("(?:pairingToken|routeSecret|secretKeyB64|localAccessToken|sessionCookie|accessToken|authorization|cookie|set-cookie|password|token)"\s*:\s*")([^"]*)(")/gi;

const QUERY_SECRET_PATTERN =
  /((?:[?&]|\b)(?:token|secret|auth|cookie|authorization|password|offer|pairing|key)=)([^&\s"']+)/gi;

const BEARER_PATTERN = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi;
const PREIMAGE_PATTERN = /preimage\.v1\.[A-Za-z0-9_-]+/gi;
const PAIRING_URI_PATTERN = /paseo-portal:\/\/pair#[A-Za-z0-9_-]+/gi;
const TOKEN_HEX_LONG_PATTERN = /\b(?:ptok_|psid_)[A-Za-z0-9_-]{12,}/g;

export function redactSensitiveText(input: string): string {
  return input
    .replace(PAIRING_URI_PATTERN, "paseo-portal://pair#[REDACTED]")
    .replace(PREIMAGE_PATTERN, "preimage.v1.[REDACTED]")
    .replace(BEARER_PATTERN, "$1[REDACTED]")
    .replace(SENSITIVE_KEY_PATTERN, "$1[REDACTED]$3")
    .replace(QUERY_SECRET_PATTERN, "$1[REDACTED]")
    .replace(TOKEN_HEX_LONG_PATTERN, "[REDACTED_TOKEN]");
}

export function sanitizePathForLog(rawPath: string): string {
  const qIdx = rawPath.indexOf("?");
  const hIdx = rawPath.indexOf("#");
  let end = rawPath.length;
  if (qIdx >= 0 && qIdx < end) end = qIdx;
  if (hIdx >= 0 && hIdx < end) end = hIdx;
  const clean = rawPath.slice(0, end) || "/";
  return redactSensitiveText(clean);
}

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogRecord {
  level: LogLevel;
  message: string;
  ts: string;
}

export type LogSink = (record: LogRecord) => void;

const defaultSink: LogSink = (record) => {
  const line = `[portal] ${record.message}`;
  if (record.level === "error") console.error(line);
  else if (record.level === "warn") console.warn(line);
  else console.log(line);
};

export class SafeLogger {
  readonly #sink: LogSink;
  readonly #enableDebug: boolean;

  constructor(options: { sink?: LogSink; debug?: boolean } = {}) {
    this.#sink = options.sink ?? defaultSink;
    this.#enableDebug = options.debug ?? process.env.PASEO_PORTAL_DEBUG === "1";
  }

  debug(message: string): void {
    if (!this.#enableDebug) return;
    this.#emit("debug", message);
  }

  info(message: string): void {
    this.#emit("info", message);
  }

  warn(message: string): void {
    this.#emit("warn", message);
  }

  error(message: string, err?: unknown): void {
    const suffix =
      err instanceof Error
        ? `: ${redactSensitiveText(err.name)}: ${redactSensitiveText(err.message)}`
        : err !== undefined
          ? `: ${redactSensitiveText(String(err))}`
          : "";
    this.#emit("error", `${message}${suffix}`);
  }

  #emit(level: LogLevel, raw: string): void {
    this.#sink({
      level,
      message: redactSensitiveText(raw),
      ts: new Date().toISOString(),
    });
  }
}

export const defaultLogger = new SafeLogger();
