# Harness Server WebUI

The WebUI is a TypeScript application served by the existing Go Server at `/ui/`.
It is a browser client, not a second backend or control plane.

## Build

Requirements: Node.js 22.13+ and npm.

```sh
cd server/webui
npm install
npm run check
npm run build
```

`npm run build` compiles the TypeScript entry point into `server/internal/httpapi/static`
and copies the HTML shell and stylesheet into the Go embed directory. Rebuild the
Go Server after changing embedded assets. The runtime does not require Node.js.

## Architecture and boundaries

- The Go Server remains authoritative for authentication, authorization, state,
  scheduling, secrets, policy and audit history.
- The browser sends same-origin `/v1` requests using the Server session cookie
  and `X-CSRF-Token`; UI-side role gating is not the security boundary.
- Operational views refresh periodically using the APIs currently exposed.
  The current Server has no event-stream API, so no synthetic live stream or
  historical resource charts are generated.
- Missing API routes and telemetry are displayed as unavailable rather than
  being filled with invented/sample values.
- The client exposes no host shell, Docker socket or arbitrary Computer command.
