'use strict';

const { once } = require('node:events');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { reportImages } = require('./optimize-images.cjs');

const root = '/work/source';
const home = '/work/home';
const proxyUrl = 'http://127.0.0.1:18765';

async function run(command, args, { input, ...options } = {}) {
  const child = spawn(command, args, { stdio: ['ignore', 2, 2], ...options });
  if (input !== undefined) {
    child.stdin.on('error', () => child.kill());
    child.stdin.end(input);
  }
  const [status] = await once(child, 'exit');
  if (status !== 0) throw new Error(`${command} exited with status ${status ?? 'unknown'}`);
}

async function sendOutput(output, assets) {
  const sources = new Set(assets);
  const paths = [];
  const copies = [];
  let entries = 0;
  let bytes = 0;
  async function visit(relative) {
    for (const entry of fs.readdirSync(path.join(output, relative), { withFileTypes: true })) {
      const name = entry.name;
      if (name.startsWith('.') || name === 'node_modules' || name.endsWith('.pem') || name.endsWith('.key')) continue;
      const child = path.join(relative, name);
      if (++entries > 16000) throw new Error('Output exceeds the file limit');
      if (entry.isDirectory()) {
        paths.push('./' + child);
        await visit(child);
        continue;
      }
      if (!entry.isFile()) throw new Error('Output must contain only regular files and directories');
      const filename = path.join(output, child);
      const size = fs.statSync(filename).size;
      bytes += size;
      if (bytes > 100 * 1024 * 1024) throw new Error('Output exceeds the release size limit');
      if (sources.size && child !== 'index.html' && size >= 64 * 1024) {
        const digest = createHash('sha256');
        for await (const chunk of fs.createReadStream(filename)) digest.update(chunk);
        const key = digest.digest('hex');
        if (sources.has(key)) {
          copies.push([child, key]);
          continue;
        }
      }
      paths.push('./' + child);
    }
  }
  await visit('');
  const manifest = JSON.stringify(copies) + '\n';
  if (Buffer.byteLength(manifest) > 512 * 1024) throw new Error('Output asset manifest exceeds the transfer limit');
  await new Promise((resolve, reject) => process.stdout.write(manifest, error => error ? reject(error) : resolve()));
  await run('bash', ['-o', 'pipefail', '-c',
    'tar --create --format=ustar --file=- --no-recursion --null --files-from=- | gzip -1'
  ], { cwd: output, stdio: ['pipe', 1, 2], input: paths.join('\0') + '\0' });
}

function inside(parent, directory, label) {
  const resolved = fs.realpathSync(path.resolve(parent, directory));
  if (resolved !== parent && !resolved.startsWith(parent + '/')) throw new Error(`${label} is outside the project`);
  if (!fs.statSync(resolved).isDirectory()) throw new Error(`${label} must be a directory`);
  return resolved;
}

async function buildProject(settings, project) {
  const proxy = net.createServer(client => {
    const socket = net.connect('/input/npm.sock');
    client.on('error', () => socket.destroy());
    socket.on('error', () => client.destroy());
    client.on('close', () => socket.destroy());
    socket.on('close', () => client.destroy());
    client.pipe(socket).pipe(client);
  });
  proxy.listen(18765, '127.0.0.1');
  await once(proxy, 'listening');
  try {
    const env = {
      ...settings.environment, PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', CI: 'true',
      HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, http_proxy: proxyUrl,
      npm_config_proxy: proxyUrl, npm_config_https_proxy: proxyUrl, NO_PROXY: '', no_proxy: ''
    };
    console.error('Installing dependencies on the VPS');
    await run('bash', ['-c', settings.install], { cwd: project, env });
    console.error('Building production static files on the VPS');
    await run('bash', ['-c', settings.build], { cwd: project, env });
  } finally {
    proxy.close();
  }
}

async function main() {
  const settings = JSON.parse(fs.readFileSync('/input/settings.json', 'utf8'));
  fs.mkdirSync(root);
  fs.mkdirSync(home);
  await run('tar', ['-xzf', '/input/source.tar.gz', '-C', root, '--no-same-owner', '--no-same-permissions']);
  const project = inside(root, settings.root, 'Project folder');
  const staticSite = settings.mode === 'static';
  if (!staticSite) await buildProject(settings, project);
  const folder = settings.output || (staticSite ? '.' : ['dist', 'build', 'out'].find(candidate =>
    fs.existsSync(path.join(project, candidate, 'index.html'))));
  if (!folder) throw new Error('Choose the static output folder containing index.html');
  const output = inside(project, folder, 'Output folder');
  if (!fs.lstatSync(path.join(output, 'index.html'), { throwIfNoEntry: false })?.isFile()) {
    throw new Error('The output folder must contain index.html');
  }
  if (!staticSite && fs.existsSync(path.join(output, 'server'))) throw new Error('Export a static site without a server bundle');
  reportImages(output);
  if (settings.compress) {
    await sendOutput(output, settings.assets);
    return;
  }
  await run('bash', ['-o', 'pipefail', '-c', `
    find . -mindepth 1 \\( -name '.*' -o -name node_modules -o -name '*.pem' -o -name '*.key' \\) -prune -o -print0 |
      tar --create --format=ustar --file=- --no-recursion --null --files-from=-
  `], { cwd: output, stdio: ['ignore', 1, 2] });
}

main().catch(error => {
  console.error(`Build failed: ${error.message}`);
  process.exitCode = 1;
});
