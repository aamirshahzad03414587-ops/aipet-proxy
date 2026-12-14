'use strict';
/*
 * AI Pet proxy (v1.0.1: + POST /v1/talk = text and voice in one round trip; self keep-alive). Holds the Gemini key(s) server-side so the app ships with none.
 * Endpoints: GET /v1/ping (warm-up, no Gemini call), POST /v1/chat (text reply), POST /v1/tts (her voice, SSE stream),
 * POST /v1/report (user reports an AI reply; logged only).
 * Zero dependencies (Node >= 18: global fetch, crypto). State (rate limits, budgets, key health) is in memory only.
 */
const http = require('http');
const crypto = require('crypto');
const PERSONA2 = require('./persona.js');
const PERSONA_CAT = require('./persona_cat.js');   // v1.1: character 'cat' (missing/unknown = the girl, so v1.0.x apps are unchanged)
const billing = require('./billing');

const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const num = (k, d) => { const v = Number(env(k, d)); return Number.isFinite(v) ? v : d; };
const PORT = num('PORT', 10000);
const APP_SECRETS = String(env('APP_SECRETS', env('APP_SECRET', ''))).split(',').map(s => s.trim()).filter(Boolean); // several = old + new builds
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/models/';
const TEXT_MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite'];
const TTS_MODELS = ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts', 'gemini-3.1-flash-tts-preview'];
const VOICE = 'Leda';   // the girl: never change
const CAT_VOICE = 'Zephyr';
const CAT_STYLE = 'in a cute, bubbly, cartoon-cat voice, ';   // 'kitten-like' tripped the TTS safety filter on shy lines   // fixed voice style for every cat line (bundled lines use the same)
const isCat = j => j && j.character === 'cat';
/** the cat's tag for a girl mood tag: '[warmly, playfully]' -> '[in a cute, bubbly, kitten-like voice, warmly, playfully]' */
function catTag(tag) { return '[' + CAT_STYLE + tag.slice(1); }
const MOODS = ['happy','laughing','shy','surprised','sad','crying','pouty','excited','sleepy','thinking','confused','love','smug','scared','embarrassed','bored'];
const ACTIONS = ['idle','walk','sit','doze','tea','read','lie','stretch','dance','peek','perch','wave','tease','talk'];
const TAGS = new Set(['[warmly, playfully]','[cheerfully, playfully]','[shyly, softly]','[surprised, excited]','[sadly, softly]','[sad, quietly]','[pouty, playfully annoyed]',
  '[excited, upbeat]','[sleepily, softly]','[thoughtfully, gently]','[curious, a little confused]','[sweetly, lovingly]','[smugly, teasing]','[nervously, softly]',
  '[embarrassed, flustered]','[bored, lazily]','[playfully, teasing]']);
const TASK_TYPES = env('TASK_TYPES', 'open,alarm,timer,reminder,calendar,call,text,search,maps,music,flashlight_on,flashlight_off,battery');
const LIM = {
  bodyBytes: num('MAX_BODY', 24000), userChars: 600, turnChars: 700, turns: 16, ctxChars: 500, ttsChars: 320, audioB64: 200000,
  chatPerMin: num('CHAT_PER_MIN', 8), freeText: num('FREE_TEXT_DAY', 10), freeVoice: num('FREE_VOICE_DAY', 5), premiumPerDay: num('PREMIUM_PER_DAY', 300), checkPerDay: 10,
  adChats: num('AD_REWARD_CHATS', 3), adsPerDay: num('ADS_PER_DAY', 5), adsTrustClient: env('ADS_TRUST_CLIENT', '1') === '1',
  ipPerDay: num('IP_PER_DAY', 600), budgetText: num('BUDGET_TEXT_DAY', 1200), budgetTts: num('BUDGET_TTS_DAY', 30), skewMs: 10 * 60 * 1000,
};

// ------------------------------------------------------------------ key pool (failover; never exposed)
const keys = String(env('GEMINI_KEYS', env('GEMINI_KEY', ''))).split(',').map(s => s.trim()).filter(Boolean)
  .map((k, i) => ({ k, id: 'k' + (i + 1), cool: {}, ok: 0, fail: 0, auth: false, last: 0 }));
function keyFor(model) {   // first healthy key whose cooldown for this model is over (keys in env order: put paid keys first or last as wanted)
  const now = Date.now();
  for (const key of keys) { if (key.auth) continue; if ((key.cool[model] || 0) <= now) return key; }
  return null;
}
function soonest(model) { let b = Infinity; const now = Date.now(); for (const key of keys) if (!key.auth) b = Math.min(b, Math.max(0, (key.cool[model] || 0) - now)); return b === Infinity ? 3600e3 : b; }
function retryMsOf(body) {
  const m = /retry in (?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i.exec(body || '') || /"retryDelay":\s*"([\d.]+)s"/.exec(body || '');
  if (!m) return 0; if (m.length === 2) return Number(m[1]) * 1000;
  return (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) * 1000;
}
/** calls Gemini with failover across the key pool. Returns {res, key} for a 2xx/4xx-final response, or {quota:true, retryMs} when every key is cooling. */
async function gemini(model, path, payload, timeoutMs) {
  for (let hop = 0; hop < keys.length; hop++) {
    const key = keyFor(model); if (!key) break;
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(GEMINI + model + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key.k }, body: JSON.stringify(payload), signal: ac.signal });
    } catch (e) { clearTimeout(t); key.fail++; key.cool[model] = Date.now() + 5000; continue; }
    if (res.ok) { key.ok++; key.last = Date.now(); res._clear = () => clearTimeout(t); return { res, key }; }
    clearTimeout(t);
    const body = await res.text().catch(() => '');
    key.fail++;
    let why = ''; try { const e = JSON.parse(body).error || {}; why = (e.status || '') + ' ' + String(e.message || '').replace(/AIza[\w-]+/g, '[key]').slice(0, 120); } catch (e) {}
    log('upstream', model, key.id, res.status, why);
    if (res.status === 429 || body.includes('RESOURCE_EXHAUSTED')) {
      const day = /PerDay|per day/i.test(body); const ms = retryMsOf(body);
      key.cool[model] = Date.now() + (day ? Math.max(ms, 3600e3) : Math.max(ms + 1500, 8000)); continue;
    }
    if (res.status === 401 || res.status === 403 || (res.status === 400 && /API key|API_KEY_INVALID|location is not supported|FAILED_PRECONDITION/i.test(body))) { key.auth = true; continue; }   // bad / revoked key: skip until restart (env edit restarts)
    if (res.status >= 500) { key.cool[model] = Date.now() + 4000; continue; }
    return { status: res.status, body, why: why.split(' ')[0] };   // 400 / 404: request or model problem, not the key's fault
  }
  return { quota: true, retryMs: soonest(model) };
}

// ------------------------------------------------------------------ limits (in memory; reset on restart / at UTC midnight)
let day = new Date().toISOString().slice(0, 10);
let budget = { text: 0, tts: 0 };
const perInstall = new Map(), perIp = new Map(), seenTx = new Set();
function rollDay() { const d = new Date().toISOString().slice(0, 10); if (d !== day) { day = d; budget = { text: 0, tts: 0 }; perInstall.clear(); perIp.clear(); seenTx.clear(); } }
function msToMidnight() { const n = new Date(); return Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate() + 1) - n.getTime(); }
/** per-install usage survives the free host's sleep/restart when Firestore is configured (memory-only otherwise) */
async function ubucket(inst) {
  if (!perInstall.has(inst)) { const saved = await billing.get('usage', day + ':' + inst).catch(() => null); const b = bucket(perInstall, inst); if (saved) for (const k of ['chat', 'tts', 'check', 'bonus', 'ads', 'rep']) if (typeof saved[k] === 'number') b[k] = saved[k]; }
  return bucket(perInstall, inst);
}
function usave(inst) { const b = perInstall.get(inst); if (b) billing.put('usage', day + ':' + inst, { chat: b.chat, tts: b.tts, check: b.check, bonus: b.bonus, ads: b.ads, rep: b.rep || 0 }).catch(() => {}); }
function bucket(map, id) { let b = map.get(id); if (!b) { b = { chat: 0, tts: 0, check: 0, min: [], n: 0, bonus: 0, ads: 0, paidAt: 0, paidVoice: 0 }; map.set(id, b); } return b; }

// ------------------------------------------------------------------ helpers
const send = (res, code, obj, extra) => { res.writeHead(code, Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, extra || {})); res.end(JSON.stringify(obj)); };
/** a 429 shaped like Gemini's own, so the app's existing quota handling ("brain resting" / "voice resting") just works */
function tooMany(res, why, ms, perDay) {
  const s = Math.max(1, Math.ceil(ms / 1000));
  send(res, 429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `${why}. Please retry in ${s}s.${perDay ? ' (PerDay)' : ''}` }, reason: why }, { 'retry-after': String(s) });
}
/** free allowance used up: 429 with a reason the app turns into her pleading line + the paywall */
function limit(res, reason, e) {
  send(res, 429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: `${reason}. Please retry in ${Math.ceil(msToMidnight() / 1000)}s. (PerDay)` }, reason, hearts: (e && e.hearts) || 0, billing: billing.configured() }, { 'retry-after': String(Math.ceil(msToMidnight() / 1000)) });
}
async function status(inst) {
  const b = await ubucket(inst); const e = await billing.refresh(inst, await billing.ent(inst)); const prem = billing.premium(e);
  return { ok: true, premium: prem, premiumUntil: e.subUntil || 0, hearts: e.hearts || 0, freeTextLeft: Math.max(0, LIM.freeText - b.chat), freeVoiceLeft: Math.max(0, LIM.freeVoice - b.tts),
    bonus: b.bonus, adsLeft: Math.max(0, LIM.adsPerDay - b.ads), adChats: LIM.adChats, billing: billing.configured(), storage: billing.storage(), resetInS: Math.ceil(msToMidnight() / 1000) };
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let n = 0; const parts = [];
    req.on('data', c => { n += c.length; if (n > max) { reject(Object.assign(new Error('too big'), { code: 413 })); req.destroy(); } else parts.push(c); });
    req.on('end', () => resolve(Buffer.concat(parts))); req.on('error', reject);
  });
}
function verify(req, path, raw) {   // HMAC(app secret, install \n ts \n path \n sha256(body)). Not strong security: the secret ships inside the APK.
  const inst = String(req.headers['x-install'] || ''), ts = Number(req.headers['x-ts'] || 0), sig = String(req.headers['x-sig'] || '');
  if (!/^[a-f0-9-]{16,64}$/i.test(inst)) return null;
  if (!ts || Math.abs(Date.now() - ts) > LIM.skewMs) return null;
  const msg = inst + '\n' + ts + '\n' + path + '\n' + crypto.createHash('sha256').update(raw).digest('hex');
  for (const s of APP_SECRETS) {
    const want = crypto.createHmac('sha256', s).update(msg).digest('hex');
    if (want.length === sig.length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return inst;
  }
  return null;
}
const clip = (s, n) => String(s == null ? '' : s).slice(0, n);
function persona(petName, ctx, mem, j) { return (isCat(j) ? PERSONA_CAT : PERSONA2).build(petName, ctx, mem); }
const SAFETY = ['HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH', 'HARM_CATEGORY_DANGEROUS_CONTENT']
  .map(category => ({ category, threshold: 'BLOCK_MEDIUM_AND_ABOVE' }));
const noThinking = new Set();   // models that rejected thinkingConfig

// v1.0.1 tail latency: the text model sometimes takes 5-9 s instead of ~1-2 s for the same request. If no answer after HEDGE_MS a second,
// identical request starts and whichever answers first wins (costs one extra text call only on slow replies; HEDGE_MS=0 turns it off).
async function hedged(m, payload, ms) {
  const H = num('HEDGE_MS', 2500); const a = gemini(m, ':generateContent', payload, ms);
  if (H <= 0) return a;
  const first = await Promise.race([a.then(x => ({ x })), new Promise(r => setTimeout(() => r(null), H))]);
  if (first) return first.x;
  const b = gemini(m, ':generateContent', JSON.parse(JSON.stringify(payload)), ms);
  const okd = p => p.then(x => (x && x.res && x.res.ok ? x : Promise.reject(x)));
  let win, w;
  try { win = await Promise.any([okd(a).then(x => (w = 'first', x)), okd(b).then(x => (w = 'hedge', x))]); }
  catch (e) { return (await a); }   // neither answered well: the first one's result (error / quota) as before
  const loser = w === 'first' ? b : a;
  loser.then(x => { if (x && x.res && x !== win) { try { x.res._clear(); x.res.body && x.res.body.cancel().catch(() => {}); } catch (e2) {} } }).catch(() => {});
  log('hedge', m, w);
  return win;
}

// ------------------------------------------------------------------ endpoints
async function chat(req, res, inst, j, ip) { const r = await chatText(res, inst, j); if (!r) return; res.writeHead(200, Object.assign({ 'content-type': 'application/json', 'cache-control': 'no-store' }, r.hdr)); res.end(r.text); }
/** the text step shared by /v1/chat and /v1/talk: answers errors itself (returns null) or returns {text, hdr} */
async function chatText(res, inst, j) {
  const b = await ubucket(inst), now = Date.now();
  const mode = j.mode === 'check' ? 'check' : 'chat';
  let pay = 'free', e = null;
  if (mode === 'chat') {
    b.min = b.min.filter(t => now - t < 60000);
    if (b.min.length >= LIM.chatPerMin) return tooMany(res, 'install rate limit', 60000 - (now - b.min[0]), false);
    e = await billing.refresh(inst, await billing.ent(inst));
    if (billing.premium(e)) { pay = 'premium'; if (b.chat >= LIM.premiumPerDay) return tooMany(res, 'fair use limit', msToMidnight(), true); }
    else if (b.chat < LIM.freeText) pay = 'free';
    else if (b.bonus > 0) pay = 'bonus';
    else if ((e.hearts || 0) > 0) pay = 'heart';
    else return limit(res, 'free_limit', e);
  } else if (b.check >= LIM.checkPerDay) return tooMany(res, 'install daily limit', msToMidnight(), true);
  if (budget.text >= LIM.budgetText) return tooMany(res, 'daily budget', msToMidnight(), true);
  const model = TEXT_MODELS.includes(j.model) ? j.model : TEXT_MODELS[0];
  let payload;
  if (mode === 'check') {   // tag guard: does the start of her audio contain the style-tag words? fixed prompt, small audio only
    const audio = String(j.audio || ''); if (!audio || audio.length > LIM.audioB64 || !/^[A-Za-z0-9+/=]+$/.test(audio)) return send(res, 400, { error: { code: 400, message: 'bad audio' } });
    payload = { contents: [{ parts: [{ text: 'Transcribe this audio verbatim. Output only the spoken words, nothing else.' }, { inline_data: { mime_type: 'audio/wav', data: audio } }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 60 } };
  } else {
    const hist = Array.isArray(j.history) ? j.history.slice(-LIM.turns) : [];
    const contents = hist.filter(t => t && (t.role === 'user' || t.role === 'model')).map(t => ({ role: t.role, parts: [{ text: clip(t.text, LIM.turnChars) }] }));
    const user = clip(j.user, LIM.userChars).trim(); if (!user) return send(res, 400, { error: { code: 400, message: 'empty' } });
    contents.push({ role: 'user', parts: [{ text: user }] });
    const gc = { responseMimeType: 'application/json', temperature: 0.95, maxOutputTokens: 320 };
    if (!noThinking.has(model)) gc.thinkingConfig = { thinkingLevel: 'minimal' };
    payload = { systemInstruction: { parts: [{ text: persona(j.petName, j.ctx, j.mem, j) }] }, contents, generationConfig: gc, safetySettings: SAFETY };
  }
  const order = [model].concat(TEXT_MODELS.filter(m => m !== model));
  let r = null, best = Infinity, used = model;
  for (const m of order) {   // a cooling / overloaded model moves to the next allowed one at once
    used = m;
    if (mode === 'chat') { if (noThinking.has(m)) delete payload.generationConfig.thinkingConfig; else payload.generationConfig.thinkingConfig = { thinkingLevel: 'minimal' }; }
    let x = mode === 'chat' ? await hedged(m, payload, 15000) : await gemini(m, ':generateContent', payload, 15000);
    if (x.status === 400 && payload.generationConfig.thinkingConfig && /think/i.test(x.body || '')) {
      noThinking.add(m); delete payload.generationConfig.thinkingConfig; x = await gemini(m, ':generateContent', payload, 15000);
    }
    if (x.quota) { best = Math.min(best, x.retryMs); continue; }
    if (x.status === 404) continue;
    r = x; break;
  }
  if (!r) return tooMany(res, 'model quota', best === Infinity ? 60000 : best, best > 600000 && best !== Infinity);
  if (r.status) return send(res, r.status, { error: { code: r.status, message: 'upstream error', status: r.why || '' } });
  const text = await r.res.text(); r.res._clear();
  budget.text++; if (mode === 'chat') { b.chat++; b.min.push(now); } else b.check++;
  if (pay === 'bonus') { b.bonus--; b.paidAt = now; b.paidVoiceUsed = false; } else if (pay === 'heart') { e.hearts = Math.max(0, e.hearts - 1); await billing.saveEnt(inst, e); b.paidAt = now; b.paidVoiceUsed = false; }
  usave(inst); const hdr = { 'x-pay': pay }; if (e) hdr['x-hearts'] = String(e.hearts || 0);
  log('chat', mode, used, r.key.id);
  return { text, hdr };
}

async function tts(req, res, inst, j) {
  const o = await ttsOpen(inst, j); if (o.err) return o.err(res);
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-tts-model': o.model });
  try { for await (const chunk of o.r.res.body) res.write(chunk); } catch (e) { /* client went away or upstream cut */ }
  o.r.res._clear(); res.end();
}
/** limits + upstream TTS stream open. Returns {r, model} or {err: res => ..., code, reason, retryMs} */
async function ttsOpen(inst, j) {
  const b = await ubucket(inst); const now = Date.now();
  const e = await billing.ent(inst);
  let voicePay = 'free';
  if (billing.premium(e)) voicePay = 'premium';
  else if (b.tts < LIM.freeVoice) voicePay = 'free';
  else if (b.paidAt && now - b.paidAt < 120000 && !b.paidVoiceUsed) voicePay = 'paid';   // a reply paid with a heart or an ad reward also gets her voice
  else return { err: res => limit(res, 'voice_limit', e), code: 429, reason: 'voice_limit', retryMs: msToMidnight() };
  if (budget.tts >= LIM.budgetTts) return { err: res => tooMany(res, 'daily voice budget', msToMidnight(), true), code: 429, reason: 'daily voice budget', retryMs: msToMidnight(), perDay: true };
  const text = clip(j.text, LIM.ttsChars).replace(/[\[\]<>]/g, ' ').trim(); if (!text) return { err: res => send(res, 400, { error: { code: 400, message: 'empty' } }), code: 400, reason: 'empty' };
  let tag = TAGS.has(j.tag) ? j.tag : '[playfully, teasing]'; const cat = isCat(j); if (cat) tag = catTag(tag);
  const models = TTS_MODELS.includes(j.model) ? [j.model].concat(TTS_MODELS.filter(m => m !== j.model)) : TTS_MODELS;
  const payload = { contents: [{ parts: [{ text: tag + ' ' + text }] }],
    generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: cat ? CAT_VOICE : VOICE } } } } };
  let r = null, model = null, best = Infinity;
  for (const m of models) { const x = await gemini(m, ':streamGenerateContent?alt=sse', payload, 30000); if (x.quota) { best = Math.min(best, x.retryMs); continue; } r = x; model = m; break; }
  if (!r) return { err: res => tooMany(res, 'voice quota', best, best > 600000), code: 429, reason: 'voice quota', retryMs: best, perDay: best > 600000 };
  if (r.status) return { err: res => send(res, r.status, { error: { code: r.status, message: 'upstream error', status: r.why || '' } }), code: r.status, reason: 'upstream ' + (r.why || '') };
  budget.tts++; b.tts++; if (voicePay === 'paid') b.paidVoiceUsed = true; usave(inst);
  log('tts', model, r.key.id, cat ? 'cat' : 'girl');
  return { r, model };
}

// ------------------------------------------------------------------ v1.0.1 /v1/talk: text + voice in ONE round trip
// Response (text/event-stream):  "event: text" + the exact /v1/chat body (one line), then Gemini's own TTS SSE "data:" lines as they arrive,
// or "event: tts_error" {code, reason, retryMs, perDay} when there is no voice for this reply (the app shows/plays its fallback).
// The voice text is the reply run through the SAME hygiene as the app (sanitize below mirrors ChatCore.sanitize, checked by test_sanitize.js).
const TAG_OF = { happy: '[warmly, playfully]', laughing: '[cheerfully, playfully]', shy: '[shyly, softly]', surprised: '[surprised, excited]', sad: '[sadly, softly]', crying: '[sad, quietly]',
  pouty: '[pouty, playfully annoyed]', excited: '[excited, upbeat]', sleepy: '[sleepily, softly]', thinking: '[thoughtfully, gently]', confused: '[curious, a little confused]',
  love: '[sweetly, lovingly]', smug: '[smugly, teasing]', scared: '[nervously, softly]', embarrassed: '[embarrassed, flustered]', bored: '[bored, lazily]' };
const SAFE_TAG = '[playfully, teasing]';
const RX_ACT = /\*[^*]*\*|\([^)]*\)|\[[^\]]*\]|<[^>]*>/gu;
const RX_EMOJI = /[\p{So}\p{Cs}\u200d\ufe0f\u2600-\u27bf]/gu;
const RX_SOUNDS = /(?<![A-Za-z0-9_'])(?:(?:he|ha|hi|ho|teh)(?:[-\s]?(?:he|ha|hi|ho))+|he+h?e+|ha+h+a*|hi+hi+|tee-?hee+|mwa+h+|mu+ah+|mmwa+h*|smooch(?:es)?|hm+p?h*|mm+h*|mhm+|u+m+|u+h+m*|a+w+|oo+h+|a+h+m|ugh+|hmph+)(?![A-Za-z0-9_'])/giu;
const RX_STANDALONE = /(^|[.!?…,;:\-]\s*)(?:yaw+n+s?|giggles?|giggling|chuckles?|sighs?|kisses|kiss|laughs?|smiles?|blushes|winks?)\s*(?=[.!?…,;:\-]|$)/giu;
function sanitize(s) {
  if (s == null) return '';
  s = String(s).replace(RX_ACT, ' ').replace(RX_EMOJI, '').replace(RX_STANDALONE, '$1 ').replace(RX_SOUNDS, ' ');
  s = s.replace(/[*_~#]/g, ' ');
  s = s.replace(/\s+([,.!?;:…])/g, '$1').replace(/([,;:])\s*([.!?])/g, '$2').replace(/^[\s,.;:!?…\-]+/, '').replace(/([,.!?;:])\s*(?:[,;:]\s*)+/g, '$1 ');
  s = s.replace(/\s+/g, ' ').trim();
  s = s.replace(/([!?])\s*\.+/g, '$1').replace(/(?<!\.)\.\.(?!\.)/g, '.');
  let o = '', up = true;
  for (const ch of s) { const L = /\p{L}/u.test(ch); o += up && L ? ch.toUpperCase() : ch; if (L || /\p{Nd}/u.test(ch)) up = false; if ('.!?…'.includes(ch)) up = true; }
  return o;
}
/** what the app would speak for this /v1/chat body (null = nothing to speak: blocked, empty, or a phone task the app performs instead) */
function speakOf(body, badTags) {
  try {
    const parts = JSON.parse(body).candidates[0].content.parts; let raw = null;
    for (const p of parts) { if (p.thought) continue; if (p.text) { raw = p.text; break; } }
    if (!raw) return null;
    let reply = null, mood = 'happy', task = null;
    try { const x = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)); reply = x.reply || ''; mood = MOODS.includes(String(x.mood).toLowerCase()) ? String(x.mood).toLowerCase() : 'happy'; task = x.task || null; }
    catch (e) { const m = /"reply"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(raw); if (m) { reply = m[1].replace(/\\n/g, ' ').replace(/\\"/g, '"'); const mo = /"mood"\s*:\s*"(\w+)"/.exec(raw); if (mo && MOODS.includes(mo[1].toLowerCase())) mood = mo[1].toLowerCase(); } else if (raw.indexOf('{') < 0) reply = raw; }
    if (task && typeof task === 'object' && task.type && task.type !== 'battery') return null;
    let speak = sanitize(reply); if (!speak) return null;
    if (speak.length > 300) { const cut = speak.lastIndexOf('.', 300); speak = speak.slice(0, cut > 60 ? cut + 1 : 300); }
    let tag = TAG_OF[mood] || SAFE_TAG; if (Array.isArray(badTags) && badTags.includes(tag)) tag = SAFE_TAG;
    return { speak, tag };
  } catch (e) { return null; }
}
async function talk(req, res, inst, j) {
  const t0 = Date.now();
  const c = await chatText(res, inst, Object.assign({}, j, { mode: 'chat' })); if (!c) return;   // text failed: answered exactly like /v1/chat
  res.writeHead(200, Object.assign({ 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' }, c.hdr));
  res.write('event: text\ndata: ' + c.text.replace(/\r?\n/g, ' ') + '\n\n');
  const sp = j.voice === false ? null : speakOf(c.text, j.badTags);
  if (!sp) { res.end('event: tts_error\ndata: {"code":204,"reason":"no_voice_needed"}\n\n'); return; }
  const tText = Date.now() - t0;
  const o = await ttsOpen(inst, { model: j.ttsModel, text: sp.speak, tag: sp.tag, character: j.character });
  if (o.err) { res.end('event: tts_error\ndata: ' + JSON.stringify({ code: o.code, reason: o.reason, retryMs: Math.round(o.retryMs || 0), perDay: !!o.perDay }) + '\n\n'); return; }
  res.write('event: tts\ndata: ' + JSON.stringify({ model: o.model, textMs: tText }) + '\n\n');
  try { for await (const chunk of o.r.res.body) res.write(chunk); } catch (e) { /* client went away or upstream cut */ }
  o.r.res._clear(); res.end();
}

function log(...a) { console.log(new Date().toISOString(), ...a); }   // never logs keys, bodies, user text or install ids

const server = http.createServer(async (req, res) => {
  try {
    rollDay();
    const url = new URL(req.url, 'http://x'); const path = url.pathname;
    if (path === '/v1/ping' || (path !== '/healthz' && path !== '/' && !req.headers['x-keepalive'])) lastAppAt = Date.now();   // the app's warm-up ping and real requests keep her awake
    if (req.method === 'GET' && (path === '/' || path === '/v1/ping' || path === '/healthz')) {
      return send(res, 200, { ok: true, service: 'aipet-proxy', v: 2, billing: billing.configured(), keys: keys.filter(k => !k.auth).length > 0 });
    }
    if (req.method === 'GET' && path === '/v1/ssv') {   // AdMob rewarded-ad server-side verification callback
      const v = await billing.ssv(url.search.slice(1)).catch(() => null); if (!v || !v.inst) return send(res, 400, { ok: false });
      if (!seenTx.has(v.tx)) { seenTx.add(v.tx); const b = await ubucket(v.inst); if (b.ads < LIM.adsPerDay) { b.ads++; b.bonus += LIM.adChats; usave(v.inst); } }
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/v1/rtdn') {   // Play Real-time Developer Notifications via Pub/Sub push
      if (!env('RTDN_SECRET', '') || url.searchParams.get('key') !== env('RTDN_SECRET', '')) return send(res, 403, { ok: false });
      let raw; try { raw = await readBody(req, 20000); } catch (e) { return send(res, 413, { ok: false }); }
      try { await billing.rtdn(JSON.parse(raw.toString('utf8'))); } catch (e) { log('rtdn error', e && e.message); }
      return send(res, 200, { ok: true });   // always ack so Pub/Sub does not retry forever
    }
    if (req.method !== 'POST' || !['/v1/chat', '/v1/talk', '/v1/tts', '/v1/report', '/v1/verify', '/v1/me', '/v1/reward'].includes(path)) return send(res, 404, { error: { code: 404, message: 'not found' } });
    if (!keys.length || !APP_SECRETS.length) return send(res, 503, { error: { code: 503, message: 'not configured' } });
    const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
    const ipb = bucket(perIp, ip); if (++ipb.n > LIM.ipPerDay) return tooMany(res, 'network daily limit', msToMidnight(), true);
    let raw; try { raw = await readBody(req, LIM.bodyBytes + (path === '/v1/chat' ? LIM.audioB64 : 0)); } catch (e) { return send(res, 413, { error: { code: 413, message: 'too large' } }); }
    const inst = verify(req, path, raw); if (!inst) return send(res, 401, { error: { code: 401, message: 'unsigned' } });
    let j; try { j = JSON.parse(raw.toString('utf8')); } catch (e) { return send(res, 400, { error: { code: 400, message: 'bad json' } }); }
    if (path === '/v1/chat') return await chat(req, res, inst, j, ip);
    if (path === '/v1/talk') return await talk(req, res, inst, j);
    if (path === '/v1/me') return send(res, 200, await status(inst));
    if (path === '/v1/verify') { const r = await billing.verify(inst, j); log('verify', r.code); return send(res, r.code, r.body); }
    if (path === '/v1/reward') {   // test-ads mode only: the app reports a finished rewarded ad (real ads use /v1/ssv instead)
      if (!LIM.adsTrustClient) return send(res, 403, { ok: false, message: 'use SSV' });
      const b = await ubucket(inst); if (b.ads >= LIM.adsPerDay) return send(res, 429, { ok: false, message: 'ad limit' });
      b.ads++; b.bonus += LIM.adChats; usave(inst); return send(res, 200, await status(inst));
    }
    if (path === '/v1/report') {   // "Report reply" (Play AI-generated content policy): logged for review; no install id / IP stored with it
      const b = bucket(perInstall, inst); if ((b.rep = (b.rep || 0) + 1) > 10) return tooMany(res, 'report limit', msToMidnight(), true);
      log('REPORT', JSON.stringify({ reason: clip(j.reason, 40), reply: clip(j.reply, 400) }));
      return send(res, 200, { ok: true });
    }
    return await tts(req, res, inst, j);
  } catch (e) {
    log('error', e && e.name);
    if (!res.headersSent) send(res, 500, { error: { code: 500, message: 'server error' } }); else res.end();
  }
});
// v1.0.1 keep warm: the free host sleeps after 15 min without inbound traffic (a cold start costs 16-60 s on her first reply).
// It pings its own public URL every 10 min (goes through Render's edge = inbound traffic). A GitHub Actions cron is the backup waker.
const SELF = env('KEEPALIVE_URL', env('RENDER_EXTERNAL_URL', ''));
// Render's 750 free instance hours per month are shared by EVERY free service in the workspace, so by default it stays awake only for
// KEEPALIVE_IDLE_H hours after the last app request (0 = always awake). The app also wakes it when it opens / the phone is unlocked.
let lastAppAt = Date.now();
const IDLE_H = num('KEEPALIVE_IDLE_H', 8);
if (SELF && env('KEEPALIVE', '1') === '1') setInterval(() => {
  if (IDLE_H > 0 && Date.now() - lastAppAt > IDLE_H * 3600e3) return;   // nobody used her for hours: let the host sleep (saves free hours)
  fetch(SELF.replace(/\/$/, '') + '/healthz', { headers: { 'x-keepalive': '1' }, signal: AbortSignal.timeout(20000) }).catch(() => {});
}, num('KEEPALIVE_MIN', 10) * 60 * 1000).unref();
module.exports = { sanitize, speakOf, catTag, persona };
if (require.main !== module) { /* imported by tests */ } else
server.listen(PORT, () => log('aipet-proxy listening', PORT, 'keys', keys.length, 'secrets', APP_SECRETS.length));
setInterval(() => { rollDay(); log('stats', JSON.stringify({ day, budget, installs: perInstall.size, keys: keys.map(k => ({ id: k.id, ok: k.ok, fail: k.fail, auth: k.auth, cooling: Object.keys(k.cool).filter(m => k.cool[m] > Date.now()) })) })); }, 30 * 60 * 1000).unref();
