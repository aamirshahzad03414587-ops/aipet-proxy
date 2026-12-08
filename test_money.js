// local check of the free-limit / reward / status flow (prints statuses only)
const crypto = require('crypto'); const BASE = process.env.BASE, SEC = process.env.APP_SECRET, INST = crypto.randomUUID();
async function call(path, obj) { const body = JSON.stringify(obj), ts = String(Date.now());
  const sig = crypto.createHmac('sha256', SEC).update(INST + '\n' + ts + '\n' + path + '\n' + crypto.createHash('sha256').update(body).digest('hex')).digest('hex');
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-install': INST, 'x-ts': ts, 'x-sig': sig }, body }); return [r.status, r.headers.get('x-pay'), (await r.text()).slice(0, 220)]; }
(async () => {
  console.log('me', await call('/v1/me', {}));
  console.log('chat1', (await call('/v1/chat', { user: 'say hi in 3 words' })).slice(0, 2));
  console.log('chat2', await call('/v1/chat', { user: 'again' }));
  console.log('tts over', await call('/v1/tts', { text: 'hi', tag: '[warmly, playfully]' }));
  console.log('reward', await call('/v1/reward', {}));
  console.log('verify', await call('/v1/verify', { productId: 'hearts_50', purchaseToken: 'x' }));
  console.log('report', await call('/v1/report', { reason: 'test', reply: 'test reply' }));
})();
