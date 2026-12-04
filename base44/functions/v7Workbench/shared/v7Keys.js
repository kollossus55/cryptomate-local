// GENERATED FILE — DO NOT EDIT.
// Copied from /shared/trading by scripts/sync-shared.mjs.
// Edit the source in /shared/trading and re-run: npm run sync:functions
/**
 * V7 exchange API keys at rest (docs/rebuild/v7-plan.md, stage 4).
 *
 * data/v7/keys.json, per venue and environment ('testnet' now, 'live' from stage 5):
 *   { binance: { testnet: { apiKey, apiSecret, hint, savedAt } } }
 * apiKey and apiSecret are AES-256-GCM encrypted with EXCHANGE_ENCRYPTION_KEY (64 hex
 * characters, in .env), stored as base64 of iv(12) | ciphertext | tag(16), the same format
 * as base44/shared/okxExchange.ts. Nothing here ever returns a secret to the UI: only
 * whether a key is saved and its last four characters.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { v7DataRoot } from './v7Bars.js';

export const KEY_VENUES = Object.freeze(['binance']);
export const KEY_ENVS = Object.freeze(['testnet']);

function encryptionKey() {
  const raw = (globalThis.Deno?.env?.get?.('EXCHANGE_ENCRYPTION_KEY')) ?? process.env.EXCHANGE_ENCRYPTION_KEY;
  if (!raw) throw new Error('EXCHANGE_ENCRYPTION_KEY is not set in .env, so keys cannot be stored safely');
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error('EXCHANGE_ENCRYPTION_KEY must be exactly 64 hex characters');
  return Buffer.from(raw, 'hex');
}

export function encryptSecret(plain) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const body = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]).toString('base64');
}

export function decryptSecret(payload) {
  const all = Buffer.from(payload, 'base64');
  const d = createDecipheriv('aes-256-gcm', encryptionKey(), all.subarray(0, 12));
  d.setAuthTag(all.subarray(all.length - 16));
  return Buffer.concat([d.update(all.subarray(12, all.length - 16)), d.final()]).toString('utf8');
}

const file = () => path.join(v7DataRoot(), 'keys.json');

function readAll() {
  if (!existsSync(file())) return {};
  try { return JSON.parse(readFileSync(file(), 'utf8')); } catch { return {}; }
}

function writeAll(all) {
  mkdirSync(v7DataRoot(), { recursive: true });
  writeFileSync(`${file()}.tmp`, JSON.stringify(all), { mode: 0o600 });
  renameSync(`${file()}.tmp`, file());
}

function check(venue, env) {
  if (!KEY_VENUES.includes(venue)) throw new Error(`Keys for ${venue} are not supported yet`);
  if (!KEY_ENVS.includes(env)) throw new Error(env === 'live' ? 'Real-account keys arrive in stage 5' : `Unknown environment ${env}`);
}

const KEY_RE = /^[A-Za-z0-9]{16,128}$/;

export function saveKeys({ venue, env, apiKey, apiSecret, now = Date.now() }) {
  check(venue, env);
  const k = String(apiKey || '').trim(), s = String(apiSecret || '').trim();
  if (!KEY_RE.test(k) || !KEY_RE.test(s)) throw new Error('That does not look like a Binance API key and secret (letters and digits, 16 to 128 characters each)');
  const all = readAll();
  all[venue] = { ...(all[venue] || {}), [env]: { apiKey: encryptSecret(k), apiSecret: encryptSecret(s), hint: `…${k.slice(-4)}`, savedAt: now } };
  writeAll(all);
  return keyStatus();
}

export function deleteKeys({ venue, env }) {
  check(venue, env);
  const all = readAll();
  if (all[venue]) delete all[venue][env];
  writeAll(all);
  return keyStatus();
}

/** Decrypted keys for server-side use only, or null. */
export function loadKeys(venue, env) {
  check(venue, env);
  const e = readAll()[venue]?.[env];
  if (!e) return null;
  return { apiKey: decryptSecret(e.apiKey), apiSecret: decryptSecret(e.apiSecret) };
}

/** Safe to send to the UI: never a key or secret. */
export function keyStatus() {
  const all = readAll();
  const out = {};
  for (const v of KEY_VENUES) {
    out[v] = {};
    for (const env of KEY_ENVS) {
      const e = all[v]?.[env];
      out[v][env] = e ? { saved: true, hint: e.hint, savedAt: e.savedAt } : { saved: false };
    }
  }
  return out;
}
