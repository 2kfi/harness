# ADR-0001: Go, SQLite, and filesystem storage for the control plane

- **Status:** Accepted for the initial Server implementation
- **Date:** 2026-12-11
- **Scope:** `server/` module only

## Context

Harness is a local-first Worker runtime and TUI implemented in TypeScript. The Server is an optional, standalone control plane for identities, inventory, desired state, resource assignments, shared knowledge, user administration, and audit. It is not part of agent run execution.

The Server should ship as a small binary, have low operational overhead, run without Node.js, and remain maintainable with a limited dependency set. Its state is initially single-instance and local to one host.

## Decision: Go

Use Go 1.23+, the standard `net/http` server and standard library for routing, JSON, cookies, context, logging, graceful shutdown, filesystem operations, and embedded static assets/templates.

Reasons:
- A single compiled server binary is straightforward to distribute and operate independently of the Node runtime.
- Goroutines and the standard HTTP stack are a good fit for concurrent Worker polling and administrative traffic with modest resource overhead.
- The standard library provides mature HTTP, TLS integration, structured logging, cryptographic primitives, and filesystem APIs.
- The package layout can keep handlers, configuration, persistence, and authentication separated without adopting a large framework.
- `go:embed` bundles the administration templates into the binary.
- Go's `database/sql` provides a stable database interface.

Use `golang.org/x/crypto/argon2` for Argon2id password hashing rather than implementing password hashing locally.

## Decision: pure-Go SQLite

Use `modernc.org/sqlite` through `database/sql`, with `CGO_ENABLED=0` as the supported build path.

Reasons:
- Avoids a system SQLite library, development headers, and C toolchain requirement on target systems.
- Simplifies cross-platform standalone builds and deployment in minimal containers.
- SQLite is sufficient for a single control-plane process, local metadata, version indexes, identities, and audit records.
- WAL, foreign keys, busy timeout, and a single active DB connection are enabled for predictable local operation.

Trade-offs:
- The pure-Go SQLite implementation can produce a larger binary and may have lower throughput than a CGO-linked driver in some workloads.
- SQLite remains a single-host database. Multiple active Server replicas sharing the same file are not a supported deployment.
- Filesystem knowledge bodies are separate from SQLite metadata, so backups must include both.

A CGO-based driver such as `mattn/go-sqlite3` was not selected because it would make a C toolchain and compatible SQLite library part of the build/distribution story.

## Decision: filesystem-backed knowledge

Keep RAW/wiki/AI_out bodies under a predictable data directory, stored as immutable version blobs. Store identity, namespace/project/path, version, hashes, provenance, trust/review state, and Worker ACLs in SQLite.

This preserves the source/curated/generated trust distinction and avoids introducing an object store or distributed filesystem before there is a demonstrated need.

## Security decisions

- Human passwords are Argon2id hashed.
- Human sessions and Worker credentials are separate random secrets; only hashes are stored.
- Enrollment tokens are one-use and stored as hashes.
- Cookie-authenticated state changes require CSRF tokens.
- Remote HTTP is rejected; use TLS directly or an appropriately trusted same-host reverse proxy.
- MCP definitions cannot contain ordinary plaintext secret fields. Opaque secret references can be recorded, but a secret vault, OAuth flow, and encrypted secret delivery protocol are not part of this implementation.
- The Server does not execute tools or remote host operations.

## Consequences and revisit criteria

This is a small, single-process control plane. Revisit the database, storage, or transport choices only when measured workload shows that SQLite or filesystem-backed content is the bottleneck, high availability is required, or multi-instance coordination becomes a real requirement. Redis, Kafka, and distributed storage are deliberately not introduced preemptively.
