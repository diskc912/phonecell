'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { base, HttpError } = require('./config');

const maxUpload = 99_000_000;
const maxManifest = 1_000_000;
const minFreeSpace = 1024 ** 3;

function validateManifest(header) {
  let entries;
  try { entries = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(header)); }
  catch { throw new HttpError(400, 'Invalid upload file list.'); }
  if (!Array.isArray(entries) || !entries.length || entries.length > 16000) {
    throw new HttpError(400, 'Select between 1 and 16,000 files.');
  }

  const files = new Map();
  const folders = new Set();
  let size = 0;
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) throw new HttpError(400, 'Invalid upload file list.');
    const [filename, length] = entry;
    if (typeof filename !== 'string' || Buffer.byteLength(filename) > 1024 || /[\\:\u0000-\u001f\u007f]/u.test(filename) ||
        !Number.isSafeInteger(length) || length < 0) throw new HttpError(400, 'Invalid upload file path or size.');
    const parts = filename.split('/');
    if (parts.some(part => !part || Buffer.byteLength(part) > 255 || part.startsWith('.') ||
        /^node_modules$/i.test(part) || /\.(?:pem|key|p12|pfx)$/i.test(part))) {
      throw new HttpError(400, 'Use a site folder without hidden files, node_modules, or private key files.');
    }
    if (files.has(filename)) throw new HttpError(400, 'The file list contains duplicate paths.');
    files.set(filename, length);
    for (let parent = path.posix.dirname(filename); parent !== '.'; parent = path.posix.dirname(parent)) folders.add(parent);
    size += length;
    if (size > maxUpload) throw new HttpError(413, 'Site files must total 99 MB or less.');
  }
  if (!files.get('index.html')) throw new HttpError(400, 'Upload a folder with a nonempty index.html at its root, or choose a single HTML file.');
  for (const folder of folders) {
    if (files.has(folder)) throw new HttpError(400, 'A file and a folder share the same path.');
  }
  return { files, size };
}

async function requireSpace(folder, extra = 0) {
  const { bavail, bsize } = await fs.statfs(folder);
  if (bavail * bsize < minFreeSpace + extra) throw new HttpError(507, 'The hosting device is low on storage.');
}

// Read a newline-terminated JSON file list followed by the raw bytes of each file in order.
async function receiveUpload(req, publish) {
  if (req.headers['content-type'] !== 'application/octet-stream') throw new HttpError(415, 'Send a site upload.');
  const contentLength = Number(req.headers['content-length']);
  if (contentLength > maxUpload + maxManifest) throw new HttpError(413, 'Site files must total 99 MB or less.');
  const stream = req.iterator({ destroyOnReturn: false });
  let stage;
  try {
    let pending = Buffer.alloc(0);
    let headerSize = 0;
    const header = [];
    for (;;) {
      const { value, done } = await stream.next();
      if (done) throw new HttpError(400, 'Upload is missing its file list.');
      const newline = value.indexOf(10);
      const piece = newline < 0 ? value : value.subarray(0, newline);
      headerSize += piece.length;
      if (headerSize >= maxManifest) throw new HttpError(413, 'Upload file list is too large.');
      header.push(piece);
      if (newline >= 0) {
        pending = value.subarray(newline + 1);
        break;
      }
    }
    const { files, size } = validateManifest(Buffer.concat(header, headerSize));
    if (Number.isFinite(contentLength) && contentLength !== headerSize + 1 + size) {
      throw new HttpError(400, 'Upload size does not match its file list.');
    }
    const releases = path.join(base, 'releases');
    await fs.mkdir(releases, { recursive: true, mode: 0o700 });
    await requireSpace(releases, size);
    stage = await fs.mkdtemp(path.join(releases, '.upload-'));
    for (const [filename, length] of files) {
      const target = path.join(stage, filename);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const output = await fs.open(target, 'wx', 0o600);
      try {
        let remaining = length;
        while (remaining) {
          if (!pending.length) {
            const { value, done } = await stream.next();
            if (done) throw new HttpError(400, 'Upload ended before all files arrived.');
            pending = value;
          }
          const { bytesWritten } = await output.write(pending.subarray(0, remaining));
          if (!bytesWritten) throw new Error('Could not write uploaded file');
          remaining -= bytesWritten;
          pending = pending.subarray(bytesWritten);
        }
      } finally { await output.close(); }
    }
    if (pending.length || !(await stream.next()).done) throw new HttpError(400, 'Upload contains extra file data.');
    if (files.has('package.json')) {
      let pkg;
      if (files.get('package.json') <= 262144) {
        try { pkg = JSON.parse(await fs.readFile(path.join(stage, 'package.json'), 'utf8')); }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      }
      if (pkg?.scripts?.build || files.get('package.json') > 262144) {
        throw new HttpError(400, 'This looks like project source. Build it locally and upload the output folder, such as dist or build.');
      }
    }
    await requireSpace(releases);
    return publish(stage);
  } finally {
    try { await stream.return(); }
    finally { if (stage) await fs.rm(stage, { recursive: true, force: true }); }
  }
}

module.exports = { receiveUpload };
