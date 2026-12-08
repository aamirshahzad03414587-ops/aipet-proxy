'use strict';
/*
 * Money side of the proxy: Google service-account auth, Play purchase verification (androidpublisher v3),
 * entitlement storage (Firestore REST when configured, else in memory), RTDN handling, AdMob rewarded SSV.
 * Zero dependencies. Nothing here logs tokens, keys or install ids.
 */
const crypto = require('crypto');
const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const PKG = env('PLAY_PACKAGE', 'com.dailytrendco.aipet');
const HEARTS = { hearts_50: 50, hearts_200: 200 };
const SUBS = new Set(['premium_monthly', 'premium_yearly']);

// ------------------------------------------------------------------ service account -> OAuth access token (cached)
let SA = null; try { const raw = env('GOOGLE_SA_JSON', ''); if (raw) SA = JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')); } catch (e) { SA = null; }
const tokCache = {};
const b64u = b => Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
async function accessToken(scope) {
  if (!SA) throw new Error('no service account');
  const c = tokCache[scope]; if (c && c.exp > Date.now() + 60000) return c.tok;
  const now = Math.floor(Date.now() / 1000);
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64u(JSON.stringify({ iss: SA.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = b64u(crypto.sign('RSA-SHA256', Buffer.from(head + '.' + claim), SA.private_key));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + head + '.' + claim + '.' + sig });
  const j = await r.json(); if (!j.access_token) throw new Error('oauth failed ' + r.status);
  tokCache[scope] = { tok: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 }; return j.access_token;
}
const AP = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + PKG + '/purchases/';
async function ap(method, path, body) {
  const t = await accessToken('https://www.googleapis.com/auth/androidpublisher');
  const r = await fetch(AP + path, { method, headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const txt = await r.text(); let j = {}; try { j = txt ? JSON.parse(txt) : {}; } catch (e) {}
  return { status: r.status, j };
}

// ------------------------------------------------------------------ storage: Firestore (REST) or memory
const FS_PROJECT = env('FIRESTORE_PROJECT', SA ? SA.project_id : '');
const useFs = !!(SA && FS_PROJECT && env('FIRESTORE_DISABLED', '') !== '1');
const mem = new Map();
const FS = () => 'https://firestore.googleapis.com/v1/projects/' + FS_PROJECT + '/databases/(default)/documents/';
function enc(o) { const f = {}; for (const [k, v] of Object.entries(o)) { if (v === null || v === undefined) continue; f[k] = typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === 'boolean' ? { booleanValue: v } : { stringValue: String(v) }; } return { fields: f }; }
function dec(d) { const o = {}; for (const [k, v] of Object.entries((d && d.fields) || {})) o[k] = 'integerValue' in v ? Number(v.integerValue) : 'doubleValue' in v ? v.doubleValue : 'booleanValue' in v ? v.booleanValue : v.stringValue; return o; }
async function fsGet(path) {
  const t = await accessToken('https://www.googleapis.com/auth/datastore');
  const r = await fetch(FS() + path, { headers: { authorization: 'Bearer ' + t } }); if (r.status === 404) return null; if (!r.ok) throw new Error('fs get ' + r.status); return dec(await r.json());
}
async function fsPut(path, obj) {
  const t = await accessToken('https://www.googleapis.com/auth/datastore');
  const r = await fetch(FS() + path, { method: 'PATCH', headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json' }, body: JSON.stringify(enc(obj)) }); if (!r.ok) throw new Error('fs put ' + r.status);
}
const hid = s => crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 40);   // doc ids: hashed (tokens / ids never stored raw as keys)
async function get(kind, id) { const k = kind + '/' + hid(id); if (!useFs) return mem.get(k) || null; try { return await fsGet(k); } catch (e) { return mem.get(k) || null; } }
async function put(kind, id, obj) { const k = kind + '/' + hid(id); mem.set(k, obj); if (useFs) try { await fsPut(k, obj); } catch (e) { console.log('store write failed', e.message); } }

// ------------------------------------------------------------------ entitlements
async function ent(inst) { return (await get('installs', inst)) || { hearts: 0, subUntil: 0, subToken: '', subProduct: '', verifiedAt: 0 }; }
async function saveEnt(inst, e) { await put('installs', inst, e); }
function premium(e) { return e && e.subUntil > Date.now(); }

async function verifySub(token) {   // -> {active, until, ack, product}
  const r = await ap('GET', 'subscriptionsv2/tokens/' + encodeURIComponent(token));
  if (r.status !== 200) return { error: r.status };
  const st = r.j.subscriptionState || ''; const li = (r.j.lineItems || [])[0] || {};
  const until = li.expiryTime ? Date.parse(li.expiryTime) : 0;
  const active = ['SUBSCRIPTION_STATE_ACTIVE', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'SUBSCRIPTION_STATE_CANCELED'].includes(st) && until > Date.now();   // canceled = still paid until expiry
  return { active, until: active ? until : 0, ack: r.j.acknowledgementState === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED', product: li.productId || '', state: st };
}

/** POST /v1/verify {kind:'subs'|'inapp', productId, purchaseToken} */
async function verify(inst, j) {
  if (!SA) return { code: 503, body: { ok: false, billing: false, message: 'billing not configured' } };
  const token = String(j.purchaseToken || ''), pid = String(j.productId || '');
  if (!token || token.length > 1000) return { code: 400, body: { ok: false } };
  const e = await ent(inst);
  if (SUBS.has(pid)) {
    const v = await verifySub(token); if (v.error) return { code: 402, body: { ok: false, message: 'not verified' } };
    if (v.active && !v.ack) await ap('POST', 'subscriptions/' + encodeURIComponent(pid) + '/tokens/' + encodeURIComponent(token) + ':acknowledge', {});
    e.subUntil = v.until; e.subToken = token; e.subProduct = v.product || pid; e.verifiedAt = Date.now();
    await saveEnt(inst, e); await put('tokens', token, { inst, kind: 'subs', product: pid });
    return { code: 200, body: { ok: v.active, premium: premium(e), until: e.subUntil, hearts: e.hearts } };
  }
  if (HEARTS[pid]) {
    const prev = await get('tokens', token);
    if (prev && prev.credited) return { code: 200, body: { ok: true, already: true, hearts: e.hearts, premium: premium(e) } };
    const r = await ap('GET', 'products/' + encodeURIComponent(pid) + '/tokens/' + encodeURIComponent(token));
    if (r.status !== 200 || r.j.purchaseState !== 0) return { code: 402, body: { ok: false, message: 'not verified' } };
    if (r.j.consumptionState === 1 && !prev) return { code: 200, body: { ok: false, message: 'already consumed', hearts: e.hearts } };
    e.hearts = (e.hearts || 0) + HEARTS[pid];
    await put('tokens', token, { inst, kind: 'inapp', product: pid, credited: true, hearts: HEARTS[pid] }); await saveEnt(inst, e);
    await ap('POST', 'products/' + encodeURIComponent(pid) + '/tokens/' + encodeURIComponent(token) + ':consume', {});   // consumed server-side so it can be bought again
    return { code: 200, body: { ok: true, hearts: e.hearts, premium: premium(e) } };
  }
  return { code: 400, body: { ok: false, message: 'unknown product' } };
}

/** re-verify a subscriber at most once a day (renewals, cancellations, refunds that RTDN may have missed) */
async function refresh(inst, e) {
  if (!SA || !e.subToken || Date.now() - (e.verifiedAt || 0) < 24 * 3600e3) return e;
  try { const v = await verifySub(e.subToken); if (!v.error) { e.subUntil = v.until; e.verifiedAt = Date.now(); await saveEnt(inst, e); } } catch (x) {}
  return e;
}

/** POST /v1/rtdn?key=RTDN_SECRET : Pub/Sub push of Real-time Developer Notifications */
async function rtdn(j) {
  let n = {}; try { n = JSON.parse(Buffer.from(j.message.data, 'base64').toString('utf8')); } catch (e) { return; }
  if (n.packageName && n.packageName !== PKG) return;
  if (n.subscriptionNotification) {
    const tok = n.subscriptionNotification.purchaseToken; const t = await get('tokens', tok); if (!t) return;
    const e = await ent(t.inst); const v = await verifySub(tok); if (v.error) return;
    if (v.active && !v.ack) await ap('POST', 'subscriptions/' + encodeURIComponent(t.product) + '/tokens/' + encodeURIComponent(tok) + ':acknowledge', {});
    e.subUntil = v.until; e.subToken = tok; e.verifiedAt = Date.now(); await saveEnt(t.inst, e);
    console.log('rtdn sub', n.subscriptionNotification.notificationType, v.state);
  }
  if (n.voidedPurchaseNotification) {   // refund / chargeback
    const tok = n.voidedPurchaseNotification.purchaseToken; const t = await get('tokens', tok); if (!t) return;
    const e = await ent(t.inst);
    if (t.kind === 'subs') { e.subUntil = 0; } else if (t.hearts) { e.hearts = Math.max(0, (e.hearts || 0) - t.hearts); }
    await saveEnt(t.inst, e); console.log('rtdn voided', t.kind);
  }
}

// ------------------------------------------------------------------ AdMob rewarded server-side verification
let adKeys = null, adKeysAt = 0;
async function admobKeys() {
  if (adKeys && Date.now() - adKeysAt < 24 * 3600e3) return adKeys;
  const r = await fetch('https://www.gstatic.com/admob/reward/verifier-keys.json'); const j = await r.json();
  adKeys = {}; for (const k of j.keys || []) adKeys[String(k.keyId)] = k.pem; adKeysAt = Date.now(); return adKeys;
}
/** GET /v1/ssv?...&signature=..&key_id=.. -> install id (user_id) on a valid signature, else null */
async function ssv(rawQuery) {
  const i = rawQuery.indexOf('&signature='); if (i < 0) return null;
  const msg = rawQuery.slice(0, i); const q = new URLSearchParams(rawQuery);
  const keys = await admobKeys(); const pem = keys[q.get('key_id')]; if (!pem) return null;
  const sig = Buffer.from(q.get('signature').replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const ok = crypto.verify('sha256', Buffer.from(msg), pem, sig); if (!ok) return null;
  return { inst: q.get('user_id') || '', tx: q.get('transaction_id') || '' };
}

module.exports = { verify, refresh, rtdn, ssv, ent, saveEnt, premium, get, put, configured: () => !!SA, storage: () => (useFs ? 'firestore' : 'memory') };
