'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { backup } = require('node:sqlite');
const { Store } = require('../lib/store');
const { base, domain, repository, branchName, namePattern, settings } = require('../lib/config');

async function status() {
  const serviceDir = process.env.SVDIR || (process.env.PREFIX && path.join(process.env.PREFIX, 'var', 'service'));
  for (const service of ['nginx', 'cloudflared', 'phonecel-dashboard', 'phonecel-webhook', 'phonecel-worker']) {
    const result = spawnSync('sv', ['status', serviceDir ? path.join(serviceDir, service) : service], { encoding: 'utf8' });
    console.log((result.stdout || result.stderr || `${service} status unavailable`).trim());
  }
  const checks = [
    ['Nginx', 'http://127.0.0.1:8080/'], ['Dashboard', `http://127.0.0.1:${process.env.MINICLOUD_DASHBOARD_PORT || 3002}/health`],
    ['Webhook', `http://127.0.0.1:${process.env.MINICLOUD_WEBHOOK_PORT || 3001}/health`]
  ];
  await Promise.all(checks.map(async ([service, url]) => {
    const result = await fetch(url, { signal: AbortSignal.timeout(4000), redirect: 'manual' }).catch(() => null);
    console.log(`${service} ${url}  ${result ? `HTTP ${result.status}` : 'unavailable'}`);
    if (result) await result.body?.cancel();
  }));
  const folder = path.join(base, 'live');
  const projects = fs.existsSync(folder) ? fs.readdirSync(folder, { withFileTypes: true }) : [];
  const count = projects.filter(entry => entry.isSymbolicLink() && !entry.name.startsWith('.') &&
      fs.existsSync(path.join(folder, entry.name, 'index.html'))).length;
  console.log(`${count} active sites on *.${domain}`);
  console.log(`Private logs ${path.join(base, 'logs', 'minicloud')}`);
}

function adopt(store, [uid, name, url, branch = 'main']) {
  if (!namePattern.test(name || '') || name.length > 40 || ['panel', 'phone', 'hooks', 'www'].includes(name)) {
    throw new Error('Enter an existing project name');
  }
  const live = path.join(base, 'live', name);
  const root = path.join(base, 'releases', name);
  const target = path.resolve(path.dirname(live), fs.readlinkSync(live));
  if (path.dirname(target) !== root || fs.lstatSync(root).isSymbolicLink()) throw new Error('Unexpected live release target');
  const active = path.basename(target);
  const validRelease = /^[a-z\d][\w.-]{0,79}$/i;
  const existing = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && validRelease.test(entry.name))
    .map(entry => {
      const index = fs.lstatSync(path.join(root, entry.name, 'index.html'), { throwIfNoEntry: false });
      return index?.isFile() ? { name: entry.name, created: index.mtime.toISOString().slice(0, 19).replace('T', ' ') } : null;
    }).filter(Boolean).sort((a, b) => a.created.localeCompare(b.created));
  if (!existing.some(release => release.name === active)) throw new Error('Existing active release is invalid');
  console.log(store.adopt(uid, { name, repo: repository(url), branch: branchName(branch), active, settings: settings({}) }, existing));
}

async function run([command, ...args]) {
  if (command === 'status') return status();
  if (!['users', 'grant-admin', 'revoke-admin', 'disable-user', 'enable-user', 'adopt', 'backup-db'].includes(command)) {
    throw new Error('Usage: minicloud.js status | users | grant-admin UID | revoke-admin UID | disable-user UID | enable-user UID | adopt UID NAME URL [BRANCH] | backup-db FILE');
  }
  const store = new Store();
  try {
    if (command === 'users') {
      console.table(store.all('SELECT uid, email, role, disabled, created_at FROM users ORDER BY created_at'));
    } else if (command === 'adopt') {
      adopt(store, args);
    } else if (command === 'backup-db') {
      if (!args[0]) throw new Error('Specify the SQLite backup file');
      const filename = path.resolve(args[0]);
      const temporary = path.join(path.dirname(filename), `.minicloud-${randomUUID()}.sqlite`);
      try {
        await backup(store.db, temporary);
        fs.copyFileSync(temporary, filename, fs.constants.COPYFILE_EXCL);
      } finally { fs.rmSync(temporary, { force: true }); }
      console.log(`Database snapshot saved to ${filename}`);
    } else {
      const [uid] = args;
      if (!uid || !store.one('SELECT uid FROM users WHERE uid=?', uid)) throw new Error('Sign in once before changing the account');
      store.transaction(() => {
        if (command.endsWith('-admin')) {
          store.run('UPDATE users SET role=? WHERE uid=?', command === 'grant-admin' ? 'admin' : 'user', uid);
        } else {
          store.run('UPDATE users SET disabled=? WHERE uid=?', Number(command === 'disable-user'), uid);
          if (command === 'disable-user') store.run('DELETE FROM sessions WHERE uid=?', uid);
        }
      });
      console.log('Account updated');
    }
  } finally { store.close(); }
}

process.umask(0o077);
run(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
