'use strict';

const { createHmac, createSign, timingSafeEqual } = require('node:crypto');
const { origin, readSecret, HttpError } = require('./config');

const api = 'https://api.github.com';
const github = 'https://github.com';
const appSlug = process.env.MINICLOUD_GITHUB_APP_SLUG || 'phonecel';
const appId = Number(process.env.MINICLOUD_GITHUB_APP_ID || 5531334);
const clientId = process.env.MINICLOUD_GITHUB_CLIENT_ID || '';
const callback = `${origin}/github/callback`;
const installUrl = `${github}/apps/${encodeURIComponent(appSlug)}/installations/new`;

function configured() {
  return Boolean(clientId && readSecret('minicloud-github-client-secret') && readSecret('minicloud-github-app.pem') &&
    readSecret('minicloud-github-webhook'));
}

async function request(url, options) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(12000), redirect: 'error' });
  } catch {
    throw new HttpError(502, 'GitHub is temporarily unavailable.');
  }
}

async function rest(endpoint, { token, body, allowMissing = false } = {}) {
  const res = await request(`${api}${endpoint}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'MiniCloud', ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (allowMissing && res.status === 404) return null;
  if (!res.ok) {
    const status = [401, 403, 404].includes(res.status) ? 403 : 502;
    throw new HttpError(status, status === 403 ? 'GitHub denied repository access or rate-limited the request.' : 'GitHub request failed.');
  }
  return res.json();
}

function authorizationUrl(state) {
  if (!configured()) throw new HttpError(503, 'The GitHub App is awaiting setup.');
  const params = new URLSearchParams({ client_id: clientId, redirect_uri: callback, state });
  return `${github}/login/oauth/authorize?${params}`;
}

async function pages(endpoint, field, token) {
  const items = [];
  for (let number = 1; number <= 10; number++) {
    const result = await rest(`${endpoint}?per_page=100&page=${number}`, { token });
    items.push(...result[field]);
    if (result[field].length < 100 || items.length >= result.total_count) return items;
  }
  throw new HttpError(422, 'Select fewer repositories for this GitHub App installation.');
}

async function connect(store, uid, code) {
  if (!configured()) throw new HttpError(503, 'The GitHub App is awaiting setup.');
  const response = await request(`${github}/login/oauth/access_token`, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: clientId, client_secret: readSecret('minicloud-github-client-secret'),
      code, redirect_uri: callback })
  });
  const result = response.ok && await response.json();
  if (!result?.access_token) throw new HttpError(403, 'GitHub authorization could not be completed.');
  const token = result.access_token;
  const installations = [];
  for (const item of await pages('/user/installations', 'installations', token)) {
    if (item.app_id !== appId || item.suspended_at) continue;
    const repos = await pages(`/user/installations/${item.id}/repositories`, 'repositories', token);
    installations.push({ id: item.id, account: item.account.login, repositories: repos.map(repo => ({
      id: repo.id, fullName: repo.full_name.toLowerCase(), branch: repo.default_branch, private: repo.private
    })) });
  }
  store.replaceInstallations(uid, installations);
}

async function installationToken(installation, repositoryId) {
  const now = Math.floor(Date.now() / 1000);
  const pem = readSecret('minicloud-github-app.pem');
  if (!pem) throw new HttpError(503, 'The GitHub App is awaiting its private key.');
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: now - 60, exp: now + 480, iss: String(appId) })}`;
  const jwt = `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(pem, 'base64url')}`;
  const result = await rest(`/app/installations/${installation}/access_tokens`, {
    token: jwt, body: { repository_ids: [repositoryId], permissions: { contents: 'read' } }
  });
  return result.token;
}

async function verifyRepository(record, token) {
  const live = await rest(`/repositories/${record.repository_id}`, { token });
  if (live?.full_name?.toLowerCase() !== record.full_name) throw new HttpError(409, 'This repository moved. Connect it again.');
  return live;
}

async function defaultBranch(repo) {
  const result = await rest(`/repos/${repo}`, { allowMissing: true });
  if (!result) throw new HttpError(404, 'GitHub repository not found. For a private repo, connect its GitHub App installation in Settings.');
  return result.default_branch;
}

async function detect(repo, branch, token, rootDirectory = '') {
  const ref = `?ref=${encodeURIComponent(branch)}`;
  const folder = rootDirectory ? `${rootDirectory}/` : '';
  const read = name => rest(`/repos/${repo}/contents/${folder}${name}${ref}`, { token, allowMissing: true });
  const file = await read('package.json');
  if (!file) {
    const index = await read('index.html');
    if (index?.type === 'file') return { framework: 'static', rootDirectory, output: '' };
    return rootDirectory ? { framework: 'unknown' } : detect(repo, branch, token, 'frontend');
  }
  if (file.type !== 'file' || file.encoding !== 'base64' || file.size > 32768) return { framework: 'unknown' };
  let pkg;
  try { pkg = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')); }
  catch { return { framework: 'unknown' }; }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (deps.vite) return { framework: 'vite', rootDirectory, output: 'dist' };
  if (deps['react-scripts']) return { framework: 'cra', rootDirectory, output: 'build' };
  if (deps.astro) return { framework: 'astro', rootDirectory, output: 'dist' };
  if (typeof pkg.scripts?.build === 'string') return { framework: 'npm', rootDirectory, output: '' };
  return { framework: 'unknown' };
}

function webhookType(body, signature) {
  if (typeof signature !== 'string' || !/^sha256=[0-9a-f]{64}$/.test(signature)) return null;
  for (const [kind, file] of [['app', 'minicloud-github-webhook'], ['legacy', 'github-webhook']]) {
    const secret = readSecret(file);
    if (!secret) continue;
    const expected = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    if (timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return kind;
  }
  return null;
}

module.exports = { appId, configured, authorizationUrl, installUrl, connect, installationToken, verifyRepository, defaultBranch, detect, webhookType };
