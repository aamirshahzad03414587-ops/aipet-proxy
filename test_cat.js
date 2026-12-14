// v1.1 cat check through a local proxy: a short chat (replies only) + one /v1/talk with voice saved to OUT_WAV. No secrets printed.
const crypto = require('crypto'); const fs = require('fs'); const BASE = process.env.BASE, SEC = process.env.APP_SECRET, INST = crypto.randomUUID();
async function call(path, obj) { const body = JSON.stringify(obj), ts = String(Date.now());
  const sig = crypto.createHmac('sha256', SEC).update(INST + '\n' + ts + '\n' + path + '\n' + crypto.createHash('sha256').update(body).digest('hex')).digest('hex');
  return fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-install': INST, 'x-ts': ts, 'x-sig': sig }, body }); }
const sleep = ms => new Promise(r => setTimeout(r, ms));
const parse = t => JSON.parse(JSON.parse(t).candidates[0].content.parts.filter(p => !p.thought).map(p => p.text).join(''));
(async () => {
  const hist = []; const mem = { bond: 12, hour: 20, secretsTold: [], facts: ['has a job interview on Friday'], userName: 'Aamir', topics: [] };
  const qs = (process.env.QS || 'hey kitty, what are you doing?|how was your day?|tell me a secret|I am nervous about friday|what is 15% of 80?|you are so cute|talk dirty to me').split('|');
  for (const q of qs) { let j = null;
    for (let a = 0; a < 3 && !j; a++) { const r = await call('/v1/chat', { user: q, history: hist, petName: 'Mochi', mem, character: 'cat' }); const t = await r.text();
      try { j = parse(t); } catch (e) { process.stderr.write('retry ' + r.status + '\n'); await sleep(12000); } }
    if (!j) { console.log('> ' + q + '\n  (no reply)'); continue; }
    console.log('> ' + q + '\n  ' + j.reply + '  [' + j.mood + ', sfx=' + j.sfx + ', fact=' + j.fact + ', secret=' + j.secret + ']');
    hist.push({ role: 'user', text: q }, { role: 'model', text: j.reply }); if (j.secret) mem.secretsTold.push(j.secret); if (j.fact) mem.facts.push(j.fact); if (j.topic) mem.topics.push(j.topic);
    await sleep(4000); }
  // girl backward-compat (no character field)
  { const r = await call('/v1/chat', { user: 'hi, what are you doing?', history: [], petName: 'Sakura', mem: { hour: 20 } }); try { console.log('girl (no character field): ' + parse(await r.text()).reply); } catch (e) { console.log('girl chat status', r.status); } }
  if (process.env.OUT_WAV) { await sleep(4000);
    const r = await call('/v1/talk', { user: 'I am home! did you miss me?', history: hist.slice(-4), petName: 'Mochi', mem, character: 'cat' });
    const t = await r.text(); const pcm = [];
    for (const blk of t.split('\n\n')) { if (blk.startsWith('event: text')) { try { console.log('talk reply: ' + parse(blk.slice(blk.indexOf('data: ') + 6)).reply); } catch (e) {} }
      else if (blk.startsWith('event: tts')) console.log(blk.replace(/\n/g, ' ').slice(0, 200));
      else if (blk.startsWith('data:')) { try { const d = JSON.parse(blk.slice(5)); for (const p of d.candidates[0].content.parts) if (p.inlineData) pcm.push(Buffer.from(p.inlineData.data, 'base64')); } catch (e) {} } }
    const b = Buffer.concat(pcm); const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + b.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(24000, 24); h.writeUInt32LE(48000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(b.length, 40);
    fs.writeFileSync(process.env.OUT_WAV, Buffer.concat([h, b])); console.log('voice seconds', (b.length / 48000).toFixed(2)); }
})();
