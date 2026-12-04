# `web.sdr` — Official Sidra Web Backend Framework (v0.1)

A zero-macro, statically typed, formally verified Web backend framework for [Sidra](https://github.com/sidra-lang/sidra.sdr), combining Axum-style ergonomic extractors, Tower-style static-dispatch onion middleware, an immutable `Send` Radix Trie router, Z3-verified HTTP/1.1 protocol & path-traversal safety kernels, a zero-port in-memory `TestClient`, a Cloudflare Workers adapter (`wasm-gc` / `js`), and a native HTTP/1.1 + WebSocket server.

## Module Architecture

| Module | Targets | Responsibility |
| --- | --- | --- |
| `web.core` | `native` / `wasm-gc` / `js` | Core HTTP types (`Method`, opaque case-insensitive `Headers`, `RequestParts`, `Request`, `Response`, `ResponseBody`, `ApiError`), zero-keyword Generic `FromJson`/`ToJson`/`FromQuery`, 5 orthogonal open concepts (`FromRequestParts`/`FromRequest`, `WebHandler`, `IntoResponse`, `Layer`, `Service`), declarative `Route s` ADT & frozen `Send` Radix Trie `Router s` |
| `web.proto` | `native` / `wasm-gc` / `js` | Z3-verified (`verified def`) HTTP/1.1 request line, header, strict `Content-Length`, anti-Request-Smuggling (`CL+TE` / duplicate conflicting `CL`), and chunked size-line parser using `std.simd.StrSpan` |
| `web.path` | `native` / `wasm-gc` / `js` | Z3-verified (`verified def`) URL percent/form decoding, SIMD path segmentation, and traversal-free static file path normalization (`isSafeRelPath` / `resolveStaticPath`) |
| `web.layer` | `native` / `wasm-gc` / `js` | Pure `Send`-safe static-dispatch middleware: `CorsLayer`, `RequestIdLayer`, `GzipLayer` (`compress.sdr`), `BearerAuthLayer` (`crypto.sdr` HMAC-SHA256 + `constantTimeEq`), `LoggerLayer` |
| `web.request_id` | `native` / `js` | `Send`-safe RFC 9562 UUID v7 `UuidV7RequestIdLayer` backed by `sidra-lang/uuid.sdr` |
| `web.test` | `native` / `wasm-gc` / `js` | Zero-port, microsecond in-memory `TestClient` implementing `Service` |
| `web.worker` | `native` / `wasm-gc` / `js` | Zero-C Cloudflare Workers adapter (`handleFetchBinary`, `workerStreamPull`/`workerStreamCancel`, lossless ordered header pairs, Base64 binary transport, `null` 204/205/304 bodies, explicit `WorkerError`, paired with [`js/worker.mjs`](js/worker.mjs) `createWebFetchHandler`) |
| `web.server` | `native` | Native HTTP/1.1 server generic over `net.stream.ByteStream` with dedicated bounded `std.actor` I/O worker pool, raw-byte head validation, `Expect: 100-continue`, outermost `HEAD`/bodyless suppression & header validation, bounded `stopServerGraceful`, Keep-Alive, Chunked, SSE, atomic `withMmap` + POSIX `realpath` static files (`ETag`/`If-Range`/`If-None-Match`/`Range`), and RFC 6455 fragmented server-role WebSocket (`wsUpgrade` + `net.ws.wsAcceptKey`) |
| `web.hmr` | `native` | Pure-Sidra zero-Node/Vite Hot Module Replacement dev server & `Send`-safe `HmrLayer`: dedicated OS-thread recursive file watcher, automatic incremental rebuild runner (`sys.proc.runTimeout`), multi-client SSE `/__hmr` event broadcaster (`connected`/`building`/`reload`/`full-reload`/`error`), cache-disabled live disk static serving, and automatic `<meta name="carafe-hmr">` HTML injection for Carafe Web WasmGC apps |

## Quick Start

```sidra
use web.core.{
    FromJson, ToJson, Path, Bearer, State, Json, ApiError, BadRequest,
    get, put, scope, with, buildRouter, routerLayer,
}
use web.layer.{corsLayerDefault, gzipLayerDefault, bearerAuthLayer}
use web.request_id.{uuidV7RequestIdLayer}
use web.server.{serverConfig, serve}

pub data AppState {
    AppState { env: String }
}

pub data CreateUserReq : FromJson {
    name: String,
    age: Int,
}

pub data UserResp : ToJson {
    id: Int,
    name: String,
    age: Int,
    env: String,
}

// Irrefutable parameter destructuring: non-body FromRequestParts first,
// at most one body-consuming FromRequest (Json) in the final parameter!
def updateUser(
    Bearer(_tok): Bearer,
    Path(uid): Path Int,
    State(app): State AppState,
    Json(body): Json CreateUserReq,
): Result (Json UserResp) ApiError =
    if (uid <= 0) Err(BadRequest("uid must be positive"))
    else Ok(Json(UserResp {
        id: uid,
        name: body.name,
        age: body.age,
        env: app.env,
    }))

pub def main(): Void = {
    let base = match buildRouter(AppState { env: "prod" }, [
        get("/health", () -> "ok"),
        scope("/api", [
            with(bearerAuthLayer("my-hmac-secret"), [
                put("/users/:uid", updateUser),
            ]),
        ]),
    ]) {
        Ok(r) -> r,
        Err(e) -> panic(e),
    };
    let app = routerLayer(
        (corsLayerDefault(), (uuidV7RequestIdLayer(), gzipLayerDefault())),
        base,
    );
    match serve(serverConfig("127.0.0.1", 8080), app) {
        Ok(_) -> (),
        Err(e) -> panic(e),
    }
}
```

## Five Orthogonal Open Concepts

1. **`FromRequestParts s a` & `FromRequest s a`**: Non-body extractors (`Path a`, `Query a`, `Header`, `Bearer`, `State s`, `Opt a`, `RequestParts`) implement both; body-consuming extractors (`Json a`, `Text`, `Bytes`, `Request`) implement **only** `FromRequest`.
2. **`WebHandler h s`**: Instances for 0..6 parameter functions (`() -> r` through `(a, b, c, d, e, f) -> r`), constraining the first `N - 1` parameters to `FromRequestParts s` and the final parameter to `FromRequest s` — statically guaranteeing at most one body consumer per handler.
3. **`IntoResponse r`**: Implemented for `Response`, `String`, `Bytes`, `Json a`, `ApiError`, `(Int, a)`, and `Result a e`.
4. **`Layer l s`** + **`Layer (l1, l2) s`**: Zero-`dyn`, static-dispatch onion middleware composition.
5. **`Service svc req resp | svc -> req resp`**: Functional-dependency service interface unifying frozen `Router s`, `web.test.TestClient`, `web.worker`, and `web.server`.

## Local Verification

```sh
sidra fmt --check
sidra fmt --check examples/worker/src/main.sdr
sidra check
sidra verify
MACOSX_DEPLOYMENT_TARGET=14.0 sidra test
MACOSX_DEPLOYMENT_TARGET=14.0 sidra test --release

# Cross-target Worker Fetch E2E (js + wasm-gc via js/worker.mjs)
(cd examples/worker && sidra build --target js && node test_fetch.mjs js && sidra build --target wasm-gc && node test_fetch.mjs wasm-gc)
```

## License

MIT — see [LICENSE](LICENSE).
