// auth.js — client tokens and shared secrets for the web trigger (ARCHITECTURE §9.1, §11; spike 0.3).
//
// Client token: `as_` + 32 random bytes (base64url), shown once. Only its SHA-256 is stored:
// KVS `tok:<hash>` (the strongly consistent lookup used on every request) plus a `clients`
// row for listing on the Airspace page. Revoking deletes both.
// Admin routes (until the Airspace page exists, P5.4) need `X-Admin-Secret` = ADMIN_SECRET.
// App 2 (Bitbucket merge check) calls /clear with `Authorization: Bearer <CLEAR_SECRET>`.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const TOKEN_PREFIX = 'as_';
const TOKEN_RE = /^Bearer\s+([A-Za-z0-9_-]{20,200})$/;

export const sha256 = (s) => createHash('sha256').update(String(s), 'utf8').digest('hex');

export function newToken() {
  return `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  // Compare digests so the lengths are equal and nothing about the secret's length leaks.
  return timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
}

/** Bearer value from an Authorization header, or null when malformed. */
export function bearerOf(authorization) {
  const m = TOKEN_RE.exec(String(authorization ?? '').trim());
  return m ? m[1] : null;
}

const kvsKey = (hash) => `tok:${hash}`;

/**
 * @param {{kvs:{get,set,delete}, store:object}} deps
 */
export function createAuth({ kvs, store }) {
  return {
    /** Issue a token; returns {token, hash}. The plaintext is returned once and never stored. */
    async issue({ label = 'client', repoId = null, accountId = null, now }) {
      const token = newToken();
      const hash = sha256(token);
      const rec = { label: String(label).slice(0, 128), repoId: repoId || null, accountId: accountId || null, createdAt: now };
      await kvs.set(kvsKey(hash), rec);
      await store.insertClient({ tokenHash: hash, accountId: rec.accountId, repoId: rec.repoId, label: rec.label, now });
      return { token, hash, ...rec };
    },

    /** Revoke by token or hash. Returns the hash (also when it was unknown: no oracle). */
    async revoke({ token, hash }) {
      const h = hash ?? (token ? sha256(token) : null);
      if (!h || !/^[0-9a-f]{64}$/.test(h)) return null;
      await kvs.delete(kvsKey(h));
      await store.deleteClient(h);
      return h;
    },

    /** True while a token hash has not been revoked. */
    async isLive(hash) {
      return !!(hash && (await kvs.get(kvsKey(hash))));
    },

    /** Client record for a bearer token, or null. */
    async verify(authorization) {
      const token = bearerOf(authorization);
      if (!token) return null;
      const hash = sha256(token);
      const rec = await kvs.get(kvsKey(hash));
      return rec ? { hash, ...rec } : null;
    },
  };
}

export function adminOk(given, secret) {
  return safeEqual(given ?? '', secret ?? '');
}
