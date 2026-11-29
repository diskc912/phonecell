import { openUpload, setupUpload } from './upload.js';

const $ = id => document.getElementById(id);
const form = $('project-form');
const dialog = $('project-dialog');
const names = { queued: 'Queued', running: 'Running', ready: 'Ready', failed: 'Failed' };
const actions = { build: 'Build', rollback: 'Rollback', delete: 'Delete' };
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
let me;
let repositories = [];
let selected;
let chosenLog;
let editing;
let lastProjects;
let lastHistory;
let lastLog;
let deployments = [];
let submittingAction = false;
let activeView = 'projects';

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function button(value, action, className) {
  const node = element('button', value, className);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function notice(message = '', error = false) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
  $('notice').dataset.error = error;
}

function feedback(message = '', error = false) {
  $('form-status').textContent = message;
  $('form-status').dataset.error = error;
}

async function api(path, method = 'GET', body) {
  const response = await fetch(path, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  });
  const data = await response.json();
  if (response.status === 401) location.replace('/login');
  if (!response.ok) throw Object.assign(new Error(data.error || 'Request failed.'), { status: response.status });
  return data;
}

function view(id) {
  activeView = id;
  for (const name of ['projects', 'project', 'settings']) $(`${name}-view`).hidden = name !== id;
  for (const tab of document.querySelectorAll('nav [data-view]')) {
    if (tab.dataset.view === id || (id === 'project' && tab.dataset.view === 'projects')) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
}

function status(code, title) {
  const node = element('span', title || names[code] || 'Awaiting a build', 'status');
  node.dataset.status = code || '';
  return node;
}

function wasCancelled(job) {
  return job.error === 'Deletion cancelled' || job.error === 'Cancelled because the project is being deleted';
}

function renderList(projects) {
  const next = JSON.stringify(projects);
  if (next === lastProjects) return;
  lastProjects = next;
  $('total').textContent = projects.length;
  $('live').textContent = projects.filter(project => project.activeRelease).length;
  $('building').textContent = projects.filter(project => ['queued', 'running'].includes(project.latest?.status)).length;
  const cards = projects.map(project => {
    const card = element('article', '', 'project-card');
    const name = button(project.name, () => openProject(project.id), 'title-button');
    const foot = element('div', '', 'card-foot');
    const code = project.latest?.status ?? '';
    foot.append(status(code, project.deleting ? 'Deletion queued' : undefined));
    if (project.activeRelease) {
      const link = element('a', 'Visit site ↗');
      link.href = project.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      foot.append(link);
    }
    const source = project.source === 'upload' ? 'File upload' : project.repository;
    const summary = me.role === 'admin' ? `${source} · ${project.ownerName}` : source;
    card.append(name, element('p', summary, 'muted'), foot);
    return card;
  });
  if (!cards.length) cards.push(element('p', 'No projects yet.', 'empty'));
  $('project-list').replaceChildren(...cards);
}

async function loadProjects() {
  renderList((await api('/api/projects')).projects);
}

async function openProject(id) {
  chosenLog = null;
  lastHistory = null;
  notice();
  try {
    const response = await api(`/api/projects/${id}`);
    view('project');
    selected = response.project;
    renderProject(response);
    loadLog().catch(error => notice(error.message, true));
  } catch (error) { notice(error.message, true); }
}

function updateProjectActions() {
  const building = deployments.some(item => item.type === 'build' && ['queued', 'running'].includes(item.status));
  $('redeploy').disabled = submittingAction || selected.deleting || building;
  $('delete-project').disabled = submittingAction;
  $('cancel-delete').disabled = submittingAction;
  $('cancel-delete').hidden = !deployments.some(item => item.type === 'delete' && item.status === 'queued');
}

function renderProject({ project, deployments: history }) {
  selected = project;
  deployments = history;
  $('project-title').textContent = project.name;
  const uploaded = project.source === 'upload';
  $('project-source').textContent = [uploaded ? 'File upload' : project.repository, project.branch,
    me.role === 'admin' ? project.ownerName : ''].filter(Boolean).join(' · ');
  $('visit').href = project.url;
  $('visit').hidden = !project.activeRelease;
  $('redeploy').hidden = false;
  $('redeploy').textContent = uploaded ? 'Upload new version' : 'Redeploy';
  $('edit-project').hidden = uploaded;
  $('log-title').textContent = uploaded ? 'Deployment log' : 'Build log';
  updateProjectActions();
  $('project-actions').hidden = project.deleting;
  $('active-release').textContent = project.activeRelease ? `Live release ${project.activeRelease}` : 'No live release';
  if (!chosenLog) chosenLog = deployments.find(item => !wasCancelled(item))?.id || deployments[0]?.id;
  const marker = JSON.stringify([project.activeRelease, project.deleting, deployments, chosenLog]);
  if (marker === lastHistory) return;
  lastHistory = marker;
  const rows = deployments.map(deployment => {
    const row = element('article', '', 'deployment');
    const summary = element('div');
    const timestamp = new Date(deployment.created_at.replace(' ', 'T') + 'Z');
    const details = [deployment.commit_sha?.slice(0, 12), date.format(timestamp)].filter(Boolean).join(' · ');
    const label = wasCancelled(deployment) ? 'Cancelled' : undefined;
    const action = uploaded && deployment.type === 'build' ? 'Upload' : actions[deployment.type];
    summary.append(element('strong', action), element('p', details), status(deployment.status, label));
    if (deployment.error) summary.append(element('p', deployment.error));
    const controls = element('div', '', 'actions');
    const log = button('Logs', async () => {
      chosenLog = deployment.id;
      renderProject({ project: selected, deployments: history });
      await loadLog().catch(error => notice(error.message, true));
    });
    log.setAttribute('aria-pressed', chosenLog === deployment.id);
    controls.append(log);
    if (!project.deleting && deployment.type === 'build' && deployment.status === 'ready' &&
        deployment.release && deployment.release !== project.activeRelease) {
      controls.append(button('Rollback', () => confirmAction('rollback', deployment.release)));
    }
    row.append(summary, controls);
    return row;
  });
  $('deployments').replaceChildren(...(rows.length ? rows : [element('p', 'No deployments yet.', 'muted')]));
}

async function loadLog() {
  if (!selected || !chosenLog) {
    $('logs').textContent = 'Select a deployment to view its logs.';
    return;
  }
  const id = chosenLog;
  const projectId = selected.id;
  const state = deployments.find(item => item.id === id)?.status;
  const finished = state === 'ready' || state === 'failed';
  const key = `${id}:${state}`;
  if (finished && lastLog === key) return;
  const { log } = await api(`/api/projects/${projectId}/jobs/${id}/log`);
  if (id === chosenLog && activeView === 'project' && selected?.id === projectId &&
      deployments.find(item => item.id === id)?.status === state) {
    lastLog = key;
    $('logs').textContent = log || 'No output recorded yet.';
  }
}

async function refreshProject() {
  if (!selected) return;
  const id = selected.id;
  try {
    const result = await api(`/api/projects/${id}`);
    if (selected?.id !== id || activeView !== 'project') return;
    renderProject(result);
    loadLog().catch(error => notice(error.message, true));
  } catch (error) {
    if (error.status !== 404 || selected?.id !== id) throw error;
    selected = null;
    view('projects');
    notice('Project deleted.');
    await loadProjects();
  }
}

async function schedule(action, release) {
  if (!selected || submittingAction) return;
  submittingAction = true;
  updateProjectActions();
  try {
    await api(`/api/projects/${selected.id}/actions`, 'POST', { action, release });
    chosenLog = null;
    notice(action === 'cancel-delete' ? 'Deletion cancelled.' : `${actions[action]} queued.`);
    await refreshProject();
  } catch (error) { notice(error.message, true); }
  finally {
    submittingAction = false;
    if (selected) updateProjectActions();
  }
}

function confirmAction(action, release) {
  const confirm = $('confirm-dialog');
  $('confirm-title').textContent = action === 'delete' ? `Delete ${selected.name}?` : 'Activate this release?';
  $('confirm-text').textContent = action === 'delete' ? 'This removes the project, its hosted site, and its deployment history.' :
    'The selected release will become the live site.';
  $('confirm-submit').textContent = action === 'delete' ? 'Delete project' : 'Roll back';
  confirm.returnValue = '';
  confirm.addEventListener('close', () => {
    if (confirm.returnValue === 'accept') schedule(action, release);
  }, { once: true });
  confirm.showModal();
}

function renderRepositories(available) {
  repositories = available;
  const select = $('install-repos');
  const options = repositories.map((repo, index) => {
    const option = element('option', `${repo.full_name}${repo.private ? ' · Private' : ''}`);
    option.value = String(index);
    return option;
  });
  const first = element('option', 'Paste a repository URL');
  first.value = '';
  select.replaceChildren(first, ...options);
  select.hidden = $('install-label').hidden = !repositories.length;
  $('github-status').textContent = !me.github ? 'Paste a public GitHub repository URL to deploy.' :
    repositories.length ? `${repositories.length} authorized ${repositories.length === 1 ? 'repository' : 'repositories'}` : 'No GitHub installation connected.';
}

function edit(project) {
  editing = project || null;
  form.reset();
  feedback();
  $('form-title').textContent = editing ? 'Edit project settings' : 'New project';
  $('submit-project').textContent = editing ? 'Save settings' : 'Create deployment';
  $('source-fields').hidden = Boolean(editing);
  $('project-name-field').hidden = Boolean(editing);
  $('replace-environment').hidden = !editing;
  const staticOnly = editing ? editing.staticOnly : me.staticOnly;
  $('static-hint').hidden = !staticOnly;
  $('environment-fields').hidden = $('build-fields').hidden = staticOnly;
  for (const field of form.querySelectorAll('#environment-fields textarea, #build-fields input, #build-fields select')) {
    field.disabled = staticOnly;
  }
  $('deployment-options').open = Boolean(editing);
  $('repository').disabled = $('project-name').disabled = Boolean(editing);
  $('detect').hidden = Boolean(editing);
  if (editing) {
    form.elements.branch.value = editing.branch;
    for (const [key, value] of Object.entries(editing.settings)) form.elements[key].value = value;
  }
  dialog.showModal();
}

function inputs() {
  const raw = Object.fromEntries(new FormData(form));
  const installation = $('install-repos').value && repositories[Number($('install-repos').value)]?.installation_id;
  raw.installation = installation || null;
  const environment = Object.create(null);
  for (const line of (raw.environment || '').split(/\r?\n/).filter(line => line.trim())) {
    const part = line.indexOf('=');
    if (part <= 0) throw new Error('Enter each environment variable as KEY=value.');
    const name = line.slice(0, part).trim();
    if (Object.hasOwn(environment, name)) throw new Error(`Duplicate environment variable ${name}.`);
    environment[name] = line.slice(part + 1);
  }
  delete raw.environment;
  if (!editing || $('replace-env').checked || Object.keys(environment).length) raw.environment = environment;
  return raw;
}

$('install-repos').addEventListener('change', event => {
  if (!event.target.value) return;
  const repo = repositories[Number(event.target.value)];
  $('repository').value = `https://github.com/${repo.full_name}`;
});
$('repository').addEventListener('input', () => { $('install-repos').value = ''; });
$('detect').addEventListener('click', async event => {
  if (!$('repository').reportValidity() || !$('branch').reportValidity()) return;
  event.currentTarget.disabled = true;
  try {
    const raw = inputs();
    const result = await api('/api/repository/detect', 'POST', raw);
    if (result.framework === 'unknown') { feedback('Choose a supported static build configuration.'); return; }
    $('framework').value = result.framework;
    $('root-directory').value = result.rootDirectory || '';
    $('output').value = result.output;
    feedback('Framework detected.');
  } catch (error) { feedback(error.message, true); }
  finally { $('detect').disabled = false; }
});
form.addEventListener('submit', async event => {
  event.preventDefault();
  $('submit-project').disabled = true;
  try {
    const response = await api(editing ? `/api/projects/${editing.id}` : '/api/projects', editing ? 'PATCH' : 'POST', inputs());
    dialog.close();
    await openProject(response.project.id);
    notice(editing ? 'Project settings saved.' : 'Build queued.');
  } catch (error) { feedback(error.message, true); }
  finally { $('submit-project').disabled = false; }
});

for (const control of document.querySelectorAll('[data-view]')) {
  control.addEventListener('click', () => {
    view(control.dataset.view);
    notice();
    if (activeView === 'projects') loadProjects().catch(error => notice(error.message, true));
  });
}
$('new-project').addEventListener('click', () => edit());
$('upload-site').addEventListener('click', () => openUpload());
setupUpload(async id => {
  await openProject(id);
  if (selected?.id === id && !selected.activeRelease) notice('Deployment queued.');
});
$('close-project').addEventListener('click', () => dialog.close());
$('edit-project').addEventListener('click', () => edit(selected));
$('redeploy').addEventListener('click', () => {
  if (selected.source === 'upload') openUpload(selected);
  else schedule('build');
});
$('cancel-delete').addEventListener('click', () => schedule('cancel-delete'));
$('delete-project').addEventListener('click', () => confirmAction('delete'));
$('sign-out').addEventListener('click', async () => {
  try { await api('/api/session', 'DELETE'); location.replace('/login'); }
  catch (error) { notice(error.message, true); }
});
$('github-connect').addEventListener('click', async () => {
  try { location.assign((await api('/api/github/connect', 'POST', {})).url); }
  catch (error) { notice(error.message, true); }
});

async function start() {
  const initial = await api('/api/bootstrap');
  me = initial.account;
  $('new-project').hidden = false;
  $('upload-site').hidden = false;
  $('account-initial').textContent = me.name.trim().charAt(0).toUpperCase() || '?';
  $('settings-name').textContent = me.name;
  $('settings-email').textContent = me.email;
  $('settings-role').textContent = me.role === 'admin' ? 'Administrator' : 'Member';
  $('github-actions').hidden = !me.github;
  if (me.github) $('github-install').href = me.github.installUrl;
  renderList(initial.projects);
  renderRepositories(initial.repositories);
  const githubStatus = new URL(location.href).searchParams.get('github');
  if (githubStatus) {
    view('settings');
    notice(githubStatus === 'connected' ? 'GitHub account connected.' : 'GitHub connection failed. Check your installation and try again.', githubStatus !== 'connected');
    history.replaceState({}, '', '/');
  }
  let polling = false;
  setInterval(async () => {
    if (polling || document.hidden || dialog.open) return;
    polling = true;
    try {
      if (activeView === 'project') await refreshProject();
      else if (activeView === 'projects') await loadProjects();
    } catch (error) { notice(error.message, true); }
    finally { polling = false; }
  }, 3000);
}
start().catch(error => notice(error.message, true));
