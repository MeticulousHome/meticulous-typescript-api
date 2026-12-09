---
name: scalar-api-docs
description: >-
  Author and maintain JSDoc tags, TypeScript schemas, and OpenAPI 3.1 / AsyncAPI 3.0
  specifications in meticulous-typescript-api for Scalar API Reference generation.
  Use whenever adding, modifying, or documenting Api methods in src/index.ts,
  Socket.IO events in ServerToClientEvents / ClientToServerEvents, request/response
  types in src/types.ts, or scripts/generate-docs.mjs.
---

# Scalar OpenAPI & AsyncAPI Documentation Skill

`meticulous-typescript-api` generates `dist/openapi.json` (OpenAPI 3.1.0) and `dist/asyncapi.json` (AsyncAPI 3.0.0) on every `npm run build` via [`scripts/generate-docs.mjs`](../../../scripts/generate-docs.mjs). Those files are fetched by Scalar to render the HTTP API Reference and Realtime Socket.IO Reference.

## Procedure When Adding or Updating API Surface

1. **Model payloads in `src/types.ts`:**
   - Define named `export interface` / `export type` declarations for request bodies, response payloads, and Socket.IO event payloads so `components.schemas` and Scalar's **Models** sidebar stay clean and reusable.
   - Write `/** ... */` JSDoc on types and properties (include units, ranges, and whether older backends omit or null the field). Mark superseded fields or types with `@deprecated`.

2. **Annotate HTTP methods on `class Api` in `src/index.ts`:**
   - Attach a JSDoc block above the method using these tags:
     - `@summary <sentence>` — Plain text only (**never** use backticks in `@summary`; Scalar renders summaries/titles literally).
     - `@tag <Group>` — One of: `Actions`, `Machine`, `Auth`, `Settings`, `Profiles`, `History`, `Wi-Fi`, `Updates`, `Sounds`, `Notifications`, `Reports`.
     - Body prose (or `@notes <markdown>`) — GFM Markdown rendered in Scalar's description pane. Document expected status codes, side effects, and constraints using `` `backticks` `` for identifiers.
     - `@danger caution` (mutates machine state / moves actuators / changes settings) or `@danger destructive` (deletes data, drops Wi-Fi, invalidates auth tokens, flashes firmware). Omit for read-only calls.
     - `@localOnly` — When `meticulous-backend` enforces a loopback `X-Real-IP` check (`403` remotely).
     - `@publicAuth` — When the endpoint does not require `Authorization: Bearer <token>` even with `require_authorization` enabled.
     - `@example <json>` — Valid JSON sample for Scalar's example panel and "Test Request" prefill.
   - If adding a non-HTTP helper method on `class Api` (e.g. synchronous URL formatter, local state helper, or external cloud request), annotate it with `@ignoreDocs` so the build's AST coverage guard skips it.

3. **Annotate Socket.IO events in `src/types.ts`:**
   - Place server-to-client events on `ServerToClientEvents` (`receive` in AsyncAPI) and client-to-server events on `ClientToServerEvents` (`send` in AsyncAPI).
   - Add a JSDoc block with `@summary` (plain text, no backticks), `@tag` (`Live Telemetry`, `Machine Control`, `Profiles & UI Sync`, `System & Notifications`, or `Reports`), Markdown description prose, `@danger caution|destructive` (when a `ClientToServerEvents` event changes machine state), and `@example <json>`.

4. **Introducing a new tag group (only when existing tags do not fit):**
   - Register `{ name, description }` in `OPENAPI_TAGS` or `ASYNCAPI_TAGS` in [`scripts/generate-docs.mjs`](../../../scripts/generate-docs.mjs); unknown `@tag` values fail the build intentionally to prevent typos from creating duplicate sidebar sections.

5. **Verify generation and gates:**
   ```bash
   npm run format
   npm run format:check
   npm run check-types
   npm run build
   ```
   Confirm `dist/openapi.json` and `dist/asyncapi.json` regenerate cleanly with zero AST coverage or tag errors. If a local `meticulous-api-docs` Scalar Docker instance is present alongside this repo, run `./sync-specs.sh --default` there to refresh the live preview.
