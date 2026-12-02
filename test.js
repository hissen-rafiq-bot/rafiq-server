'use strict';
// End-to-end test with fake Gemini and fake WhatsApp (Graph) servers. No network, no real keys.
const http = require('http'), crypto = require('crypto'), { spawn } = require('child_process');
const assert = require('assert');
const sent = [], geminiBodies = [], uploads = [], ttsHits = [];
let failAllTts = false;
function wavBytes() { const n = 24000; const pcm = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 20)), i * 2); const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(24000, 24); h.writeUInt32LE(48000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(pcm.length, 40); return Buffer.concat([h, pcm]); }
let geminiCalls = 0;
const fake = http.createServer((req, res) => {
  const c = []; req.on('data', d => c.push(d)); req.on('end', () => {
    const raw = Buffer.concat(c); const body = raw.toString();
    if (req.url.endsWith('/dl')) { res.end(Buffer.from('fake-incoming-voice')); return; }
    if (req.method === 'GET' && req.url.endsWith('/voicemedia')) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ url: 'http://127.0.0.1:18778/dl', mime_type: 'audio/ogg; codecs=opus' })); return; }
    if (req.url.includes('/media')) { uploads.push(raw); res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ id: 'media1' })); return; }
    if (req.url.includes('-tts') && req.url.includes('generateContent')) {
      const model = req.url.split('/models/')[1].split(':')[0]; ttsHits.push(model);
      if (failAllTts || model === 'gemini-3.8-flash-lite-tts') { res.statusCode = 429; res.end('{"error":"quota"}'); return; }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wavBytes().toString('base64') } }] } }] })); return;
    }
    if (req.url.includes('/messages')) { sent.push(JSON.parse(body)); res.end('{}'); return; }
    if (req.url.includes('generateContent')) {
      const j = JSON.parse(body); geminiBodies.push(j); geminiCalls++;
      const last = JSON.stringify(j.contents[j.contents.length - 1]);
      let parts;
      if (last.includes('افتح الواتساب')) parts = [{ functionCall: { name: 'phone_action', args: { action: 'open_app', name: 'WhatsApp' } } }];
      else if (last.includes('الغياب')) parts = [{ functionCall: { name: 'away_mode', args: { on: true, reason: 'في السوق', hours: 3 } } }];
      else if (last.includes('functionResponse')) parts = [{ text: 'فتحت لك الواتساب.' }];
      else parts = [{ text: 'أهلين يا حسين.' }];
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ candidates: [{ content: { role: 'model', parts } }] })); return;
    }
    res.statusCode = 404; res.end('{}');
  });
});
const get = (p, h) => new Promise((r, j) => http.get('http://127.0.0.1:18777' + p, { headers: h || {} }, x => { let d = ''; x.on('data', c => d += c); x.on('end', () => r({ s: x.statusCode, b: d })); }).on('error', j));
const post = (p, body, h) => new Promise((r, j) => { const q = http.request('http://127.0.0.1:18777' + p, { method: 'POST', headers: h || {} }, x => { let d = ''; x.on('data', c => d += c); x.on('end', () => r({ s: x.statusCode, b: d })); }); q.on('error', j); q.end(body); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SECRET = 'appsecret', OWNER = '23500000001';
function wa(from, text) {
  const raw = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: 'm' + Math.random(), from, type: 'text', text: { body: text } }] } }] }] });
  return post('/webhook', raw, { 'x-hub-signature-256': 'sha256=' + crypto.createHmac('sha256', SECRET).update(raw).digest('hex') });
}
(async () => {
  await new Promise(r => fake.listen(18778, r));
  const dir = require('fs').mkdtempSync('/tmp/rq-');
  const srv = spawn('node', ['server.js'], { env: { ...process.env, PORT: '18777', DATA_DIR: dir, VERIFY_TOKEN: 'vt', APP_SECRET: SECRET, WA_TOKEN: 'x', PHONE_NUMBER_ID: '111', OWNER_NUMBER: '+' + OWNER, PAIR_TOKEN: 'pair', GEMINI_API_KEY: 'k', GEMINI_BASE: 'http://127.0.0.1:18778', GRAPH_BASE: 'http://127.0.0.1:18778', DAILY_AI_LIMIT: '50' }, stdio: 'inherit' });
  await sleep(800);
  try {
    assert.strictEqual((await get('/webhook?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=abc')).b, 'abc'); console.log('ok verify handshake');
    assert.strictEqual((await get('/webhook?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=abc')).s, 403); console.log('ok bad verify rejected');
    assert.strictEqual((await post('/webhook', '{}', { 'x-hub-signature-256': 'sha256=00' })).s, 401); console.log('ok bad signature rejected');
    assert.strictEqual((await get('/phone/ping')).s, 401); console.log('ok phone endpoint needs token');
    await wa('23599999999', 'مرحبا'); await sleep(500);
    assert.strictEqual(sent.length, 0); console.log('ok non-owner ignored, no AI call: ' + geminiCalls);
    await wa(OWNER, 'مرحبا'); await sleep(800);
    assert.strictEqual(sent.length, 1); assert.strictEqual(sent[0].to, OWNER); assert(sent[0].text.body.includes('أهلين')); console.log('ok owner text -> reply');
    assert(JSON.stringify(geminiBodies[0].systemInstruction).includes('تشادية')); console.log('ok dialect prompt sent');
    await wa(OWNER, 'علّمني: شنو أخبارك'); await sleep(500);
    assert.strictEqual(sent.length, 2); await wa(OWNER, 'مرحبا ثاني'); await sleep(800);
    assert(JSON.stringify(geminiBodies[geminiBodies.length - 1].systemInstruction).includes('شنو أخبارك')); console.log('ok taught phrase reaches the prompt');
    // phone command round trip
    const poll = get('/phone/poll?wait=20', { Authorization: 'Bearer pair' });
    await wa(OWNER, 'افتح الواتساب');
    const pr = await poll; const cmds = JSON.parse(pr.b).commands;
    assert.strictEqual(cmds.length, 1); assert.strictEqual(cmds[0].action, 'open_app'); console.log('ok phone received command', cmds[0].action);
    await post('/phone/result', JSON.stringify({ id: cmds[0].id, ok: true, result: 'تم' }), { Authorization: 'Bearer pair' });
    await sleep(1200);
    assert(sent[sent.length - 1].text.body.includes('فتحت')); console.log('ok result flowed back into the final reply');
    // ---- away mode command ----
    const poll2 = get('/phone/poll?wait=20', { Authorization: 'Bearer pair' });
    await wa(OWNER, 'شغل وضع الغياب أنا في السوق');
    const c2 = JSON.parse((await poll2).b).commands;
    assert.strictEqual(c2[0].action, 'away_set'); assert.strictEqual(c2[0].args.on, true); assert.strictEqual(c2[0].args.reason, 'في السوق'); assert.strictEqual(c2[0].args.hours, 3); console.log('ok away_mode tool -> phone command', JSON.stringify(c2[0].args));
    await post('/phone/result', JSON.stringify({ id: c2[0].id, ok: true, result: 'وضع الغياب شُغّل' }), { Authorization: 'Bearer pair' });
    await sleep(1200);
    // ---- voice in -> voice out (first TTS model is rate limited, falls back to the next) ----
    const before = sent.length;
    const rawV = JSON.stringify({ entry: [{ changes: [{ value: { messages: [{ id: 'v1', from: OWNER, type: 'audio', audio: { id: 'voicemedia' } }] } }] }] });
    await post('/webhook', rawV, { 'x-hub-signature-256': 'sha256=' + crypto.createHmac('sha256', SECRET).update(rawV).digest('hex') });
    await sleep(2500);
    assert.deepStrictEqual(ttsHits.slice(0, 2), ['gemini-3.8-flash-lite-tts', 'gemini-3.8-flash-tts']); console.log('ok tts fell back after 429 to', ttsHits[1]);
    assert.strictEqual(uploads.length, 1); assert(uploads[0].includes(Buffer.from('OggS'))); assert(uploads[0].includes(Buffer.from('OpusHead'))); console.log('ok uploaded a real OGG/Opus file,', uploads[0].length, 'bytes');
    const last = sent[sent.length - 1]; assert.strictEqual(sent.length, before + 1); assert.strictEqual(last.type, 'audio'); assert.strictEqual(last.audio.id, 'media1'); console.log('ok voice note sent for voice input (no text)');
    assert(JSON.stringify(geminiBodies[geminiBodies.length - 1].systemInstruction).includes('رسالة صوتية') ); console.log('ok voice hint to model: short spoken reply');
    // text in still gets text out
    await wa(OWNER, 'اكتب لي'); await sleep(800);
    assert.strictEqual(sent[sent.length - 1].type, 'text'); console.log('ok text input -> text reply');
    // all TTS models failing -> text fallback, never silence
    failAllTts = true; for (const k of Object.keys({})) { }
    const sw = sent.length; const rawV2 = rawV.replace('"v1"', '"v2"');
    await post('/webhook', rawV2, { 'x-hub-signature-256': 'sha256=' + crypto.createHmac('sha256', SECRET).update(rawV2).digest('hex') });
    await sleep(2500);
    assert.strictEqual(sent.length, sw + 1); assert.strictEqual(sent[sent.length - 1].type, 'text'); console.log('ok TTS unavailable -> text fallback');
    console.log('ALL PASSED');
  } catch (e) { console.error('FAIL', e.message); process.exitCode = 1; }
  srv.kill(); fake.close();
})();
