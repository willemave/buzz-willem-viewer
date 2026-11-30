const UTF8 = new TextDecoder();

function decodeBase64(b64) {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(b64);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Inflates a deflate-raw Base64 payload using native DecompressionStream. */
export async function inflateBytes(b64) {
  const stream = new Blob([decodeBase64(b64)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Inflates and parses a deflate-raw Base64 JSON payload. */
export async function inflateJson(b64) {
  return JSON.parse(UTF8.decode(await inflateBytes(b64)));
}

/** Inflates a compressed ESM module and loads it via CSP-safe blob: URL (or data: URL in Node). */
export async function importCompressedModule(b64) {
  const bytes = await inflateBytes(b64);
  if (typeof process !== "undefined" && process.versions?.node && typeof Buffer !== "undefined") {
    return import(`data:text/javascript;base64,${Buffer.from(bytes).toString("base64")}`);
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: "text/javascript" }));
  try {
    return await import(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}
