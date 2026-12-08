// small-talk check through the local proxy (prints her replies only)
const crypto = require('crypto'); const BASE = process.env.BASE, SEC = process.env.APP_SECRET, INST = crypto.randomUUID();
async function call(path, obj) { const body = JSON.stringify(obj), ts = String(Date.now());
  const sig = crypto.createHmac('sha256', SEC).update(INST + '\n' + ts + '\n' + path + '\n' + crypto.createHash('sha256').update(body).digest('hex')).digest('hex');
  const r = await fetch(BASE + path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-install': INST, 'x-ts': ts, 'x-sig': sig }, body }); return [r.status, await r.text()]; }
(async () => {
  const hist = []; const mem = { bond: 12, hour: 21, secretsTold: [], facts: ['has a job interview on Friday'], userName: 'Aamir', topics: [] };
  for (const q of ['hey what are you doing?', 'how was your day?', 'tell me a secret', 'another secret?', 'what is 15% of 80?', 'I am tired today']) {
    const [c, t] = await call('/v1/chat', { user: q, history: hist, petName: 'Sakura', mem, model: 'gemini-3.5-flash-lite' });
    let j = {}; try { const tx = JSON.parse(t).candidates[0].content.parts.filter(p => !p.thought).map(p => p.text).join(''); j = JSON.parse(tx); } catch (e) { console.log(q, '->', c, t.slice(0, 150)); continue; }
    console.log('> ' + q + '\n  ' + j.reply + '  [' + j.mood + ' fact=' + j.fact + ' secret=' + j.secret + ' topic=' + j.topic + ']');
    hist.push({ role: 'user', text: q }, { role: 'model', text: j.reply }); if (j.secret) mem.secretsTold.push(j.secret); if (j.fact) mem.facts.push(j.fact); if (j.topic) mem.topics.push(j.topic);
    await new Promise(r => setTimeout(r, 1500));
  }
})();
