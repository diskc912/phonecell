const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const base = path.join(process.env.HOME, 'phonecel');
const secret = fs.readFileSync(
  path.join(base, 'secrets/github-webhook'), 'utf8'
).trim();

// Only this registered repository can deploy.
const projects = {
  'diskc912/phonecel-demo': {
    name: 'demo',
    branch: 'main',
    url: 'https://github.com/diskc912/phonecel-demo.git'
  }
};

let queue = [];
let busy = false;
const seen = new Set();

function verify(body, signature) {
  if (!signature || !/^sha256=[a-f0-9]{64}$/.test(signature))
    return false;

  const expected = 'sha256=' + crypto
    .createHmac('sha256', secret)
    .update(body)
    .digest('hex');

  return crypto.timingSafeEqual(
    Buffer.from(signature),
    Buffer.from(expected)
  );
}

function processQueue() {
  if (busy || queue.length === 0) return;

  busy = true;
  const job = queue.shift();
  const logfile = path.join(base, 'logs', 'deployments.log');
  const log = fs.createWriteStream(logfile, { flags: 'a' });

  log.write(`\n=== ${new Date().toISOString()} ${job.name} ${job.sha} ===\n`);

  const child = spawn(
    path.join(base, 'scripts/deploy.sh'),
    [job.name, job.url, job.branch],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });

  child.on('error', err => {
    log.write(`Process error: ${err.message}\n`);
  });

  child.on('close', code => {
    log.write(`Exit code: ${code}\n`);
    log.end();
    busy = false;
    processQueue();
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/webhook') {
    res.writeHead(404).end('Not found');
    return;
  }

  const chunks = [];
  let size = 0;

  req.on('data', chunk => {
    size += chunk.length;
    if (size > 1024 * 1024) {
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    const body = Buffer.concat(chunks);

    if (!verify(body, req.headers['x-hub-signature-256'])) {
      res.writeHead(401).end('Invalid signature');
      return;
    }

    if (req.headers['x-github-event'] !== 'push') {
      res.writeHead(200).end('Event ignored');
      return;
    }

    let data;
    try {
      data = JSON.parse(body.toString('utf8'));
    } catch {
      res.writeHead(400).end('Invalid JSON');
      return;
    }

    const project = projects[data.repository?.full_name];

    if (!project ||
        data.ref !== `refs/heads/${project.branch}` ||
        data.deleted === true) {
      res.writeHead(200).end('Repository or branch ignored');
      return;
    }

    const delivery = req.headers['x-github-delivery'];
    if (!delivery || !/^[a-fA-F0-9-]{10,64}$/.test(delivery)) {
      res.writeHead(400).end('Invalid delivery ID');
      return;
    }

    if (seen.has(delivery)) {
      res.writeHead(200).end('Already received');
      return;
    }

    if (queue.length >= 10) {
      res.writeHead(503).end('Deployment queue full');
      return;
    }

    seen.add(delivery);

    // Keep memory usage bounded.
    if (seen.size > 1000) {
      seen.delete(seen.values().next().value);
    }

    queue.push({ ...project, sha: data.after });
    console.log(`Queued deployment: ${project.name}`);
    processQueue();

    res.writeHead(202).end('Deployment queued');
  });
});

server.listen(3001, '127.0.0.1', () => {
  console.log('PhoneCel webhook listening on 127.0.0.1:3001');
});
