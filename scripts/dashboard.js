const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');

initializeApp({ projectId: 'phonecel-ddf95' });

const BASE = path.join(process.env.HOME, 'phonecel');
const DOMAIN = 'imnowhereinthe.space';
const ORIGIN = `https://panel.${DOMAIN}`;
const PASSWORD = fs.readFileSync(
  path.join(BASE, 'secrets/dashboard-password'), 'utf8'
).trim();

const jobs = new Map();
let busy = false;

function equal(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function authenticated(req) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Basic ')) return false;
  try {
    const value = Buffer.from(header.slice(6), 'base64')
      .toString('utf8');
    const colon = value.indexOf(':');
    if (colon < 0) return false;
    return equal(value.slice(colon + 1), PASSWORD);
  } catch {
    return false;
  }
}

function json(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function page() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PhoneCel Dashboard</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#090b11;color:#e8ebf2;
font-family:system-ui,-apple-system,sans-serif}
main{max-width:850px;margin:auto;padding:35px 20px}
header{display:flex;align-items:center;justify-content:space-between;
border-bottom:1px solid #272b38;padding-bottom:22px;margin-bottom:30px}
h1{font-size:28px;margin:0;letter-spacing:-1px}
h2{font-size:18px;margin:0 0 20px}
small,.muted{color:#9298a7}
.brand{font-weight:800;font-size:24px}
.brand span{color:#8c9bff}
.card{background:#141722;border:1px solid #2a3040;border-radius:16px;
padding:24px;margin-bottom:22px}
label{display:block;font-size:13px;color:#b3b9c7;margin:17px 0 7px}
input{width:100%;background:#090b11;color:#fff;border:1px solid #343b4f;
border-radius:8px;padding:13px;font-size:14px}
input:focus{outline:2px solid #7889ff}
button{background:#7788ff;color:white;border:0;border-radius:9px;
padding:13px 20px;font-weight:700;cursor:pointer;margin-top:20px}
button:disabled{opacity:.5;cursor:wait}
a{color:#a5b1ff}
.project{padding:15px 0;border-top:1px solid #2a3040;
display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
.project:first-child{border:0}
.status{color:#8ae0ae}
pre{background:#090b11;padding:16px;border-radius:8px;
overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;
font-size:12px;max-height:260px}
#message{margin-top:15px;color:#a9bbff}
</style>
</head>
<body>
<main>
<header>
<div class="brand">Phone<span>Cel</span></div>
<small>Android-powered cloud</small>
</header>

<h1>Deploy a project</h1>
<p class="muted">Connect a trusted public GitHub repository and deploy it on your phone.</p>

<section class="card">
<h2>New deployment</h2>
<form id="deployForm">
<label>Project name</label>
<input name="name" id="name" required pattern="[a-z0-9]+(-[a-z0-9]+)*"
placeholder="my-portfolio" maxlength="40">
<label>GitHub repository URL</label>
<input name="url" id="url" required
placeholder="https://github.com/username/repository">
<label>Branch</label>
<input name="branch" id="branch" value="main" required>
<button id="deployButton">Deploy project</button>
</form>
<div id="message"></div>
</section>

<section class="card">
<h2>Deployment activity</h2>
<div id="activity" class="muted">No deployment started in this session.</div>
<pre id="logs" hidden></pre>
</section>

<section class="card">
<h2>Live projects</h2>
<div id="projects" class="muted">Loading projects...</div>
</section>
</main>
<script>
const form=document.getElementById('deployForm');
const button=document.getElementById('deployButton');
const message=document.getElementById('message');
const activity=document.getElementById('activity');
const logs=document.getElementById('logs');
const projects=document.getElementById('projects');
let activeJob=null;

async function refresh(){
 try{
  const response=await fetch('/api/status');
  const data=await response.json();

  projects.replaceChildren();
  if(!data.projects.length) projects.textContent='No projects deployed yet.';

  for(const p of data.projects){
   const row=document.createElement('div');
   row.className='project';
   const name=document.createElement('strong');
   name.textContent=p;
   const link=document.createElement('a');
   link.href='https://'+p+'.imnowhereinthe.space';
   link.target='_blank';
   link.rel='noopener noreferrer';
   link.textContent='Visit site ↗';
   row.append(name,link);
   projects.append(row);
  }

  if(activeJob && data.jobs[activeJob]){
   const job=data.jobs[activeJob];
   activity.textContent=job.name+' — '+job.status;
   logs.hidden=false;
   logs.textContent=job.output;
   if(job.status!=='building'){
    button.disabled=false;
    activeJob=null;
   }
  }
 }catch(e){
  activity.textContent='Could not load deployment status';
 }
}

form.addEventListener('submit',async e=>{
 e.preventDefault();
 button.disabled=true;
 message.textContent='Starting deployment...';
 const payload=Object.fromEntries(new FormData(form));

 try{
  const response=await fetch('/api/deploy',{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify(payload)
  });
  const result=await response.json();
  if(!response.ok) throw Error(result.error);
  activeJob=result.id;
  message.textContent='Deployment started. Building on your phone.';
 }catch(err){
  message.textContent=err.message;
  button.disabled=false;
 }
 await refresh();
});

refresh();
setInterval(refresh,2000);
</script>
</body>
</html>`;
}

function listProjects() {
  const dir = path.join(BASE, 'live');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name =>
    /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) &&
    fs.existsSync(path.join(dir, name, 'index.html'))
  );
}

function startDeploy(data) {
  busy = true;
  const id = crypto.randomUUID();
  const job = {
    name: data.name, status: 'building',
    output: '', url: `https://${data.name}.${DOMAIN}`
  };
  jobs.set(id, job);

  // Maintain a bounded in-memory history.
  if (jobs.size > 30) jobs.delete(jobs.keys().next().value);

  const logPath = path.join(BASE, 'logs', 'dashboard-deployments.log');
  const log = fs.createWriteStream(logPath, { flags: 'a' });
  log.write(`\n=== ${new Date().toISOString()} ${data.name} ===\n`);

  const child = spawn(
    path.join(BASE, 'scripts/deploy.sh'),
    [data.name, data.url, data.branch],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => {
      const text = chunk.toString('utf8');
      log.write(text);
      job.output = (job.output + text).slice(-12000);
    });
  }

  child.on('error', err => {
    job.output += '\n' + err.message;
    log.write('\n' + err.message);
  });

  child.on('close', code => {
    job.status = code === 0 ? 'deployed' : 'failed';
    job.output += `\nProcess exited with code ${code}\n`;
    log.write(`\nExit code: ${code}\n`);
    log.end();
    busy = false;
  });

  return id;
}

const server = http.createServer((req,res)=>{
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Referrer-Policy','no-referrer');


  const pathname = new URL(req.url, 'http://localhost').pathname;

  // Public Google login page
  if (req.method === 'GET' && pathname === '/login') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store'
    });
    return res.end(
      fs.readFileSync(path.join(BASE, 'login.html'))
    );
  }

  // Verify the Firebase token on the backend
  if (req.method === 'GET' && pathname === '/api/me') {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) {
      return json(res, 401, { error: 'Login required' });
    }

    getAuth().verifyIdToken(header.slice(7))
      .then(user => json(res, 200, {
        uid: user.uid,
        email: user.email,
        name: user.name || '',
        authenticated: true
      }))
      .catch(() => json(res, 401, {
        error: 'Invalid or expired Firebase token'
      }));
    return;
  }

  if (!authenticated(req)) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="PhoneCel Dashboard"',
      'Cache-Control':'no-store'
    });
    return res.end('Authentication required');
  }

  if(req.method==='GET' && req.url==='/'){
    res.writeHead(200, {
      'Content-Type':'text/html; charset=utf-8',
      'Cache-Control':'no-store'
    });
    return res.end(page());
  }

  if(req.method==='GET' && req.url==='/api/status'){
    return json(res,200,{
      projects:listProjects(),
      jobs:Object.fromEntries(jobs),
      busy
    });
  }

  if(req.method==='POST' && req.url==='/api/deploy'){
    if(req.headers.origin!==ORIGIN)
      return json(res,403,{error:'Invalid request origin'});

    if(!String(req.headers['content-type']||'')
       .startsWith('application/json'))
      return json(res,415,{error:'Expected JSON'});

    if(busy)
      return json(res,409,{error:'Another deployment is running'});

    let body='';
    req.on('data',chunk=>{
      body+=chunk;
      if(body.length>8192) req.destroy();
    });

    req.on('end',()=>{
      let data;
      try{data=JSON.parse(body)}
      catch{return json(res,400,{error:'Invalid JSON'})}

      const name=data.name;
      const url=data.url;
      const branch=data.branch;

      if(typeof name!=='string' ||
         !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) ||
         name.length>40 ||
         ['phone','hooks','panel','www'].includes(name))
        return json(res,400,{error:'Invalid or reserved project name'});

      if(typeof url!=='string' ||
         !/^https:\/\/github\.com\/[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+(?:\.git)?$/.test(url))
        return json(res,400,{error:'Enter a public GitHub repository URL'});

      if(typeof branch!=='string' ||
         !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(branch) ||
         branch.includes('..') || branch.includes('//') ||
         branch.length>100)
        return json(res,400,{error:'Invalid branch name'});

      const id=startDeploy(data);
      return json(res,202,{id});
    });
    return;
  }

  json(res,404,{error:'Not found'});
});

server.listen(3002,'127.0.0.1',()=>{
  console.log('PhoneCel dashboard listening on 127.0.0.1:3002');
});
