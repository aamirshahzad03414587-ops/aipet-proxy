// one cat /v1/talk against BASE; saves the voice as raw PCM to OUT_PCM (24 kHz s16 mono)
const crypto = require('crypto'); const INST = crypto.randomUUID(); const path = '/v1/talk';
const body = JSON.stringify({ user: process.env.Q || 'I am home! did you miss me?', history: [], petName: 'Mochi', mem: { hour: 20 }, character: 'cat' }), ts = String(Date.now());
const sig = crypto.createHmac('sha256', process.env.APP_SECRET).update(INST + '\n' + ts + '\n' + path + '\n' + crypto.createHash('sha256').update(body).digest('hex')).digest('hex');
fetch(process.env.BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-install': INST, 'x-ts': ts, 'x-sig': sig }, body }).then(async r => {
  const t = await r.text(); console.log('status', r.status); const pcm = [];
  for (const b of t.split(/\r?\n\r?\n/)) {
    if (b.startsWith('event: text')) { try { console.log('reply:', JSON.parse(JSON.parse(b.slice(b.indexOf('data: ') + 6)).candidates[0].content.parts.filter(p => !p.thought).map(p => p.text).join('')).reply); } catch (e) {} }
    else if (b.startsWith('event:')) console.log(b.replace(/\n/g, ' ').slice(0, 160));
    else if (b.startsWith('data:')) { try { for (const p of JSON.parse(b.slice(5)).candidates[0].content.parts) if (p.inlineData) pcm.push(Buffer.from(p.inlineData.data, 'base64')); } catch (e) {} } }
  const B = Buffer.concat(pcm); require('fs').writeFileSync(process.env.OUT_PCM, B); console.log('seconds', (B.length / 48000).toFixed(2)); });
