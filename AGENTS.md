# AGENTS.md — Architecture & Maintenance Rules (`web.sdr`)

Official Sidra Web backend framework (`web` v0.1).

## Core Architectural Invariants

1. **Strict Target Isolation**:
   - `web.core`, `web.proto`, `web.path`, `web.layer`, `web.test`, and `web.worker` MUST remain 100% pure Sidra with zero `sys.net`, zero `sys.fs`, and zero C dependencies, compiling cleanly to `native`, `wasm-gc`, and `js`.
   - Keep `web.request_id` (which depends on `uuid.sdr` -> `sys.time`) separated from `web.layer` until the Sidra `wasm-gc` backend performs reachability-based DCE on unused `sys.time.sleepMs` externs.
   - Do not add a top-level `src/web.sdr` single-entry file that suppresses `sidra check` / `sidra verify` auto-discovery of sibling `src/*.sdr` modules.
2. **Type-Level Single Body Consumer Guarantee**:
   - Body-consuming extractors (`Json a`, `Text`, `Bytes`, `Request`) MUST implement ONLY `FromRequest s`, NEVER `FromRequestParts s`.
   - `WebHandler` instances (`0..6` args) constrain the first `N - 1` parameters to `FromRequestParts s` and only the final parameter to `FromRequest s`.
3. **`Send`-Safe Middleware & Router**:
   - `Router s` is `pub opaque data` over an immutable Radix Trie (`Send` whenever `s: Send`).
   - Standard `Layer` ADTs (`CorsLayer`, `RequestIdLayer`, `GzipLayer`, `BearerAuthLayer`, `LoggerLayer`, `UuidV7RequestIdLayer`) store pure `Send`-safe data (no closure fields) so arbitrary tuple stacks compose cleanly inside `web.server`'s multi-threaded worker pool.
4. **Formal Verification (`sidra verify`)**:
   - Keep all protocol parsing (`web.proto`) and URL/path normalization (`web.path`) kernels marked `verified def` with `while` loops + `invariant` + `decreases` (never deep contracted recursion).
   - Every `verified def` MUST pass `sidra verify` with 0 failures and 0 `unknown` obligations.
5. **Dedicated Bounded I/O Worker Pool (`web.server`)**:
   - Never run blocking socket I/O loops directly on `std.task`'s fixed `numCpu()` compute pool; keep connections on the dedicated bounded `std.actor` worker pool (`maxConns` + `ioWorkers`).
   - Keep `web.server` generic over `net.stream.ByteStream` with zero OpenSSL calls on plain HTTP paths, and reuse `net.ws.wsAcceptKey` + `net.ws.WsConn` for RFC 6455 WebSocket upgrades.
6. **Sidra Taste**:
   - Zero `Mk*` constructor prefixes in any public or internal ADT.

## Mandatory Verification Before Pushing / Opening a PR

```sh
sidra fmt --check
sidra fmt --check examples/worker/src/main.sdr
sidra check
sidra verify
MACOSX_DEPLOYMENT_TARGET=14.0 sidra test
MACOSX_DEPLOYMENT_TARGET=14.0 sidra test --release
(cd examples/worker && sidra build --target js && node test_fetch.mjs js && sidra build --target wasm-gc && node test_fetch.mjs wasm-gc)
```
