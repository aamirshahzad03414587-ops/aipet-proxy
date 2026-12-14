// the voice text /v1/talk builds must equal the app's ChatCore.sanitize (Java). Expected outputs were produced by the Java code (v18/san).
const { sanitize } = require('./server.js');
const cases = [
  ["*giggles* Oh hey Master, I'm just reading on the sofa... what about you? 😘", "Oh hey Master, I'm just reading on the sofa... What about you?"],
  ["hehe you're so silly!! (blushes) mmm I missed you~", "You're so silly!! I missed you"],
  ["Hmm... let me think. Haha, okay okay — pizza tonight?", "Let me think. Okay okay — pizza tonight?"],
  ["uh I don't know.. maybe? sigh. Mwah!", "I don't know. Maybe?!"],
  ["ummm, ok, , , fine!. Sure?. 123 apples. ... wait", "Ok, fine! Sure? 123 apples.... Wait"],
];
let bad = 0; for (const [i, o] of cases) { const s = sanitize(i); if (s !== o) { bad++; console.log('DIFF', JSON.stringify(i), JSON.stringify(s), JSON.stringify(o)); } }
console.log(bad ? 'FAIL ' + bad : 'ok ' + cases.length); process.exit(bad ? 1 : 0);
