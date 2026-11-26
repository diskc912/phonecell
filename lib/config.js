'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const source = path.resolve(__dirname, '..');
const base = path.resolve(process.env.MINICLOUD_BASE || path.join(os.homedir(), 'phonecel'));
const runnerHost = process.env.MINICLOUD_RUNNER_HOST || '';
const domain = process.env.MINICLOUD_DOMAIN || 'imnowhereinthe.space';
const origin = new URL(process.env.MINICLOUD_ORIGIN || `https://panel.${domain}`).origin;
if (!origin.startsWith('https:') && !/^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin)) {
  throw new Error('MiniCloud requires HTTPS except for loopback testing');
}
const firebaseProject = 'phonecel-ddf95';
const reserved = new Set(['phone', 'hooks', 'panel', 'panel-preview', 'www', 'demo', 'anpadh']);
const repoPattern = /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38})\/([a-z\d_.-]{1,100})\/?$/i;
const namePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const shaPattern = /^[0-9a-f]{40}$/;
const readSecret = name => {
  try { return fs.readFileSync(path.join(base, 'secrets', name), 'utf8').trim(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return ''; }
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function projectName(value) {
  if (typeof value !== 'string' || value.length > 40 || !namePattern.test(value) || reserved.has(value)) {
    throw new HttpError(400, 'Use an available project name with lowercase letters, numbers, and hyphens.');
  }
  return value;
}

function repositoryProjectName(repo) {
  const name = repo.split('/')[1].replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '') || 'site';
  return reserved.has(name) ? `${name}-site` : name;
}

function repository(value) {
  const match = typeof value === 'string' && repoPattern.exec(value.trim());
  const repo = match && match[2].replace(/\.git$/i, '');
  if (!repo || repo === '.' || repo === '..') throw new HttpError(400, 'Enter an HTTPS GitHub repository URL.');
  return `${match[1]}/${repo}`.toLowerCase();
}

function branchName(value) {
  if (typeof value !== 'string' || !/^[a-z\d][a-z\d._/-]{0,99}$/i.test(value) ||
      value.includes('..') || value.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.lock')) ||
      value.endsWith('.')) {
    throw new HttpError(400, 'Enter a valid Git branch name.');
  }
  return value;
}

function relativeFolder(value, label) {
  const folder = value ?? '';
  if (typeof folder !== 'string' || folder.length > 160 ||
      (folder && !folder.split('/').every(part => /^[a-z\d_-][a-z\d_.-]*$/i.test(part)))) {
    throw new HttpError(400, `Enter a valid relative ${label}.`);
  }
  return folder;
}

function settings(input) {
  const framework = input.framework || 'auto';
  if (!['auto', 'static', 'vite', 'cra', 'astro', 'npm', 'custom'].includes(framework)) {
    throw new HttpError(400, 'Choose a supported static framework.');
  }
  const rootDirectory = relativeFolder(input.rootDirectory, 'project folder');
  const output = relativeFolder(input.output, 'output folder');
  const commands = [input.install ?? '', input.build ?? ''];
  if (commands.some(command => typeof command !== 'string' || command.length > 500 || /[\x00-\x1f]/.test(command))) {
    throw new HttpError(400, 'Enter single-line install and build commands up to 500 characters.');
  }
  if (framework === 'custom' && (!output || !commands[1])) {
    throw new HttpError(400, 'Custom static projects require a build command and an output folder.');
  }
  if (framework === 'static' && commands.some(Boolean)) {
    throw new HttpError(400, 'Static HTML projects use an output folder without build commands.');
  }
  return { framework, rootDirectory, install: commands[0], build: commands[1], output };
}

function parseVariables(values = {}) {
  if (!values || typeof values !== 'object' || Array.isArray(values) || Object.keys(values).length > 40) {
    throw new HttpError(400, 'Configure up to 40 environment variables.');
  }
  for (const [name, value] of Object.entries(values)) {
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name) ||
        /^(?:MINICLOUD_|GIT_|NPM_|NODE_|BASH_|LD_|DYLD_|SSL_|OPENSSL_|CURL_|HOME$|PATH$|PREFIX$|SHELL$|TMPDIR$|ENV$|IFS$|CDPATH$|PWD$)/.test(name) ||
        typeof value !== 'string' || value.length > 2048 || /[\x00-\x1f]/.test(value)) {
      throw new HttpError(400, `Invalid or reserved environment variable ${name.slice(0, 64)}.`);
    }
  }
  return values;
}

function staticSettings(build, environment) {
  if (!['auto', 'static'].includes(build.framework) || build.install || build.build || Object.keys(environment || {}).length) {
    throw new HttpError(400, 'Choose a folder with ready-to-serve HTML. Member deployments use static files without build commands or environment variables.');
  }
  return { ...build, framework: 'static' };
}

module.exports = {
  source, base, runnerHost, domain, origin, firebaseProject, readSecret, HttpError, projectName, repository, repositoryProjectName,
  branchName, relativeFolder, settings, parseVariables, staticSettings, shaPattern, namePattern
};
