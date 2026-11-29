'use strict';

const { HttpError, origin } = require('./config');

function headers(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}

const json = (res, status, data) => send(res, status, JSON.stringify(data), 'application/json; charset=utf-8');

function redirect(res, location) {
  res.writeHead(303, { Location: location });
  res.end();
}

function cookie(req, name) {
  const raw = String(req.headers.cookie || '').split(';').find(part => part.trim().startsWith(`${name}=`));
  return raw?.trim().slice(name.length + 1) || '';
}

function setCookie(res, name, value, maxAge) {
  const secure = origin.startsWith('https:') ? '; Secure' : '';
  res.appendHeader('Set-Cookie', `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}

function requireOrigin(req) {
  if (req.headers.origin !== origin) throw new HttpError(403, 'Request origin was denied.');
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    if (Number(req.headers['content-length']) > limit) {
      req.resume();
      return reject(new HttpError(413, 'Request body is too large.'));
    }
    const receive = chunk => {
      bytes += chunk.length;
      if (bytes > limit) {
        req.removeListener('data', receive);
        clearTimeout(timer);
        return reject(new HttpError(413, 'Request body is too large.'));
      }
      chunks.push(chunk);
    };
    const timer = setTimeout(() => {
      req.removeListener('data', receive);
      reject(new HttpError(408, 'Request body took too long to arrive.'));
    }, 15000);
    req.on('data', receive);
    req.once('end', () => { clearTimeout(timer); resolve(Buffer.concat(chunks)); });
    req.once('aborted', () => { clearTimeout(timer); reject(new HttpError(400, 'Request was interrupted.')); });
    req.once('error', error => { clearTimeout(timer); reject(error); });
  });
}

async function payload(req) {
  if (!/^application\/json\s*(?:;|$)/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Send a JSON request.');
  const body = await readBody(req, 32768);
  let data;
  try { data = JSON.parse(body); } catch { throw new HttpError(400, 'Invalid JSON.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, 'Send a JSON object.');
  return data;
}

function errors(res, error) {
  if (res.destroyed || res.writableEnded) return;
  if (error instanceof HttpError) return json(res, error.status, { error: error.message });
  console.error('MiniCloud request failed', error.code || error.name);
  return json(res, 500, { error: 'MiniCloud could not complete the request.' });
}

function rateLimit() {
  const states = new Map();
  return (req, bucket, limit) => {
    const forwarded = req.headers['cf-connecting-ip'];
    const address = typeof forwarded === 'string' && /^[a-f0-9.:]{1,64}$/i.test(forwarded) ? forwarded : req.socket.remoteAddress;
    const key = `${bucket}:${address}`;
    const now = Date.now();
    if (states.size > 4096) {
      for (const [entry, state] of states) if (state.until <= now) states.delete(entry);
      if (states.size > 4096) states.delete(states.keys().next().value);
    }
    let state = states.get(key);
    if (!state || state.until <= now) states.set(key, state = { until: now + 60000, count: 0 });
    if (++state.count > limit) throw new HttpError(429, 'Too many requests. Try again in a minute.');
  };
}

module.exports = { headers, send, json, redirect, cookie, setCookie, requireOrigin, readBody, payload, errors, rateLimit };
