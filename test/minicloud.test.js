'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHmac, randomUUID } = require('node:crypto');
const { generateKeyPair, SignJWT } = require('jose');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minicloud-test-'));
process.env.MINICLOUD_BASE = root;
process.env.MINICLOUD_ADMIN_UID = 'admin-fixture';
delete process.env.MINICLOUD_RUNNER_HOST;

const { Store, decrypt } = require('../lib/store');
const { origin, firebaseProject } = require('../lib/config');
const { tokenVerifier } = require('../lib/auth');
const { createDashboard } = require('../scripts/dashboard');
const { createWebhook } = require('../scripts/webhook');
const { appId } = require('../lib/github');

const trust = path.join(root, 'secrets');
const webhookSecret = 'fixture-not-a-real-credential';
const adminToken = 'a'.repeat(200);
const memberToken = 'b'.repeat(200);
const invalidToken = 'x'.repeat(200);
const staticProject = { name: 'site', repository: 'https://github.com/example/site.git', branch: 'main', framework: 'static' };

function claim(token) {
  if (token !== adminToken && token !== memberToken) throw new Error('Invalid fixture token');
  const uid = token === adminToken ? 'admin-fixture' : 'member-fixture';
  return { uid, name: uid, email: `${uid}@example.test`, auth_time: Math.floor(Date.now() / 1000),
    firebase: { sign_in_provider: 'google.com' }, email_verified: true };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

function client(url) {
  return async (pathname, { method = 'GET', body, token, cookie, requestOrigin = origin } = {}) => fetch(`${url}${pathname}`, {
    method, redirect: 'manual', headers: { Origin: requestOrigin, ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(cookie ? { Cookie: cookie } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
}

test('Firebase verifier checks the JWT signature, issuer, audience, expiry, and issued-at time', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  const verify = tokenVerifier(kid => kid === 'fixture-key' ? publicKey : undefined);
  const now = Math.floor(Date.now() / 1000);
  function jwt({ audience = firebaseProject, issuer = `https://securetoken.google.com/${firebaseProject}`,
    expires = now + 300, issuedAt = now - 1, key = privateKey, kid = 'fixture-key' } = {}) {
    return new SignJWT({ auth_time: now - 2 }).setProtectedHeader({ alg: 'RS256', kid }).setIssuer(issuer)
      .setAudience(audience).setSubject('fixture-user').setIssuedAt(issuedAt).setExpirationTime(expires).sign(key);
  }
  assert.equal((await verify(await jwt())).uid, 'fixture-user');
  assert.equal((await verify(await jwt({ issuedAt: now + 4 }))).uid, 'fixture-user');
  for (const claims of [{ audience: 'other' }, { issuer: 'https://other.test' }, { expires: now - 1 },
    { issuedAt: now + 60 }, { key: other.privateKey }, { kid: 'unknown' }]) {
    const token = await jwt(claims);
    await assert.rejects(verify(token));
  }
});

test('SQLite sessions, project permissions, queue recovery, and verified webhook delivery', async t => {
  const store = new Store();
  const dashboard = createDashboard({ store, verifyToken: claim, defaultBranch: async repo => {
    assert.ok(['example/url-only', 'example/member-site'].includes(repo));
    return 'production';
  } });
  const webhook = createWebhook({ store });
  const request = client(await listen(dashboard));
  const hooks = await listen(webhook);
  fs.mkdirSync(trust, { recursive: true });
  fs.writeFileSync(path.join(trust, 'github-webhook'), webhookSecret);
  t.after(async () => {
    dashboard.close();
    webhook.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const page = await request('/?utm_source=test');
  assert.equal(page.status, 303);
  assert.equal(page.headers.get('location'), '/login');
  assert.equal(page.headers.get('www-authenticate'), null);
  const login = await request('/login');
  assert.equal(login.status, 200);
  assert.match(await login.text(), /Continue with Google/);
  assert.equal((await request('/api/projects')).status, 401);
  assert.equal((await request('/api/bootstrap')).status, 401);
  assert.equal((await request('/api/session', { method: 'POST', token: invalidToken, body: {} })).status, 401);

  async function signIn(token) {
    const result = await request('/api/session', { method: 'POST', token, body: {} });
    assert.equal(result.status, 201);
    const header = result.headers.get('set-cookie');
    assert.match(header, /^__Host-minicloud-session=/);
    assert.match(header, /HttpOnly; SameSite=Lax; Max-Age=28800; Secure/);
    return header.split(';')[0];
  }

  const admin = await signIn(adminToken);
  const member = await signIn(memberToken);
  assert.equal((await request('/', { cookie: admin })).status, 200);
  assert.equal((await (await request('/api/me', { cookie: admin })).json()).role, 'admin');
  assert.equal((await (await request('/api/me', { cookie: member })).json()).role, 'user');
  const initial = await (await request('/api/bootstrap', { cookie: member })).json();
  assert.equal(initial.account.role, 'user');
  assert.deepEqual(initial.projects, []);
  assert.deepEqual(initial.repositories, []);
  assert.equal((await request('/api/projects', { method: 'POST', cookie: member, body: {
    ...staticProject, framework: 'vite'
  } })).status, 400);
  assert.equal((await request('/api/projects', { method: 'POST', cookie: admin, body: staticProject, requestOrigin: 'https://other.example.test' })).status, 403);
  assert.equal((await request('/api/projects', { method: 'POST', cookie: admin, body: { ...staticProject, branch: '../invalid' } })).status, 400);
  assert.equal((await request('/api/projects', {
    method: 'POST', cookie: admin, body: { ...staticProject, rootDirectory: '../frontend' }
  })).status, 400);

  const response = await request('/api/projects', { method: 'POST', cookie: admin, body: {
    ...staticProject, rootDirectory: 'frontend', environment: { BUILD_LABEL: 'confidential example value' }
  } });
  assert.equal(response.status, 202);
  const { project, job } = await response.json();
  assert.ok(project.hasEnvironment);
  assert.equal(project.settings.rootDirectory, 'frontend');
  const ciphertext = store.one('SELECT environment FROM projects WHERE id=?', project.id).environment;
  assert.doesNotMatch(ciphertext, /confidential/);
  assert.equal(decrypt(ciphertext).BUILD_LABEL, 'confidential example value');
  assert.deepEqual((await (await request('/api/projects', { cookie: member })).json()).projects, []);
  assert.equal((await request(`/api/projects/${project.id}`, { cookie: member })).status, 404);
  assert.equal((await request(`/api/projects/${project.id}/jobs/${job}/log`, { cookie: member })).status, 404);
  assert.equal((await request(`/api/projects/${project.id}/actions`, { method: 'POST', cookie: member, body: { action: 'delete' } })).status, 404);

  assert.equal(store.claim().id, job);
  const restarted = new Store();
  restarted.recover();
  assert.equal(restarted.claim().id, job);
  restarted.complete({ project_id: project.id, id: job, type: 'build' }, { release: job, sha: 'a'.repeat(40) });
  restarted.close();
  const persisted = await (await request(`/api/projects/${project.id}`, { cookie: admin })).json();
  assert.equal(persisted.project.activeRelease, job);
  assert.equal(persisted.deployments[0].status, 'ready');

  const pushSha = 'b'.repeat(40);
  const delivery = randomUUID();
  async function push(ref, id, valid = true) {
    const body = JSON.stringify({ repository: { full_name: 'Example/Site' }, ref, after: pushSha });
    const signature = createHmac('sha256', valid ? webhookSecret : 'incorrect').update(body).digest('hex');
    return fetch(`${hooks}/webhook`, { method: 'POST', body, headers: {
      'x-hub-signature-256': `sha256=${signature}`, 'x-github-event': 'push', 'x-github-delivery': id
    } });
  }
  assert.equal((await push('refs/heads/main', delivery, false)).status, 401);
  assert.equal((await push('refs/heads/other', randomUUID())).status, 200);
  assert.equal((await push('refs/heads/main', delivery)).status, 202);
  assert.deepEqual(await (await push('refs/heads/main', delivery)).json(), { duplicate: true, queued: 0 });
  const webhookJob = store.claim();
  assert.equal(webhookJob.commit_sha, pushSha);
  store.complete(webhookJob, { error: 'Fixture build failed' });
  assert.equal(store.one('SELECT active_release FROM projects WHERE id=?', project.id).active_release, job);
  assert.equal((await request(`/api/projects/${project.id}/actions`, {
    method: 'POST', cookie: admin, body: { action: 'rollback', release: job }
  })).status, 202);
  const rollback = store.claim();
  assert.equal(rollback.release, job);
  store.complete(rollback, { release: job });
  assert.equal((await request(`/api/projects/${project.id}/actions`, { method: 'POST', cookie: admin, body: { action: 'delete' } })).status, 202);
  store.complete(store.claim(), {});
  assert.equal((await request(`/api/projects/${project.id}`, { cookie: admin })).status, 404);

  const urlOnly = { repository: 'https://github.com/example/url-only', environment: { BUILD_LABEL: 'optional' } };
  assert.equal((await request('/api/projects', { method: 'POST', cookie: member, body: urlOnly })).status, 400);
  fs.mkdirSync(path.join(root, 'live', 'url-only'), { recursive: true });
  const created = await request('/api/projects', { method: 'POST', cookie: admin, body: urlOnly });
  assert.equal(created.status, 202);
  const simple = await created.json();
  assert.equal(simple.project.name, 'url-only-2');
  assert.equal(simple.project.branch, 'production');
  assert.equal(simple.project.settings.framework, 'auto');
  assert.equal(simple.project.hasEnvironment, true);
  assert.equal(store.claim().id, simple.job);
  assert.equal((await request('/api/projects', { method: 'POST', cookie: admin, body: urlOnly })).status, 409);

  const memberResponse = await request('/api/projects', { method: 'POST', cookie: member, body: {
    repository: 'https://github.com/example/member-site'
  } });
  assert.equal(memberResponse.status, 202);
  const { project: memberProject, job: memberJob } = await memberResponse.json();
  assert.equal(memberProject.settings.framework, 'static');
  assert.equal(memberProject.ownerName, 'member-fixture');
  assert.deepEqual((await (await request('/api/projects', { cookie: member })).json()).projects.map(project => project.id), [memberProject.id]);
  assert.deepEqual((await (await request('/api/projects', { cookie: admin })).json()).projects.map(project => project.id).sort(),
    [simple.project.id, memberProject.id].sort());
  assert.equal((await request(`/api/projects/${memberProject.id}`, { method: 'PATCH', cookie: member, body: { build: 'npm run build' } })).status, 400);
  assert.equal((await request(`/api/projects/${memberProject.id}`, { method: 'PATCH', cookie: member, body: { output: 'dist' } })).status, 200);
  const duplicate = await request(`/api/projects/${memberProject.id}/actions`, { method: 'POST', cookie: member, body: { action: 'build' } });
  assert.equal(duplicate.status, 202);
  assert.equal((await duplicate.json()).job, memberJob);
  assert.equal(store.history(memberProject.id).length, 1);
  const memberBuild = store.claim();
  assert.equal(memberBuild.id, memberJob);
  store.complete(memberBuild, { release: memberBuild.id, sha: 'a'.repeat(40) });
  assert.equal((await request(`/api/projects/${memberProject.id}/actions`, { method: 'POST', cookie: admin, body: { action: 'delete' } })).status, 202);
  assert.equal((await request(`/api/projects/${memberProject.id}/actions`, { method: 'POST', cookie: member, body: { action: 'cancel-delete' } })).status, 202);
  assert.equal(store.one('SELECT deleting FROM projects WHERE id=?', memberProject.id).deleting, 0);
  assert.equal(store.history(memberProject.id)[0].error, 'Deletion cancelled');
  assert.equal((await (await request(`/api/projects/${memberProject.id}`, { cookie: member })).json()).project.latest.status, 'ready');
  assert.equal((await request(`/api/projects/${memberProject.id}/actions`, { method: 'POST', cookie: admin, body: { action: 'delete' } })).status, 202);
  const deleting = store.claim();
  assert.equal(deleting.type, 'delete');
  assert.equal((await request(`/api/projects/${memberProject.id}/actions`, { method: 'POST', cookie: member, body: { action: 'cancel-delete' } })).status, 409);
  store.complete(deleting, {});
  assert.equal((await request(`/api/projects/${memberProject.id}`, { cookie: member })).status, 404);

  fs.writeFileSync(path.join(trust, 'minicloud-github-webhook'), 'fixture-app-secret');
  store.replaceInstallations('admin-fixture', [{ id: 123, account: 'example', repositories: [
    { id: 456, fullName: 'example/site', branch: 'main', private: true }
  ] }]);
  const privateResponse = await request('/api/projects', { method: 'POST', cookie: admin, body: {
    repository: staticProject.repository
  } });
  assert.equal(privateResponse.status, 202);
  const privateProject = (await privateResponse.json()).project;
  assert.equal(privateProject.installation, 123);
  assert.equal(privateProject.branch, 'main');
  async function githubEvent(event, data) {
    const body = JSON.stringify({ ...data, installation: { id: 123, app_id: appId } });
    const signature = createHmac('sha256', 'fixture-app-secret').update(body).digest('hex');
    return fetch(`${hooks}/webhook`, { method: 'POST', body, headers: {
      'x-hub-signature-256': `sha256=${signature}`, 'x-github-event': event, 'x-github-delivery': randomUUID()
    } });
  }
  const privatePush = { repository: { id: 456 }, ref: 'refs/heads/main', after: pushSha };
  assert.equal((await githubEvent('push', privatePush)).status, 202);
  assert.equal((await githubEvent('installation_repositories', { action: 'removed', repositories_removed: [{ id: 456 }] })).status, 200);
  assert.equal((await githubEvent('push', privatePush)).status, 200);
  assert.equal(store.history(privateProject.id).length, 2);
  assert.deepEqual(store.installationRepos('admin-fixture'), []);
  assert.equal((await request('/api/session', { method: 'DELETE', cookie: admin })).status, 200);
  assert.equal((await request('/api/me', { cookie: admin })).status, 401);
});

test('static uploads stage complete owned releases and reject invalid or incomplete files', async t => {
  const store = new Store(':memory:');
  const dashboard = createDashboard({ store });
  const url = await listen(dashboard);
  t.after(() => { dashboard.close(); store.close(); });
  const request = client(url);
  const session = uid => `__Host-minicloud-session=${store.openSession({ uid, name: uid, email: `${uid}@example.test` })}`;
  const member = session('upload-member');
  const other = session('other-member');
  const admin = session('admin-fixture');
  const newSite = '/api/uploads?name=upload-fixture';
  const files = [['index.html', 4], ['assets/bin data.bin', 4], ['assets/empty.css', 0]];
  const content = Buffer.from([104, 111, 109, 101, 0, 255, 10, 42]);
  const manifest = entries => Buffer.from(JSON.stringify(entries) + '\n');
  async function upload(route, entries, bytes, cookie = member, requestOrigin = origin) {
    // Split the manifest and bytes across writes to exercise stream boundaries.
    const header = manifest(entries);
    const body = (async function* () { yield header.subarray(0, 3); yield header.subarray(3); yield bytes; })();
    return fetch(url + route, { method: 'POST', duplex: 'half', body, headers: {
      Cookie: cookie, Origin: requestOrigin, 'Content-Type': 'application/octet-stream'
    } });
  }

  assert.equal((await upload(newSite, files, content, '')).status, 401);
  assert.equal((await upload(newSite, files, content, member, 'https://other.example.test')).status, 403);
  assert.equal((await upload(newSite, [['nested/index.html', 4]], content)).status, 400);
  assert.equal((await upload(newSite, [['index.html', 4], ['assets/../index.html', 4]], content)).status, 400);
  assert.equal((await upload(newSite, files, content.subarray(0, 7))).status, 400);
  assert.equal((await upload(newSite, files, Buffer.concat([content, content]))).status, 400);
  assert.deepEqual(store.visibleProjects({ uid: 'upload-member', role: 'user' }), []);

  const response = await upload(newSite, files, content);
  assert.equal(response.status, 202);
  const { project, job } = await response.json();
  assert.equal(project.source, 'upload');
  assert.equal(project.latest.status, 'queued');
  assert.equal(project.activeRelease, null);
  const folder = path.join(root, 'releases', project.name, job);
  assert.equal(fs.readFileSync(path.join(folder, 'index.html'), 'utf8'), 'home');
  assert.deepEqual(fs.readFileSync(path.join(folder, 'assets', 'bin data.bin')), content.subarray(4));
  assert.equal(fs.statSync(path.join(folder, 'assets', 'empty.css')).size, 0);
  assert.equal(fs.readdirSync(path.join(root, 'releases')).some(name => name.startsWith('.upload-')), false);
  assert.equal((await upload(newSite, files, content)).status, 409);
  const replacement = `/api/projects/${project.id}/upload`;
  assert.equal((await upload(replacement, files, content, other)).status, 404);
  assert.equal((await upload(replacement, files, content)).status, 409);
  assert.equal((await request(`/api/projects/${project.id}`, { cookie: admin })).status, 200);
  const actions = `/api/projects/${project.id}/actions`;
  assert.equal((await request(actions, { method: 'POST', cookie: member, body: { action: 'build' } })).status, 409);
  store.complete(store.claim(), { release: job, sha: null });
  const next = await upload(replacement, [['index.html', 3]], Buffer.from('new'));
  assert.equal(next.status, 202);
  const release = await next.json();
  assert.equal(release.project.activeRelease, job);
  store.complete(store.claim(), { release: release.job, sha: null });
  assert.equal((await request(actions, { method: 'POST', cookie: member, body: { action: 'rollback', release: job } })).status, 202);
  assert.equal(store.claim().release, job);
});
