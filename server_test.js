require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');

const PORT = 3099;
const PASSWORD = process.env.PASSWORD || '1234';
const UPLOAD_DIR = '/tmp/uploads_test';
const SESSION_COOKIE = 'session';
const MAX_UPLOAD_DIR_SIZE_BYTES = Number(process.env.MAX_UPLOAD_DIR_SIZE_MB || 10240) * 1024 * 1024;

const EXPIRY_OPTIONS = [
  { label: 'TEST-3s', seconds: 3 },
  { label: '1 Stunde', seconds: 60 * 60 },
  { label: '1 Tag', seconds: 60 * 60 * 24 },
  { label: '7 Tage', seconds: 60 * 60 * 24 * 7 },
  { label: '30 Tage', seconds: 60 * 60 * 24 * 30 },
];

const STORED_NAME_RE = /^(\d+)_([a-f0-9]{32})_(.+)$/;
const TOKEN_RE = /^[a-f0-9]{32}$/;

function parseStoredName(entry) {
  const match = STORED_NAME_RE.exec(entry);
  if (!match) return null;
  return { expiresAt: Number(match[1]), token: match[2], originalName: match[3] };
}

// In-memory index over ./uploads, rebuilt from the (self-describing) filenames on
// boot and kept in sync on every write/delete. Turns per-request directory scans
// (readdirSync/statSync) into O(1) lookups against state already in memory, and
// avoids blocking the event loop while a large upload/download is in flight.
const files = new Map(); // token -> { path, expiresAt, originalName, size }
let totalSize = 0;

// Downloads in progress per token, plus files whose deletion was deferred because
// a download was still reading them when they expired/got swept.
const activeDownloads = new Map(); // token -> refcount
const pendingDeletes = new Set(); // filePaths

function loadExistingFilesSync() {
  // Runs once before app.listen(), so blocking here has no effect on request handling.
  for (const entry of fs.readdirSync(UPLOAD_DIR)) {
    const parsed = parseStoredName(entry);
    if (!parsed) continue;
    const filePath = path.join(UPLOAD_DIR, entry);
    const size = fs.statSync(filePath).size;
    files.set(parsed.token, { path: filePath, expiresAt: parsed.expiresAt, originalName: parsed.originalName, size });
    totalSize += size;
  }
}

function addFile(token, filePath, expiresAt, originalName, size) {
  files.set(token, { path: filePath, expiresAt, originalName, size });
  totalSize += size;
}

async function removeFile(token) {
  const file = files.get(token);
  if (!file) return;
  files.delete(token);
  totalSize -= file.size;

  if (activeDownloads.get(token) > 0) {
    pendingDeletes.add(file.path);
    return;
  }
  await fsp.unlink(file.path).catch(() => {});
}

function beginDownload(token) {
  activeDownloads.set(token, (activeDownloads.get(token) || 0) + 1);
}

async function endDownload(token, filePath) {
  const remaining = (activeDownloads.get(token) || 1) - 1;
  if (remaining > 0) {
    activeDownloads.set(token, remaining);
    return;
  }
  activeDownloads.delete(token);
  if (pendingDeletes.delete(filePath)) {
    await fsp.unlink(filePath).catch(() => {});
  }
}

async function sweepExpiredFiles() {
  const now = Date.now();
  for (const [token, file] of files) {
    if (now > file.expiresAt) await removeFile(token);
  }
}

function isUploadDirFull() {
  return totalSize >= MAX_UPLOAD_DIR_SIZE_BYTES;
}

fs.mkdirSync(UPLOAD_DIR, { recursive: true });
loadExistingFilesSync();
setInterval(sweepExpiredFiles, 1000);
sweepExpiredFiles();

// Valid session tokens live only in memory -> restarting the server logs everyone out.
const sessions = new Set();

const app = express();
app.use(cookieParser());
app.use(express.urlencoded({ extended: false }));

function requireAuth(req, res, next) {
  const token = req.cookies[SESSION_COOKIE];
  if (token && sessions.has(token)) return next();
  res.redirect('/login');
}

app.get('/login', (req, res) => {
  res.send(renderPage(`
    <form method="POST" action="/login">
      <input type="password" name="password" placeholder="Passwort" autofocus required />
      <button type="submit">Login</button>
    </form>
  `));
});

app.post('/login', (req, res) => {
  if (req.body.password === PASSWORD) {
    const token = crypto.randomBytes(32).toString('hex');
    sessions.add(token);
    res.cookie(SESSION_COOKIE, token, { httpOnly: true, sameSite: 'lax' });
    return res.redirect('/');
  }
  res.status(401).send(renderPage('<p>Falsches Passwort.</p><a href="/login">Zurück</a>'));
});

app.get('/status', requireAuth, (req, res) => {
  res.json({ usedBytes: totalSize, limitBytes: MAX_UPLOAD_DIR_SIZE_BYTES, full: isUploadDirFull() });
});

app.get('/', requireAuth, (req, res) => {
  const expiryOptions = EXPIRY_OPTIONS.map((o, i) =>
    `<option value="${o.seconds}"${i === 1 ? ' selected' : ''}>${escapeHtml(o.label)}</option>`
  ).join('');
  const full = isUploadDirFull();

  res.send(renderPage(`
    <form id="upload-form">
      <input type="file" name="file" id="file-input" ${full ? 'disabled' : 'required'} />
      <label for="expiry-select">Gültig für:</label>
      <select id="expiry-select" name="expiresIn" ${full ? 'disabled' : ''}>${expiryOptions}</select>
      <button type="submit" ${full ? 'disabled' : ''}>Hochladen</button>
    </form>
    <p id="full-notice" style="display: ${full ? 'block' : 'none'}; color: #b00;">
      Der Speicherplatz für Uploads ist voll. Bitte später erneut versuchen.
    </p>
    <progress id="progress" value="0" max="100" style="width: 100%; display: none;"></progress>
    <div id="stats" style="display: none; font-family: monospace; font-size: 0.9rem; grid-template-columns: 1fr 1fr; gap: 0.25rem 1rem; margin-top: 0.5rem;">
      <div>Fortschritt: <span id="stat-percent">0%</span></div>
      <div>Geschwindigkeit: <span id="stat-speed">-</span></div>
      <div>Übertragen: <span id="stat-bytes">-</span></div>
      <div>Verbleibend: <span id="stat-eta">-</span></div>
    </div>
    <div id="result"></div>
    <script>
      const form = document.getElementById('upload-form');
      const fileInput = document.getElementById('file-input');
      const expirySelect = document.getElementById('expiry-select');
      const progress = document.getElementById('progress');
      const stats = document.getElementById('stats');
      const statPercent = document.getElementById('stat-percent');
      const statSpeed = document.getElementById('stat-speed');
      const statBytes = document.getElementById('stat-bytes');
      const statEta = document.getElementById('stat-eta');
      const result = document.getElementById('result');
      const fullNotice = document.getElementById('full-notice');
      const submitButton = form.querySelector('button');

      function applyFullState(full) {
        fileInput.disabled = full;
        expirySelect.disabled = full;
        submitButton.disabled = full;
        fullNotice.style.display = full ? 'block' : 'none';
      }

      async function pollStatus() {
        try {
          const res = await fetch('/status');
          if (!res.ok) return;
          const data = await res.json();
          applyFullState(data.full);
        } catch {
          // ignore transient network errors, keep last known state
        }
      }

      pollStatus();
      setInterval(pollStatus, 10000);

      function formatBytes(bytes) {
        if (bytes < 1024) return bytes + ' B';
        const units = ['KB', 'MB', 'GB', 'TB'];
        let value = bytes;
        let unit = -1;
        do { value /= 1024; unit++; } while (value >= 1024 && unit < units.length - 1);
        return value.toFixed(1) + ' ' + units[unit];
      }

      function formatDuration(seconds) {
        if (!isFinite(seconds) || seconds < 0) return '-';
        if (seconds < 60) return Math.round(seconds) + 's';
        const m = Math.floor(seconds / 60);
        const s = Math.round(seconds % 60);
        return m + 'm ' + s + 's';
      }

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const file = fileInput.files[0];
        if (!file) return;

        const formData = new FormData();
        formData.append('file', file);

        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/upload?expiresIn=' + encodeURIComponent(expirySelect.value));

        progress.style.display = 'block';
        progress.value = 0;
        stats.style.display = 'grid';
        statPercent.textContent = '0%';
        statSpeed.textContent = '-';
        statBytes.textContent = '-';
        statEta.textContent = '-';
        result.textContent = '';
        form.querySelector('button').disabled = true;

        const startTime = performance.now();
        let lastTime = startTime;
        let lastLoaded = 0;
        let speedSamples = [];

        xhr.upload.addEventListener('progress', (e) => {
          if (!e.lengthComputable) return;

          progress.value = (e.loaded / e.total) * 100;
          statPercent.textContent = ((e.loaded / e.total) * 100).toFixed(1) + '%';
          statBytes.textContent = formatBytes(e.loaded) + ' / ' + formatBytes(e.total);

          const now = performance.now();
          const dt = (now - lastTime) / 1000;
          if (dt > 0.2) {
            const instantSpeed = (e.loaded - lastLoaded) / dt;
            speedSamples.push(instantSpeed);
            if (speedSamples.length > 5) speedSamples.shift();
            const avgSpeed = speedSamples.reduce((a, b) => a + b, 0) / speedSamples.length;

            statSpeed.textContent = formatBytes(avgSpeed) + '/s';
            const remaining = e.total - e.loaded;
            statEta.textContent = avgSpeed > 0 ? formatDuration(remaining / avgSpeed) : '-';

            lastTime = now;
            lastLoaded = e.loaded;
          }
        });

        xhr.addEventListener('load', () => {
          form.querySelector('button').disabled = false;
          if (xhr.status !== 200) {
            result.textContent = 'Upload fehlgeschlagen: ' + xhr.responseText;
            return;
          }
          const data = JSON.parse(xhr.responseText);
          result.innerHTML = '';
          const p = document.createElement('p');
          p.textContent = 'Upload fertig: ' + data.originalName;
          const link = document.createElement('a');
          link.href = data.downloadUrl;
          link.textContent = data.downloadUrl;
          const linkP = document.createElement('p');
          linkP.appendChild(link);
          result.append(p, linkP);
          form.reset();
          progress.style.display = 'none';
          stats.style.display = 'none';
        });

        xhr.addEventListener('error', () => {
          form.querySelector('button').disabled = false;
          result.textContent = 'Upload fehlgeschlagen.';
        });

        xhr.send(formData);
      });
    </script>
  `));
});

// Sanitize to a safe basename so it can't be used to escape the uploads dir
// or collide with the "<expiresAt>_<token>_" prefix format.
function sanitizeFilename(name) {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base || 'file';
}

function resolveExpirySeconds(rawValue) {
  const seconds = Number(rawValue);
  const option = EXPIRY_OPTIONS.find((o) => o.seconds === seconds);
  return option ? option.seconds : EXPIRY_OPTIONS[1].seconds;
}

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename(req, file, cb) {
    req.expiresAt = Date.now() + resolveExpirySeconds(req.query.expiresIn) * 1000;
    // 128 bit random token: the ONLY thing that ends up in the public download URL,
    // so the link itself leaks neither the original filename nor the expiry time.
    req.downloadToken = crypto.randomBytes(16).toString('hex');
    req.safeName = sanitizeFilename(file.originalname);
    cb(null, `${req.expiresAt}_${req.downloadToken}_${req.safeName}`);
  },
});

// No fileSize limit -> multi-GB uploads are fine; multer/busboy stream straight to disk.
const upload = multer({ storage });

function rejectIfFull(req, res, next) {
  if (isUploadDirFull()) return res.status(507).send('Speicherplatz für Uploads ist voll.');
  next();
}

app.post('/upload', requireAuth, rejectIfFull, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).send('Keine Datei erhalten.');
  addFile(req.downloadToken, req.file.path, req.expiresAt, req.file.originalname, req.file.size);
  const downloadUrl = `${req.protocol}://${req.get('host')}/download/${req.downloadToken}`;
  res.json({ downloadUrl, originalName: req.file.originalname });
});

app.get('/download/:token', requireAuth, (req, res) => {
  const token = req.params.token;
  if (!TOKEN_RE.test(token)) return res.status(400).send('Ungültiger Link.');

  const file = files.get(token);
  if (!file) return res.status(404).send('Datei nicht gefunden.');

  if (Date.now() > file.expiresAt) {
    removeFile(token);
    return res.status(410).send('Link abgelaufen.');
  }

  res.setHeader('Content-Disposition', `attachment; filename="${file.originalName}"`);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', 'application/octet-stream');

  let start = 0;
  let end = file.size - 1;
  const range = req.headers.range;
  if (range) {
    const [startStr, endStr] = range.replace(/bytes=/, '').split('-');
    start = parseInt(startStr, 10) || 0;
    end = endStr ? parseInt(endStr, 10) : file.size - 1;
    if (start > end || end >= file.size) return res.status(416).send('Ungültiger Range-Header.');

    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${file.size}`);
  }
  res.setHeader('Content-Length', end - start + 1);

  beginDownload(token);
  const stream = fs.createReadStream(file.path, { start, end });
  stream.on('error', (err) => {
    if (!res.headersSent) res.status(404).send('Datei nicht gefunden.');
    else res.destroy();
  });
  stream.on('close', () => endDownload(token, file.path));
  stream.pipe(res);
});

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderPage(body) {
  return `<!doctype html>
<html lang="de">
<head>
<meta charset="utf-8" />
<title>TempShare</title>
<style>
  body { font-family: sans-serif; max-width: 480px; margin: 4rem auto; }
  input, button { padding: 0.5rem; font-size: 1rem; }
</style>
</head>
<body>${body}</body>
</html>`;
}

app.listen(PORT, () => console.log(`TempShare läuft auf http://localhost:${PORT}`));
