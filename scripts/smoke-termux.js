'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createHmac, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');

assert.ok(process.env.PREFIX?.includes('com.termux') && process.getuid() !== 0, 'Run the smoke test as the Termux user.');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minicloud-smoke-'));
process.env.MINICLOUD_BASE = root;
process.env.MINICLOUD_ADMIN_UID = 'termux-smoke-admin';
process.env.MINICLOUD_ORIGIN = 'http://localhost';
const { Store } = require('../lib/store');
const { createDashboard } = require('./dashboard');
const { createWebhook } = require('./webhook');
const staticRepo = 'diskc912/phonecel-demo';
const viteRepo = 'fixture/minicloud-vite';
const staticName = 'phonecel-demo';
const viteName = 'minicloud-vite';
const token = 't'.repeat(200);
const secret = randomUUID();
const folder = path.join(root, 'fixture');
const bin = path.join(root, 'bin');
const resources = [];

function fixture() {
  fs.mkdirSync(folder);
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(folder, 'frontend'));
  const git = process.env.PREFIX + '/bin/git';
  const write = (file, data) => fs.writeFileSync(path.join(folder, 'frontend', file), data);
  const runGit = (...args) => execFileSync(git, args, { cwd: folder, encoding: 'utf8' }).trim();
  runGit('init', '--quiet', '--initial-branch=main');
  runGit('config', 'user.name', 'MiniCloud smoke fixture');
  runGit('config', 'user.email', 'minicloud-smoke@example.test');
  write('package.json', JSON.stringify({ private: true, type: 'module', scripts: { build: 'vite build' },
    dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' }, devDependencies: { vite: '^6.0.0' } }));
  write('index.html', '<html lang="en"><head><title>MiniCloud Vite smoke</title></head><body><main id="app"></main><script type="module" src="/src.jsx"></script></body></html>');
  const sources = revision => `import React from 'react'; import { createRoot } from 'react-dom/client'; createRoot(document.querySelector('#app')).render(<h1>MiniCloud Vite revision ${revision}</h1>);\n`;
  const commit = message => {
    runGit('add', '.');
    runGit('commit', '--quiet', '-m', message);
    return runGit('rev-parse', 'HEAD');
  };
  write('src.jsx', sources(1));
  const first = commit('Static React fixture');
  fs.writeFileSync(path.join(bin, 'git'), `#!/data/data/com.termux/files/usr/bin/bash
if [[ "$1" == '-C' && "$3" == remote && "$4" == add && "$6" == 'https://github.com/${viteRepo}.git' ]]; then
  exec '${git}' "$1" "$2" "$3" "$4" "$5" '${folder}'
fi
exec '${git}' "$@"
`, { mode: 0o700 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  return { first, update: () => { write('src.jsx', sources(2)); return commit('Change React output'); }, fail: () => {
    write('src.jsx', 'This source file intentionally fails the build {{\n');
    return commit('Introduce a syntax error');
  } };
}

function verifyToken(value) {
  assert.equal(value, token);
  return { uid: process.env.MINICLOUD_ADMIN_UID, name: 'Termux smoke tester', email: 'admin@example.test',
    auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_provider: 'google.com' }, email_verified: true };
}

async function listen(store, create) {
  const server = create({ store, verifyToken, defaultBranch: async repo => {
    assert.ok([staticRepo, viteRepo].includes(repo));
    return 'main';
  } });
  resources.push(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function main() {
  const stage = fixture();
  const secrets = path.join(root, 'secrets');
  fs.mkdirSync(secrets, { mode: 0o700 });
  fs.writeFileSync(path.join(secrets, 'github-webhook'), secret, { mode: 0o600 });
  const store = new Store();
  resources.push(() => store.close());
  let address = await listen(store, createDashboard);
  const webhookAddress = await listen(store, createWebhook);
  let session = '';

  async function api(endpoint, method = 'GET', requestBody) {
    const response = await fetch(`${address}${endpoint}`, { method, redirect: 'manual', headers: {
      Origin: 'http://localhost', Cookie: session, Authorization: `Bearer ${token}`, Connection: 'close',
      ...(requestBody === undefined ? {} : { 'Content-Type': 'application/json' })
    }, body: requestBody === undefined ? undefined : JSON.stringify(requestBody) });
    if (endpoint === '/api/session' && method === 'POST') session = response.headers.get('set-cookie').split(';')[0];
    const body = (response.headers.get('content-type') || '').startsWith('application/json') ? await response.json() : await response.text();
    if (response.status >= 400 && response.status !== 404) throw new Error(`${method} ${endpoint} returned ${response.status}`);
    return { status: response.status, body };
  }

  function worker() {
    execFileSync(process.execPath, [path.join(__dirname, 'worker.js'), '--once'], { stdio: 'inherit', timeout: 960000 });
  }

  async function readProject(id) { return (await api(`/api/projects/${id}`)).body; }
  function live(name) { return fs.readlinkSync(path.join(root, 'live', name)); }

  async function project(name, repo) {
    const { status, body } = await api('/api/projects', 'POST', { repository: `https://github.com/${repo}` });
    assert.equal(status, 202);
    assert.equal(body.project.name, name);
    worker();
    const record = await readProject(body.project.id);
    if (record.deployments[0].status !== 'ready') {
      const { body: details } = await api(`/api/projects/${body.project.id}/jobs/${record.deployments[0].id}/log`);
      throw new Error(`Build of ${name} failed\n${details.log}`);
    }
    return record;
  }

  async function push(sha, expected = 202, delivery = randomUUID()) {
    const body = JSON.stringify({ repository: { full_name: viteRepo }, ref: 'refs/heads/main', after: sha });
    const signature = createHmac('sha256', secret).update(body).digest('hex');
    const response = await fetch(`${webhookAddress}/webhook`, { method: 'POST', body, headers: {
      'x-github-event': 'push', 'x-github-delivery': delivery, 'x-hub-signature-256': `sha256=${signature}`, Connection: 'close'
    } });
    assert.equal(response.status, expected);
    await response.json();
  }

  assert.equal((await api('/')).status, 303);
  assert.equal((await api('/api/session', 'POST', {})).status, 201);
  assert.equal((await api('/')).status, 200);
  console.log('PASS dashboard login route, session, and refresh with a test identity');

  const stat = await project(staticName, staticRepo);
  assert.match(fs.readFileSync(path.join(live(staticName), 'index.html'), 'utf8'), /<html/i);
  assert.equal(fs.existsSync(path.join(live(staticName), '.git')), false);
  console.log(`PASS public GitHub static repo deployed at commit ${stat.deployments[0].commit_sha}`);

  const vite = await project(viteName, viteRepo);
  const id = vite.project.id;
  const first = live(viteName);
  assert.equal(vite.deployments[0].commit_sha, stage.first);
  assert.ok(fs.readdirSync(path.join(first, 'assets')).some(name => name.endsWith('.js')));
  console.log('PASS automatic detection and Vite + React build from a nested frontend folder');

  const secondSha = stage.update();
  const delivery = randomUUID();
  await push(secondSha, 202, delivery);
  await push(secondSha, 200, delivery);
  assert.equal(store.claim().commit_sha, secondSha);
  worker();
  const second = live(viteName);
  const success = await readProject(id);
  assert.notEqual(first, second);
  assert.equal(success.deployments.length, 2);
  assert.equal(success.deployments[0].commit_sha, secondSha);
  const { body: buildLog } = await api(`/api/projects/${id}/jobs/${success.deployments[0].id}/log`);
  assert.match(buildLog.log, /Project folder frontend/);
  assert.match(buildLog.log, /Building production static files/);
  console.log('PASS signed push, duplicate protection, exact commit, restart recovery, and build logs');

  await push(stage.fail());
  worker();
  assert.equal((await readProject(id)).deployments[0].status, 'failed');
  assert.equal(live(viteName), second);
  console.log('PASS failed Vite build preserved the previous live release');

  await api(`/api/projects/${id}/actions`, 'POST', { action: 'rollback', release: vite.deployments[0].release });
  worker();
  assert.equal(live(viteName), first);
  const newStore = new Store();
  resources.push(() => newStore.close());
  address = await listen(newStore, createDashboard);
  assert.equal((await readProject(id)).project.activeRelease, vite.deployments[0].release);
  console.log('PASS rollback and persistent SQLite state after dashboard restart');

  await api(`/api/projects/${id}/actions`, 'POST', { action: 'delete' });
  worker();
  assert.equal((await api(`/api/projects/${id}`)).status, 404);
  assert.equal(fs.existsSync(path.join(root, 'releases', viteName)), false);
  assert.equal(fs.existsSync(path.join(root, 'logs', 'minicloud', id)), false);
  assert.equal(fs.existsSync(path.join(root, 'live', viteName)), false);
  assert.ok(fs.existsSync(live(staticName)));
  assert.equal((await api('/api/session', 'DELETE')).status, 200);
  console.log('PASS deletion isolated to one project and sign-out completed');
  if (process.env.MINICLOUD_SMOKE_KEEP === '1') console.log(`Retained smoke directory ${root}`);
}

main().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(() => {
  for (const cleanup of resources.reverse()) cleanup();
  if (process.env.MINICLOUD_SMOKE_KEEP !== '1') fs.rmSync(root, { recursive: true, force: true });
});
