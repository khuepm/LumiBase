/**
 * Read a request or response body with a byte cap enforced WHILE streaming,
 * so a chunked upload (or a lying `Content-Length`) is never buffered past the
 * limit. `withJsonBodyLimit` only checks `Content-Length`; public endpoints
 * that read a body use these helpers instead of `c.req.json()` / `.text()`.
 */

/** The body as text, or null once it passes `maxBytes` (the stream is cancelled). */
export async function readCappedText(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<string | null> {
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return text + decoder.decode();
}

/** The body's bytes, or null once it passes `maxBytes` (the stream is cancelled). */
export async function readCappedBytes(body: ReadableStream<Uint8Array> | null, maxBytes: number): Promise<Uint8Array | null> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * A request's JSON body under a cap: `{ tooLarge: true }` past `maxBytes`
 * (declared or streamed), `{}` for an empty or malformed body — the same
 * leniency as `c.req.json().catch(() => ({}))`, so schema validation reports it.
 */
export async function readCappedJson(req: Request, maxBytes: number): Promise<{ tooLarge: true } | { tooLarge: false; value: unknown }> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (declared > maxBytes) return { tooLarge: true };
  const text = await readCappedText(req.body, maxBytes).catch(() => null);
  if (text === null) return { tooLarge: true };
  try {
    return { tooLarge: false, value: text ? (JSON.parse(text) as unknown) : {} };
  } catch {
    return { tooLarge: false, value: {} };
  }
}
