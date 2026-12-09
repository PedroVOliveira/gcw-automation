import {
  RECORDER_DEFAULTS,
  REDACTED_VALUE,
  SENSITIVE_FIELD_PATTERNS,
} from "../core/constants.js";

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_FIELD_PATTERNS.some((pattern) => pattern.test(key));
}

export function sanitizeHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    sanitized[key] = isSensitiveKey(key) ? REDACTED_VALUE : value;
  }
  return sanitized;
}

export function sanitizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    for (const key of parsed.searchParams.keys()) {
      if (isSensitiveKey(key)) {
        parsed.searchParams.set(key, REDACTED_VALUE);
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl;
  }
}

function sanitizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = isSensitiveKey(key)
        ? REDACTED_VALUE
        : sanitizeJsonValue(entry);
    }
    return output;
  }
  return value;
}

export function sanitizePayload(
  payload: string | Buffer,
  maxChars: number = RECORDER_DEFAULTS.maxWsPayloadChars,
): string {
  const text = Buffer.isBuffer(payload)
    ? `[binary:${payload.byteLength}B]`
    : payload;

  try {
    const parsed: unknown = JSON.parse(text);
    const cleaned = JSON.stringify(sanitizeJsonValue(parsed));
    return cleaned.length > maxChars
      ? `${cleaned.slice(0, maxChars)}...[truncated]`
      : cleaned;
  } catch {
    return text.length > maxChars
      ? `${text.slice(0, maxChars)}...[truncated]`
      : text;
  }
}
