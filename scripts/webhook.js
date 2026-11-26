'use strict';

const http = require('node:http');
const { approved, branchName, repository, shaPattern, HttpError } = require('../lib/config');
const { Store } = require('../lib/store');
const { headers, json, readBody, errors, rateLimit } = require('../lib/http');
const { appId, webhookType } = require('../lib/github');

function createWebhook({ store = new Store() } = {}) {
  const limit = rateLimit();
  async function handle(req, res) {
    headers(res);
    if (req.method === 'GET' && req.url === '/health') {
      store.one('SELECT 1');
      return json(res, 200, { status: 'ok' });
    }
    if (req.method !== 'POST' || req.url !== '/webhook') throw new HttpError(404, 'Not found.');

    limit(req, 'webhook', 120);
    const raw = await readBody(req, 1024 * 1024);
    const kind = webhookType(raw, req.headers['x-hub-signature-256']);
    if (!kind) throw new HttpError(401, 'Invalid signature.');
    const delivery = req.headers['x-github-delivery'];
    if (!/^[a-f0-9-]{10,64}$/i.test(delivery || '')) throw new HttpError(400, 'Invalid delivery ID.');
    let data;
    try { data = JSON.parse(raw); } catch { throw new HttpError(400, 'Invalid webhook JSON.'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'Invalid webhook payload.');

    const event = req.headers['x-github-event'];
    const installation = kind === 'app' ? data.installation?.id : null;
    if (kind === 'app' && (!Number.isSafeInteger(installation) || installation < 1 ||
        (data.installation.app_id !== undefined && data.installation.app_id !== appId))) {
      if (event === 'ping') return json(res, 200, { received: true });
      throw new HttpError(400, 'Missing or invalid GitHub App installation.');
    }
    if (kind === 'app' && ['installation', 'installation_repositories'].includes(event)) {
      const removed = Array.isArray(data.repositories_removed) ? data.repositories_removed.map(repo => repo?.id).filter(Number.isSafeInteger) : [];
      store.updateInstallation(delivery.toLowerCase(), installation, event, data.action, removed);
      return json(res, 200, { received: true });
    }
    if (event !== 'push' || data.deleted || typeof data.ref !== 'string' || !data.ref.startsWith('refs/heads/')) {
      return json(res, 200, { ignored: true });
    }
    if (typeof data.after !== 'string' || !shaPattern.test(data.after) || /^0+$/.test(data.after)) {
      throw new HttpError(400, 'A valid commit SHA is required.');
    }
    let repo;
    if (kind === 'legacy') repo = repository(`https://github.com/${data.repository?.full_name || ''}`);
    const repositoryId = data.repository?.id;
    if (kind === 'app' && !Number.isSafeInteger(repositoryId)) throw new HttpError(400, 'A valid repository ID is required.');
    const result = store.recordPush(delivery.toLowerCase(), {
      repo: repo ?? null, branch: branchName(data.ref.slice('refs/heads/'.length)), sha: data.after,
      installation, repositoryId: Number.isSafeInteger(repositoryId) ? repositoryId : null
    }, approved);
    return json(res, result.queued ? 202 : 200, result);
  }
  return http.createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    handle(req, res).catch(error => errors(res, error));
  });
}

if (require.main === module) {
  const port = Number(process.env.MINICLOUD_WEBHOOK_PORT || 3001);
  createWebhook().listen(port, '127.0.0.1', () => console.log(`MiniCloud webhook listening on 127.0.0.1:${port}`));
}

module.exports = { createWebhook };
