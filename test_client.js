// usage: BASE=... APP_SECRET=... node test_client.js   (prints only status / sizes / reply text)
const crypto = require('crypto');
const BASE = process.env.BASE, SEC = process.env.APP_SECRET, INST = crypto.randomUUID();
async function call(path, obj, bad) {
  const body = JSON.stringify(obj), ts = String(Date.now());
  const msg = INST + '\n' + ts + '\n' + path + '\n' + crypto.createHash('sha256').update(body).digest('hex');
  const sig = crypto.createHmac('sha256', bad ? 'nope' : SEC).update(msg).digest('hex');
  const t0 = Date.now(); const r = await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-install': INST, 'x-ts': ts, 'x-sig': sig }, body });
  const buf = Buffer.from(await r.arrayBuffer()); return { code: r.status, ms: Date.now() - t0, buf, model: r.headers.get('x-tts-model') };
}
(async () => {
  let t0 = Date.now(); const p = await fetch(BASE + '/v1/ping'); console.log('ping', p.status, Date.now() - t0, 'ms', await p.text());
  console.log('unsigned ->', (await call('/v1/chat', { user: 'hi' }, true)).code);
  const c = await call('/v1/chat', { model: 'gemini-3.1-flash-lite', user: process.argv[2] || 'hi baby, what is the capital of Australia?', history: [], petName: 'Sakura', ctx: 'Local time 9:30 PM.' });
  let txt = ''; try { const j = JSON.parse(c.buf); txt = j.candidates[0].content.parts.filter(p => !p.thought).map(p => p.text).join(''); } catch (e) { txt = c.buf.toString().slice(0, 200); }
  console.log('chat', c.code, c.ms, 'ms', txt);
  let speak = 'Canberra, Master. Did you miss me?'; try { speak = JSON.parse(txt).reply || speak; } catch (e) {}
  if (process.env.NO_TTS) return;
  const t = await call('/v1/tts', { model: 'gemini-3.8-flash-lite-tts', text: speak, tag: '[warmly, playfully]' });
  const s = t.buf.toString(); const n = (s.match(/"data":/g) || []).length; let bytes = 0; for (const m of s.matchAll(/"data":\s*"([A-Za-z0-9+/=]+)"/g)) bytes += Buffer.from(m[1], 'base64').length;
  console.log('tts', t.code, t.ms, 'ms model', t.model, 'chunks', n, 'pcm bytes', bytes, '≈', (bytes / 48000).toFixed(2), 's', t.code !== 200 ? s.slice(0, 200) : '');
})();
