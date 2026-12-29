const UTF8 = new TextDecoder();

function decodeBase64(b64) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(b64);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Inflates a deflate-raw Base64 payload using native DecompressionStream. */
async function inflateBytes(b64) {
  const stream = new Blob([decodeBase64(b64)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Inflates and parses a deflate-raw Base64 JSON payload. */
export async function inflateJson(b64) {
  return JSON.parse(UTF8.decode(await inflateBytes(b64)));
}
