# Harness Server WebUI

A TypeScript browser client embedded in the existing Go Server at `/ui/`. It is not a second backend or control plane.

## Build

From `server/`:

```sh
cd webui
npm install
npm run check
npm run build
cd ..
go test ./...
go vet ./...
```

The build emits the compiled browser client and copies the HTML/CSS shell into `internal/httpapi/static/`. Rebuild the Go binary after changing WebUI assets. No Node process is required at runtime.

The client calls the authenticated `/v1` APIs with same-origin cookies and CSRF headers. Server authorization, persistence, scheduling, secret delivery and Worker lifecycle remain authoritative. Operational pages refresh every 30 seconds; there is no SSE API or historical telemetry endpoint in this Server revision, so no synthetic stream or trend data is shown. Missing routes and stale telemetry are explicit.
