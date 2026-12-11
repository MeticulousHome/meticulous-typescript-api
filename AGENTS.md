# Working in meticulous-typescript-api

TypeScript client SDK (`@meticulous-home/espresso-api`) for the Meticulous espresso machine's HTTP API (`Axios`) and realtime Socket.IO events (`socket.io-client`). Used by `meticulous-web-ui`, `meticulous-mobile`, and external tooling, and serves as the source of truth for the `dist/openapi.json` (OpenAPI 3.1) and `dist/asyncapi.json` (AsyncAPI 3.0) specifications rendered by Scalar.

## The gates

Every pull request runs `.github/workflows/build.yml` across Node 20, 21, and 22. Run all three checks locally before committing:

| Check | Protects | Reproduce locally |
| --- | --- | --- |
| `format:check` | Prettier style across `src/`, `.github/`, and `scripts/` | `npm run format:check` (fix with `npm run format`) |
| `check-types` | Strict TypeScript compilation (`tsc --noEmit`) | `npm run check-types` |
| `build` | `dist/` compilation + `dist/openapi.json` & `dist/asyncapi.json` generation and 100% AST coverage of `Api`, `ServerToClientEvents`, and `ClientToServerEvents` | `npm run build` |

Note that `meticulous-backend` also runs `client-contract` (`tests/contracts/check_ts_client.py`) against this repository to verify every route and Socket.IO event the client calls or subscribes to exists on the backend.

## Documenting endpoints, events, and schemas for Scalar

`scripts/generate-docs.mjs` parses `src/index.ts`, `src/types.ts`, and `@meticulous-home/espresso-profile` with the TypeScript Compiler API. Any new method on `class Api` or event on `ServerToClientEvents` / `ClientToServerEvents` **must** carry JSDoc tags (or `@ignoreDocs` if it is not a machine HTTP call), otherwise `npm run build` fails.

### Rules when adding or modifying API surface

1. **HTTP methods in `src/index.ts`:**
   - Add a `/** ... */` JSDoc block with:
     - `@summary <one-line plain-text summary>` — **no backticks** (Scalar renders summaries/titles as literal plain text).
     - `@tag <Group>` — must be one of: `Actions`, `Machine`, `Auth`, `Settings`, `Profiles`, `History`, `Wi-Fi`, `Updates`, `Sounds`, `Notifications`, `Reports`. (Add new groups to `OPENAPI_TAGS` in `scripts/generate-docs.mjs` first.)
     - Markdown prose (or `@notes <markdown>`) describing parameters, status codes (`400`, `401`, `403`, `404`, `409`, `429`), side effects, and edge cases, wrapping identifiers and literals in `` `backticks` ``.
     - `@danger caution` if the call mutates state or moves hardware/heaters; `@danger destructive` if it deletes data, drops network access, signs out devices, or flashes firmware. Omit on harmless read-only calls.
     - `@localOnly` if the backend rejects non-loopback `X-Real-IP` requests with `403`.
     - `@publicAuth` if the route works without a `Bearer` token even when `require_authorization` is enabled.
     - `@example <json>` with a realistic JSON body/response example.
   - For non-HTTP helper methods on `class Api` (URL builders, token getters/setters, or calls to external non-machine URLs), add `@ignoreDocs`.

2. **Socket.IO events in `src/types.ts`:**
   - Add new server-emitted events to `ServerToClientEvents` and client-emitted events to `ClientToServerEvents`.
   - Include a JSDoc block with `@summary` (plain text, no backticks), `@tag` (`Live Telemetry`, `Machine Control`, `Profiles & UI Sync`, `System & Notifications`, or `Reports`), Markdown prose explaining when the event fires and wire-format details (e.g. JSON-encoded strings vs objects), `@danger caution|destructive` for state-changing `ClientToServerEvents`, and `@example <json>`.

3. **Schemas & fields in `src/types.ts`:**
   - Export named request/response interfaces and type aliases from `src/types.ts` rather than inlining large anonymous object types on method signatures, so Scalar generates clean named entries under **Models**.
   - Add concise `/** ... */` JSDoc comments on interfaces and non-obvious fields (units like ms vs seconds, value ranges, nullability/backward-compatibility on older backends) and `@deprecated` when superseding legacy fields or types.
