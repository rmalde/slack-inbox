'use strict';

// Identity on every request: Cloud Run's IAP signs each request it lets
// through (x-goog-iap-jwt-assertion, ES256). We verify the signature, issuer and
// audience ourselves and allow only the emails in INBOX_ALLOWED_EMAILS (Ronak,
// plus the service accounts agents call the API with). Never trusts unsigned
// x-goog-authenticated-user-email headers.
//
// Browser writes must also come from our own origin and carry `x-inbox: 1`
// (a non-simple header, so no cross-site form or fetch can send it).

const { OAuth2Client } = require('google-auth-library');

const ISSUER = 'https://cloud.google.com/iap';
const KEYS_URL = 'https://www.gstatic.com/iap/verify/public_key';

const sameHost = (origin, host) => {
  try { return !!host && new URL(origin).host === host; } catch { return false; }
};

function createAuth({ audience, allowedEmails, origins, devBypass = false }) {
  const allowed = new Set(allowedEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const client = new OAuth2Client();
  let keys = null;
  let keysAt = 0;

  async function publicKeys(force) {
    if (keys && !force && Date.now() - keysAt < 3600e3) return keys;
    const res = await fetch(KEYS_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('IAP keys unavailable');
    keys = await res.json();
    keysAt = Date.now();
    return keys;
  }

  return async function authenticate(req) {
    const write = !['GET', 'HEAD'].includes(req.method);
    const origin = req.headers.origin;
    if (origin !== undefined && !origins.includes(origin) && !sameHost(origin, req.headers.host)) return { ok: false, status: 403, error: 'ORIGIN_REJECTED' };
    if (write && req.headers['x-inbox'] !== '1') return { ok: false, status: 403, error: 'WRITE_HEADER_REQUIRED' };
    if (devBypass) return { ok: true, email: 'dev@localhost' };
    const token = req.headers['x-goog-iap-jwt-assertion'];
    if (typeof token !== 'string' || token.length > 16384) return { ok: false, status: 401, error: 'IAP_REQUIRED' };
    let kid;
    try { kid = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8')).kid; } catch { return { ok: false, status: 401, error: 'IAP_REQUIRED' }; }
    let certs = await publicKeys(false);
    if (!certs[kid]) certs = await publicKeys(true);
    let claims;
    try {
      claims = (await client.verifySignedJwtWithCertsAsync(token, certs, audience, [ISSUER], 660)).getPayload();
    } catch { return { ok: false, status: 401, error: 'IAP_INVALID' }; }
    const email = String(claims.email || '').toLowerCase();
    if (!allowed.has(email)) return { ok: false, status: 403, error: 'NOT_ALLOWED' };
    return { ok: true, email };
  };
}

module.exports = { createAuth };
