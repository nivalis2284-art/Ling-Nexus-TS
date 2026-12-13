const encoder = new TextEncoder();

/** The same JSON boundary is used for invocation inputs, host calls and results. */
export function encodeJson(value: unknown, maxBytes: number): string {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === 'function' || typeof item === 'symbol' || typeof item === 'bigint') {
        throw new Error('Value is not JSON serializable');
      }
      if (typeof item === 'number' && !Number.isFinite(item)) {
        throw new Error('Value is not JSON serializable');
      }
      return item;
    });
  } catch (error) {
    throw new Error(`Value is not JSON serializable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (encoded === undefined) throw new Error('Value is not JSON serializable');
  if (encoder.encode(encoded).byteLength > maxBytes) throw new Error('JSON value exceeds size limit');
  return encoded;
}

export function decodeJson(text: string, maxBytes: number): unknown {
  if (text.length > maxBytes || encoder.encode(text).byteLength > maxBytes) {
    throw new Error('JSON value exceeds size limit');
  }
  return JSON.parse(text) as unknown;
}
