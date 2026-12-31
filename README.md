# meticulous-typescript-api

TypeScript / Axios and Socket.IO client package (`@meticulous-home/espresso-api`) for interacting with the Meticulous espresso machine backend.

## Installation

Published on npmjs.com:

```bash
npm install @meticulous-home/espresso-api
```

Additionally, every `main` build is pushed to the `dist` branch:

```bash
npm install "git@github.com:MeticulousHome/meticulous-typescript-api.git#dist"
```

## API Documentation Generation (OpenAPI & AsyncAPI for Scalar)

`npm run build` (or `npm run generate:docs`) runs [`scripts/generate-docs.mjs`](scripts/generate-docs.mjs) using the TypeScript Compiler API to emit two machine-readable specifications into `dist/`:

- **`dist/openapi.json` (OpenAPI 3.1.0):** Every machine HTTP endpoint on `class Api` in [`src/index.ts`](src/index.ts) and all transitive request/response schemas from [`src/types.ts`](src/types.ts) and `@meticulous-home/espresso-profile`.
- **`dist/asyncapi.json` (AsyncAPI 3.0.0):** Every Socket.IO event in `ServerToClientEvents` (`receive`) and `ClientToServerEvents` (`send`) in [`src/types.ts`](src/types.ts).

You can also emit specs into an external directory (such as a local Scalar Docker folder):

```bash
node scripts/generate-docs.mjs --out /path/to/output
```

### Build-time completeness check

`scripts/generate-docs.mjs` enforces 100% coverage of `class Api`, `ServerToClientEvents`, and `ClientToServerEvents`. Adding an undocumented method or Socket.IO event fails `npm run build` until JSDoc tags (or `@ignoreDocs` for non-HTTP helpers) are added.

---

### JSDoc Tags & How Scalar Renders Them

Document new or updated endpoints, Socket.IO events, and payload models directly in [`src/index.ts`](src/index.ts) and [`src/types.ts`](src/types.ts). Explicit JSDoc tags override the baseline catalog in `scripts/generate-docs.mjs`, and brand-new methods/events are extracted automatically from the TypeScript AST + JSDoc.

| JSDoc Tag | Where Used | Effect in Generated Spec & Scalar UI |
| --- | --- | --- |
| `@summary <plain text>` | `Api` methods (`src/index.ts`), Socket events (`src/types.ts`) | Sets the operation/event title in Scalar's sidebar, `⌘K` search, and heading. Keep it to one short sentence in **plain text** (no backticks — Scalar renders summaries/titles as literal text). |
| `@tag <Group>` | `Api` methods, Socket events | Assigns the sidebar group in Scalar. Validated at build time against the allowed tag lists below so typos cannot create duplicate groups. |
| `@notes <markdown>` *(or JSDoc body paragraphs)* | `Api` methods, Socket events | Rendered as GitHub-Flavored Markdown in Scalar's operation description (use `` `backticks` `` for field names, status codes, side effects, and gotchas). |
| `@danger caution \| destructive` | `Api` methods, `ClientToServerEvents` | Prepends a styled warning callout card (`Changes the machine` for `caution`, `Destructive` for `destructive`) and sets `x-meticulous-danger` in OpenAPI. Omit on read-only/harmless calls. |
| `@localOnly` | `Api` methods | Prepends the `Local only` callout card explaining the nginx `X-Real-IP` loopback check (`403` from remote callers) and sets `x-meticulous-local-only: true`. |
| `@publicAuth` | `Api` methods | Sets `security: []` on the OpenAPI operation so Scalar marks the route as accessible without a `Bearer` pairing token even when `require_authorization` is enabled. |
| `@example <json>` | `Api` methods, Socket events | Populates Scalar's right-hand payload example and pre-fills the interactive "Test Request" body editor. |
| `@deprecated` | Methods, events, interfaces, or properties | Marks the operation, message, schema, or field as `deprecated: true` so Scalar renders a `Deprecated` badge. |
| `@ignoreDocs` | Non-HTTP helper methods on `class Api` | Excludes local helpers (URL builders, token getters/setters, external cloud calls) from `openapi.json` while satisfying the AST coverage check. |
| Standard `/** ... */` prose | Interfaces, type aliases, enums, and fields in `src/types.ts` | Extracted directly into `components.schemas` descriptions in Scalar's **Models** section and inline payload tables. |

### Allowed `@tag` Groups

- **HTTP API (`src/index.ts` → `openapi.json`):**
  `Actions` · `Machine` · `Auth` · `Settings` · `Profiles` · `History` · `Wi-Fi` · `Updates` · `Sounds` · `Notifications` · `Reports`
- **Socket.IO Realtime API (`src/types.ts` → `asyncapi.json`):**
  `Live Telemetry` · `Machine Control` · `Profiles & UI Sync` · `System & Notifications` · `Reports`

*(To introduce a brand-new sidebar group, register its name and description in `OPENAPI_TAGS` or `ASYNCAPI_TAGS` inside `scripts/generate-docs.mjs`.)*

### Examples

#### Documenting an HTTP method in `src/index.ts`

```ts
/**
 * Dim or fade the display backlight.
 *
 * `brightness` is `0` to `1` (clamped); `interpolation` is `'curve'` (default)
 * or `'linear'`; `animation_time` is in seconds. Answers `200` with an empty body.
 *
 * @summary Dim or fade the display backlight
 * @tag Machine
 * @danger caution
 * @example {"brightness": 0.5, "interpolation": "curve", "animation_time": 1}
 */
async setBrightness(
  brightness: BrightnessRequest
): Promise<AxiosResponse<APIError | null>> {
  return this.axiosInstance.post(`/api/${this.version}/machine/backlight`, brightness);
}
```

#### Documenting a Socket.IO event and schema in `src/types.ts`

```ts
/** Physical rotary encoder, tare, and context button payload. */
export interface ButtonEvent {
  type: ButtonEventType;
  /** Milliseconds elapsed since the previous button event. */
  time_since_last_event: number;
}

export interface ServerToClientEvents {
  /**
   * Emitted whenever the physical rotary dial, tare button, or context button
   * on the machine is rotated, pressed, double-pressed, or held.
   *
   * @summary Receive rotary encoder, tare, and context button events
   * @tag Machine Control
   * @example {"type": "ENCODER_CLOCKWISE", "time_since_last_event": 120}
   */
  button: (data: ButtonEvent) => void;
}
```
