'use strict';
// Measures what Go Live does to sound (about 50 seconds; needs Chrome or Edge, and ffmpeg):
//   node tools/test-sound.js [label] [recorder override as JSON, e.g. {"mimeType":"video/webm;codecs=h264,opus"}]
// A throwaway browser window records the studio page to a file while the page plays test signals (a steady tone with
// the stage turned white, left only, right only, noise, high tones) into the tab's sound. Nothing is heard in the
// room (the capture option suppressLocalAudioPlayback). Two files come out in the folder it prints:
//   raw.mkv    exactly what the browser's recorder sent (before ffmpeg)
//   final.mp4  what ffmpeg made of it (what YouTube would get)
// Then:  node tools/analyze-sound.js <folder>/raw.mkv <folder>/final.mp4
// A loudness-by-second check is NOT enough for sound: the first version passed it while chopping every tenth of a second.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const LABEL = process.argv[2] || 'run';
const OVERRIDE = process.argv[3] ? JSON.parse(process.argv[3]) : null;
const SCR = path.join(os.tmpdir(), 'vdj-sound-test');
const OUT = path.join(SCR, LABEL);
const DATA = path.join(SCR, 'data');
const PROFILE = path.join(SCR, 'browser-profile');
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p => fs.existsSync(p));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(14, 23), ...a);

// The test programme, in seconds after it starts (sound-analyze.js knows the same times).
const SIGNAL = `(async () => {
  const ac = window.__tac = new AudioContext({ sampleRate: 48000 });
  await ac.resume();
  const t = ac.currentTime + 0.5, out = ac.destination;
  const tone = (f, a, b, amp, pan) => { const o = ac.createOscillator(); o.frequency.value = f; const g = ac.createGain(); g.gain.value = 0; g.gain.setValueAtTime(amp, t + a); g.gain.setValueAtTime(0, t + b); o.connect(g);
    if (pan === undefined) g.connect(out); else { const p = ac.createStereoPanner(); p.pan.value = pan; g.connect(p); p.connect(out); } o.start(t + a - 0.05); o.stop(t + b + 0.05); };
  tone(1000, 1, 11, 0.25);                       // steady tone: level, pitch stability, clicks, distortion
  const flash = document.createElement('div'); flash.style.cssText = 'position:absolute;inset:0;background:#fff;z-index:99;display:none';
  document.querySelector('#stage').appendChild(flash);                                      // the stage turns white with the tone:
  setTimeout(() => { flash.style.display = 'block'; }, (t + 1 - ac.currentTime) * 1000);   // picture against sound
  setTimeout(() => flash.remove(), (t + 11 - ac.currentTime) * 1000);
  tone(440, 11.5, 13.5, 0.25, -1);               // left only
  tone(880, 14, 16, 0.25, 1);                    // right only
  const nb = ac.createBuffer(2, 48000 * 10, 48000);
  for (let c = 0; c < 2; c++) { const d = nb.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 0.6 - 0.3; }
  const ns = ac.createBufferSource(); ns.buffer = nb; ns.connect(out); ns.start(t + 16.5);   // noise: how much treble survives
  for (const f of [5000, 10000, 14000, 16000, 18000, 20000]) tone(f, 27, 33, 0.04);         // high tones, one by one
  return { state: ac.state, rate: ac.sampleRate };
})()`;

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const app = spawn(process.execPath, [path.join(APP, 'server.js')], { env: { ...process.env, VDJ_PORT: '8790', VDJ_DATA_DIR: DATA }, stdio: 'ignore' });
  const chrome = spawn(CHROME, [`--user-data-dir=${PROFILE}`, '--remote-debugging-port=9333', '--no-first-run', '--no-default-browser-check', '--disable-sync',
    '--auto-accept-this-tab-capture', '--window-size=1300,900', '--window-position=80,60', 'about:blank'], { stdio: 'ignore' });
  let ws; const out = { ok: false, label: LABEL, override: OVERRIDE };
  try {
    let target;
    for (let i = 0; i < 60 && !target; i++) {
      try { target = (await fetch('http://127.0.0.1:9333/json/list').then(r => r.json())).find(t => t.type === 'page'); } catch { /* not up yet */ }
      if (!target) await sleep(250);
    }
    if (!target) throw new Error('the browser did not open its debugging port');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('websocket failed')); });
    let seq = 0; const waiting = new Map();
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result); } };
    const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
    const js = async expr => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('page error: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text)); return r.result.value; };
    const click = async sel => {
      const p = await js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      if (!p) throw new Error('not on the page: ' + sel);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await sleep(150);
    };
    const until = async (expr, ms, what) => { const end = Date.now() + ms; for (;;) { const v = await js(expr); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(300); } };

    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.navigate', { url: 'http://localhost:8790/' });
    await until('!!(window.__vdj && window.__vdj.S.server)', 15000, 'the studio page');
    out.browser = await js('navigator.userAgent.match(/(Chrome|Edg)\\/[\\d.]+/g).join(" ")');
    out.supported = await js(`['video/webm;codecs=h264,opus','video/webm;codecs=h264,pcm','video/x-matroska;codecs=avc1,pcm','video/x-matroska;codecs=avc1,opus','video/webm;codecs=vp8,pcm','video/webm;codecs=vp9,opus'].filter(m => MediaRecorder.isTypeSupported(m))`);
    log('page ready,', out.browser, '| recorder can do:', out.supported.join('  '));
    // quiet room; keep what the recorder sends; optionally override the recorder's settings for an A/B
    await js(`(() => {
      const orig = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getDisplayMedia = c => orig({ ...c, audio: { ...(typeof c.audio === 'object' ? c.audio : {}), suppressLocalAudioPlayback: true } });
      window.__raw = []; const of = window.fetch;
      window.fetch = (u, o) => { if (typeof u === 'string' && u.includes('/api/live/chunk') && o && o.body) window.__raw.push(o.body); return of(u, o); };
      const over = ${JSON.stringify(OVERRIDE)};
      if (over) { const MR = window.MediaRecorder; const W = function (stream, opts) { return new MR(stream, { ...opts, ...over }); }; W.isTypeSupported = MR.isTypeSupported.bind(MR); window.MediaRecorder = W; }
    })()`);
    await click('#btnLive');
    await until(`document.querySelector('#dlgLive').open`, 5000, 'the Go Live dialog');
    await click('input[name=liveTarget][value=file]');
    await click('#btnLiveStart');
    const started = await until(`window.__vdj.L.active || (!document.querySelector('#liveError').hidden && document.querySelector('#liveError').textContent) || ''`, 20000, 'the recording to start');
    if (started !== true) throw new Error('Go Live refused: ' + started);
    await sleep(1500);
    out.recorder = await js(`(() => { const L = window.__vdj.L; const a = L.stream.getAudioTracks()[0]; return { mime: L.rec.mimeType, audioBps: L.rec.audioBitsPerSecond, videoBps: L.rec.videoBitsPerSecond, audio: a.getSettings() }; })()`);
    log('recorder:', JSON.stringify(out.recorder));
    out.signal = await js(SIGNAL);
    log('test programme started', JSON.stringify(out.signal));
    await sleep(35500);
    out.late = await js(`fetch('/api/live/status').then(r => r.json()).then(s => ({ prog: s.progress, log: s.log }))`);
    await click('#btnLive'); await sleep(500);
    if (await js(`window.__vdj.L.active && document.querySelector('#dlgLive').open`)) await click('#btnLiveStart');
    await until('!window.__vdj.L.active', 15000, 'the recording to stop');
    await sleep(1200);
    out.status = await js(`fetch('/api/live/status').then(r => r.json())`);
    const size = await js(`(async () => { window.__rawBuf = new Uint8Array(await new Blob(window.__raw).arrayBuffer()); return window.__rawBuf.length; })()`);
    const parts = [];
    for (let a = 0; a < size; a += 3000000) {
      parts.push(Buffer.from(await js(`(() => { const u = window.__rawBuf.subarray(${a}, ${Math.min(size, a + 3000000)}); let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); })()`), 'base64'));
    }
    fs.writeFileSync(path.join(OUT, 'raw.mkv'), Buffer.concat(parts));
    const rec = path.join(DATA, 'recordings');
    const mp4 = fs.readdirSync(rec).filter(f => f.endsWith('.mp4')).sort().pop();
    fs.copyFileSync(path.join(rec, mp4), path.join(OUT, 'final.mp4'));
    out.files = { raw: size, final: fs.statSync(path.join(OUT, 'final.mp4')).size };
    out.ok = true;
    try { await send('Browser.close'); } catch { /* closing */ }
  } catch (e) {
    out.error = e.message; log('FAILED', e.message);
    try { if (ws) ws.send(JSON.stringify({ id: 100000, method: 'Browser.close' })); } catch { /* gone */ }
  }
  await sleep(1500);
  if (chrome.exitCode === null) chrome.kill();
  app.kill();
  fs.writeFileSync(path.join(OUT, 'run.json'), JSON.stringify(out, null, 1));
  log(out.ok ? `done: ${OUT}  raw ${out.files.raw} bytes, final ${out.files.final} bytes` : 'not done');
  if (out.ok) console.log(`Now:  node tools/analyze-sound.js "${path.join(OUT, 'raw.mkv')}" "${path.join(OUT, 'final.mp4')}"`);
  process.exit(out.ok ? 0 : 1);
})();
