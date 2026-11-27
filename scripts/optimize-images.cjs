'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const minSize = 48 * 1024;
const maxSize = 32 * 1024 * 1024;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const formats = new Map([['.jpg', 'jpeg'], ['.jpeg', 'jpeg'], ['.png', 'png'], ['.gif', 'gif']]);

function formatMatches(filename, format) {
  const file = fs.openSync(filename, 'r');
  try {
    const start = Buffer.alloc(8);
    if (fs.readSync(file, start, 0, start.length, 0) !== start.length) return false;
    if (format === 'jpeg') return start[0] === 255 && start[1] === 216 && start[2] === 255;
    if (format === 'gif') return ['GIF87a', 'GIF89a'].includes(start.toString('ascii', 0, 6));
    return start.equals(pngSignature);
  } finally { fs.closeSync(file); }
}

function stillPng(filename, size) {
  const file = fs.openSync(filename, 'r');
  try {
    const header = Buffer.alloc(8);
    for (let offset = 8; offset + 12 <= size; offset += 12 + header.readUInt32BE(0)) {
      if (fs.readSync(file, header, 0, header.length, offset) !== header.length) return false;
      const type = header.toString('ascii', 4);
      if (type === 'acTL') return false;
      if (type === 'IDAT') return true;
    }
    return false;
  } finally { fs.closeSync(file); }
}

function compress(filename, format, original, remaining) {
  if (!formatMatches(filename, format) || (format === 'png' && !stillPng(filename, original.size))) return 0;
  const temporary = fs.mkdtempSync(path.join(path.dirname(filename), '.image-'));
  const candidate = path.join(temporary, path.basename(filename));
  try {
    let command;
    let args;
    if (format === 'gif') {
      command = 'gifsicle';
      args = ['--optimize=2', '--output', candidate, filename];
    } else {
      fs.copyFileSync(filename, candidate, fs.constants.COPYFILE_EXCL);
      command = format === 'jpeg' ? 'jpegoptim' : 'optipng';
      args = format === 'jpeg' ? ['--quiet', '--max=82', '--strip-none', candidate] : ['-quiet', '-o2', candidate];
    }
    const result = spawnSync(command, args, {
      stdio: 'ignore', timeout: Math.min(8000, remaining), killSignal: 'SIGKILL'
    });
    if (result.status !== 0) return 0;
    const optimized = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!optimized?.isFile() || !optimized.size || !formatMatches(candidate, format)) return 0;
    const saved = original.size - optimized.size;
    if (saved < Math.max(1024, original.size * 0.02)) return 0;
    fs.chmodSync(candidate, original.mode & 0o777);
    fs.renameSync(candidate, filename);
    return saved;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function optimizeImages(directory) {
  const deadline = Date.now() + 45000;
  let count = 0;
  let saved = 0;
  function walk(folder) {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (Date.now() >= deadline) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const filename = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(filename);
      } else if (entry.isFile()) {
        const format = formats.get(path.extname(entry.name).toLowerCase());
        if (!format) continue;
        const stat = fs.lstatSync(filename);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size < minSize || stat.size > maxSize) continue;
        const remaining = deadline - Date.now();
        if (remaining < 1) return;
        try {
          const difference = compress(filename, format, stat, remaining);
          if (difference > 0) {
            count++;
            saved += difference;
          }
        } catch (error) {
          if (!error.code) throw error;
        }
      }
    }
  }
  walk(path.resolve(directory));
  return { count, saved };
}

function reportImages(directory) {
  const { count, saved } = optimizeImages(directory);
  if (count) console.error(`Optimized ${count} image${count === 1 ? '' : 's'}, saving ${Math.round(saved / 1024)} KiB`);
  if (!count) console.error('No image files were reduced.');
}

if (require.main === module) reportImages(process.argv[2]);
module.exports = { reportImages };
