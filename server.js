require('dotenv').config();

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const multer = require('multer');

const PORT = process.env.PORT || 3000;
const PASSWORD = process.env.PASSWORD || '1234';
// Keep runtime data outside Bun's embedded executable filesystem. This also
// makes the standalone binary portable: uploads live beside the directory from
// which it is launched unless UPLOAD_DIR explicitly points elsewhere.
const UPLOAD_DIR = path.resolve(process.env.UPLOAD_DIR || path.join(process.cwd(), 'uploads'));
const SESSION_COOKIE = 'session';
const MAX_UPLOAD_DIR_SIZE_BYTES = Number(process.env.MAX_UPLOAD_DIR_SIZE_MB || 10240) * 1024 * 1024;

const EXPIRY_OPTIONS = [
  { label: '1 hour', seconds: 60 * 60 },
  { label: '1 day', seconds: 60 * 60 * 24 },
  { label: '7 days', seconds: 60 * 60 * 24 * 7 },
  { label: '30 days', seconds: 60 * 60 * 24 * 30 },
];

// Short links: two English words, valid for 10 minutes, meant to be typed on another device.
const SHORT_EXPIRY_SECONDS = 10 * 60;
const SHORT_WORDS = (
  'apple arrow baker beach berry bird black blue boat bone book brave bread brick bridge brown cabin cake camel ' +
  'candy cargo chair chalk charm cheese cherry chess cliff cloud clown coast cobra coral crane cream crown daisy ' +
  'dance delta diary dream drum eagle earth easel elbow ember fable fairy farm feast fence ferry field flame ' +
  'flint flute forest fox frog fruit giant glass globe goat gold grape grass green hawk heart hedge honey horse ' +
  'house igloo image iron island ivory jacket jelly jewel juice jungle kite koala ladder lake lamp lemon light ' +
  'lilac lion llama lunch magic mango maple marble melon mint mirror mouse music night noble north novel oasis ' +
  'ocean olive onion orange otter owl paint panda paper peach pearl pepper piano pilot pizza planet plum polar ' +
  'pond puppy queen quill rabbit radio rain raven river robin rocket rose sail salad sand seal shark sheep shell ' +
  'silver sky snow solar spoon spring storm sugar sun swan table tiger toast tower train tulip turtle uncle ' +
  'valley velvet violet water whale wheat willow window winter wolf yacht yellow zebra'
).split(' ');

const HEX_TOKEN = '[a-f0-9]{32}';
const SHORT_TOKEN = '[a-z]+-[a-z]+';
const STORED_NAME_RE = new RegExp(`^(\\d+)_(${HEX_TOKEN}|${SHORT_TOKEN})_(.+)$`);
const TOKEN_RE = new RegExp(`^(?:${HEX_TOKEN}|${SHORT_TOKEN})$`);

// Codes of short uploads that are still being received (not in `files` yet), so two
// concurrent uploads can never draw the same words.
const reservedTokens = new Set();

function generateShortCode() {
  for (;;) {
    const code = `${SHORT_WORDS[crypto.randomInt(SHORT_WORDS.length)]}-${SHORT_WORDS[crypto.randomInt(SHORT_WORDS.length)]}`;
    if (!files.has(code) && !reservedTokens.has(code)) return code;
  }
}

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
  const seenInodes = new Set();
  for (const entry of fs.readdirSync(UPLOAD_DIR)) {
    const parsed = parseStoredName(entry);
    if (!parsed) continue;
    const filePath = path.join(UPLOAD_DIR, entry);
    const stat = fs.statSync(filePath);
    // A short link made for an existing upload is a hard link to the same data (same
    // inode), so only the first name counts towards the used size.
    const counted = !seenInodes.has(stat.ino);
    seenInodes.add(stat.ino);
    files.set(parsed.token, { path: filePath, expiresAt: parsed.expiresAt, originalName: parsed.originalName, size: stat.size, counted });
    if (counted) totalSize += stat.size;
  }
}

function addFile(token, filePath, expiresAt, originalName, size, counted = true) {
  files.set(token, { path: filePath, expiresAt, originalName, size, counted });
  if (counted) totalSize += size;
}

async function removeFile(token) {
  const file = files.get(token);
  if (!file) return;
  files.delete(token);
  if (file.counted) totalSize -= file.size;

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
setInterval(sweepExpiredFiles, 15 * 60 * 1000);
sweepExpiredFiles();

// Valid session tokens live only in memory -> restarting the server logs everyone out.
const sessions = new Set();

const app = express();
// Behind nginx: needed so req.protocol is https in generated download links.
app.set("trust proxy", 1);
app.use(cookieParser());
app.use(express.urlencoded({ extended: false }));

function requireAuth(req, res, next) {
  const token = req.cookies[SESSION_COOKIE];
  if (token && sessions.has(token)) return next();
  res.redirect('/login');
}

app.get('/login', (req, res) => {
  res.send(renderPage(`
    <h1>Sign in</h1>
    <form method="POST" action="/login">
      <div class="field">
        <label for="password">Password</label>
        <input type="password" id="password" name="password" autofocus required />
      </div>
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
  res.status(401).send(renderPage(`
    <h1>Sign in</h1>
    <p class="notice">Wrong password.</p>
    <a href="/login">Back</a>
  `));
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
    <h1>Upload a file</h1>
    <p id="full-notice" class="notice ${full ? '' : 'hidden'}">
      Upload storage is full. Please try again later.
    </p>
    <form id="upload-form">
      <div class="field">
        <label for="file-input">File</label>
        <label for="file-input" id="drop-zone" class="drop-zone">
          <span id="drop-zone-text">Choose a file or drag it here</span>
        </label>
        <input type="file" name="file" id="file-input" class="visually-hidden" ${full ? 'disabled' : 'required'} />
      </div>
      <div class="field">
        <label for="expiry-select">Expires after</label>
        <select id="expiry-select" name="expiresIn" ${full ? 'disabled' : ''}>${expiryOptions}</select>
      </div>
      <div class="field">
        <label class="check" for="short-check">
          <input type="checkbox" id="short-check" ${full ? 'disabled' : ''} />
          Short link: two easy words, valid for 10 minutes
        </label>
      </div>
      <button type="submit" disabled>Upload</button>
    </form>
    <progress id="progress" value="0" max="100" class="hidden"></progress>
    <div id="stats" class="stats hidden">
      <div>Progress<strong id="stat-percent">0%</strong></div>
      <div>Speed<strong id="stat-speed">-</strong></div>
      <div>Transferred<strong id="stat-bytes">-</strong></div>
      <div>Remaining<strong id="stat-eta">-</strong></div>
    </div>
    <button type="button" id="cancel-button" class="secondary hidden">Cancel</button>
    <div id="result"></div>
    <script>
      const form = document.getElementById('upload-form');
      const fileInput = document.getElementById('file-input');
      const dropZone = document.getElementById('drop-zone');
      const dropZoneText = document.getElementById('drop-zone-text');
      const expirySelect = document.getElementById('expiry-select');
      const shortCheck = document.getElementById('short-check');
      const progress = document.getElementById('progress');
      const stats = document.getElementById('stats');
      const statPercent = document.getElementById('stat-percent');
      const statSpeed = document.getElementById('stat-speed');
      const statBytes = document.getElementById('stat-bytes');
      const statEta = document.getElementById('stat-eta');
      const result = document.getElementById('result');
      const fullNotice = document.getElementById('full-notice');
      const submitButton = form.querySelector('button');
      const cancelButton = document.getElementById('cancel-button');

      let isFull = false;
      let isUploading = false;

      // A short link always lives 10 minutes, so the expiry choice does not apply to it.
      function updateExpiryEnabled() {
        expirySelect.disabled = isFull || isUploading || shortCheck.checked;
      }

      shortCheck.addEventListener('change', updateExpiryEnabled);

      function updateSubmitButton() {
        submitButton.disabled = isFull || isUploading || fileInput.files.length === 0;
      }

      function setUploading(uploading) {
        isUploading = uploading;
        fileInput.disabled = uploading || isFull;
        shortCheck.disabled = uploading || isFull;
        updateExpiryEnabled();
        updateSubmitButton();
      }

      function applyFullState(full) {
        isFull = full;
        fileInput.disabled = full || isUploading;
        shortCheck.disabled = full || isUploading;
        updateExpiryEnabled();
        fullNotice.classList.toggle('hidden', !full);
        updateSubmitButton();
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

      function setSelectedFile(file) {
        if (!file) {
          const dt = new DataTransfer();
          fileInput.files = dt.files;
        } else {
          const dt = new DataTransfer();
          dt.items.add(file);
          fileInput.files = dt.files;
        }
        dropZoneText.textContent = file ? file.name : 'Choose a file or drag it here';
        dropZone.classList.toggle('has-file', Boolean(file));
        updateSubmitButton();
      }

      fileInput.addEventListener('change', () => setSelectedFile(fileInput.files[0] || null));

      dropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        if (!fileInput.disabled) dropZone.classList.add('drag-over');
      });
      dropZone.addEventListener('dragleave', () => dropZone.classList.remove('drag-over'));
      dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        dropZone.classList.remove('drag-over');
        if (fileInput.disabled) return;
        const file = e.dataTransfer.files[0];
        if (file) setSelectedFile(file);
      });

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

      function buildLinkRow(url) {
        const link = document.createElement('a');
        link.href = url;
        link.textContent = url;
        const copyButton = document.createElement('button');
        copyButton.type = 'button';
        copyButton.className = 'secondary copy-button';
        copyButton.textContent = 'Copy';
        copyButton.addEventListener('click', () => {
          navigator.clipboard.writeText(url).then(() => {
            copyButton.textContent = 'Copied!';
            setTimeout(() => { copyButton.textContent = 'Copy'; }, 1500);
          });
        });
        const row = document.createElement('div');
        row.className = 'link-row';
        row.append(link, copyButton);
        return row;
      }

      // The short address is what gets typed on the other device, so show it big.
      function appendShortInfo(card, code, minutes) {
        const codeEl = document.createElement('p');
        codeEl.className = 'short-code';
        codeEl.textContent = location.host + '/' + code;
        const hint = document.createElement('p');
        hint.className = 'short-hint';
        hint.textContent = 'Type this address on any device, no login needed. Valid for ' + minutes + ' minutes.';
        card.append(codeEl, hint);
      }

      // For a file that already has a normal link: adds a short link without uploading again.
      function buildShortButton(card, token) {
        const wrap = document.createElement('div');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'secondary';
        const idleText = 'Generate short link (10 minutes)';
        button.textContent = idleText;
        const problem = document.createElement('p');
        problem.className = 'notice hidden';
        wrap.append(button, problem);

        button.addEventListener('click', async () => {
          button.disabled = true;
          button.textContent = 'Generating...';
          problem.classList.add('hidden');
          try {
            const res = await fetch('/short/' + encodeURIComponent(token), { method: 'POST' });
            // A signed-out session is redirected to the login page, which is not JSON.
            if (res.redirected) throw new Error('Your session expired. Reload the page and sign in again.');
            if (!res.ok) throw new Error(await res.text());
            const data = await res.json();
            wrap.remove();
            card.append(buildLinkRow(data.downloadUrl));
            appendShortInfo(card, data.code, Math.max(1, Math.round((data.expiresAt - Date.now()) / 60000)));
          } catch (err) {
            problem.textContent = err.message || 'Could not create a short link.';
            problem.classList.remove('hidden');
            button.disabled = false;
            button.textContent = idleText;
          }
        });
        return wrap;
      }

      let activeXhr = null;

      function resetUploadUi() {
        progress.classList.add('hidden');
        stats.classList.add('hidden');
        cancelButton.classList.add('hidden');
        activeXhr = null;
        setUploading(false);
      }

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (activeXhr) return;
        const file = fileInput.files[0];
        if (!file) return;

        const formData = new FormData();
        formData.append('file', file);

        const xhr = new XMLHttpRequest();
        activeXhr = xhr;
        const wantsShort = shortCheck.checked;
        xhr.open('POST', '/upload?expiresIn=' + encodeURIComponent(expirySelect.value) + (wantsShort ? '&short=1' : ''));
        setUploading(true);

        progress.classList.remove('hidden');
        progress.value = 0;
        stats.classList.remove('hidden');
        cancelButton.classList.remove('hidden');
        statPercent.textContent = '0%';
        statSpeed.textContent = '-';
        statBytes.textContent = '-';
        statEta.textContent = '-';
        result.innerHTML = '';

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
          if (xhr.status !== 200) {
            result.innerHTML = '<p class="notice">Upload failed: ' + xhr.responseText + '</p>';
            resetUploadUi();
            return;
          }
          const data = JSON.parse(xhr.responseText);
          result.innerHTML = '';
          const p = document.createElement('p');
          p.textContent = 'Upload complete: ' + data.originalName;
          const resultCard = document.createElement('div');
          resultCard.className = 'result-card';
          resultCard.append(p, buildLinkRow(data.downloadUrl));
          if (data.code) {
            appendShortInfo(resultCard, data.code, 10);
          } else if (data.token) {
            resultCard.append(buildShortButton(resultCard, data.token));
          }
          result.append(resultCard);
          form.reset();
          setSelectedFile(null);
          resetUploadUi();
        });

        xhr.addEventListener('error', () => {
          result.innerHTML = '<p class="notice">Upload failed.</p>';
          resetUploadUi();
        });

        xhr.addEventListener('abort', () => {
          result.innerHTML = '<p class="notice">Upload cancelled.</p>';
          resetUploadUi();
        });

        xhr.send(formData);
      });

      cancelButton.addEventListener('click', () => activeXhr && activeXhr.abort());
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
    req.isShort = req.query.short === '1';
    const expirySeconds = req.isShort ? SHORT_EXPIRY_SECONDS : resolveExpirySeconds(req.query.expiresIn);
    req.expiresAt = Date.now() + expirySeconds * 1000;
    // 128 bit random token: the ONLY thing that ends up in the public download URL,
    // so the link itself leaks neither the original filename nor the expiry time.
    // Short links trade that for memorability (two words) and are only valid for 10 minutes.
    req.downloadToken = req.isShort ? generateShortCode() : crypto.randomBytes(16).toString('hex');
    if (req.isShort) reservedTokens.add(req.downloadToken);
    req.safeName = sanitizeFilename(file.originalname);
    const storedName = `${req.expiresAt}_${req.downloadToken}_${req.safeName}`;
    req.uploadFilePath = path.join(UPLOAD_DIR, storedName);
    cb(null, storedName);
  },
});

// No fileSize limit -> multi-GB uploads are fine; multer/busboy stream straight to disk.
const upload = multer({ storage });

function rejectIfFull(req, res, next) {
  if (isUploadDirFull()) return res.status(507).send('Upload storage is full.');
  next();
}

// If the client disconnects (e.g. an aborted upload) before the request body was
// fully received, req.complete stays false -> clean up the partially written file.
// Must be registered before multer starts writing, so it's ready to catch a 'close'
// that fires mid-stream.
function cleanupOnAbort(req, res, next) {
  // Release the reserved short code once the request is over (success, abort or error).
  res.on('close', () => reservedTokens.delete(req.downloadToken));
  req.on('close', () => {
    if (!req.complete && req.uploadFilePath) fs.unlink(req.uploadFilePath, () => {});
  });
  next();
}

app.post('/upload', requireAuth, rejectIfFull, cleanupOnAbort, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).send('No file received.');
  addFile(req.downloadToken, req.file.path, req.expiresAt, req.file.originalname, req.file.size);
  const base = `${req.protocol}://${req.get('host')}`;
  if (req.isShort) {
    return res.json({ downloadUrl: `${base}/${req.downloadToken}`, code: req.downloadToken, originalName: req.file.originalname });
  }
  res.json({ downloadUrl: `${base}/download/${req.downloadToken}`, token: req.downloadToken, originalName: req.file.originalname });
});

// Adds a short link to a file that already has a normal link. The short code is a hard link
// to the same data, so it costs no disk space, survives a restart like any other short link,
// and removing it never touches the original. It never outlives the original either.
const shortAliases = new Map(); // normal token -> short code

async function createShortAlias(token) {
  const file = files.get(token);
  if (!file || Date.now() > file.expiresAt) return null;

  const existing = files.get(shortAliases.get(token));
  if (existing && Date.now() < existing.expiresAt) return { code: shortAliases.get(token), expiresAt: existing.expiresAt };

  const code = generateShortCode();
  reservedTokens.add(code);
  const expiresAt = Math.min(Date.now() + SHORT_EXPIRY_SECONDS * 1000, file.expiresAt);
  const aliasPath = path.join(UPLOAD_DIR, `${expiresAt}_${code}_${sanitizeFilename(file.originalName)}`);
  try {
    await fsp.link(file.path, aliasPath);
    addFile(code, aliasPath, expiresAt, file.originalName, file.size, false);
  } finally {
    reservedTokens.delete(code);
  }
  shortAliases.set(token, code);
  return { code, expiresAt };
}

app.post('/short/:token', requireAuth, async (req, res) => {
  const token = req.params.token;
  if (!new RegExp(`^${HEX_TOKEN}$`).test(token)) return res.status(400).send('Invalid link.');
  try {
    const alias = await createShortAlias(token);
    if (!alias) return res.status(404).send('This file is no longer available.');
    res.json({
      downloadUrl: `${req.protocol}://${req.get('host')}/${alias.code}`,
      code: alias.code,
      expiresAt: alias.expiresAt,
    });
  } catch (err) {
    console.error('short link failed', err);
    res.status(500).send('Could not create a short link.');
  }
});

// Downloads need no login: the link itself is the secret. Only uploading is password protected.
app.get('/download/:token', serveDownload);
// Short links live at the root (/apple-river). The pattern only matches "word-word", so
// /login, /status and unknown paths are untouched.
app.get('/:token([a-z]+-[a-z]+)', serveDownload);

// Short codes are easy to guess (about 31k combinations), so without a login each client
// gets a limited number of wrong guesses per window. The 128 bit links need no such limit.
const MISS_LIMIT = 20;
const MISS_WINDOW_MS = 10 * 60 * 1000;
const misses = new Map(); // ip -> { count, resetAt }

function missesExceeded(ip) {
  const entry = misses.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    misses.delete(ip);
    return false;
  }
  return entry.count >= MISS_LIMIT;
}

function recordMiss(ip) {
  if (misses.size > 1000) {
    const now = Date.now();
    for (const [key, value] of misses) if (now > value.resetAt) misses.delete(key);
  }
  const entry = misses.get(ip);
  if (entry && Date.now() <= entry.resetAt) entry.count++;
  else misses.set(ip, { count: 1, resetAt: Date.now() + MISS_WINDOW_MS });
}

function serveDownload(req, res) {
  const token = req.params.token;
  if (!TOKEN_RE.test(token)) return sendErrorPage(res, 400, 'Invalid link', 'This link is not valid. Check that it was copied completely.');

  const isShortToken = !/^[a-f0-9]{32}$/.test(token);
  if (isShortToken && missesExceeded(req.ip)) {
    return sendErrorPage(res, 429, 'Too many wrong codes', 'Please try again in a few minutes.');
  }

  const file = files.get(token);
  if (!file) {
    if (isShortToken) recordMiss(req.ip);
    return sendErrorPage(res, 404, 'File not found', 'There is no file for this link. It may have expired and been deleted, or the code was typed wrong.');
  }

  if (Date.now() > file.expiresAt) {
    removeFile(token);
    return sendErrorPage(res, 410, 'Link expired', 'This link has expired and the file is gone. Ask for a new one.');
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
    if (start > end || end >= file.size) return res.status(416).send('Invalid range header.');

    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${file.size}`);
  }
  res.setHeader('Content-Length', end - start + 1);

  beginDownload(token);
  const stream = fs.createReadStream(file.path, { start, end });
  stream.on('error', (err) => {
    if (!res.headersSent) res.status(404).send('File not found.');
    else res.destroy();
  });
  stream.on('close', () => endDownload(token, file.path));
  stream.pipe(res);
}

function sendErrorPage(res, status, title, message) {
  res.status(status).send(renderPage(`
    <h1>${escapeHtml(title)}</h1>
    <p class="notice">${escapeHtml(message)}</p>
  `));
}

// Any other path: a friendly page instead of Express's bare "Cannot GET /...".
app.use((req, res) => {
  sendErrorPage(res, 404, 'Page not found', 'There is nothing at this address.');
});

// Catches busboy/multer errors (e.g. a stream cut short by an aborted upload).
// cleanupOnAbort already deletes the partial file via req.complete; this just
// stops such errors from becoming an unhandled exception / noisy stack trace.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  res.status(400).send('Upload failed.');
});

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function renderPage(body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>TempShare</title>
<style>
  :root {
    --bg: #f3f4f6;
    --card-bg: #ffffff;
    --text: #111827;
    --muted: #6b7280;
    --border: #e5e7eb;
    --primary: #4f46e5;
    --primary-hover: #4338ca;
    --danger: #dc2626;
    --danger-bg: #fef2f2;
    --radius: 12px;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0f1115;
      --card-bg: #1a1d24;
      --text: #e5e7eb;
      --muted: #9ca3af;
      --border: #2d3139;
      --primary: #6366f1;
      --primary-hover: #818cf8;
      --danger: #f87171;
      --danger-bg: #3a1f1f;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  }
  .card {
    width: 100%;
    max-width: 440px;
    margin: 2rem;
    padding: 2rem;
    background: var(--card-bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.08);
  }
  h1 { font-size: 1.25rem; margin: 0 0 1.5rem; }
  .field { margin-bottom: 1rem; }
  label { display: block; font-size: 0.85rem; color: var(--muted); margin-bottom: 0.35rem; }
  input[type="password"], select {
    width: 100%;
    padding: 0.6rem 0.75rem;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    font-size: 0.95rem;
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0, 0, 0, 0);
  }
  .drop-zone {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    text-align: center;
    padding: 1.5rem 1rem;
    border: 1.5px dashed var(--border);
    border-radius: 10px;
    background: var(--bg);
    color: var(--muted);
    font-size: 0.9rem;
    cursor: pointer;
    transition: border-color 0.15s ease, color 0.15s ease, background 0.15s ease;
  }
  .drop-zone:hover { border-color: var(--primary); color: var(--text); }
  .drop-zone.drag-over { border-color: var(--primary); background: var(--card-bg); color: var(--text); }
  .drop-zone.has-file { border-style: solid; color: var(--text); }
  .drop-zone:has(+ input[type="file"]:disabled) { opacity: 0.5; cursor: not-allowed; }
  button {
    width: 100%;
    padding: 0.7rem;
    border: none;
    border-radius: 8px;
    background: var(--primary);
    color: #fff;
    font-size: 0.95rem;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.15s ease;
  }
  button:hover:not(:disabled) { background: var(--primary-hover); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  button.secondary {
    background: transparent;
    color: var(--muted);
    border: 1px solid var(--border);
    margin-top: 0.75rem;
  }
  button.secondary:hover:not(:disabled) { background: var(--bg); color: var(--text); }
  button.copy-button { width: auto; padding: 0.4rem 0.9rem; margin-top: 0; }
  progress {
    width: 100%;
    height: 8px;
    border-radius: 4px;
    border: none;
    margin-top: 1.25rem;
  }
  progress::-webkit-progress-bar { background: var(--border); border-radius: 4px; }
  progress::-webkit-progress-value { background: var(--primary); border-radius: 4px; transition: width 0.1s linear; }
  progress::-moz-progress-bar { background: var(--primary); border-radius: 4px; }
  .stats {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 0.75rem 1rem;
    margin-top: 0.75rem;
    font-size: 0.8rem;
    color: var(--muted);
  }
  .stats strong { display: block; margin-top: 0.15rem; font-size: 1rem; color: var(--text); }
  .notice {
    padding: 0.75rem 1rem;
    border-radius: 8px;
    background: var(--danger-bg);
    color: var(--danger);
    font-size: 0.9rem;
    margin: 0 0 1rem;
  }
  .result-card {
    margin-top: 1.25rem;
    padding: 1rem;
    border-radius: 8px;
    background: var(--bg);
    border: 1px solid var(--border);
    font-size: 0.9rem;
  }
  .result-card p { margin: 0 0 0.6rem; }
  label.check { display: flex; align-items: center; gap: 0.5rem; cursor: pointer; color: inherit; font-size: 0.95rem; }
  label.check input { width: 1.1rem; height: 1.1rem; margin: 0; }
  .result-card p.short-code { font-size: 1.6rem; font-weight: 700; letter-spacing: 0.02em; margin: 0.8rem 0 0.2rem; }
  .result-card p.short-hint { font-size: 0.85rem; color: var(--muted); margin: 0; }
  .link-row { display: flex; align-items: center; gap: 0.6rem; flex-wrap: wrap; }
  .link-row a { color: var(--primary); word-break: break-all; flex: 1; min-width: 0; }
  .hidden { display: none !important; }
</style>
</head>
<body>
<div class="card">${body}</div>
</body>
</html>`;
}

app.listen(PORT, () => console.log(`TempShare running at http://localhost:${PORT}`));
