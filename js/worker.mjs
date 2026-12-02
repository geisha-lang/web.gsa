// Official Cloudflare Workers / Fetch ESM host adapter for `geisha-lang/web.gsa`
// (supports both `--target js` and `--target wasm-gc`).
//
// Features:
// - Binary-safe ingress (ArrayBuffer -> Base64) and egress (Base64 -> Uint8Array)
// - Lossless multi-value headers via ordered `[name, value]` pairs (`Headers.append`)
// - Spec-compliant `null` body for 204 / 205 / 304 / HEAD (Fetch Response init)
// - Lazy pull-based `ReadableStream` for `BodyStream` with cancel propagation
// - Explicit error throwing on unsupported `BodyFile` / `BodyUpgrade` wire responses

function bytesToBase64(bytes) {
  if (!bytes || bytes.length === 0) return "";
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  if (!b64) return new Uint8Array(0);
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const BODYLESS_STATUSES = new Set([204, 205, 304]);

export function createWebFetchHandler(
  wasmModuleOrGlue,
  maybeGlue,
  options = {},
) {
  let glue = maybeGlue;
  if (maybeGlue && typeof maybeGlue.instantiateSync === "function") {
    maybeGlue.instantiateSync(wasmModuleOrGlue);
  } else {
    glue = wasmModuleOrGlue;
  }

  const handlerName = options.handlerName ?? "fetchBinaryEntry";
  const pullName = options.pullName ?? "workerStreamPull";
  const cancelName = options.cancelName ?? "workerStreamCancel";

  const fn = glue[handlerName];
  if (typeof fn !== "function") {
    throw new Error(`Geisha web worker handler '${handlerName}' is not exported`);
  }
  const pullFn = typeof glue[pullName] === "function" ? glue[pullName] : null;
  const cancelFn = typeof glue[cancelName] === "function" ? glue[cancelName] : null;
  const encoder = new TextEncoder();

  return {
    async fetch(request, _env, _ctx) {
      const url = new URL(request.url);
      const headerPairs = Array.from(request.headers.entries());
      const bodyB64 =
        request.method === "GET" || request.method === "HEAD"
          ? ""
          : bytesToBase64(new Uint8Array(await request.arrayBuffer()));

      const wire = fn(
        request.method,
        url.pathname,
        url.search,
        JSON.stringify(headerPairs),
        bodyB64,
      );
      const res = JSON.parse(wire);
      if (res.error) {
        throw new Error(`Geisha web worker adapter error (${res.error}): ${res.message ?? ""}`);
      }

      const status = res.status ?? 200;
      const headers = new Headers();
      if (Array.isArray(res.headers)) {
        for (const pair of res.headers) {
          if (Array.isArray(pair) && pair.length >= 2) {
            headers.append(String(pair[0]), String(pair[1]));
          }
        }
      } else if (res.headers && typeof res.headers === "object") {
        for (const [k, v] of Object.entries(res.headers)) {
          headers.append(k, String(v));
        }
      }

      if (BODYLESS_STATUSES.has(status) || request.method === "HEAD" || res.bodyEncoding === "null") {
        return new Response(null, { status, headers });
      }

      if (res.bodyEncoding === "base64") {
        const bytes = base64ToBytes(res.body ?? "");
        return new Response(bytes, { status, headers });
      }

      if (res.bodyEncoding === "stream") {
        if (!pullFn) {
          throw new Error(`Geisha web worker stream pull export '${pullName}' is missing`);
        }
        const streamId = BigInt(res.streamId);
        const stream = new ReadableStream({
          pull(controller) {
            const frame = JSON.parse(pullFn(streamId));
            if (frame.done) {
              controller.close();
            } else {
              controller.enqueue(encoder.encode(frame.chunk ?? ""));
            }
          },
          cancel() {
            if (cancelFn) cancelFn(streamId);
          },
        });
        return new Response(stream, { status, headers });
      }

      return new Response(res.body ?? "", { status, headers });
    },
  };
}
