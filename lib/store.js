'use strict';

const { DatabaseSync } = require('node:sqlite');
const { createHash, randomBytes, randomUUID, createCipheriv, createDecipheriv } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { base, runnerHost, domain, HttpError, repositoryProjectName, staticSettings } = require('./config');

const sessionSeconds = 8 * 60 * 60;
const schema = `
  CREATE TABLE users (
    uid TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    disabled INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY, uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE,
    expires INTEGER NOT NULL
  );
  CREATE INDEX session_expiration ON sessions(expires);
  CREATE TABLE installations (
    uid TEXT NOT NULL REFERENCES users(uid) ON DELETE CASCADE, installation_id INTEGER NOT NULL,
    account TEXT NOT NULL, suspended INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(uid, installation_id)
  );
  CREATE INDEX installation_access ON installations(installation_id);
  CREATE TABLE installation_repositories (
    uid TEXT NOT NULL, installation_id INTEGER NOT NULL, repository_id INTEGER NOT NULL,
    full_name TEXT NOT NULL, branch TEXT NOT NULL, private INTEGER NOT NULL,
    PRIMARY KEY(uid, installation_id, repository_id),
    FOREIGN KEY(uid, installation_id) REFERENCES installations(uid, installation_id) ON DELETE CASCADE
  );
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, owner_id TEXT NOT NULL REFERENCES users(uid), name TEXT NOT NULL UNIQUE,
    repository TEXT NOT NULL, branch TEXT NOT NULL, build_settings TEXT NOT NULL, environment TEXT,
    installation_id INTEGER, repository_id INTEGER,
    active_release TEXT, deleting INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX projects_owner ON projects(owner_id, created_at);
  CREATE INDEX projects_source ON projects(repository, branch, installation_id);
  CREATE TABLE jobs (
    position INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    type TEXT NOT NULL CHECK (type IN ('build', 'rollback', 'delete')),
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'ready', 'failed')),
    commit_sha TEXT, release TEXT, inputs TEXT, error TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, started_at TEXT, completed_at TEXT
  );
  CREATE INDEX job_queue ON jobs(status, position);
  CREATE INDEX project_jobs ON jobs(project_id, position DESC);
  CREATE TABLE deliveries (
    id TEXT PRIMARY KEY, received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  PRAGMA user_version = 1;
`;

function envKey(create = false) {
  const folder = path.join(base, 'secrets');
  const filename = path.join(folder, 'minicloud-environment-key');
  fs.mkdirSync(folder, { mode: 0o700, recursive: true });
  if (create && !fs.existsSync(filename)) {
    const tmp = path.join(folder, `.minicloud-key-${randomUUID()}`);
    try {
      fs.writeFileSync(tmp, randomBytes(32), { flag: 'wx', mode: 0o600 });
      // Encryption runs under the shared SQLite write lock, so only one writer can publish the key.
      fs.renameSync(tmp, filename);
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  const key = fs.readFileSync(filename);
  if (key.length !== 32) throw new Error('Invalid environment encryption key');
  return key;
}

function encrypt(values) {
  if (!Object.keys(values).length) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', envKey(true), iv);
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function decrypt(value) {
  if (!value) return {};
  const buffer = Buffer.from(value, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', envKey(), buffer.subarray(0, 12));
  decipher.setAuthTag(buffer.subarray(12, 28));
  return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(28)), decipher.final()]));
}

const tokenHash = token => createHash('sha256').update(token).digest('hex');
const now = () => Math.floor(Date.now() / 1000);

function releaseBytes(directory) {
  let bytes = 0;
  for (const entry of fs.readdirSync(directory, { recursive: true, withFileTypes: true })) {
    const file = fs.lstatSync(path.join(entry.parentPath, entry.name));
    bytes += Math.max(file.size, (file.blocks || 0) * 512);
  }
  return bytes;
}

class Store {
  constructor(filename = path.join(base, 'state', 'minicloud.sqlite')) {
    if (filename !== ':memory:') {
      fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
      fs.closeSync(fs.openSync(filename, 'a', 0o600));
    }
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.transaction(() => {
      const { user_version: version } = this.one('PRAGMA user_version');
      if (version === 0) this.db.exec(schema);
      if (version > 1) throw new Error('MiniCloud database requires a newer app version');
    });
  }

  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  one(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  close() { this.db.close(); }

  transaction(action) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  openSession(identity) {
    return this.transaction(() => {
      const token = randomBytes(32).toString('base64url');
      const role = identity.uid === process.env.MINICLOUD_ADMIN_UID ? 'admin' : 'user';
      this.run(`INSERT INTO users(uid, email, name, role) VALUES (?, ?, ?, ?)
        ON CONFLICT(uid) DO UPDATE SET email=excluded.email, name=excluded.name`,
      identity.uid, identity.email, identity.name, role);
      if (this.one('SELECT disabled FROM users WHERE uid=?', identity.uid).disabled) {
        throw new HttpError(403, 'This account is disabled.');
      }
      this.run('DELETE FROM sessions WHERE expires<=?', now());
      this.run('INSERT INTO sessions VALUES (?, ?, ?)', tokenHash(token), identity.uid, now() + sessionSeconds);
      return token;
    });
  }

  userFor(token) {
    if (!/^[\w-]{43}$/.test(token || '')) return undefined;
    return this.one(`SELECT users.uid, email, name, role FROM sessions JOIN users USING(uid)
      WHERE token_hash=? AND expires>? AND disabled=0`, tokenHash(token), now());
  }

  closeSession(token) { this.run('DELETE FROM sessions WHERE token_hash=?', tokenHash(token || '')); }

  visibleProjects(user) {
    const where = user.role === 'admin' ? '' : 'WHERE owner_id=?';
    return this.all(`SELECT * FROM projects ${where} ORDER BY created_at DESC, name`,
      ...(where ? [user.uid] : [])).map(row => this.projectView(row));
  }

  projectFor(user, id) {
    const project = this.one('SELECT * FROM projects WHERE id=?', id);
    if (!project || (user.role !== 'admin' && project.owner_id !== user.uid)) {
      throw new HttpError(404, 'Project not found.');
    }
    return project;
  }

  projectView(row) {
    const latest = this.one(`SELECT status, type FROM jobs WHERE project_id=?
      AND NOT (status='failed' AND COALESCE(error, '') IN ('Deletion cancelled', 'Cancelled because the project is being deleted'))
      ORDER BY position DESC LIMIT 1`, row.id);
    const owner = this.one('SELECT name, role FROM users WHERE uid=?', row.owner_id);
    return {
      id: row.id, name: row.name, repository: row.repository, branch: row.branch,
      source: row.repository ? 'github' : 'upload',
      settings: JSON.parse(row.build_settings), hasEnvironment: Boolean(row.environment),
      installation: row.installation_id, activeRelease: row.active_release,
      url: `https://${row.name}.${domain}`, deleting: Boolean(row.deleting), latest,
      ownerName: owner.name, staticOnly: owner.role !== 'admin' && !runnerHost, createdAt: row.created_at
    };
  }

  addProject(user, input) {
    return this.transaction(() => this.createProject(user, input));
  }

  createProject(user, input) {
    const owner = this.one('SELECT role, disabled FROM users WHERE uid=?', user.uid);
    if (!owner || owner.disabled) throw new HttpError(403, 'This account cannot create deployments.');
    const settings = owner.role === 'admin' || runnerHost ? input.settings : staticSettings(input.settings, input.environment);
    const used = name => this.one('SELECT id FROM projects WHERE name=?', name) ||
      ['live', 'releases', 'projects'].some(folder => fs.lstatSync(path.join(base, folder, name), { throwIfNoEntry: false }));
    let name = input.name;
    if (name && used(name)) throw new HttpError(409, 'Project name is already in use.');
    if (!name) {
      if (this.one('SELECT id FROM projects WHERE owner_id=? AND repository=? AND branch=?', user.uid, input.repo, input.branch)) {
        throw new HttpError(409, 'This repository and branch already have a project. Open it to redeploy or choose another project name.');
      }
      const stem = repositoryProjectName(input.repo);
      name = stem;
      for (let number = 2; used(name); number++) {
        const suffix = `-${number}`;
        name = stem.slice(0, 40 - suffix.length).replace(/-$/, '') + suffix;
      }
    }
    const id = randomUUID();
    this.run(`INSERT INTO projects(id, owner_id, name, repository, branch, build_settings, environment, installation_id, repository_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, user.uid, name, input.repo, input.branch,
    JSON.stringify(settings), encrypt(input.environment || {}), input.installation, input.repositoryId);
    const project = this.projectFor(user, id);
    const job = this.enqueue(project, 'build');
    return { project: this.projectView(project), job };
  }

  uploadProject(user, id) {
    const project = this.projectFor(user, id);
    if (project.repository) throw new HttpError(409, 'This project deploys from GitHub.');
    if (project.deleting) throw new HttpError(409, 'Project deletion is already queued.');
    if (this.pendingBuild(id)) throw new HttpError(409, 'Wait for the current deployment to finish before uploading a new version.');
    return project;
  }

  addUpload(user, { id, name, stage }) {
    let destination;
    let createdFolder;
    try {
      return this.transaction(() => {
        let result;
        if (id) {
          const project = this.uploadProject(user, id);
          const job = this.enqueue(project, 'build');
          result = { project: this.projectView(project), job };
        } else {
          result = this.createProject(user, { name, repo: '', branch: '',
            settings: { framework: 'static', rootDirectory: '', install: '', build: '', output: '' },
            installation: null, repositoryId: null });
        }
        const folder = path.join(base, 'releases', result.project.name);
        if (fs.mkdirSync(folder, { recursive: true, mode: 0o700 })) createdFolder = folder;
        if (fs.lstatSync(folder).isSymbolicLink()) throw new Error('Unexpected release storage path');
        let bytes = releaseBytes(stage);
        if (id) bytes += releaseBytes(folder);
        if (bytes > 500 * 1024 ** 2) throw new HttpError(507, 'This project exceeds its 500 MB release storage limit.');
        const target = path.join(folder, result.job);
        fs.renameSync(stage, target);
        destination = target;
        return result;
      });
    } catch (error) {
      if (destination) fs.rmSync(destination, { recursive: true, force: true });
      if (createdFolder && fs.readdirSync(createdFolder).length === 0) fs.rmdirSync(createdFolder);
      throw error;
    }
  }

  adopt(userId, input, existing) {
    return this.transaction(() => {
      if (this.one('SELECT id FROM projects WHERE name=?', input.name)) throw new HttpError(409, 'Project already exists.');
      const owner = this.one('SELECT role, disabled FROM users WHERE uid=?', userId);
      if (!owner || owner.role !== 'admin' || owner.disabled) throw new HttpError(400, 'Choose an enabled administrator.');
      const id = randomUUID();
      this.run(`INSERT INTO projects(id, owner_id, name, repository, branch, build_settings, active_release)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, id, userId, input.name, input.repo, input.branch, JSON.stringify(input.settings), input.active);
      for (const release of existing) {
        this.run(`INSERT INTO jobs(id, project_id, type, status, release, created_at, completed_at)
          VALUES (?, ?, 'build', 'ready', ?, ?, ?)`, randomUUID(), id, release.name, release.created, release.created);
      }
      return id;
    });
  }

  editProject(user, id, updated) {
    return this.transaction(() => {
      const project = this.projectFor(user, id);
      if (!project.repository) throw new HttpError(409, 'Upload a new version to update this project.');
      if (project.deleting) throw new HttpError(409, 'Project deletion is already queued.');
      const owner = this.one('SELECT role FROM users WHERE uid=?', project.owner_id);
      const staticOnly = owner.role !== 'admin' && !runnerHost;
      const settings = staticOnly ? staticSettings(updated.settings, updated.environment) : updated.settings;
      const environment = staticOnly ? null :
        updated.environment === undefined ? project.environment : encrypt(updated.environment);
      this.run('UPDATE projects SET branch=?, build_settings=?, environment=? WHERE id=?',
        updated.branch, JSON.stringify(settings), environment, id);
      return this.projectView(this.projectFor(user, id));
    });
  }

  enqueue(project, type, sha = null, release = null) {
    if (project.deleting) throw new HttpError(409, 'Project deletion is already queued.');
    const pending = this.one("SELECT count(*) AS total FROM jobs WHERE status='queued'").total;
    if (type !== 'delete' && pending >= 50) throw new HttpError(503, 'Deployment queue is full.');
    const id = randomUUID();
    const inputs = type === 'build' ? JSON.stringify({
      repo: project.repository, branch: project.branch, settings: JSON.parse(project.build_settings),
      environment: project.environment, installation: project.installation_id, repositoryId: project.repository_id
    }) : null;
    this.run('INSERT INTO jobs(id, project_id, type, commit_sha, release, inputs) VALUES (?, ?, ?, ?, ?, ?)',
      id, project.id, type, sha, release, inputs);
    return id;
  }

  schedule(user, projectId, action, releaseId) {
    return this.transaction(() => {
      const project = this.projectFor(user, projectId);
      if (action === 'cancel-delete') {
        const job = this.one(`UPDATE jobs SET status='failed', error='Deletion cancelled', completed_at=CURRENT_TIMESTAMP
          WHERE project_id=? AND type='delete' AND status='queued' RETURNING id`, projectId);
        if (!job) throw new HttpError(409, 'The queued deletion is no longer available to cancel.');
        this.run('UPDATE projects SET deleting=0 WHERE id=?', projectId);
        return job.id;
      }
      if (action === 'delete') {
        const job = this.enqueue(project, action);
        this.run('UPDATE projects SET deleting=1 WHERE id=?', projectId);
        this.run(`UPDATE jobs SET status='failed', inputs=NULL, error='Cancelled because the project is being deleted',
          completed_at=CURRENT_TIMESTAMP WHERE project_id=? AND status='queued' AND id<>?`, projectId, job);
        return job;
      }
      if (action === 'rollback') {
        const release = this.one("SELECT commit_sha FROM jobs WHERE release=? AND project_id=? AND type='build' AND status='ready'",
          releaseId, projectId);
        if (!release) throw new HttpError(404, 'Release not found.');
        return this.enqueue(project, action, release.commit_sha, releaseId);
      }
      if (action === 'build' && !project.deleting) {
        if (!project.repository) throw new HttpError(409, 'Upload a new version to update this project.');
        const pending = this.pendingBuild(projectId);
        if (pending) return pending.id;
      }
      return this.enqueue(project, action);
    });
  }

  pendingBuild(projectId) {
    return this.one(`SELECT id FROM jobs WHERE project_id=? AND type='build'
      AND status IN ('queued', 'running') ORDER BY position DESC LIMIT 1`, projectId);
  }

  history(projectId) {
    return this.all(`SELECT id, type, status, commit_sha, release, error, created_at, started_at, completed_at
      FROM jobs WHERE project_id=? ORDER BY position DESC LIMIT 100`, projectId);
  }

  recover() { this.run("UPDATE jobs SET status='queued' WHERE status='running'"); }

  claim() {
    return this.transaction(() => this.one(`UPDATE jobs SET status='running', started_at=CURRENT_TIMESTAMP
      WHERE position=(SELECT position FROM jobs WHERE status='queued' ORDER BY position LIMIT 1) RETURNING *`));
  }

  complete(job, outcome) {
    this.transaction(() => {
      if (!outcome.error && job.type === 'delete') {
        this.run('DELETE FROM projects WHERE id=?', job.project_id);
        return;
      }
      if (!outcome.error) this.run('UPDATE projects SET active_release=? WHERE id=?', outcome.release, job.project_id);
      if (outcome.error && job.type === 'delete') this.run('UPDATE projects SET deleting=0 WHERE id=?', job.project_id);
      this.run(`UPDATE jobs SET status=?, release=?, commit_sha=?, inputs=NULL, error=?, completed_at=CURRENT_TIMESTAMP WHERE id=?`,
        outcome.error ? 'failed' : 'ready', outcome.release || job.release, outcome.sha || job.commit_sha,
        outcome.error ?? null, job.id);
    });
  }

  installation(userId, id) {
    return this.one('SELECT * FROM installations WHERE uid=? AND installation_id=? AND suspended=0', userId, id);
  }

  replaceInstallations(userId, installations) {
    return this.transaction(() => {
      this.run('DELETE FROM installations WHERE uid=?', userId);
      for (const installation of installations) {
        this.run('INSERT INTO installations(uid, installation_id, account) VALUES (?, ?, ?)',
          userId, installation.id, installation.account);
        for (const repo of installation.repositories) {
          this.run('INSERT INTO installation_repositories VALUES (?, ?, ?, ?, ?, ?)',
            userId, installation.id, repo.id, repo.fullName, repo.branch, Number(repo.private));
        }
      }
    });
  }

  repositoryAccess(userId, installation, repo) {
    return this.one(`SELECT r.* FROM installation_repositories r JOIN installations i USING(uid, installation_id)
      WHERE r.uid=? AND r.full_name=? AND i.suspended=0 AND (? IS NULL OR r.installation_id=?)
      ORDER BY r.installation_id LIMIT 1`, userId, repo, installation, installation);
  }

  installationRepos(userId) {
    return this.all(`SELECT r.installation_id, repository_id, full_name, branch, private, account
      FROM installation_repositories r JOIN installations i USING(uid, installation_id)
      WHERE r.uid=? AND i.suspended=0 ORDER BY account, full_name`, userId);
  }

  recordDelivery(delivery) {
    this.run("DELETE FROM deliveries WHERE received_at < datetime('now', '-30 days')");
    return this.run('INSERT OR IGNORE INTO deliveries(id) VALUES (?)', delivery).changes;
  }

  updateInstallation(delivery, id, event, action, removed) {
    this.transaction(() => {
      if (!this.recordDelivery(delivery)) return;
      if (event === 'installation' && action === 'deleted') {
        this.run('DELETE FROM installations WHERE installation_id=?', id);
      }
      if (event === 'installation' && ['suspend', 'unsuspend'].includes(action)) {
        this.run('UPDATE installations SET suspended=? WHERE installation_id=?', Number(action === 'suspend'), id);
      }
      if (event === 'installation_repositories' && action === 'removed') {
        for (const repo of removed) {
          this.run('DELETE FROM installation_repositories WHERE installation_id=? AND repository_id=?', id, repo);
        }
      }
    });
  }

  recordPush(delivery, event) {
    return this.transaction(() => {
      if (!this.recordDelivery(delivery)) return { duplicate: true, queued: 0 };
      const projects = this.all(`SELECT p.* FROM projects p JOIN users u ON p.owner_id=u.uid
        WHERE branch=? AND p.deleting=0 AND u.disabled=0 AND
          ((p.installation_id IS NULL AND p.repository=? AND ? IS NULL) OR
           (p.installation_id=? AND p.repository_id=? AND EXISTS (SELECT 1 FROM installations i
            JOIN installation_repositories r USING(uid, installation_id) WHERE i.uid=p.owner_id
            AND i.installation_id=p.installation_id AND i.suspended=0 AND r.repository_id=p.repository_id)))`,
      event.branch, event.repo, event.installation, event.installation, event.repositoryId);
      for (const project of projects) this.enqueue(project, 'build', event.sha);
      return { duplicate: false, queued: projects.length };
    });
  }
}

module.exports = { Store, sessionSeconds, decrypt };
