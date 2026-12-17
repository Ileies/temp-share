# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
bun install       # or: npm install
bun run start     # or: npm start   -> node server.js (dev server, port from .env)
bun run build     # bun build --target=node --minify --outfile dist/temp-share.js server.js
bun run start:build  # bun dist/temp-share.js (runs the standalone built bundle)
bun run deploy    # scripts/deploy.sh: needs a clean tree; build check, copy to the server, restart, health check (-- --dry-run to only print)
```

There is no automated test suite / test runner. `server_test.js` is a **standalone**,
German-language, manually-run fork of `server.js` for exercising the expiry flow
by hand: it adds a `TEST-3s` expiry option, listens on port 3099, and uses
`/tmp/uploads_test` as its upload dir. Run it directly (`node server_test.js` /
`bun server_test.js`) and drive it with a browser or curl; there is no `it`/`describe`
harness and no npm script for it. Keep it in sync with `server.js` manually if you
change core logic (auth, token format, expiry, streaming) that it duplicates.

`.env` (gitignored) configures `PASSWORD`, `PORT`, `UPLOAD_DIR` (optional, defaults
to `./uploads`), and `MAX_UPLOAD_DIR_SIZE_MB`.

## Architecture

Single-file Express app (`server.js`), no build step required for dev (Bun/Node run
it directly); `bun run build` only produces a portable, dependency-free bundle for
deployment. There is no client-side framework: the upload page's HTML/CSS/JS is
generated inline as a template string in `renderPage()`/the `/` route handler.

**Auth** is a shared password (`PASSWORD` in `.env`) guarding the upload page and
`/upload` via `requireAuth`. Downloads (`/download/:token` and the short links
`/<word>-<word>`) deliberately need no login; short codes are protected by a per-IP
limit on wrong guesses instead. Sessions are random tokens kept in an in-memory `Set` only, no
DB/Redis, no persistence — restarting the process invalidates all sessions.

**Short links for existing uploads** (`createShortAlias`, `POST /short/:token`) are
hard links to the original file named `<expiresAt>_<word-word>_<name>`, so they load
at boot like any other file. Hard links share an inode, which is why entries carry
`counted`: only the first name of an inode adds to `totalSize`, and removing an alias
unlinks only its own name.

**File index**: uploaded files are stored on disk as self-describing filenames,
`<expiresAt>_<token>_<originalName>`, and there is no separate metadata DB. On boot,
`loadExistingFilesSync()` parses `UPLOAD_DIR` and rebuilds an in-memory
`token -> {path, expiresAt, originalName, size, counted}` map (`files`), which is then kept
in sync on every write/delete so requests are O(1) instead of re-scanning the
directory. `totalSize` is tracked the same way to answer `/status` (used by the
frontend to disable uploads once `MAX_UPLOAD_DIR_SIZE_MB` is reached) without a
`du`-style walk.

**Download links** (`/download/:token`) intentionally carry *only* the random
128-bit token — not the filename or expiry — so nothing about the file leaks from
the URL itself. The original filename is reattached only in the
`Content-Disposition` header on download.

**Expiry & concurrent-download safety**: expired files are deleted lazily (on the
next `/download` attempt, HTTP 410) and swept proactively every 15 minutes
(`sweepExpiredFiles`). Because deletion must never yank a file out from under an
in-flight download, `activeDownloads` (per-token refcount) and `pendingDeletes`
(a set of paths) defer `fsp.unlink` until the last active stream for that token
closes — see `beginDownload`/`endDownload`/`removeFile`.

**Streaming**: uploads (multer `diskStorage`) and downloads (`fs.createReadStream`
with `Range`/206 support) both stream directly to/from disk with nothing buffered
in memory, so multi-GB files work fine. `cleanupOnAbort` deletes partially-written
files if the client disconnects mid-upload (checked via `req.complete`).

## Deployment

Meant to run behind a TLS-terminating reverse proxy (nginx config is documented in
`README.md`); `server.js` itself only ever speaks plain HTTP (`app.listen`). When
deployed via nginx, remember `client_max_body_size 0`, disabled proxy buffering,
and long timeouts — all needed for large streamed uploads/downloads to work
through the proxy.

Currently live at `upload.ileies.de`, run by the `temp-share` bun service on the home server (`/var/www/temp-share`, config in the NixOS flake). Deploy with `bun run deploy`.
