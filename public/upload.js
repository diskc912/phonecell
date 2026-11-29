const $ = id => document.getElementById(id);
const dialog = $('upload-dialog');
const dropzone = $('upload-dropzone');
const form = $('upload-form');
const folder = $('upload-folder');
const html = $('upload-html');
const name = $('upload-name');
const submit = $('submit-upload');
let project;
let files = [];
let uploading = false;
let selection = 0;

function feedback(message, error = false) {
  const status = $('upload-status');
  status.textContent = message;
  status.dataset.error = error;
}

function htmlFile(file) {
  if (!/\.html?$/i.test(file.name)) throw new Error('Choose an HTML file or a folder containing index.html.');
  return { label: file.name.replace(/\.html?$/i, ''), files: [['index.html', file]] };
}

async function scan(entry, prefix, result) {
  const reader = entry.createReader();
  for (;;) {
    const entries = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
    if (!entries.length) return;
    for (const child of entries) {
      const filename = prefix + child.name;
      if (child.isDirectory) {
        if (child.name.startsWith('.') || /^node_modules$/i.test(child.name)) {
          throw new Error('Choose a published site folder without hidden folders or node_modules.');
        }
        await scan(child, `${filename}/`, result);
      } else {
        if (result.length >= 16000) throw new Error('Uploads can contain up to 16,000 files.');
        const file = await new Promise((resolve, reject) => child.file(resolve, reject));
        result.push([filename, file]);
      }
    }
  }
}

async function fromDrop(data) {
  const items = [...data.items].filter(item => item.kind === 'file');
  const selectedFiles = [...data.files];
  if (items.length > 1 || selectedFiles.length > 1) throw new Error('Drop one folder or one HTML file at a time.');
  const item = items[0];
  const entry = (item?.getAsEntry || item?.webkitGetAsEntry)?.call(item);
  if (!entry?.isDirectory) {
    if (selectedFiles.length === 1) return htmlFile(selectedFiles[0]);
    throw new Error('Use Choose folder or Choose HTML file to select your site.');
  }
  const result = [];
  await scan(entry, '', result);
  return { label: entry.name, files: result };
}

async function select(read) {
  const version = ++selection;
  files = [];
  submit.disabled = true;
  feedback('Reading files…');
  try {
    const result = await read();
    if (version !== selection) return;
    if (result.files.length > 16000) throw new Error('Uploads can contain up to 16,000 files.');
    if (!result.files.some(([filename, file]) => filename === 'index.html' && file.size)) {
      throw new Error('Choose a folder with a nonempty index.html at its root.');
    }
    const size = result.files.reduce((total, [, file]) => total + file.size, 0);
    if (size > 99_000_000) throw new Error('Site files must total 99 MB or less.');
    const slug = result.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40).replace(/^-|-$/g, '');
    if (!project && !name.value) name.value = slug && slug !== 'index' ? slug : 'my-site';
    files = result.files;
    submit.disabled = false;
    feedback(`${result.label} · ${files.length} ${files.length === 1 ? 'file' : 'files'}`);
  } catch (error) {
    if (version === selection) feedback(error.message || 'Could not read the selected files.', true);
  }
}

function sendUpload() {
  const body = new Blob([JSON.stringify(files.map(([filename, file]) => [filename, file.size])) + '\n',
    ...files.map(([, file]) => file)], { type: 'application/octet-stream' });
  const route = project ? `/api/projects/${project.id}/upload` : `/api/uploads?name=${encodeURIComponent(name.value)}`;
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('POST', route);
    request.responseType = 'json';
    request.timeout = 330000;
    request.upload.addEventListener('progress', event => {
      if (event.lengthComputable) feedback(`Uploading… ${Math.floor(100 * event.loaded / event.total)}%`);
    });
    request.upload.addEventListener('load', () => feedback('Checking uploaded files…'));
    request.addEventListener('load', () => {
      if (request.status === 401) location.replace('/login');
      if (request.status === 202) resolve(request.response);
      else reject(new Error(request.response?.error || (request.status === 413 ? 'The upload is too large.' : 'Upload failed. Try again.')));
    });
    request.addEventListener('error', () => reject(new Error('Connection lost during upload. Try again.')));
    request.addEventListener('timeout', () => reject(new Error('Upload timed out. Try again.')));
    request.send(body);
  });
}

export function openUpload(target) {
  selection++;
  project = target;
  files = [];
  form.reset();
  dropzone.dataset.dragging = false;
  $('upload-title').textContent = target ? 'Upload new version' : 'Upload site';
  $('upload-name-field').hidden = Boolean(target);
  name.disabled = Boolean(target);
  submit.disabled = true;
  feedback('');
  dialog.showModal();
}

export function setupUpload(onUploaded) {
  $('pick-folder').addEventListener('click', () => folder.click());
  $('pick-html').addEventListener('click', () => html.click());
  $('close-upload').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', event => { if (uploading) event.preventDefault(); });
  folder.addEventListener('change', () => {
    const entries = [...folder.files];
    folder.value = '';
    if (entries.length) select(() => ({
      label: entries[0].webkitRelativePath.split('/')[0],
      files: entries.map(file => [file.webkitRelativePath.replace(/^[^/]+\//, ''), file])
    }));
  });
  html.addEventListener('change', () => {
    const file = html.files[0];
    html.value = '';
    if (file) select(() => htmlFile(file));
  });
  dialog.addEventListener('dragover', event => event.preventDefault());
  dialog.addEventListener('drop', event => event.preventDefault());
  dropzone.addEventListener('dragover', () => { if (!uploading) dropzone.dataset.dragging = true; });
  dropzone.addEventListener('dragleave', event => {
    if (!dropzone.contains(event.relatedTarget)) dropzone.dataset.dragging = false;
  });
  dropzone.addEventListener('drop', event => {
    dropzone.dataset.dragging = false;
    if (!uploading) select(() => fromDrop(event.dataTransfer));
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (uploading || !files.length) return;
    const controls = [submit, $('close-upload'), $('pick-folder'), $('pick-html')];
    uploading = true;
    name.disabled = true;
    for (const control of controls) control.disabled = true;
    feedback('Uploading…');
    let response;
    try { response = await sendUpload(); }
    catch (error) { feedback(error.message, true); }
    finally {
      uploading = false;
      name.disabled = Boolean(project);
      for (const control of controls) control.disabled = false;
    }
    if (response) {
      dialog.close();
      files = [];
      onUploaded(response.project.id);
    }
  });
}
