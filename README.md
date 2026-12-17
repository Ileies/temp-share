# TempShare

Minimalist Node.js/Express service for sharing files through expiring download links.

## Live deployment

Running at [upload.ileies.de](https://upload.ileies.de) as a systemd service on the home server (declared in the `temp-share` entry of the NixOS flake, behind nginx with no body size limit and no buffering for large files).

## Production build

Build a small, minified bundle for the Bun runtime:

```bash
bun install
bun run build
```

The resulting `dist/temp-share.js` contains the application and all npm
dependencies. It can be copied to and run from a directory without
`node_modules`:

```bash
mkdir temp-share-runtime
cp dist/temp-share.js temp-share-runtime/
cd temp-share-runtime
PASSWORD='replace-this' bun temp-share.js
```

TempShare loads `.env` from the working directory and stores files in
`./uploads` there. Set `UPLOAD_DIR=/absolute/path` to keep uploads elsewhere.

## Development

```bash
bun install   # or: npm install
bun run start # or: npm start
```

Password lives in `.env` (`PASSWORD=1234`), change it for production.

## How it works

- Only uploading (and the upload page) needs the password; anyone with a download link can download without logging in.
- After login, a file is stored as `<expiresAt>_<token>_<originalname>` in `./uploads`, where `expiresAt` is the expiry timestamp chosen at upload time (not the upload time) and `token` is a 128-bit random value.
- On upload you pick one of four expiry durations (1 hour, 1 day, 7 days, 30 days).
- The download link only contains the token (`/download/<token>`) — no filename, no timestamp.
- Optional **short link** (checkbox on the upload form): the token is two English words (e.g. `apple-river`, drawn from a built-in list of 178 words), the link is `/<word>-<word>` and it is always valid for 10 minutes, regardless of the expiry select. It is meant to be typed on another device instead of sending a link. A file that already has a normal link can get a short link afterwards with the "Generate short link" button under the result (`POST /short/<token>`): that creates a hard link to the same data under the short code, so it costs no extra disk space, never outlives the original, and deleting it leaves the original alone. The word list is small on purpose, so short links are only as private as the 10 minute window and a per-IP limit of 20 wrong codes per 10 minutes (then HTTP 429).
- On download the filename is sent without the timestamp/token (`Content-Disposition: attachment; filename="<originalname>"`).
- Once expired, a file is deleted on the next download attempt (HTTP 410) and additionally swept every 15 minutes in the background, even without a download attempt.
- An in-memory index (`token -> {path, expiresAt, originalName, size}`) is rebuilt from the on-disk filenames at boot and kept in sync on every write/delete, so status checks and download lookups are O(1) instead of rescanning the directory per request.
- If a file expires while a download is still reading it, deletion is deferred until that download finishes (tracked via a per-token active-download refcount).
- Upload (multer diskStorage) and download (fs.createReadStream + Range support) stream directly to/from disk, nothing is buffered in RAM -> multi-GB files are not a problem.
- Login sessions live only in RAM (no DB/Redis needed for a tool this small) -> restarting the server logs everyone out.
- An upload directory size limit (`MAX_UPLOAD_DIR_SIZE_MB` in `.env`) disables the upload form and shows a notice once reached; the server also rejects uploads past the limit even if the client is bypassed.

## Nginx configuration

For large uploads/downloads to work through a reverse proxy, the following adjustments are needed (e.g. in a `location /` block or globally in the `server` block):

```nginx
server {
    listen 443 ssl;
    server_name upload.example.com;

    # Remove the upload size limit (default is only 1MB)
    client_max_body_size 0;

    # Raise timeouts for very large/slow transfers
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    client_body_timeout 3600s;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Stream instead of buffering on disk/in RAM in nginx,
        # important for multi-GB files (both up- and download)
        proxy_request_buffering off;
        proxy_buffering off;
    }
}
```
