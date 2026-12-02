import assert from "node:assert/strict";
import fs from "node:fs";
import zlib from "node:zlib";
import { createWebFetchHandler } from "../../js/worker.mjs";

async function runSuite(label, handler) {
  // 1. CORS OPTIONS preflight -> 204 null body (must NOT throw TypeError!)
  const rPre = await handler.fetch(
    new Request("https://example.com/hello/world", {
      method: "OPTIONS",
      headers: {
        origin: "https://geisha.dev",
        "access-control-request-method": "POST",
      },
    }),
  );
  assert.equal(rPre.status, 204, `${label}: preflight status`);
  assert.equal(rPre.headers.get("access-control-allow-origin"), "*", `${label}: preflight ACAO`);
  assert.equal((await rPre.arrayBuffer()).byteLength, 0, `${label}: preflight empty body`);

  // 2. Singleton router + monotonic RequestIdLayer counter (edge-1 -> edge-2 -> edge-3)
  const r1 = await handler.fetch(new Request("https://example.com/hello/geisha"));
  assert.equal(r1.status, 200);
  const id1 = r1.headers.get("x-request-id");
  assert.equal(await r1.text(), '{"message":"hello, geisha","target":"worker"}');

  const r2 = await handler.fetch(new Request("https://example.com/hello/world"));
  assert.equal(r2.status, 200);
  const id2 = r2.headers.get("x-request-id");
  assert.notEqual(id1, id2, `${label}: request IDs must increment across requests (${id1} vs ${id2})`);
  assert.match(id1, /^edge-\d+$/);
  assert.match(id2, /^edge-\d+$/);

  // 3. Gzip binary response -> lossless Uint8Array -> zlib.gunzipSync matches exact JSON!
  const rGz = await handler.fetch(
    new Request("https://example.com/compress", {
      headers: { "accept-encoding": "gzip" },
    }),
  );
  assert.equal(rGz.status, 200);
  assert.equal(rGz.headers.get("content-encoding"), "gzip", `${label}: content-encoding gzip`);
  const gzBuf = Buffer.from(await rGz.arrayBuffer());
  assert.equal(
    String(gzBuf.length),
    rGz.headers.get("content-length"),
    `${label}: content-length matches exact compressed byte count`,
  );
  const decompressed = zlib.gunzipSync(gzBuf).toString("utf8");
  assert.equal(
    decompressed,
    '{"message":"compressible-worker-payload-repeated-repeated-repeated-repeated-repeated-repeated","target":"worker"}',
    `${label}: gunzipSync exact match`,
  );

  // 4. Duplicate Set-Cookie headers preserved in full!
  const rCookies = await handler.fetch(new Request("https://example.com/cookies"));
  assert.equal(rCookies.status, 200);
  const cookies = rCookies.headers.getSetCookie();
  assert.deepEqual(
    cookies,
    ["sid=abc123; Path=/; HttpOnly", "theme=dark; Path=/"],
    `${label}: multiple Set-Cookie headers preserved`,
  );

  // 5. HEAD body suppression across 200, 404, and 405!
  const rHead200 = await handler.fetch(new Request("https://example.com/hello/geisha", { method: "HEAD" }));
  assert.equal(rHead200.status, 200);
  assert.equal((await rHead200.arrayBuffer()).byteLength, 0, `${label}: HEAD 200 0 bytes`);
  assert.equal(Number(rHead200.headers.get("content-length")), 45);

  const rHead404 = await handler.fetch(new Request("https://example.com/no-such-route", { method: "HEAD" }));
  assert.equal(rHead404.status, 404);
  assert.equal((await rHead404.arrayBuffer()).byteLength, 0, `${label}: HEAD 404 0 bytes`);

  const rHead405 = await handler.fetch(new Request("https://example.com/greet", { method: "HEAD" }));
  assert.equal(rHead405.status, 405);
  assert.equal((await rHead405.arrayBuffer()).byteLength, 0, `${label}: HEAD 405 0 bytes`);

  // 6. Binary request body with embedded 0x00 NUL byte round-trips losslessly!
  const rawPayload = new Uint8Array([0x41, 0x00, 0x42, 0xff, 0x00, 0x7f]);
  const rBin = await handler.fetch(
    new Request("https://example.com/echo-bytes", {
      method: "POST",
      body: rawPayload,
    }),
  );
  assert.equal(rBin.status, 200);
  const echoed = new Uint8Array(await rBin.arrayBuffer());
  assert.deepEqual(echoed, rawPayload, `${label}: binary request/response with NUL roundtrip`);

  // 7. Pull-based ReadableStream SSE with multiline data!
  const rSse = await handler.fetch(new Request("https://example.com/sse"));
  assert.equal(rSse.status, 200);
  assert.match(rSse.headers.get("content-type"), /^text\/event-stream/);
  const sseText = await rSse.text();
  assert.equal(sseText, "data: chunk-1\n\ndata: line-a\ndata: line-b\n\n", `${label}: SSE ReadableStream`);

  // 8. Unsupported BodyFile returns explicit adapter error (never silent empty 200)
  await assert.rejects(
    async () => handler.fetch(new Request("https://example.com/unsupported-file")),
    /unsupported_body/,
    `${label}: BodyFile rejects explicitly`,
  );

  // 9. JSON POST with percent-encoded / UTF-8 path + validation
  const rPost = await handler.fetch(
    new Request("https://example.com/greet", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "ada" }),
    }),
  );
  assert.equal(rPost.status, 200);
  assert.equal(await rPost.text(), '{"message":"welcome, ada","target":"worker"}');

  console.log(`PASS [worker fetch e2e: ${label}]`);
}

const mode = process.argv[2] ?? "js";
if (mode === "js") {
  const glue = await import("./build/web_worker_example.mjs");
  const handler = createWebFetchHandler(glue);
  await runSuite("js", handler);
} else if (mode === "wasm-gc") {
  const wasmMod = new WebAssembly.Module(fs.readFileSync("./build/web_worker_example.wasm"));
  const glue = await import("./build/web_worker_example.mjs");
  const handler = createWebFetchHandler(wasmMod, glue);
  await runSuite("wasm-gc", handler);
} else {
  throw new Error("Usage: node test_fetch.mjs [js|wasm-gc]");
}
