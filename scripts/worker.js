'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { setTimeout: delay } = require('node:timers/promises');
const { base, runnerHost, source, namePattern, shaPattern, HttpError, staticSettings } = require('../lib/config');
const { Store, decrypt } = require('../lib/store');
const github = require('../lib/github');

const logs = path.join(base, 'logs', 'minicloud');
const state = path.join(base, 'state');
const maxLogBytes = 131072;
let child;
let stopping = false;

function signals() {
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      child?.kill('SIGTERM');
    });
  }
}

function logFor(job) {
  const folder = path.join(logs, job.project_id);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const filename = path.join(folder, `${job.id}.log`);
  let bytes = fs.statSync(filename, { throwIfNoEntry: false })?.size || 0;
  return line => {
    if (bytes >= maxLogBytes) return;
    const text = Buffer.from(`${line}\n`);
    const content = text.length + bytes > maxLogBytes ? Buffer.from('\n[Log limit reached]\n').subarray(0, maxLogBytes - bytes) : text;
    fs.appendFileSync(filename, content, { mode: 0o600 });
    bytes += content === text ? content.length : maxLogBytes;
  };
}

function streamLines(stream, safeWrite) {
  const decoder = new StringDecoder('utf8');
  let line = '';
  let oversized = false;
  const append = (piece, newline) => {
    if (!oversized && line.length + piece.length <= 16384) line += piece;
    else oversized = true;
    if (newline) {
      safeWrite(oversized ? '[Oversized log line omitted]' : line);
      line = '';
      oversized = false;
    }
  };
  const consume = value => {
    const pieces = value.split('\n');
    for (let index = 0; index < pieces.length; index++) append(pieces[index], index < pieces.length - 1);
  };
  stream.on('data', chunk => consume(decoder.write(chunk)));
  stream.on('end', () => { consume(decoder.end()); if (line || oversized) append('', true); });
}

function childEnv() {
  return Object.fromEntries(['PATH', 'HOME', 'PREFIX', 'TMPDIR', 'LANG', 'TERM', 'ANDROID_DATA', 'ANDROID_ROOT',
    'LD_PRELOAD', 'LD_LIBRARY_PATH', 'TERMUX_VERSION'].filter(name => process.env[name]).map(name => [name, process.env[name]]));
}

function run(command, args, log, environment = {}, redactions = []) {
  const secrets = [...new Set(redactions.filter(Boolean))].sort((a, b) => b.length - a.length);
  const safeWrite = line => {
    for (const secret of secrets) {
      if (line.includes(secret)) {
        line = '[Line omitted because it contains a configured secret]';
        break;
      }
    }
    log(line.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, ''));
  };
  return new Promise((resolve, reject) => {
    child = spawn('timeout', ['--kill-after=10s', '15m', command, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'], env: { ...childEnv(), MINICLOUD_BASE: base, ...environment }
    });
    streamLines(child.stdout, safeWrite);
    streamLines(child.stderr, safeWrite);
    child.on('error', () => reject(new HttpError(500, 'Could not start a deployment command.')));
    child.on('close', (code, signal) => {
      child = undefined;
      if (code === 0) return resolve();
      if (code === 124 || code === 137) return reject(new HttpError(500, 'The deployment command exceeded its resource or time limit.'));
      return reject(new HttpError(500, `Deployment command failed (${signal || code}). See its log.`));
    });
  });
}

function assertProject(project) {
  if (!project || !/^[a-f0-9-]{36}$/.test(project.id) || !namePattern.test(project.name) || project.name.length > 40) {
    throw new HttpError(500, 'Invalid project storage record.');
  }
}

function verifyBuildOwner(store, ownerId) {
  const owner = store.one('SELECT role, disabled FROM users WHERE uid=?', ownerId);
  if (!owner || owner.disabled) throw new HttpError(403, 'The project owner’s account is disabled.');
  return owner;
}

async function build(store, project, job, log) {
  verifyBuildOwner(store, project.owner_id);
  const id = job.id;
  const activation = [path.join(source, 'scripts/activate.sh'), project.name, id];
  if (!project.repository) {
    if (stopping) throw new HttpError(503, 'The worker is stopping.');
    log('Publishing uploaded static files.');
    await run('bash', activation, log);
    return { release: id, sha: null };
  }

  const input = JSON.parse(job.inputs);
  const variables = decrypt(input.environment);
  let token = '';
  if (input.installation) {
    const access = store.repositoryAccess(project.owner_id, input.installation, input.repo);
    if (access?.repository_id !== input.repositoryId) throw new HttpError(403, 'GitHub repository access was removed.');
    token = await github.installationToken(input.installation, input.repositoryId);
    await github.verifyRepository(access, token);
  }
  if (stopping) throw new HttpError(503, 'The worker is stopping.');
  const { role } = verifyBuildOwner(store, project.owner_id);
  const remote = role !== 'admin' && Boolean(runnerHost);
  const prebuilt = role !== 'admin' && !remote;
  const settings = prebuilt ? staticSettings(input.settings, variables) : input.settings;

  const release = path.join(base, 'releases', project.name, id);
  if (!fs.existsSync(path.join(release, 'index.html'))) {
    await run('bash', [path.join(source, 'scripts/deploy.sh'), project.name,
      `https://github.com/${input.repo}.git`, input.branch, job.commit_sha || '', id], log, {
      ...(remote ? {} : variables), MINICLOUD_AUTO_ACTIVATE: '0', MINICLOUD_FRAMEWORK: settings.framework,
      MINICLOUD_PREBUILT_ONLY: prebuilt ? '1' : '0',
      MINICLOUD_RUNNER_HOST: remote ? runnerHost : '',
      MINICLOUD_BUILD_VARIABLES: remote ? JSON.stringify(variables) : '',
      MINICLOUD_ROOT_DIRECTORY: settings.rootDirectory || '',
      MINICLOUD_INSTALL: settings.install, MINICLOUD_BUILD: settings.build,
      MINICLOUD_OUTPUT: settings.output, MINICLOUD_GITHUB_TOKEN: token
    }, [...Object.values(variables), token, token && Buffer.from(`x-access-token:${token}`).toString('base64')]);
  } else {
    log('Using a release staged before a worker restart.');
  }
  const hashFile = path.join(state, 'builds', `${id}.sha`);
  const sha = fs.readFileSync(hashFile, 'utf8').trim();
  if (!shaPattern.test(sha) || (job.commit_sha && sha !== job.commit_sha)) throw new HttpError(500, 'Release commit could not be verified.');
  if (stopping) throw new HttpError(503, 'Activation was interrupted because the worker is stopping.');
  if (verifyBuildOwner(store, project.owner_id).role !== 'admin' && role === 'admin') {
    throw new HttpError(403, 'The project owner’s build access changed during the deployment.');
  }
  if (input.installation && !store.repositoryAccess(project.owner_id, input.installation, input.repo)) {
    throw new HttpError(403, 'GitHub repository access was removed during the build.');
  }
  await run('bash', activation, log);
  return { release: id, sha };
}

function removeProjectFiles(id, name) {
  assertProject({ id, name });
  const releases = path.resolve(base, 'releases', name);
  const link = path.join(base, 'live', name);
  const live = fs.lstatSync(link, { throwIfNoEntry: false });
  if (live) {
    if (!live.isSymbolicLink()) throw new Error('Unexpected live path');
    const target = path.resolve(path.dirname(link), fs.readlinkSync(link));
    if (path.dirname(target) !== releases) throw new Error('Unexpected release path');
    fs.unlinkSync(link);
  }
  if (path.dirname(releases) !== path.resolve(base, 'releases')) {
    throw new Error('Unexpected cleanup path');
  }
  fs.rmSync(releases, { recursive: true, force: true });
}

async function perform(store, job, log) {
  const project = store.one('SELECT * FROM projects WHERE id=?', job.project_id);
  assertProject(project);
  if (job.type === 'build') return build(store, project, job, log);
  if (job.type === 'rollback') {
    await run('bash', [path.join(source, 'scripts/activate.sh'), project.name, job.release], log);
    return { release: job.release, sha: job.commit_sha };
  }
  const lockfile = path.join(state, 'locks', `${project.name}.lock`);
  await run('flock', ['-n', '-F', lockfile, process.execPath, __filename, '--purge', project.id, project.name], log);
  for (const { id } of store.all("SELECT id FROM jobs WHERE project_id=? AND type='build'", project.id)) {
    fs.rmSync(path.join(state, 'builds', `${id}.sha`), { force: true });
  }
  fs.rmSync(path.join(logs, project.id), { recursive: true, force: true });
  return {};
}

async function work(once) {
  const store = new Store();
  try {
    store.recover();
    while (!stopping) {
      const job = store.claim();
      if (!job) {
        if (once) break;
        await delay(500);
        continue;
      }
      const log = logFor(job);
      log(`${new Date().toISOString()} ${job.type} started`);
      let result;
      try { result = await perform(store, job, log); }
      catch (error) {
        result = { error: error instanceof HttpError ? error.message : 'Storage operation failed. Review disk health and service logs.' };
        log(result.error);
        if (!(error instanceof HttpError)) console.error('MiniCloud worker error', error.code || error.name);
      }
      if (!stopping) store.complete(job, result);
    }
  } finally { store.close(); }
}

function lockAndRun(extra) {
  const lockfile = path.join(state, 'worker.lock');
  fs.mkdirSync(path.join(state, 'locks'), { recursive: true, mode: 0o700 });
  child = spawn('flock', ['-n', '-F', lockfile, process.execPath, __filename, '--locked', ...extra], { stdio: 'inherit' });
  child.on('error', () => { console.error('MiniCloud worker requires flock.'); process.exitCode = 1; });
  child.on('close', code => { process.exitCode = stopping ? 0 : (code ?? 1); });
}

if (require.main === module) {
  process.umask(0o077);
  if (process.getuid?.() === 0) throw new Error('Run the worker as the unprivileged Termux user');
  signals();
  const [mode, ...args] = process.argv.slice(2);
  if (mode === '--purge') removeProjectFiles(...args);
  else if (mode === '--locked') work(args.includes('--once')).catch(error => {
    console.error('MiniCloud worker stopped', error.code || error.name);
    process.exitCode = 1;
  });
  else lockAndRun(process.argv.slice(2));
}
