'use strict';
/*
 * Virtual DJ: local server. No dependencies, Node 18+ only.
 *
 * - serves the studio page (public/)
 * - writes the DJ's words with Gemini and speaks them with Gemini TTS,
 *   moving down a list of free voice models as each one runs out for the day
 * - looks up weather (Open-Meteo) and YouTube titles (oEmbed)
 * - pipes the browser's capture into ffmpeg for YouTube Live or a local recording
 *
 * It listens on 127.0.0.1 only. Keys are kept encrypted for this Windows user (DPAPI).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const VERSION = '1.0.0';
const ROOT = __dirname;
const PUBLIC = path.join(ROOT, 'public');
const DATA = process.env.VDJ_DATA_DIR ? path.resolve(process.env.VDJ_DATA_DIR) : path.join(ROOT, 'data');
const PORT = Number(process.env.VDJ_PORT || 8787);
const HOST = '127.0.0.1';
const GEMINI = (process.env.VDJ_GEMINI_BASE || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');

const FILES = {
  state: path.join(DATA, 'state.json'),
  secrets: path.join(DATA, 'secrets.json'),
  usage: path.join(DATA, 'usage.json'),
  meta: path.join(DATA, 'meta-cache.json'),
  tts: path.join(DATA, 'tts-cache'),
  rec: path.join(DATA, 'recordings'),
};

const VOICES = [
  ['Puck', 'Upbeat'], ['Sulafat', 'Warm'], ['Achird', 'Friendly'], ['Sadachbia', 'Lively'], ['Laomedeia', 'Upbeat'],
  ['Zephyr', 'Bright'], ['Autonoe', 'Bright'], ['Fenrir', 'Excitable'], ['Aoede', 'Breezy'], ['Leda', 'Youthful'],
  ['Zubenelgenubi', 'Casual'], ['Callirrhoe', 'Easy-going'], ['Umbriel', 'Easy-going'], ['Algieba', 'Smooth'],
  ['Despina', 'Smooth'], ['Vindemiatrix', 'Gentle'], ['Achernar', 'Soft'], ['Enceladus', 'Breathy'],
  ['Charon', 'Informative'], ['Rasalgethi', 'Informative'], ['Sadaltager', 'Knowledgeable'], ['Iapetus', 'Clear'],
  ['Erinome', 'Clear'], ['Schedar', 'Even'], ['Kore', 'Firm'], ['Orus', 'Firm'], ['Alnilam', 'Firm'],
  ['Gacrux', 'Mature'], ['Algenib', 'Gravelly'], ['Pulcherrima', 'Forward'],
];
const VOICE_NAMES = new Set(VOICES.map(v => v[0]));

const DEFAULT_SETTINGS = {
  stationName: 'Sunny Side Radio',
  djName: 'Sunny',
  persona: 'Warm, upbeat and a little playful. Loves music and keeps it short.',
  language: 'English',
  city: '',
  timeZone: '',
  units: 'C',
  voice: 'Puck',
  adVoice: '',
  delivery: 'upbeat radio DJ, warm and friendly',
  autoDj: true,
  talkEvery: 2,
  talkSeconds: 20,
  talkOverIntro: true,
  topics: { songs: true, weather: true, time: true },
  adEvery: 4,
  adJingle: true,
  musicVolume: 80,
  duckVolume: 18,
  voiceVolume: 100,
  shuffle: false,
  loop: true,
  textModels: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'],
  ttsModels: ['gemini-3.8-flash-tts', 'gemini-3.8-flash-lite-tts', 'gemini-3.1-flash-tts-preview'],
  rtmpUrl: 'rtmps://a.rtmps.youtube.com/live2',
  liveQuality: '720p',
  ffmpegPath: '',
};

// ---------------------------------------------------------------- small helpers

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}
const clip = (v, max) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const pick = list => list[Math.floor(Math.random() * list.length)];
function httpError(status, message, extra) {
  return Object.assign(new Error(message), { status, extra });
}

function cleanSettings(input, base) {
  const s = JSON.parse(JSON.stringify(base));
  if (!input || typeof input !== 'object') return s;
  const str = (k, max) => { if (typeof input[k] === 'string') s[k] = clip(input[k], max); };
  const num = (k, lo, hi) => {
    const v = Number(input[k]);
    if (input[k] !== '' && input[k] != null && Number.isFinite(v)) s[k] = Math.min(hi, Math.max(lo, Math.round(v)));
  };
  const bool = k => { if (typeof input[k] === 'boolean') s[k] = input[k]; };
  const list = k => {
    let v = input[k];
    if (typeof v === 'string') v = v.split(/[\s,]+/);
    if (!Array.isArray(v)) return;
    const out = [...new Set(v.map(x => String(x).trim()).filter(x => /^[\w.\-]{3,80}$/.test(x)))].slice(0, 6);
    if (out.length) s[k] = out;
  };
  str('stationName', 60); str('djName', 40); str('persona', 400); str('language', 40); str('city', 80);
  str('delivery', 160); str('rtmpUrl', 200); str('ffmpegPath', 300);
  if (['', 'Asia/Bangkok', 'America/Chicago'].includes(input.timeZone)) s.timeZone = input.timeZone;
  if (input.units === 'C' || input.units === 'F') s.units = input.units;
  if (VOICE_NAMES.has(input.voice)) s.voice = input.voice;
  if (input.adVoice === '' || VOICE_NAMES.has(input.adVoice)) s.adVoice = input.adVoice;
  num('talkEvery', 0, 20); num('talkSeconds', 8, 60); num('adEvery', 0, 50);
  num('musicVolume', 0, 100); num('duckVolume', 0, 60); num('voiceVolume', 0, 100);
  bool('autoDj'); bool('talkOverIntro'); bool('adJingle'); bool('shuffle'); bool('loop');
  if (input.topics && typeof input.topics === 'object') {
    for (const k of ['songs', 'weather', 'time']) if (typeof input.topics[k] === 'boolean') s.topics[k] = input.topics[k];
  }
  if (input.liveQuality === '720p' || input.liveQuality === '1080p') s.liveQuality = input.liveQuality;
  list('textModels'); list('ttsModels');
  s.rtmpUrl = s.rtmpUrl.replace(/\/+$/, '');
  if (!/^rtmps?:\/\/\S+$/i.test(s.rtmpUrl)) s.rtmpUrl = base.rtmpUrl;
  if (!s.stationName) s.stationName = base.stationName;
  if (!s.djName) s.djName = base.djName;
  if (!s.language) s.language = base.language;
  return s;
}

function cleanCommercials(input) {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 50).map(a => ({
    id: /^[\w-]{4,40}$/.test(a && a.id) ? a.id : crypto.randomBytes(6).toString('hex'),
    name: clip(a && a.name, 60),
    text: clip(a && a.text, 700),
    enabled: !(a && a.enabled === false),
  })).filter(a => a.name || a.text);
}

// ---------------------------------------------------------------- saved state and keys

fs.mkdirSync(DATA, { recursive: true });
const saved = readJson(FILES.state, {});
const state = {
  settings: cleanSettings(saved.settings, DEFAULT_SETTINGS),
  commercials: cleanCommercials(saved.commercials),
};
const saveState = () => writeJson(FILES.state, state);

let secrets = { geminiKey: '', streamKey: '', youtubeKey: '' };
let secretsProtected = false;

// Windows DPAPI through PowerShell: only this Windows user on this PC can read the keys back.
function dpapi(mode, b64) {
  if (process.platform !== 'win32') throw new Error('DPAPI is Windows only');
  const call = mode === 'protect' ? 'Protect' : 'Unprotect';
  const ps = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    '$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); ' +
    `[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${call}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)))`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
    { input: b64, encoding: 'utf8', windowsHide: true, timeout: 20000 }).trim();
  if (!out || !/^[A-Za-z0-9+/=]+$/.test(out)) throw new Error('DPAPI gave no result');
  return out;
}
function loadSecrets() {
  const f = readJson(FILES.secrets, null);
  if (f) {
    try {
      if (f.dpapi) {
        Object.assign(secrets, JSON.parse(Buffer.from(dpapi('unprotect', f.dpapi), 'base64').toString('utf8')));
        secretsProtected = true;
      } else if (f.plain) Object.assign(secrets, f.plain);
    } catch (e) {
      console.warn('[keys] could not unlock the saved keys (' + e.message + '). Enter them again in Settings.');
    }
  }
  secrets.geminiKey = clip(secrets.geminiKey, 200);
  secrets.streamKey = clip(secrets.streamKey, 200);
  secrets.youtubeKey = clip(secrets.youtubeKey, 200);
  if (process.env.VDJ_GEMINI_KEY) secrets.geminiKey = process.env.VDJ_GEMINI_KEY; // for tests; never saved by itself
}
function saveSecrets() {
  const json = JSON.stringify({ geminiKey: secrets.geminiKey, streamKey: secrets.streamKey, youtubeKey: secrets.youtubeKey });
  try {
    writeJson(FILES.secrets, { v: 1, dpapi: dpapi('protect', Buffer.from(json, 'utf8').toString('base64')) });
    secretsProtected = true;
  } catch (e) {
    console.warn('[keys] encryption unavailable (' + e.message + '); keys saved unencrypted in data/secrets.json');
    writeJson(FILES.secrets, { v: 1, plain: JSON.parse(json) });
    secretsProtected = false;
  }
}

// ---------------------------------------------------------------- free-quota bookkeeping

// Gemini's daily limits reset at midnight Pacific time.
function pacific(d = new Date()) {
  const f = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, secs: (Number(p.hour) % 24) * 3600 + Number(p.minute) * 60 + Number(p.second) };
}
const nextReset = () => Date.now() + (86400 - pacific().secs) * 1000 + 5000;

let usage = readJson(FILES.usage, { day: '', models: {} });
if (!usage || typeof usage.models !== 'object') usage = { day: '', models: {} };
function modelStat(model) {
  const day = pacific().day;
  if (usage.day !== day) {
    for (const m of Object.values(usage.models)) { m.used = 0; m.usedUpUntil = 0; m.coolUntil = 0; m.strikes = 0; m.note = ''; }
    usage.day = day;
  }
  if (!usage.models[model]) usage.models[model] = { used: 0, limit: null, usedUpUntil: 0, coolUntil: 0, strikes: 0, note: '' };
  return usage.models[model];
}
const modelReady = model => { const m = modelStat(model); const t = Date.now(); return t >= m.usedUpUntil && t >= m.coolUntil; };
let usageTimer = null;
function saveUsageSoon() {
  if (usageTimer) return;
  usageTimer = setTimeout(() => { usageTimer = null; try { writeJson(FILES.usage, usage); } catch { /* not fatal */ } }, 500);
}
function noteSuccess(model) {
  const m = modelStat(model);
  m.used++; m.strikes = 0; m.note = '';
  saveUsageSoon();
}
// Decide what a failed call means for this model. Returns 'key' when the API key itself is refused.
function noteFailure(model, err) {
  const m = modelStat(model);
  const status = err.status || 0;
  const blob = (typeof err.body === 'string' ? err.body : JSON.stringify(err.body || '')) + ' ' + err.message;
  let kind = 'error';
  if (status === 429) {
    const daily = /per[\s_-]?day|perday|daily|requests_per_day|\bRPD\b/i.test(blob);
    m.strikes++;
    if (daily || m.strikes >= 3) {
      m.usedUpUntil = nextReset();
      if (m.used > 0) m.limit = m.used;
      m.note = 'Free limit reached for today';
      kind = 'quota';
    } else {
      const hint = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(blob);
      const secs = Math.min(600, Math.max(20, hint ? Number(hint[1]) + 2 : Number(err.retryAfter) || 60));
      m.coolUntil = Date.now() + secs * 1000;
      m.note = 'Resting a moment (per-minute limit)';
      kind = 'busy';
    }
  } else if ((status === 400 || status === 401 || status === 403) && /api[\s_-]?key|unauthenticated|credential/i.test(blob)) {
    kind = 'key';
  } else if (status === 404 || (status === 403 && /model|permission|not\s+available|billing/i.test(blob))) {
    m.coolUntil = Date.now() + 6 * 3600 * 1000;
    m.note = 'Not available for this key';
    kind = 'missing';
  } else if (status >= 500 || /overloaded|high demand|temporarily unavailable/i.test(blob)) {
    // Google's side is busy ("experiencing high demand"): rest this model so that every break does not wait for it
    m.coolUntil = Date.now() + 3 * 60 * 1000;
    m.note = 'Busy on Google\'s side, resting 3 minutes';
    kind = 'busy';
  }
  saveUsageSoon();
  return kind;
}
function usageSummary() {
  const row = model => {
    const m = modelStat(model);
    const t = Date.now();
    let status = 'ready', until = 0;
    if (t < m.usedUpUntil) { status = 'used_up'; until = m.usedUpUntil; }
    else if (t < m.coolUntil) { status = m.note.startsWith('Not available') ? 'unavailable' : 'resting'; until = m.coolUntil; }
    return { model, used: m.used, limit: m.limit, status, until, note: status === 'ready' ? '' : m.note };
  };
  const voice = state.settings.ttsModels.map(row);
  return {
    hasKey: !!secrets.geminiKey,
    voice,
    text: state.settings.textModels.map(row),
    voiceReady: !!secrets.geminiKey && voice.some(v => v.status === 'ready'),
    voiceUsedToday: voice.reduce((n, v) => n + v.used, 0),
    resetAt: nextReset(),
  };
}

// ---------------------------------------------------------------- Gemini (Interactions API)

async function geminiCall(body, timeoutMs) {
  let res, text;
  try {
    res = await fetch(`${GEMINI}/interactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': secrets.geminiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    throw Object.assign(new Error('Could not reach Gemini (' + (e.name === 'TimeoutError' ? 'timed out' : e.message) + ')'), { status: 0 });
  }
  let json = null;
  try { json = JSON.parse(text); } catch { /* keep the raw text */ }
  if (!res.ok) {
    const msg = (json && json.error && json.error.message) || text.slice(0, 300) || `HTTP ${res.status}`;
    throw Object.assign(new Error(msg), { status: res.status, body: json || text, retryAfter: res.headers.get('retry-after') });
  }
  return json || {};
}
function outputItems(json) {
  const items = [];
  const steps = Array.isArray(json.steps) ? json.steps : [];
  for (const s of steps) {
    if (s && s.type && s.type !== 'model_output') continue;
    if (s && Array.isArray(s.content)) items.push(...s.content);
  }
  if (Array.isArray(json.outputs)) items.push(...json.outputs); // older response shape
  return items.filter(Boolean);
}
function outputText(json) {
  if (typeof json.output_text === 'string' && json.output_text.trim()) return json.output_text;
  return outputItems(json).filter(i => i.type === 'text' && typeof i.text === 'string').map(i => i.text).join('').trim();
}
function outputAudio(json) {
  const audio = outputItems(json).filter(i => i.type === 'audio' && typeof i.data === 'string');
  return audio.length ? audio[audio.length - 1] : null;
}

// Try each model in order; a model that is out of free quota is skipped until the daily reset.
async function withModels(models, skip, attempt) {
  if (!secrets.geminiKey) throw Object.assign(new Error('No Gemini key yet'), { note: 'nokey' });
  let last = null;
  let note = 'quota';
  for (const model of models) {
    if (!modelReady(model) || (skip && skip(model))) continue;
    try {
      const out = await attempt(model);
      if (out) { noteSuccess(model); return { out, model }; }
      last = new Error('Empty reply from ' + model);
      note = 'error';
    } catch (e) {
      last = e;
      const kind = noteFailure(model, e);
      console.warn(`[gemini] ${model}: ${e.status || ''} ${String(e.message).slice(0, 200)}`);
      if (kind === 'key') throw Object.assign(new Error('Gemini did not accept the API key'), { note: 'badkey' });
      if (kind !== 'quota' && kind !== 'busy') note = 'error';
    }
  }
  if (!last) { // nothing could even be tried: all spent for the day, or some only resting for a few minutes
    const resting = models.some(m => !(skip && skip(m)) && Date.now() >= modelStat(m).usedUpUntil && Date.now() < modelStat(m).coolUntil);
    throw Object.assign(new Error(resting ? 'The free models are resting for a moment' : 'Every free model is used up for today'), { note: resting ? 'busy' : 'quota' });
  }
  throw Object.assign(last, { note });
}

async function generateText(system, input) {
  const { out, model } = await withModels(state.settings.textModels, null, async model => {
    const json = await geminiCall({ model, system_instruction: system, input, store: false }, 40000);
    return outputText(json);
  });
  return { text: out, model };
}

function ensureWav(buf, mime) {
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF') return buf;
  const m = /rate=(\d+)/.exec(mime || '');
  const rate = m ? Number(m[1]) : 24000;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + buf.length, 4); h.write('WAVE', 8); h.write('fmt ', 12);
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36);
  h.writeUInt32LE(buf.length, 40);
  return Buffer.concat([h, buf]);
}

const plainStyleVoices = new Set(); // voice models found to refuse "speech metadata"
// Text to speech. Returns { wav, engine, cached } or throws with .note (nokey | quota | busy | badkey | error).
async function synthesize({ text, style, voice, cacheable }) {
  const hash = crypto.createHash('sha1').update([voice, style, text].join('\n')).digest('hex');
  const file = path.join(FILES.tts, hash + '.wav');
  if (cacheable && fs.existsSync(file)) return { wav: fs.readFileSync(file), engine: 'saved', cached: true };
  const thai = /\p{Script=Thai}/u.test(text); // Flash-Lite TTS does not speak Thai
  const ask = async (model, plain) => {
    // The 3.8 voices take the delivery as "speech metadata" beside the words. The earlier preview voices refuse that
    // ("Speech metadata is not supported for this model"): for them the delivery goes in front of the words as a
    // direction, and the <tags> of the newer voices, which they might read aloud, become plain pauses.
    const part = plain
      ? { type: 'text', text: (style ? `Say in this style (${style}): ` : '') + text.replace(/<short pause>/gi, ' ... ').replace(/<[a-z ]{2,20}>/gi, ' ').replace(/\s+/g, ' ').trim() }
      : { type: 'text', text, ...(style ? { annotations: [{ type: 'speech_metadata', style }] } : {}) };
    const json = await geminiCall({
      model,
      input: [{ type: 'user_input', content: [part] }],
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice }] },
    }, 90000);
    const a = outputAudio(json);
    return a ? ensureWav(Buffer.from(a.data, 'base64'), a.mime_type) : null;
  };
  const { out, model } = await withModels(state.settings.ttsModels, m => thai && /lite/i.test(m), async model => {
    if (plainStyleVoices.has(model) || /tts-preview|preview-tts|gemini-2\./i.test(model)) return ask(model, true);
    try { return await ask(model, false); } catch (e) {
      if (!/speech metadata is not supported/i.test(String(e.message))) throw e;
      plainStyleVoices.add(model); // learned from the refusal: remember it for this run
      return ask(model, true);
    }
  });
  if (cacheable) {
    try {
      fs.mkdirSync(FILES.tts, { recursive: true });
      fs.writeFileSync(file, out);
      pruneTtsCache();
    } catch { /* cache is optional */ }
  }
  return { wav: out, engine: model, cached: false };
}
function pruneTtsCache() {
  const files = fs.readdirSync(FILES.tts).filter(f => f.endsWith('.wav'))
    .map(f => ({ f, t: fs.statSync(path.join(FILES.tts, f)).mtimeMs })).sort((a, b) => b.t - a.t);
  for (const x of files.slice(300)) fs.unlinkSync(path.join(FILES.tts, x.f));
}
async function voiceOrNote(req) {
  try {
    const r = await synthesize(req);
    return { audio: r.wav.toString('base64'), engine: r.engine, cached: r.cached, voiceNote: null };
  } catch (e) {
    return { audio: null, engine: null, cached: false, voiceNote: e.note || 'error', voiceError: clip(e.message, 200) };
  }
}

// ---------------------------------------------------------------- weather (Open-Meteo, no key)

const WMO = {
  0: 'clear skies', 1: 'mostly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'foggy', 48: 'foggy',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'light showers', 81: 'showers',
  82: 'heavy showers', 85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorms',
  96: 'thunderstorms with hail', 99: 'thunderstorms with hail',
};
const WMO_TH = {
  0: 'ท้องฟ้าแจ่มใส', 1: 'ท้องฟ้าโปร่ง', 2: 'มีเมฆบางส่วน', 3: 'มีเมฆมาก', 45: 'มีหมอก', 48: 'มีหมอก',
  51: 'ฝนปรอยเล็กน้อย', 53: 'ฝนปรอย', 55: 'ฝนปรอยหนาเม็ด', 56: 'ฝนปรอยเยือกแข็ง', 57: 'ฝนปรอยเยือกแข็ง',
  61: 'ฝนตกเล็กน้อย', 63: 'ฝนตก', 65: 'ฝนตกหนัก', 66: 'ฝนเยือกแข็ง', 67: 'ฝนเยือกแข็ง',
  71: 'หิมะตกเล็กน้อย', 73: 'หิมะตก', 75: 'หิมะตกหนัก', 77: 'เกล็ดหิมะ', 80: 'ฝนโปรยเป็นช่วง ๆ', 81: 'ฝนตกเป็นช่วง ๆ',
  82: 'ฝนตกหนักเป็นช่วง ๆ', 85: 'หิมะตกเป็นช่วง ๆ', 86: 'หิมะตกหนักเป็นช่วง ๆ', 95: 'พายุฝนฟ้าคะนอง',
  96: 'พายุฝนฟ้าคะนองและลูกเห็บ', 99: 'พายุฝนฟ้าคะนองและลูกเห็บ',
};
const WMO_JA = {
  0: '快晴', 1: '晴れ', 2: '晴れ時々曇り', 3: '曇り', 45: '霧', 48: '霧',
  51: '弱い霧雨', 53: '霧雨', 55: '強い霧雨', 56: '着氷性の霧雨', 57: '着氷性の霧雨',
  61: '小雨', 63: '雨', 65: '大雨', 66: '着氷性の雨', 67: '着氷性の雨',
  71: '小雪', 73: '雪', 75: '大雪', 77: '霧雪', 80: '弱いにわか雨', 81: 'にわか雨',
  82: '激しいにわか雨', 85: 'にわか雪', 86: '強いにわか雪', 95: '雷雨',
  96: 'ひょうを伴う雷雨', 99: 'ひょうを伴う雷雨',
};
// The languages the studio's switch offers: 'en', 'th', 'ja'. '' is any other language typed in Settings, which
// still works through Gemini but has no ready-made lines or labels of its own.
function showLang(set) {
  const l = String((set && set.language) || '');
  if (/thai|ไทย/i.test(l)) return 'th';
  if (/japan|日本/i.test(l)) return 'ja';
  return !l || /english/i.test(l) ? 'en' : '';
}
const geoCache = new Map();
let weatherCache = { key: '', at: 0, data: null };
async function getJson(url, ms = 10000) {
  const r = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}
async function getWeather(set = state.settings) {
  const { city, units } = state.settings;
  if (!city) return null;
  const lang = showLang(set) || 'en'; // the place name and the sky come in the show's language
  const key = city.toLowerCase() + '|' + units + '|' + lang;
  if (weatherCache.key === key && Date.now() - weatherCache.at < 10 * 60 * 1000) return weatherCache.data;
  let place = geoCache.get(city.toLowerCase() + '|' + lang);
  if (!place) {
    const g = await getJson('https://geocoding-api.open-meteo.com/v1/search?count=1&language=' + lang + '&format=json&name=' + encodeURIComponent(city));
    const hit = g.results && g.results[0];
    if (!hit) throw httpError(404, `Could not find a place called "${city}"`);
    place = { name: hit.name, country: hit.country || '', lat: hit.latitude, lon: hit.longitude };
    geoCache.set(city.toLowerCase() + '|' + lang, place);
  }
  let w;
  try {
    w = await getJson('https://api.open-meteo.com/v1/forecast?latitude=' + place.lat + '&longitude=' + place.lon +
      '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day' +
      '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=1&timezone=auto' +
      (units === 'F' ? '&temperature_unit=fahrenheit&wind_speed_unit=mph' : ''));
  } catch (e) { // the weather service hiccups now and then (HTTP 503): the last reading will do
    if (weatherCache.key === key && weatherCache.data) return weatherCache.data;
    throw httpError(502, 'The weather service is not answering right now');
  }
  const c = w.current || {}, d = w.daily || {};
  const first = a => (Array.isArray(a) && a.length && a[0] != null ? Math.round(a[0]) : null);
  const data = {
    place: place.name, country: place.country, unit: units === 'F' ? '°F' : '°C', windUnit: units === 'F' ? 'mph' : 'km/h',
    temp: Math.round(c.temperature_2m), feels: Math.round(c.apparent_temperature), humidity: Math.round(c.relative_humidity_2m),
    wind: Math.round(c.wind_speed_10m), code: c.weather_code, isDay: c.is_day !== 0,
    text: WMO[c.weather_code] || 'changeable skies', // English, for the notes Gemini writes from
    textShow: lang === 'th' ? WMO_TH[c.weather_code] || 'อากาศแปรปรวน' : lang === 'ja' ? WMO_JA[c.weather_code] || '変わりやすい天気' : WMO[c.weather_code] || 'changeable skies',
    high: first(d.temperature_2m_max), low: first(d.temperature_2m_min), rainChance: first(d.precipitation_probability_max),
  };
  weatherCache = { key, at: Date.now(), data };
  return data;
}

// ---------------------------------------------------------------- YouTube titles (oEmbed, no key)

let metaCache = readJson(FILES.meta, {});
if (!metaCache || typeof metaCache !== 'object') metaCache = {};
async function videoMeta(id) {
  if (metaCache[id] && metaCache[id].title) return metaCache[id];
  const out = { id, title: '', author: '', gone: false, warn: '' };
  try {
    const r = await fetch('https://www.youtube.com/oembed?format=json&url=' +
      encodeURIComponent('https://www.youtube.com/watch?v=' + id), { signal: AbortSignal.timeout(10000) });
    if (r.ok) {
      const j = await r.json();
      out.title = clip(j.title, 200); out.author = clip(j.author_name, 100);
      metaCache[id] = out;
    } else if (r.status === 404 || r.status === 403 || r.status === 400) {
      out.gone = true; out.warn = r.status === 403 ? 'Private video' : 'Video not found';
    } else if (r.status === 401) {
      out.warn = 'The owner may not allow playing it outside YouTube';
    }
  } catch { /* offline or slow: the player fills the title in when the song starts */ }
  return out;
}
async function tracksMeta(ids) {
  const list = [...new Set(ids)].filter(id => /^[\w-]{11}$/.test(id)).slice(0, 400);
  const result = {};
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < list.length) { const id = list[next++]; result[id] = await videoMeta(id); }
  }));
  const keys = Object.keys(metaCache);
  if (keys.length > 3000) for (const k of keys.slice(0, keys.length - 3000)) delete metaCache[k];
  try { writeJson(FILES.meta, metaCache); } catch { /* cache is optional */ }
  return result;
}

// ---------------------------------------------------------------- playlists the embedded player cannot list
// Some playlists do not hand their song list to outside players. Two official ways around that:
// the YouTube Data API (whole playlist, needs a key with that API switched on) and the public feed (first 15 songs).

let geminiKeyListsPlaylists = null; // null = not tried yet
async function playlistViaApi(listId) {
  const keys = [];
  if (secrets.youtubeKey) keys.push(secrets.youtubeKey);
  if (secrets.geminiKey && geminiKeyListsPlaylists !== false && secrets.geminiKey !== secrets.youtubeKey) keys.push(secrets.geminiKey);
  if (!keys.length) throw httpError(400, 'No key that can read playlists', { reason: 'nokey' });
  let last = null;
  for (const key of keys) {
    try {
      const items = [];
      let page = '';
      for (let n = 0; n < 10; n++) {
        const r = await fetch('https://www.googleapis.com/youtube/v3/playlistItems?part=snippet&maxResults=50&playlistId=' +
          encodeURIComponent(listId) + (page ? '&pageToken=' + encodeURIComponent(page) : ''),
        { headers: { 'X-goog-api-key': key }, signal: AbortSignal.timeout(15000) });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw Object.assign(new Error((j.error && j.error.message) || 'HTTP ' + r.status), { status: r.status });
        for (const it of j.items || []) {
          const sn = it.snippet || {};
          const id = sn.resourceId && sn.resourceId.videoId;
          if (!id || !/^[\w-]{11}$/.test(id)) continue;
          const gone = sn.title === 'Deleted video' || sn.title === 'Private video';
          items.push({ id, title: gone ? '' : clip(sn.title, 200), author: clip(sn.videoOwnerChannelTitle, 100), gone, warn: gone ? sn.title : '' });
        }
        page = j.nextPageToken;
        if (!page) break;
      }
      if (key === secrets.geminiKey) geminiKeyListsPlaylists = true;
      return items;
    } catch (e) {
      last = e;
      if (e.status === 404) throw httpError(404, 'That playlist is private or does not exist.', { reason: 'missing' });
      if (key === secrets.geminiKey) geminiKeyListsPlaylists = false; // this key is for Gemini only: stop asking
    }
  }
  throw httpError(400, last ? last.message : 'Could not read the playlist', { reason: 'refused' });
}
const unxml = s => String(s || '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&');
async function playlistViaFeed(listId) {
  let xml = '';
  try {
    const r = await fetch('https://www.youtube.com/feeds/videos.xml?playlist_id=' + encodeURIComponent(listId), { signal: AbortSignal.timeout(12000) });
    if (r.ok) xml = await r.text();
  } catch { /* handled below */ }
  const items = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const id = /<yt:videoId>([\w-]{11})<\/yt:videoId>/.exec(m[1]);
    if (!id) continue;
    const title = /<title>([\s\S]*?)<\/title>/.exec(m[1]);
    const author = /<author>\s*<name>([\s\S]*?)<\/name>/.exec(m[1]);
    items.push({ id: id[1], title: clip(unxml(title && title[1]), 200), author: clip(unxml(author && author[1]), 100), gone: false, warn: '' });
  }
  if (!items.length) throw httpError(404, 'Could not read that playlist. Check the link, and that the playlist is Public or Unlisted.', { reason: 'missing' });
  return items;
}
async function readPlaylist(body) {
  const listId = String((body && body.list) || '');
  if (!/^[\w-]{10,80}$/.test(listId)) throw httpError(400, 'That is not a playlist link');
  let items;
  if (body.via === 'feed') items = await playlistViaFeed(listId);
  else {
    // "No key for this" is an ordinary answer, not an error: the page then tries the other ways.
    try { items = await playlistViaApi(listId); } catch (e) {
      if (e.extra && e.extra.reason === 'missing') throw e;
      return { items: null, via: 'api', reason: (e.extra && e.extra.reason) || 'refused' };
    }
  }
  for (const it of items) if (it.title) metaCache[it.id] = { id: it.id, title: it.title, author: it.author, gone: false, warn: '' };
  try { writeJson(FILES.meta, metaCache); } catch { /* cache is optional */ }
  return { items, via: body.via === 'feed' ? 'feed' : 'api' };
}

// ---------------------------------------------------------------- what the DJ says

function cleanTrack(t) {
  if (!t || typeof t !== 'object') return null;
  const title = clip(t.title, 200), author = clip(t.author, 100);
  return title || author ? { title, author } : null;
}
// "Artist - Song (Official Video)" -> "Song by Artist", for the no-key fallback lines.
function sayTitle(t, by = ' by ') {
  if (!t) return '';
  let title = (t.title || '').replace(/[\[(【][^\])】]*(official|video|audio|lyric|lyrics|visuali[sz]er|mv|m\/v|hd|hq|4k|remaster|live)[^\])】]*[\])】]/gi, ' ')
    .replace(/\s*[|｜•·-]?\s*\b(official\s+(music\s+|lyric\s+)?(video|audio|visuali[sz]er|mv)|lyric\s+video|music\s+video)\b/gi, ' ')
    .replace(/\s+/g, ' ').trim();
  const author = (t.author || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();
  const m = title.split(/\s[-–—]\s/);
  const head = s => s.split(/\s[|｜]\s/)[0].trim() || s; // "Song | Genre | Channel tagline" -> "Song"
  const join = typeof by === 'function' ? by : (song, artist) => `${song}${by}${artist}`; // word order differs by language
  if (m.length >= 2) return join(head(m.slice(1).join(' - ').trim()), m[0].trim());
  title = head(title);
  if (!title) return author;
  return author ? join(title, author) : title;
}
// The time the way each language says it, so the model does not have to convert it: a lighter model turned 6:31 PM
// into "one thum sharp" (7 PM) in Thai. Thai counts the day in four parts; Japanese says 午前 / 午後.
function localTime(lang, h, m) {
  if (h == null || m == null) return '';
  if (lang === 'ja') return `${h < 12 ? '午前' : '午後'}${h % 12}時${m ? `${m}分` : 'ちょうど'}`;
  if (lang === 'th') {
    const hour = h === 0 ? 'เที่ยงคืน' : h < 6 ? `ตี ${h}` : h < 12 ? `${h} โมงเช้า` : h === 12 ? 'เที่ยง' : h === 13 ? 'บ่ายโมง'
      : h < 16 ? `บ่าย ${h - 12} โมง` : h < 19 ? `${h - 12} โมงเย็น` : `${h - 18} ทุ่ม`;
    return hour + (m === 0 ? 'ตรง' : m === 30 ? 'ครึ่ง' : ` ${m} นาที`);
  }
  return '';
}
// A model now and then drops a letter from a foreign alphabet into the script (seen: a Hebrew letter inside a Thai
// word), which the voice then stumbles on. Letters are "stray" when their alphabet is neither the show's own nor
// anywhere in what the model was given (a song title may rightly be in Korean, Russian or Arabic).
const ALPHABETS = ['Hebrew', 'Arabic', 'Cyrillic', 'Greek', 'Devanagari', 'Thai', 'Hangul', 'Hiragana', 'Katakana', 'Han', 'Armenian', 'Georgian', 'Bengali', 'Tamil', 'Telugu', 'Khmer', 'Lao', 'Myanmar', 'Ethiopic']
  .map(name => ({ name, one: new RegExp(`\\p{Script=${name}}`, 'u'), all: new RegExp(`\\p{Script=${name}}+`, 'gu') }));
const OWN_ALPHABETS = { en: [], th: ['Thai'], ja: ['Hiragana', 'Katakana', 'Han'] };
function strayAlphabets(script, lang, given) {
  if (!OWN_ALPHABETS[lang]) return []; // another language typed in Settings: its alphabet is not known here
  return ALPHABETS.filter(a => a.one.test(script) && !OWN_ALPHABETS[lang].includes(a.name) && !a.one.test(given));
}
// Thai polite words depend on who is speaking. The voices Google lists as female; the others are male.
const FEMALE_VOICES = new Set(['Zephyr', 'Kore', 'Leda', 'Aoede', 'Callirrhoe', 'Autonoe', 'Despina', 'Erinome', 'Laomedeia', 'Achernar', 'Gacrux', 'Pulcherrima', 'Vindemiatrix', 'Sulafat']);

function breakContext(body) {
  const b = body && typeof body === 'object' ? body : {};
  const clock = b.clock && typeof b.clock === 'object' ? b.clock : {};
  return {
    type: ['opener', 'between', 'now', 'closer'].includes(b.type) ? b.type : 'between',
    prev: cleanTrack(b.prev), next: cleanTrack(b.next), current: cleanTrack(b.current),
    later: Array.isArray(b.later) ? b.later.map(cleanTrack).filter(Boolean).slice(0, 3) : [],
    clock: {
      time: clip(clock.time, 20), date: clip(clock.date, 60), part: clip(clock.part, 20),
      hour: Number.isInteger(clock.hour) && clock.hour >= 0 && clock.hour < 24 ? clock.hour : null,
      minute: Number.isInteger(clock.minute) && clock.minute >= 0 && clock.minute < 60 ? clock.minute : null,
    },
    includeWeather: !!b.includeWeather, includeTime: !!b.includeTime, afterAd: !!b.afterAd,
    mentions: Array.isArray(b.mentions) ? b.mentions.map(m => clip(m, 300)).filter(Boolean).slice(0, 5) : [],
    recent: Array.isArray(b.recent) ? b.recent.map(m => clip(m, 500)).filter(Boolean).slice(-3) : [],
    showMinutes: Math.max(0, Math.round(Number(b.showMinutes) || 0)),
    songsPlayed: Math.max(0, Math.round(Number(b.songsPlayed) || 0)),
    weather: null,
  };
}

function systemPrompt(set) {
  const lang = showLang(set);
  // Thai and Japanese are written without spaces, so "words" means nothing there: the length is given in characters.
  const length = lang === 'ja' ? `about ${Math.round(set.talkSeconds * 5.5)} Japanese characters`
    : lang === 'th' ? `about ${Math.round(set.talkSeconds * 11)} Thai characters`
    : `about ${Math.round(set.talkSeconds * 2.4)} words`;
  const female = FEMALE_VOICES.has(set.voice);
  const speak = lang === 'en' ? '- Speak in English. Keep song titles and artist names in their original form.'
    : `- Speak in ${set.language}, the way a native radio DJ talks on air: natural and conversational, never like a translation. ` +
      (lang === 'th' ? `Use the warm everyday Thai of Thai radio. Your voice is ${female ? 'a woman\'s: your polite word is ค่ะ (คะ in a question) and you call yourself ดิฉัน or your name' : 'a man\'s: your polite word is ครับ and you call yourself ผม'}; use it lightly, not on every sentence. `
        : lang === 'ja' ? 'Use the friendly, polite Japanese of FM radio (です・ます). ' : '') +
      'Write times and temperatures the way they are said aloud in that language. Keep song titles and artist names exactly in their original form and letters; do not translate or respell them.';
  return [
    `You are ${set.djName}, the live on-air radio DJ of "${set.stationName}".`,
    `Your personality: ${set.persona || 'warm and friendly'}`,
    '',
    'You write exactly the words you will say on air for ONE short break.',
    speak,
    `- Keep it to ${length} (roughly ${set.talkSeconds} seconds out loud). A sponsor or listener message may make it longer.`,
    '- Sound like real live radio: natural, warm, specific to this moment. Never open two breaks the same way.',
    set.topics.songs
      ? '- Say something worth hearing about the music: the artist, the song, its mood or story. Use only facts you are sure of. If you are not sure, talk about the feeling of the song or the moment instead. Never invent chart positions, dates, awards or quotes.'
      : '- Name the songs but do not add trivia about them.',
    '- YouTube titles are messy. Say the clean song title and artist, and ignore tags such as "Official Video", "Lyrics", "HD", "4K" or "MV". A channel name ending in "- Topic" or "VEVO" is the artist.',
    '- Mention the weather or the time only when the notes include them, and work them in naturally.',
    '- Read each listener message or reply to it warmly.',
    '- Finish by leading into the next song when one is given.',
    '- You may use at most two of these tags where a real DJ would: <short pause>, <chuckle>, <laugh>. Write them in English exactly like that.',
    '- No stage directions, no speaker labels, no emojis, no markdown, no quotation marks around the script.',
    '',
    'Answer in exactly this form:',
    'STYLE: a few English words for how to deliver it (for example: bright and breezy, smiling)',
    'SCRIPT: the words to speak',
  ].join('\n');
}

function breakNotes(set, c) {
  const song = t => (t ? `"${t.title || 'unknown title'}" (YouTube channel: ${t.author || 'unknown'})` : 'none');
  const kinds = {
    opener: 'The show is starting right now. Welcome the listeners, say the station name and your name, and introduce the first song.',
    between: 'A break between two songs. Look back at the song that just ended, then introduce the next one.',
    now: 'A quick word over the song that is playing right now. Do not say the song has ended.',
    closer: 'The last song of the playlist has just ended. Thank the listeners and sign off. There is no next song.',
  };
  const lines = [`KIND OF BREAK: ${kinds[c.type]}`];
  const said = localTime(showLang(set), c.clock.hour, c.clock.minute); // the time already in the show's language
  if (c.clock.date || c.clock.time) lines.push(`RIGHT NOW: ${c.clock.date}, ${c.clock.time} (${c.clock.part}).` + (said ? ` If you say the time, in ${set.language} it is: ${said}` : ''));
  if (c.prev) lines.push(`JUST PLAYED: ${song(c.prev)}`);
  if (c.current) lines.push(`${c.type === 'opener' ? 'FIRST SONG, STARTING NOW' : 'PLAYING NOW'}: ${song(c.current)}`);
  if (c.next) lines.push(`UP NEXT: ${song(c.next)}`);
  if (c.later.length) lines.push('LATER (only tease if natural): ' + c.later.map(song).join('; '));
  if (c.includeTime && c.clock.time) lines.push(`TIME CHECK: tell the listeners it is ${c.clock.time}` + (said ? `, in exactly these words for the time: ${said}` : '.'));
  if (c.includeWeather && c.weather) {
    const w = c.weather;
    lines.push(`WEATHER to mention, in ${w.place}: ${w.text}, ${w.temp}${w.unit} (feels like ${w.feels}${w.unit})` +
      (w.high != null ? `, today's high ${w.high}${w.unit} and low ${w.low}${w.unit}` : '') +
      (w.rainChance != null ? `, chance of rain ${w.rainChance}%` : '') + `, wind ${w.wind} ${w.windUnit}.`);
  }
  if (c.afterAd) lines.push('NOTE: a sponsor message has just been read, so welcome the listeners back to the music.');
  if (c.mentions.length) lines.push('LISTENER MESSAGES AND PRODUCER NOTES to work in:\n' + c.mentions.map(m => '- ' + m).join('\n'));
  if (c.showMinutes > 0) lines.push(`THE SHOW SO FAR: on air for ${c.showMinutes} minutes, ${c.songsPlayed} songs played.`);
  if (c.recent.length) lines.push('YOUR LAST BREAKS (do not repeat their openings, phrases or facts):\n' + c.recent.map(m => '- ' + m).join('\n'));
  return lines.join('\n');
}

function parseScript(raw) {
  let t = String(raw || '').trim().replace(/^```[a-z]*\s*/i, '').replace(/```\s*$/, '').trim();
  const tidy = s => String(s).replace(/[*#`]+/g, '').replace(/\[[^\]]{0,60}\]/g, ' ').replace(/\s+/g, ' ')
    .replace(/^["“]+|["”]+$/g, '').trim().slice(0, 1500);
  if (t.startsWith('{')) {
    try {
      const j = JSON.parse(t);
      if (j && typeof j.script === 'string') return { script: tidy(j.script), style: clip(j.style, 120) };
    } catch { /* not JSON after all */ }
  }
  let style = '';
  const m = /^\s*STYLE\s*:\s*(.+)$/im.exec(t);
  if (m) { style = clip(m[1], 120); t = t.replace(m[0], ''); }
  t = t.replace(/^\s*SCRIPT\s*:\s*/im, '');
  return { script: tidy(t), style };
}

// Plain lines for when there is no key or the free text quota is spent.
function templateScript(set, c) {
  const lang = showLang(set);
  const by = lang === 'th' ? ' ของ ' : lang === 'ja' ? (song, artist) => `${artist}の「${song}」` : ' by ';
  const prev = sayTitle(c.prev, by), next = sayTitle(c.next, by), cur = sayTitle(c.current, by);
  const w = c.includeWeather && c.weather ? c.weather : null;
  const { hour: hh, minute: mm } = c.clock;
  const out = [];
  if (lang === 'th') {
    const ka = FEMALE_VOICES.has(set.voice) ? 'ค่ะ' : 'ครับ';
    const time = hh != null && mm != null ? `${hh} นาฬิกา${mm ? ` ${mm} นาที` : ''}` : c.clock.time;
    if (c.type === 'opener') out.push(`สวัสดี${ka} ยินดีต้อนรับสู่ ${set.stationName} กับ ${set.djName}`);
    else if (c.type === 'closer') out.push(prev ? `เมื่อสักครู่คือ ${prev}` : '');
    else if (c.type === 'now') out.push(cur ? `ตอนนี้กำลังฟัง ${cur} ทาง ${set.stationName}` : `คุณกำลังฟัง ${set.stationName}`);
    else if (prev) out.push(pick([`เมื่อสักครู่คือ ${prev}`, `จบไปแล้วกับ ${prev}`]));
    if (c.afterAd) out.push('กลับมาที่เสียงเพลงกันต่อ');
    if (c.includeTime && time) out.push(`ขณะนี้เวลา ${time}`);
    if (w) out.push(`อากาศที่ ${w.place} ตอนนี้ ${w.textShow || ''} อุณหภูมิ ${w.temp} องศา`);
    for (const m of c.mentions) out.push(m);
    if (c.type === 'opener' && cur) out.push(`เริ่มกันที่ ${cur}`);
    if (c.type === 'closer') out.push(`ขอบคุณที่รับฟัง ${set.stationName} แล้วพบกันใหม่${ka}`);
    else if (next) out.push(pick([`ต่อไปคือ ${next}`, `เพลงต่อไป ${next}`]));
    return out.filter(Boolean).join(' ... ');
  }
  if (lang === 'ja') {
    const time = localTime('ja', hh, mm) || c.clock.time;
    if (c.type === 'opener') out.push(`こんにちは、${set.stationName}へようこそ。お相手は${set.djName}です。`);
    else if (c.type === 'closer') out.push(prev ? `お聴きいただいたのは、${prev}でした。` : '');
    else if (c.type === 'now') out.push(cur ? `ただいまお送りしているのは、${cur}。${set.stationName}です。` : `${set.stationName}をお聴きいただいています。`);
    else if (prev) out.push(pick([`お聴きいただいたのは、${prev}でした。`, `${prev}をお届けしました。`]));
    if (c.afterAd) out.push('さあ、音楽に戻りましょう。');
    if (c.includeTime && time) out.push(`ただいまの時刻は${time}です。`);
    if (w) out.push(`${w.place}の天気は${w.textShow || ''}、気温は${w.temp}度です。`);
    for (const m of c.mentions) out.push(m);
    if (c.type === 'opener' && cur) out.push(`最初の曲は、${cur}です。`);
    if (c.type === 'closer') out.push(`お相手は${set.djName}でした。${set.stationName}をお聴きいただき、ありがとうございました。`);
    else if (next) out.push(pick([`続いては、${next}です。`, `次の曲は、${next}です。`]));
    return out.filter(Boolean).join(' ');
  }
  if (c.type === 'opener') out.push(pick([`Hello and welcome to ${set.stationName}! I'm ${set.djName}.`, `This is ${set.stationName}, and I'm ${set.djName}. Great to have you here.`]));
  else if (c.type === 'closer') out.push(prev ? `That was ${prev}.` : '');
  else if (c.type === 'now') out.push(cur ? `You're listening to ${cur}, right here on ${set.stationName}.` : `You're listening to ${set.stationName}.`);
  else if (prev) out.push(pick([`That was ${prev}.`, `You just heard ${prev}.`, `${prev}, right here on ${set.stationName}.`]));
  if (c.afterAd) out.push('Welcome back to the music.');
  if (c.includeTime && c.clock.time) out.push(pick([`It's ${c.clock.time}.`, `The time is ${c.clock.time}.`]));
  if (w) out.push(`In ${w.place} right now we have ${w.text} and ${w.temp} degrees.`);
  for (const m of c.mentions) out.push(m);
  if (c.type === 'opener' && cur) out.push(`Let's get going with ${cur}.`);
  if (c.type === 'closer') out.push(`That's all from me, ${set.djName}. Thanks for listening to ${set.stationName}.`);
  else if (next) out.push(pick([`Up next, ${next}.`, `Coming up, ${next}.`, `Here's ${next}.`]));
  return out.filter(Boolean).join(' ');
}

async function djBreak(body) {
  // body.language asks for this one break in another language, without changing the saved setting (for a preview)
  const askLang = body && typeof body.language === 'string' ? clip(body.language, 40) : '';
  const set = askLang ? { ...state.settings, language: askLang } : state.settings;
  const c = breakContext(body);
  if (c.includeWeather && set.city) { try { c.weather = await getWeather(set); } catch { c.weather = null; } }
  let script = '', style = '', source = 'template', model = null, textNote = null;
  try {
    const notes = breakNotes(set, c), given = [notes, set.stationName, set.djName, set.persona].join(' ');
    let r = await generateText(systemPrompt(set), notes);
    ({ script, style } = parseScript(r.text));
    let stray = script ? strayAlphabets(script, showLang(set), given) : [];
    if (stray.length) { // ask once more; if it happens again, at least take the stray letters out
      console.log(`[dj] the script had letters from another alphabet (${stray.map(a => a.name).join(', ')}): asking again`);
      try {
        const r2 = await generateText(systemPrompt(set), notes);
        const p2 = parseScript(r2.text);
        if (p2.script) { ({ script, style } = p2); r = r2; stray = strayAlphabets(script, showLang(set), given); }
      } catch { /* keep the first script */ }
      for (const a of stray) script = script.replace(a.all, '');
    }
    if (script) { source = 'gemini'; model = r.model; }
  } catch (e) { textNote = e.note || 'error'; }
  if (!script) script = templateScript(set, c);
  const voice = body && body.noVoice ? { audio: null, engine: null, voiceNote: 'off' }
    : await voiceOrNote({ text: script, style: [set.delivery, style].filter(Boolean).join(', ').slice(0, 240), voice: set.voice, cacheable: false });
  return { script, style, source, model, textNote, ...voice, usage: usageSummary() };
}

async function djSay(body) {
  const set = state.settings;
  const text = clip(body && body.text, 1500);
  if (!text) throw httpError(400, 'Nothing to say');
  const kind = body && body.kind === 'ad' ? 'ad' : 'say';
  const voice = await voiceOrNote(kind === 'ad'
    ? { text, style: 'clear, friendly radio commercial read', voice: set.adVoice || set.voice, cacheable: true }
    : { text, style: set.delivery, voice: set.voice, cacheable: false });
  return { script: text, ...voice, usage: usageSummary() };
}

// ---------------------------------------------------------------- Go Live (ffmpeg)

// Tests only: VDJ_FFMPEG=node with VDJ_FFMPEG_PREFIX=["stub.js"] swaps in a stand-in for ffmpeg.
const FF_PREFIX = process.env.VDJ_FFMPEG_PREFIX ? JSON.parse(process.env.VDJ_FFMPEG_PREFIX) : [];
const QUALITY = {
  '720p': { w: 1280, h: 720, vb: '3000k', buf: '6000k' },
  '1080p': { w: 1920, h: 1080, vb: '5000k', buf: '10000k' },
};
let ffmpegCache = { at: 0, info: null };
function findFfmpeg(force) {
  if (!force && ffmpegCache.info && (ffmpegCache.info.found || Date.now() - ffmpegCache.at < 20000)) return ffmpegCache.info;
  const candidates = [];
  if (process.env.VDJ_FFMPEG) candidates.push(process.env.VDJ_FFMPEG);
  if (state.settings.ffmpegPath) candidates.push(state.settings.ffmpegPath);
  candidates.push(path.join(ROOT, 'tools', 'ffmpeg.exe'), 'ffmpeg');
  const local = process.env.LOCALAPPDATA;
  if (local) {
    candidates.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'));
    try {
      const pk = path.join(local, 'Microsoft', 'WinGet', 'Packages');
      for (const d of fs.readdirSync(pk).filter(n => /ffmpeg/i.test(n))) {
        for (const sub of fs.readdirSync(path.join(pk, d))) candidates.push(path.join(pk, d, sub, 'bin', 'ffmpeg.exe'));
      }
    } catch { /* winget not used */ }
  }
  let info = { found: false, path: '', version: '' };
  for (const c of candidates) {
    try {
      const out = execFileSync(c, [...FF_PREFIX, '-version'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
      const m = /ffmpeg version (\S+)/.exec(out);
      if (m) { info = { found: true, path: c, version: m[1] }; break; }
    } catch { /* try the next place */ }
  }
  ffmpegCache = { at: Date.now(), info };
  return info;
}

let live = null;
function liveStatus() {
  if (!live) return { active: false };
  return {
    id: live.id, active: live.active, target: live.target, seconds: Math.round(((live.endedAt || Date.now()) - live.startedAt) / 1000),
    megabytes: Math.round(live.bytes / 1e5) / 10, progress: live.progress, log: live.log.slice(-6),
    file: live.file ? path.relative(ROOT, live.file) : '', exitCode: live.exitCode, error: live.error || '',
  };
}
function liveStart(body) {
  if (live && live.active) throw httpError(409, 'Virtual DJ already has a stream or recording session open.');
  const target = body && body.target === 'file' ? 'file' : 'youtube';
  const ff = findFfmpeg(true);
  if (!ff.found) throw httpError(400, 'ffmpeg is not installed yet');
  if (target === 'youtube' && !secrets.streamKey) throw httpError(400, 'Add your YouTube stream key first');
  const q = QUALITY[state.settings.liveQuality] || QUALITY['720p'];
  const args = ['-hide_banner', '-loglevel', 'error', '-stats', '-fflags', '+genpts', '-i', 'pipe:0',
    '-vf', `scale=${q.w}:${q.h}:force_original_aspect_ratio=decrease,pad=${q.w}:${q.h}:(ow-iw)/2:(oh-ih)/2:color=black,fps=30,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '60', '-keyint_min', '60', '-sc_threshold', '0',
    '-b:v', q.vb, '-maxrate', q.vb, '-bufsize', q.buf,
    // Sound: the browser stamps its sound packets unevenly (60 ms of sound each, stamped 40 to 86 ms apart), so the
    // sound must NOT be stretched to follow the stamps: aresample=async=1000 here chopped every tenth of a second
    // (measured with tools/test-sound.js). async=1 only fills a real hole, longer than a quarter of a second.
    '-af', 'aresample=async=1:min_hard_comp=0.25:first_pts=0', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2'];
  let file = '';
  if (target === 'file') {
    fs.mkdirSync(FILES.rec, { recursive: true });
    const d = new Date(), p2 = n => String(n).padStart(2, '0');
    file = path.join(FILES.rec, `show-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.mp4`);
    args.push('-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', file);
  } else {
    args.push('-f', 'flv', `${state.settings.rtmpUrl}/${secrets.streamKey}`);
  }
  const proc = spawn(ff.path, [...FF_PREFIX, ...args], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
  const me = live = { id: crypto.randomUUID(), active: true, target, proc, startedAt: Date.now(), endedAt: 0, bytes: 0, log: [], progress: '', file, exitCode: null, error: '' };
  let idleTimer;
  const watchCapture = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (live !== me || !me.active || me.stopping) return;
      me.error = 'No audio or video arrived from the browser for 30 seconds.';
      void liveStop(me.id);
    }, 30000);
    idleTimer.unref();
  };
  me.watchCapture = watchCapture;
  watchCapture();
  proc.once('close', () => clearTimeout(idleTimer));
  const key = secrets.streamKey;
  proc.stderr.setEncoding('utf8');
  // ffmpeg's output arrives in arbitrary pieces: keep the unfinished end of a line until the rest comes, so a
  // progress line is never cut and a stream key split across two pieces is still taken out.
  let tail = '';
  const takeLines = (text, flush) => {
    const parts = (tail + text).split(/[\r\n]+/);
    tail = flush ? '' : parts.pop();
    for (let line of parts) {
      line = line.trim();
      if (!line) continue;
      if (key) line = line.split(key).join('(stream key)');
      if (/^frame=/.test(line)) me.progress = line.replace(/\s+/g, ' ');
      else { me.log.push(line.slice(0, 300)); if (me.log.length > 40) me.log.shift(); }
    }
  };
  proc.stderr.on('data', chunk => takeLines(String(chunk), false));
  proc.stderr.on('end', () => takeLines('', true));
  proc.stdin.on('error', () => { /* ffmpeg went away; the close handler reports it */ });
  proc.on('error', e => { me.active = false; me.endedAt = Date.now(); me.error = 'Could not start ffmpeg: ' + e.message; });
  proc.on('close', code => { // after its output is fully read, so the last lines are in the log
    me.active = false; me.endedAt = Date.now(); me.exitCode = code;
    if (code && !me.stopping) me.error = liveErrorText(me, code);
  });
  console.log(`[live] started: ${target === 'file' ? path.basename(file) : 'YouTube Live'}`);
  return liveStatus();
}
function liveErrorText(me, code) {
  const detail = me.log.slice(-2).join(' ');
  if (me.target === 'youtube' && /Error opening output|Connection (refused|reset|timed out)|Failed to resolve|Broken pipe|I\/O error|Error number -1\d\d/i.test(detail)) {
    return 'Could not reach the streaming address. Check the internet connection, the stream key and the address.';
  }
  if (/Invalid data found|EBML header|Could not find codec parameters/i.test(detail)) return 'ffmpeg could not read the picture the browser sent.';
  return detail || `ffmpeg stopped (code ${code})`;
}
// Resolves when ffmpeg is ready for more or has gone away, and leaves no listener behind (a show sends thousands of pieces).
function stdinReady(proc) {
  return new Promise(resolve => {
    const done = () => { proc.stdin.off('drain', done); proc.off('close', done); resolve(); };
    proc.stdin.on('drain', done);
    proc.on('close', done);
  });
}
function procClosed(proc, ms) {
  return new Promise(resolve => {
    if (proc.exitCode !== null && proc.stderr.destroyed) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); proc.off('close', done); resolve(); }
    proc.on('close', done);
  });
}
async function liveChunk(buf, id) {
  if (id && id !== live?.id) throw httpError(409, 'This capture session has ended.');
  if (!live || !live.active) throw httpError(409, (live && live.error) || 'Not on air');
  const me = live;
  if (me.stopping) throw httpError(409, 'This capture session is stopping.');
  if (buf.length) me.watchCapture();
  me.bytes += buf.length;
  if (!me.proc.stdin.write(buf)) await stdinReady(me.proc);
  if (!me.active && me.error) throw httpError(409, me.error);
  return { ok: true };
}
async function liveStop(id) {
  if (id && id !== live?.id) throw httpError(409, 'This capture session has ended.');
  if (!live || !live.active) return liveStatus();
  const me = live;
  me.stopping = true;
  try { me.proc.stdin.end(); } catch { /* already closed */ }
  await procClosed(me.proc, 8000);
  if (me.active) { try { me.proc.kill(); } catch { /* gone */ } me.active = false; me.endedAt = Date.now(); }
  console.log('[live] stopped');
  return liveStatus();
}

// ---------------------------------------------------------------- HTTP

function publicState() {
  return {
    version: VERSION, settings: state.settings, commercials: state.commercials, voices: VOICES,
    hasGeminiKey: !!secrets.geminiKey, hasStreamKey: !!secrets.streamKey, hasYoutubeKey: !!secrets.youtubeKey, keysEncrypted: secretsProtected,
    usage: usageSummary(), ffmpeg: (({ found, version }) => ({ found, version }))(findFfmpeg(false)), live: liveStatus(),
  };
}
function send(res, status, body, headers = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' || Buffer.isBuffer(body) ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Content-Length': buf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers,
  });
  res.end(buf);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(httpError(413, 'Too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJsonBody(req) {
  const buf = await readBody(req, 2 * 1024 * 1024);
  if (!buf.length) return {};
  try { return JSON.parse(buf.toString('utf8')); } catch { throw httpError(400, 'Bad JSON'); }
}

const ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`, `http://[::1]:${PORT}`]);
const HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`]);

async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;
  if (req.method !== 'GET') {
    // Only this app's own page may change anything (blocks other websites from poking the local server).
    const origin = req.headers.origin;
    if (req.headers['x-vdj'] !== '1' || (origin && !ORIGINS.has(origin))) throw httpError(403, 'Forbidden');
  }
  switch (route) {
    case 'GET /api/state':
      if (url.searchParams.get('recheck')) findFfmpeg(true);
      return send(res, 200, publicState());
    case 'POST /api/settings': {
      state.settings = cleanSettings(await readJsonBody(req), state.settings);
      saveState();
      ffmpegCache.at = 0;
      return send(res, 200, publicState());
    }
    case 'POST /api/commercials': {
      const body = await readJsonBody(req);
      state.commercials = cleanCommercials(body.commercials);
      saveState();
      return send(res, 200, { commercials: state.commercials });
    }
    case 'POST /api/secrets': {
      const body = await readJsonBody(req);
      if (typeof body.geminiKey === 'string') {
        secrets.geminiKey = clip(body.geminiKey, 200);
        // A new key may belong to another project with its own free allowance: forget the old limits.
        for (const m of Object.values(usage.models)) { m.coolUntil = 0; m.usedUpUntil = 0; m.strikes = 0; m.note = ''; }
      }
      if (typeof body.streamKey === 'string') secrets.streamKey = clip(body.streamKey, 200);
      if (typeof body.youtubeKey === 'string') secrets.youtubeKey = clip(body.youtubeKey, 200);
      geminiKeyListsPlaylists = null;
      saveSecrets();
      return send(res, 200, publicState());
    }
    case 'POST /api/tracks/meta': {
      const body = await readJsonBody(req);
      return send(res, 200, { meta: await tracksMeta(Array.isArray(body.ids) ? body.ids.map(String) : []) });
    }
    case 'POST /api/playlist':
      return send(res, 200, await readPlaylist(await readJsonBody(req)));
    case 'GET /api/weather':
      return send(res, 200, { weather: await getWeather() });
    case 'POST /api/dj/break':
      return send(res, 200, await djBreak(await readJsonBody(req)));
    case 'POST /api/dj/say':
      return send(res, 200, await djSay(await readJsonBody(req)));
    case 'GET /api/live/status':
      return send(res, 200, liveStatus());
    case 'POST /api/live/start':
      return send(res, 200, liveStart(await readJsonBody(req)));
    case 'POST /api/live/chunk':
      return send(res, 200, await liveChunk(await readBody(req, 64 * 1024 * 1024), req.headers['x-vdj-live']));
    case 'POST /api/live/stop':
      return send(res, 200, await liveStop((await readJsonBody(req))?.id));
    default:
      throw httpError(404, 'Not found');
  }
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8',
};
function serveStatic(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
  let rel;
  try { rel = decodeURIComponent(url.pathname); } catch { return send(res, 400, 'Bad path'); }
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, 'Forbidden');
  fs.readFile(file, (err, buf) => {
    if (err) return send(res, 404, 'Not found');
    res.writeHead(200, {
      'Content-Type': TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': buf.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin', // YouTube's player needs to see where it is embedded
    });
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

async function onRequest(req, res) {
  try {
    const host = String(req.headers.host || '').toLowerCase();
    if (!HOSTS.has(host)) return send(res, 403, 'Forbidden');
    const url = new URL(req.url, `http://localhost:${PORT}`);
    // YouTube refuses to play most label music on a page opened by IP address (error 150),
    // but allows it on "localhost". So the page always lives at http://localhost.
    if (!host.startsWith('localhost:') && req.method === 'GET' && !url.pathname.startsWith('/api/')) {
      res.writeHead(302, { Location: `http://localhost:${PORT}${url.pathname}${url.search}`, 'Cache-Control': 'no-store' });
      return res.end();
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return serveStatic(req, res, url);
  } catch (e) {
    if (!e.status || e.status >= 500) console.error('[server]', e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.message || 'Something went wrong', ...(e.extra || {}) });
  }
}
const server = http.createServer(onRequest);

function openBrowser(url) {
  try {
    if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch { /* the address is printed below */ }
}

const APP_URL = `http://localhost:${PORT}/`;
const wantOpen = process.argv.includes('--open');
server.on('error', e => {
  if (e.code === 'EADDRINUSE') {
    console.log(`Virtual DJ is already running at ${APP_URL}`);
    if (wantOpen) openBrowser(APP_URL);
    setTimeout(() => process.exit(0), 300);
  } else { console.error(e); process.exit(1); }
});
loadSecrets();
server.listen(PORT, HOST, () => {
  console.log(`\n  Virtual DJ ${VERSION} is on: ${APP_URL}\n  Keep this window open while the show runs. Press Ctrl+C to stop.\n`);
  if (wantOpen) openBrowser(APP_URL);
});
// Some browsers look "localhost" up as IPv6 first, so answer there too (still this PC only).
const server6 = http.createServer(onRequest);
server6.on('error', () => { /* no IPv6 loopback on this PC: IPv4 is enough */ });
server6.listen(PORT, '::1');
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    try { await liveStop(); } catch { /* shutting down anyway */ }
    try { writeJson(FILES.usage, usage); } catch { /* not fatal */ }
    process.exit(0);
  });
}
