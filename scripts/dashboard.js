'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomBytes, createHash } = require('node:crypto');
const {
  base, runnerHost, source, origin, firebaseProject, projectName, repository, branchName, relativeFolder, settings, parseVariables, HttpError
} = require('../lib/config');
const { Store, sessionSeconds } = require('../lib/store');
const { receiveUpload } = require('../lib/upload');
const { tokenVerifier } = require('../lib/auth');
const { headers, send, json, redirect, cookie, setCookie, requireOrigin, payload, errors, rateLimit } = require('../lib/http');
const github = require('../lib/github');

const prefix = origin.startsWith('https:') ? '__Host-' : '';
const sessionCookie = `${prefix}minicloud-session`;
const githubCookie = `${prefix}minicloud-github`;
const projectRoute = /^\/api\/projects\/([a-f0-9-]{36})(?:\/(actions|jobs\/([a-f0-9-]{36})\/log))?$/;
const uploadRoute = /^\/api\/projects\/([a-f0-9-]{36})\/upload$/;
const csp = `default-src 'none'; script-src 'self' https://www.gstatic.com https://*.firebaseapp.com https://apis.google.com; ` +
  `connect-src 'self' https://identitytoolkit.googleapis.com https://securetoken.googleapis.com https://*.firebaseapp.com; ` +
  `frame-src https://${firebaseProject}.firebaseapp.com; style-src 'self'; img-src 'self' data:; ` +
  `base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;

const assets = new Map([
  ['/assets/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/assets/login.js', ['login.js', 'text/javascript; charset=utf-8']],
  ['/assets/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/assets/upload.js', ['upload.js', 'text/javascript; charset=utf-8']]
]);

const verifyFirebaseToken = tokenVerifier();

function installationRecord(store, user, installation, repo) {
  if (installation === undefined || installation === null || installation === '') {
    return store.repositoryAccess(user.uid, null, repo);
  }
  if (!Number.isSafeInteger(installation) || installation <= 0) throw new HttpError(400, 'Invalid GitHub installation.');
  const access = store.repositoryAccess(user.uid, installation, repo);
  if (!access) throw new HttpError(403, 'Connect an installation authorized for this repository.');
  return access;
}

function githubState(uid, state) {
  return `${state}.${createHash('sha256').update(uid).digest('base64url')}`;
}

function serve(res, filename, type) {
  res.setHeader('Content-Security-Policy', csp);
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  send(res, 200, fs.readFileSync(path.join(source, filename)), type);
}

function createDashboard({ store = new Store(), verifyToken = verifyFirebaseToken, defaultBranch = github.defaultBranch } = {}) {
  const limit = rateLimit();
  let uploading = 0;
  async function handle(req, res) {
    headers(res);
    if (!req.url.startsWith('/') || req.url.startsWith('//')) throw new HttpError(400, 'Invalid request URL.');
    const url = new URL(req.url, origin);
    const route = url.pathname;
    const method = req.method;

    if (method === 'GET' && route === '/favicon.ico') return res.writeHead(204).end();
    if (method === 'GET' && assets.has(route)) {
      const [file, type] = assets.get(route);
      return serve(res, `public/${file}`, type);
    }
    if (method === 'GET' && route === '/health') {
      store.one('SELECT 1');
      return json(res, 200, { status: 'ok' });
    }

    const session = cookie(req, sessionCookie);
    const user = store.userFor(session);
    if (method === 'GET' && (route === '/' || route === '/login')) {
      if (route === '/' && !user) return redirect(res, '/login');
      if (route === '/login' && user) return redirect(res, '/');
      return serve(res, route === '/login' ? 'login.html' : 'public/index.html', 'text/html; charset=utf-8');
    }

    if (method === 'POST' && route === '/api/session') {
      requireOrigin(req);
      limit(req, 'sign-in', 12);
      const token = String(req.headers.authorization || '').match(/^Bearer ([\w.-]{100,8192})$/)?.[1];
      if (!token) throw new HttpError(401, 'Sign in with Google to continue.');
      await payload(req);
      let claims;
      try { claims = await verifyToken(token); }
      catch { throw new HttpError(401, 'Google sign-in could not be verified. Try signing in again.'); }
      const age = Date.now() / 1000 - claims.auth_time;
      if (claims.firebase?.sign_in_provider !== 'google.com' || !claims.email_verified ||
          typeof claims.email !== 'string' || typeof claims.uid !== 'string' ||
          !Number.isFinite(age) || age < -30 || age > 300) {
        throw new HttpError(401, 'A recent sign-in with a verified Google account is required.');
      }
      const next = store.openSession({ uid: claims.uid, email: claims.email, name: String(claims.name || claims.email).slice(0, 200) });
      if (session) store.closeSession(session);
      setCookie(res, sessionCookie, next, sessionSeconds);
      return json(res, 201, { authenticated: true });
    }

    if (!route.startsWith('/api/') && route !== '/github/callback') throw new HttpError(404, 'Page not found.');
    if (!user) throw new HttpError(401, 'Please sign in.');
    if (!['GET', 'HEAD'].includes(method)) requireOrigin(req);
    limit(req, 'dashboard', 240);

    if (method === 'DELETE' && route === '/api/session') {
      store.closeSession(session);
      setCookie(res, sessionCookie, '', 0);
      setCookie(res, githubCookie, '', 0);
      return json(res, 200, { authenticated: false });
    }
    if (method === 'GET' && (route === '/api/me' || route === '/api/bootstrap')) {
      const githubReady = github.configured();
      const account = { ...user, staticOnly: user.role !== 'admin' && !runnerHost,
        github: githubReady ? { installUrl: github.installUrl } : null };
      if (route === '/api/me') return json(res, 200, account);
      return json(res, 200, { account, projects: store.visibleProjects(user), repositories: store.installationRepos(user.uid) });
    }
    if (method === 'GET' && route === '/api/github/repositories') {
      return json(res, 200, { repositories: store.installationRepos(user.uid) });
    }
    if (method === 'POST' && route === '/api/github/connect') {
      await payload(req);
      limit(req, 'github', 10);
      const state = randomBytes(32).toString('base64url');
      const url = github.authorizationUrl(state);
      setCookie(res, githubCookie, githubState(user.uid, state), 600);
      return json(res, 200, { url });
    }
    if (method === 'GET' && route === '/github/callback') {
      const state = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      const expected = cookie(req, githubCookie);
      setCookie(res, githubCookie, '', 0);
      if (!/^[\w-]{43}$/.test(state || '') || expected !== githubState(user.uid, state) || !/^[\w-]{8,256}$/.test(code || '')) {
        return redirect(res, '/?github=failed');
      }
      try { await github.connect(store, user.uid, code); }
      catch { return redirect(res, '/?github=failed'); }
      return redirect(res, '/?github=connected');
    }
    if (method === 'POST' && route === '/api/repository/detect') {
      limit(req, 'detect', 12);
      const input = await payload(req);
      const repo = repository(input.repository);
      const rootDirectory = relativeFolder(input.rootDirectory, 'project folder');
      const access = installationRecord(store, user, input.installation, repo);
      const token = access && await github.installationToken(access.installation_id, access.repository_id);
      const metadata = access && await github.verifyRepository(access, token);
      const branch = branchName(input.branch === '' || input.branch == null ? metadata?.default_branch ?? await defaultBranch(repo) : input.branch);
      return json(res, 200, await github.detect(repo, branch, token, rootDirectory));
    }

    if (method === 'GET' && route === '/api/projects') return json(res, 200, { projects: store.visibleProjects(user) });
    const uploadId = uploadRoute.exec(route)?.[1];
    if (method === 'POST' && (route === '/api/uploads' || uploadId)) {
      limit(req, 'upload', 12);
      if (uploading >= 3) throw new HttpError(503, 'Other uploads are in progress. Try again shortly.');
      const name = uploadId ? undefined : projectName(url.searchParams.get('name'));
      if (uploadId) store.uploadProject(user, uploadId);
      uploading++;
      try {
        const result = await receiveUpload(req, stage => {
          const account = store.userFor(session);
          if (!account) throw new HttpError(401, 'Please sign in.');
          return store.addUpload(account, { id: uploadId, name, stage });
        });
        return json(res, 202, result);
      } finally { uploading--; }
    }
    if (method === 'POST' && route === '/api/projects') {
      limit(req, 'create-project', 12);
      const input = await payload(req);
      const name = input.name === '' || input.name == null ? null : projectName(input.name);
      const repo = repository(input.repository);
      const buildSettings = settings(input);
      const environment = parseVariables(input.environment);
      const access = installationRecord(store, user, input.installation, repo);
      const branch = branchName(input.branch === '' || input.branch == null ? access?.branch ?? await defaultBranch(repo) : input.branch);
      return json(res, 202, store.addProject(user, {
        name, repo, branch, settings: buildSettings, environment,
        installation: access?.installation_id ?? null, repositoryId: access?.repository_id ?? null
      }));
    }

    const match = projectRoute.exec(route);
    if (match) {
      const [, id, routeAction, logId] = match;
      const project = store.projectFor(user, id);
      if (!routeAction && method === 'GET') {
        return json(res, 200, { project: store.projectView(project), deployments: store.history(id) });
      }
      if (logId && method === 'GET') {
        if (!store.one('SELECT id FROM jobs WHERE project_id=? AND id=?', id, logId)) throw new HttpError(404, 'Deployment not found.');
        let log = '';
        try { log = fs.readFileSync(path.join(base, 'logs', 'minicloud', id, `${logId}.log`), 'utf8'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        return json(res, 200, { log });
      }
      if (!routeAction && method === 'PATCH') {
        if (!project.repository) throw new HttpError(409, 'Upload a new version to update this project.');
        const input = await payload(req);
        const branch = branchName(input.branch === '' || input.branch == null ? project.branch : input.branch);
        const environment = Object.hasOwn(input, 'environment') ? parseVariables(input.environment) : undefined;
        return json(res, 200, { project: store.editProject(user, id, { branch, settings: settings(input), environment }) });
      }
      if (routeAction === 'actions' && method === 'POST') {
        const input = await payload(req);
        if (!['build', 'rollback', 'delete', 'cancel-delete'].includes(input.action)) {
          throw new HttpError(400, 'Choose a valid project action.');
        }
        if (input.action === 'rollback' && (typeof input.release !== 'string' || !/^[\w.-]{1,80}$/.test(input.release))) {
          throw new HttpError(400, 'Choose a valid release.');
        }
        return json(res, 202, { job: store.schedule(user, id, input.action, input.release) });
      }
    }
    throw new HttpError(404, 'Page not found.');
  }

  return http.createServer({ requestTimeout: 300000, headersTimeout: 10000 }, (req, res) => {
    handle(req, res).catch(error => {
      if (!req.complete && !res.headersSent) res.setHeader('Connection', 'close');
      errors(res, error);
    });
  });
}

if (require.main === module) {
  const port = Number(process.env.MINICLOUD_DASHBOARD_PORT || 3002);
  createDashboard().listen(port, '127.0.0.1', () => console.log(`MiniCloud dashboard listening on 127.0.0.1:${port}`));
}

module.exports = { createDashboard };
