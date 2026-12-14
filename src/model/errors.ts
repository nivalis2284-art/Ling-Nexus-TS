export class GatewayError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly retryAfterMs?: number,
    readonly contextOverflow = false,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

export function contextOverflow(message: string): boolean {
  return /context_length_exceeded|context_window_exceeded|context window.{0,60}(exceed|too (?:long|large))|maximum context length|prompt is too long|input.{0,60}exceeds.{0,30}(?:context|token limit)/i.test(message);
}

export function redact(text: string, secrets: readonly string[] = []): string {
  let result = text;
  for (const secret of secrets) {
    if (!secret) continue;
    for (const value of [secret, encodeURIComponent(secret)]) {
      result = result.split(value).join('[REDACTED]');
    }
  }
  return result
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=_-]+/gi, '[IMAGE DATA OMITTED]')
    .replace(/("type"\s*:\s*"base64"[^{}]{0,160}?"data"\s*:\s*")[a-z0-9+/=_-]+/gi, '$1[IMAGE DATA OMITTED]')
    .replace(/((?:bearer|basic)\s+)[^\s"',;]+/gi, '$1[REDACTED]')
    .replace(/(["']?(?:api[_-]?key|authorization|access[_-]?token|secret)["']?\s*[:=]\s*["']?)[^\s"'&,}]+/gi, '$1[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1[REDACTED]@');
}

export const credentialParameter = /^(?:(?:x[-_]?)?api[-_]?key|key|token|access[_-]?token|auth(?:orization)?|secret|sig(?:nature)?|x-amz-signature)$/i;

function decode(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

export function basicToken(url: URL): string {
  const bytes = new TextEncoder().encode(decode(url.username) + ':' + decode(url.password));
  return btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''));
}

export function routeSecrets(baseUrl: string, apiKey: string): string[] {
  const secrets = [apiKey];
  try {
    const url = new URL(baseUrl);
    if (!apiKey && (url.username || url.password)) secrets.push(basicToken(url));
    secrets.push(decode(url.username), decode(url.password));
    url.searchParams.forEach((value, key) => {
      if (credentialParameter.test(key)) {
        secrets.push(value);
      }
    });
  } catch {
    // Profile validation reports malformed URLs separately.
  }
  return secrets;
}

export function streamError(value: unknown, status: number): GatewayError {
  const event = value as {
    error?: { type?: string; code?: string | number; status?: string | number; status_code?: string | number; message?: string };
    type?: string; code?: string | number; status?: string | number; status_code?: string | number; message?: string;
  };
  const detail = event?.error ?? event;
  const description = JSON.stringify(detail);
  const code = String(detail?.code ?? detail?.status ?? detail?.status_code ?? detail?.type ?? '');
  const retryable = /rate.?limit|overload|server.?error|api_error|temporar|^40[89]$|^429$|^5\d\d$/i.test(code);
  return new GatewayError(`HTTP ${status} stream error: ${description}`, retryable, undefined, contextOverflow(description));
}
