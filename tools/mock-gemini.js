'use strict';
/*
 * A stand-in for the Gemini API, for testing Virtual DJ without a key or quota.
 *
 *   node tools/mock-gemini.js            (listens on 127.0.0.1:8799)
 *   set VDJ_GEMINI_BASE=http://127.0.0.1:8799/v1beta
 *   set VDJ_GEMINI_KEY=test
 *   node server.js
 *
 * Text requests get a canned script; speech requests get a two-tone beep as a WAV.
 * GET /mode?m=ok | quota-day | quota-day-first | quota-minute | badkey | pcm | stray | stray-once   switches how it answers.
 * GET /seen   the last 20 requests it got (model, and the instructions of a text request).
 */
const http = require('http');
const PORT = Number(process.env.MOCK_PORT || 8799);
let mode = 'ok';
const seen = [];

function tone(seconds, raw) {
  const rate = 24000, n = Math.floor(rate * seconds), pcm = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate, f = t % 0.5 < 0.25 ? 440 : 660;
    const env = Math.min(1, i / 600, (n - i) / 600);
    pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * f * t) * 9000 * env), i * 2);
  }
  if (raw) return pcm;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname === '/mode') { mode = url.searchParams.get('m') || mode; return json(200, { mode }); }
  if (url.pathname === '/seen') return json(200, seen.slice(-20));
  if (req.method !== 'POST' || url.pathname !== '/v1beta/interactions') return json(404, { error: { message: 'not found' } });
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    let body;
    try { body = JSON.parse(raw); } catch { return json(400, { error: { message: 'bad json' } }); }
    seen.push({ model: body.model, keys: Object.keys(body), hasKey: !!req.headers['x-goog-api-key'], system: typeof body.system_instruction === 'string' ? body.system_instruction : undefined, input: typeof body.input === 'string' ? body.input : undefined });
    if (!req.headers['x-goog-api-key'] || mode === 'badkey') return json(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.' } });
    const isTts = /tts/.test(body.model || '');
    // quota-day-first: only the main voice model is out for the day, so the app has to choose among the others
    if (mode === 'quota-day-first' && body.model === 'gemini-3.8-flash-tts') return json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for metric generate_requests_per_day (free tier).' } });
    if (mode === 'quota-day' && isTts) return json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for metric generate_requests_per_day (free tier).' } });
    if (mode === 'quota-minute' && isTts) return json(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for requests per minute.', details: [{ retryDelay: '21s' }] } });
    if (isTts) {
      const part = body.input && body.input[0] && body.input[0].content && body.input[0].content[0];
      // like the real one: the earlier preview voices refuse the 3.8 way of giving the delivery
      if (/tts-preview|preview-tts/.test(body.model) && part && part.annotations) return json(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Speech metadata is not supported for this model.' } });
      seen[seen.length - 1].spoken = part && part.text;
      const voice = body.generation_config && body.generation_config.speech_config && body.generation_config.speech_config[0] && body.generation_config.speech_config[0].voice;
      if (!part || part.type !== 'text' || !part.text || !voice || !body.response_format || body.response_format.type !== 'audio') {
        return json(400, { error: { message: 'mock: speech request is not shaped like the docs' } });
      }
      const secs = Math.min(8, Math.max(1.5, part.text.length / 40));
      const pcmMode = mode === 'pcm';
      return json(200, { id: 'mock', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'audio', mime_type: pcmMode ? 'audio/l16;rate=24000' : 'audio/wav', data: tone(secs, pcmMode).toString('base64') }] }] });
    }
    if (typeof body.input !== 'string' || typeof body.system_instruction !== 'string') return json(400, { error: { message: 'mock: text request is not shaped like the docs' } });
    const next = /UP NEXT: "([^"]+)"/.exec(body.input), prev = /JUST PLAYED: "([^"]+)"/.exec(body.input), now = /(?:PLAYING NOW|STARTING NOW): "([^"]+)"/.exec(body.input);
    // stray / stray-once: a letter from another alphabet slips into the script, as a real model sometimes does
    const stray = mode === 'stray' || mode === 'stray-once';
    if (mode === 'stray-once') mode = 'ok';
    const script = [stray ? 'Mock DJ hתre.' : 'Mock DJ here.', prev ? `That was ${prev[1]}.` : '', now ? `This is ${now[1]}.` : '',
      /WEATHER/.test(body.input) ? 'Weather noted.' : '', /TIME CHECK/.test(body.input) ? 'Time noted.' : '',
      /LISTENER MESSAGES/.test(body.input) ? 'Messages noted.' : '', next ? `<short pause> Up next, ${next[1]}.` : ''].filter(Boolean).join(' ');
    return json(200, { id: 'mock', status: 'completed', steps: [{ type: 'thought', content: [] }, { type: 'model_output', content: [{ type: 'text', text: `STYLE: bright and breezy\nSCRIPT: ${script}` }] }] });
  });
}).listen(PORT, '127.0.0.1', () => console.log(`mock Gemini on http://127.0.0.1:${PORT}/v1beta`));
