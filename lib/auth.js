'use strict';

const { importX509, jwtVerify } = require('jose');
const { firebaseProject } = require('./config');

const certUrl = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';
const issuedAtClockTolerance = 10;
let cache;
let pending;

async function fetchCertificates() {
  const response = await fetch(certUrl, { signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!response.ok) throw new Error('Google signing certificates unavailable');
  const certs = await response.json();
  const keys = new Map(await Promise.all(Object.entries(certs).map(async ([kid, cert]) => [kid, await importX509(cert, 'RS256')])));
  if (!keys.size) throw new Error('Google did not supply signing certificates');
  const age = Number(response.headers.get('age') || 0);
  const ttl = Number(response.headers.get('cache-control')?.match(/(?:^|[,\s])max-age=(\d+)/i)?.[1] ?? 60);
  const expires = Date.now() + Math.max(0, Math.min(ttl - age, 86400)) * 1000;
  cache = { keys, expires };
  return cache;
}

async function googleSigningKey(kid) {
  if (!cache || cache.expires <= Date.now()) {
    pending ??= fetchCertificates().finally(() => { pending = undefined; });
    return (await pending).keys.get(kid);
  }
  return cache.keys.get(kid);
}

function tokenVerifier(getKey = googleSigningKey) {
  return async token => {
    const { payload } = await jwtVerify(token, async ({ kid, alg }) => {
      if (alg !== 'RS256' || !/^[a-zA-Z0-9_-]{1,128}$/.test(kid || '')) throw new Error('Invalid Firebase JWT header');
      const key = await getKey(kid);
      if (!key) throw new Error('Unknown Firebase signing key');
      return key;
    }, {
      algorithms: ['RS256'], issuer: `https://securetoken.google.com/${firebaseProject}`, audience: firebaseProject,
      requiredClaims: ['iss', 'aud', 'exp', 'iat', 'sub', 'auth_time']
    });
    const now = Math.floor(Date.now() / 1000);
    if (payload.aud !== firebaseProject || typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128 ||
        !Number.isInteger(payload.iat) || payload.iat > now + issuedAtClockTolerance ||
        !Number.isInteger(payload.auth_time) || payload.auth_time > payload.iat) {
      throw new Error('Invalid Firebase JWT claims');
    }
    return { ...payload, uid: payload.sub };
  };
}

module.exports = { tokenVerifier };
