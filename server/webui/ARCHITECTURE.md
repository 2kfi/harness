# WebUI architecture and technology decision

## Decision

The Harness Server WebUI is a same-origin TypeScript single-page application,
compiled to browser JavaScript and embedded into the existing Go Server. It is
not a separate service and does not own control-plane state.

The project had no frontend application or framework to extend. A framework
with a server runtime (for example, Next.js) would add a second runtime and a
second deployment concern without giving the Server any additional authority.
A static React build would also be viable, but the current interface can be
maintained as typed DOM modules with fewer runtime dependencies. React was
therefore not installed. The component-design principles remain applicable:
build reusable view primitives, render explicit states from API data, and keep
user interactions in event handlers.

## Runtime boundaries

- Go remains authoritative for authentication, authorization, validation,
  scheduling, resource assignments, approval decisions, secret storage,
  audit history and persistence.
- The browser uses the same-origin `/v1` API, the HttpOnly Server session cookie,
  and `X-CSRF-Token` on state-changing requests.
- The browser contains presentation logic only. UI-side role checks improve
  operator clarity; the Server middleware still enforces permissions.
- The production Go binary embeds `internal/httpapi/static/`. Node.js and npm
  are build-time tools only.
- Operational pages poll supported read APIs at a bounded interval. The current
  Server contract does not offer a browser event stream or telemetry history,
  so the UI shows latest samples and explicit unavailable/stale states rather
  than simulated streaming or trend data.

## Dependencies

| Dependency | Runtime | Reason |
|---|---|---|
| TypeScript 5.8.3 | Build only | Type-checks DOM, fetch, API contracts and view code. |
| Browser platform APIs | Browser | Fetch, DOM events, URL hash navigation, clipboard and local theme preference. |
| Go `embed` and `net/http` | Server | Serve the compiled client from the existing Server process. |

No React, Next.js, CSS framework, component library, query client, router,
charting library, or second API server is required for this initial slice.

## Code organization

- `src/app.ts`: typed API client, route definitions, state, page composition,
  form submission and delegated interactions.
- `styles.css`: design tokens, application layout, responsive breakpoints,
  components, focus styles and reduced-motion behavior.
- `index.html`: static SPA shell.
- `scripts/copy-static.mjs`: deterministic TypeScript output and gzip packaging
  for the Go embed filesystem.
- `tests/build.test.mjs`: generated-asset smoke checks using Node's built-in
  test runner; no extra testing dependency is needed.
- `../internal/httpapi/ui.go`: same-origin static asset handler and security
  response headers.
- `../internal/httpapi/ui_test.go`: Go handler tests for routes, compressed
  assets, missing files and rejected mutation methods.

## Accessibility and interaction

The UI provides labelled form controls, landmark navigation, a skip link,
visible keyboard focus, keyboard-operable buttons and links, status announcements,
responsive navigation, and reduced-motion support. Tables support client-side
text filtering and sortable columns. Dialogs use the native dialog ARIA pattern
and are dismissible with Escape. These measures are an implementation baseline,
not a claim of WCAG certification; manual keyboard and screen-reader review is
still required.

## Build and validation

From `server/webui`:

```sh
npm install --ignore-scripts
npm run check
npm run build
npm test
```

Then, from `server`:

```sh
go test ./internal/httpapi/...
go test ./...
go vet ./...
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o ./dist/harness-server ./cmd/harness-server
```

The generated JS and CSS are gzip-compressed deterministically into the static
embed directory. Rebuild the Server binary after changing the WebUI.

## References consulted

- React, *Thinking in React*: component decomposition and explicit UI states —
  https://react.dev/learn/thinking-in-react
- TypeScript Handbook, *DOM Manipulation*: browser DOM typing and null-aware
  selectors — https://www.typescriptlang.org/docs/handbook/dom-manipulation.html
- W3C, *WCAG 2.2 Quick Reference*: keyboard access and focus requirements —
  https://www.w3.org/WAI/WCAG22/quickref/
- Playwright, *Accessibility testing*: automated checks are useful but do not
  replace manual assessment — https://playwright.dev/docs/accessibility-testing
- MDN, *Using the Fetch API*: same-origin credential behavior —
  https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API/Using_Fetch