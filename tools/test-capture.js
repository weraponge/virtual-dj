'use strict';
// A real Go Live recording from a real Chrome (about 80 seconds; needs Chrome or Edge, and ffmpeg):
//   node tools/test-capture.js [quiet|mute] [width,height]
// A throwaway browser window (its own empty profile, told to accept the "share this tab" question by itself) is
// driven over the DevTools protocol with real mouse clicks: load a playlist, Go Live to a file, Play, a DJ break,
// scroll the page, open Settings, stop. A scratch copy of the app runs on port 8790 with the Gemini stand-in, so the
// DJ voice is a beep, no key is needed and your real settings are not touched.
//   quiet (default)  sound is captured but not played in the room (the tab's own playback is switched off for the
//                    test by the capture option suppressLocalAudioPlayback, and the sliders are set low)
//   mute             Chrome's --mute-audio: silent room, but the recording then holds silence too
// Afterwards look at the result:  node tools/probe-recording.js <the data folder it prints> 2 24.5 31
// (stream lengths, loudness second by second, and frames saved as PNG at those seconds: 24.5 is with the mouse over
// the video, 31 with Settings open in front of a scrolled page; neither may show in the picture).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const SCR = path.join(os.tmpdir(), 'vdj-capture-test');
fs.mkdirSync(SCR, { recursive: true });
const APP = path.join(__dirname, '..');
const CHROME = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(p => fs.existsSync(p));
if (!CHROME) { console.error('Chrome or Edge was not found.'); process.exit(2); }
const DATA = path.join(SCR, 'data');
const PROFILE = path.join(SCR, 'browser-profile');
const PLAYLIST = 'https://www.youtube.com/playlist?list=PLRBp0Fe2GpgnIh0AiYKh7o7HnYAej-5ph';
const MODE = process.argv[2] || 'quiet';
const SIZE = process.argv[3] || '1500,1000';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const lines = [];
const log = (...a) => { const s = new Date().toISOString().slice(14, 23) + ' ' + a.join(' '); lines.push(s); console.log(s); };

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const kids = [];
  kids.push(spawn(process.execPath, [path.join(APP, 'tools', 'mock-gemini.js')], { env: { ...process.env, MOCK_PORT: '8799' }, stdio: 'ignore' }));
  kids.push(spawn(process.execPath, [path.join(APP, 'server.js')], {
    env: { ...process.env, VDJ_PORT: '8790', VDJ_DATA_DIR: DATA, VDJ_GEMINI_BASE: 'http://127.0.0.1:8799/v1beta', VDJ_GEMINI_KEY: 'test' }, stdio: 'ignore',
  }));
  const chrome = spawn(CHROME, [
    `--user-data-dir=${PROFILE}`, '--remote-debugging-port=9333', '--no-first-run', '--no-default-browser-check', '--disable-sync',
    ...(MODE === 'mute' ? ['--mute-audio'] : []), '--auto-accept-this-tab-capture', `--window-size=${SIZE}`, '--window-position=60,40', 'about:blank',
  ], { stdio: 'ignore' });
  log('chrome pid', chrome.pid, 'mode', MODE, 'window', SIZE);
  let ws; const out = { ok: false, mode: MODE, marks: {} };
  try {
    let target;
    for (let i = 0; i < 60 && !target; i++) {
      try { target = (await fetch('http://127.0.0.1:9333/json/list').then(r => r.json())).find(t => t.type === 'page'); } catch { /* not up yet */ }
      if (!target) await sleep(250);
    }
    if (!target) throw new Error('Chrome did not open its debugging port');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('websocket failed')); });
    let seq = 0; const waiting = new Map(); const consoleLines = [];
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.id && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.rej(new Error(m.error.message)) : w.res(m.result); }
      else if (m.method === 'Runtime.consoleAPICalled' && /error|warning/.test(m.params.type)) consoleLines.push(m.params.type + ': ' + m.params.args.map(a => a.value || a.description || '').join(' ').slice(0, 200));
      else if (m.method === 'Runtime.exceptionThrown') consoleLines.push('exception: ' + String(m.params.exceptionDetails.exception && m.params.exceptionDetails.exception.description || m.params.exceptionDetails.text).slice(0, 300));
    };
    const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params })); });
    const js = async expr => {
      const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error('page error: ' + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
      return r.result.value;
    };
    const click = async sel => { // a real mouse click, so the browser counts it as the person's own
      const p = await js(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      if (!p) throw new Error('not on the page: ' + sel);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await sleep(150);
    };
    const until = async (expr, ms, what) => { const end = Date.now() + ms; for (;;) { const v = await js(expr); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for ' + what); await sleep(300); } };
    const shot = async name => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(SCR, name), Buffer.from(r.data, 'base64')); };
    const stageBox = () => js(`(() => { const r = document.querySelector('#stage').getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height), scrollY: Math.round(scrollY), innerH: innerHeight, innerW: innerWidth }; })()`);

    await send('Runtime.enable'); await send('Page.enable');
    await send('Page.navigate', { url: 'http://localhost:8790/' });
    await until('!!(window.__vdj && window.__vdj.S.server)', 15000, 'the studio page');
    out.browser = await js('navigator.userAgent.match(/Chrome\\/[\\d.]+/)[0]');
    log('page ready,', out.browser);

    await js(`(() => { const i = document.querySelector('#loadInput'); i.value = ${JSON.stringify(PLAYLIST)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await click('#btnLoad');
    out.tracks = await until('window.__vdj.S.tracks.length', 30000, 'the playlist');
    log('playlist loaded:', out.tracks, 'songs');
    if (MODE === 'quiet') {
      // keep the room quiet: low sliders, and the tab's own playback off while it is being captured
      await js(`(() => { for (const [id, v] of [['#volMusic', 15], ['#volVoice', 40]]) { const e = document.querySelector(id); e.value = v; e.dispatchEvent(new Event('input', { bubbles: true })); e.dispatchEvent(new Event('change', { bubbles: true })); }
        const orig = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
        navigator.mediaDevices.getDisplayMedia = c => orig({ ...c, audio: { ...(typeof c.audio === 'object' ? c.audio : {}), suppressLocalAudioPlayback: true } }); })()`);
      await sleep(400);
      out.volumes = await js('({ music: window.__vdj.S.settings.musicVolume, voice: window.__vdj.S.settings.voiceVolume })');
      log('volumes:', JSON.stringify(out.volumes));
    }

    // Go live BEFORE pressing Play: the stream has to start cleanly on a silent, idle stage
    await click('#btnLive');
    await until(`document.querySelector('#dlgLive').open`, 5000, 'the Go Live dialog');
    await click('input[name=liveTarget][value=file]');
    await click('#btnLiveStart');
    const started = await until(`window.__vdj.L.active || (!document.querySelector('#liveError').hidden && document.querySelector('#liveError').textContent) || ''`, 20000, 'the recording to start');
    if (started !== true) throw new Error('Go Live refused: ' + started);
    const t0 = Date.now();
    const mark = name => { out.marks[name] = Math.round((Date.now() - t0) / 100) / 10; log('MARK', name, out.marks[name] + ' s'); };
    await sleep(1200);
    out.capture = await js(`(() => { const L = window.__vdj.L; return { how: L.capture, mime: L.rec.mimeType, bodyLive: document.body.classList.contains('is-live'),
      tracks: L.stream.getTracks().map(t => ({ kind: t.kind, label: t.label, state: t.readyState, muted: t.muted, w: t.getSettings().width, h: t.getSettings().height, fps: t.getSettings().frameRate, surface: t.getSettings().displaySurface, suppress: t.getSettings().suppressLocalAudioPlayback })) }; })()`);
    log('capture:', JSON.stringify(out.capture));
    out.stageAtStart = await stageBox(); log('stage:', JSON.stringify(out.stageAtStart));
    await sleep(3000);
    out.silentStart = await js(`fetch('/api/live/status').then(r => r.json()).then(s => ({ mb: s.megabytes, prog: s.progress }))`);
    log('before Play:', JSON.stringify(out.silentStart));

    await click('#btnPlay'); mark('pressedPlay');
    await until('window.__vdj.S.playing && window.__vdj.S.cur > 1', 40000, 'the first song to play'); mark('songPlaying');
    await sleep(9000);
    await click('#btnTalk'); mark('talkNow');
    await sleep(7000);
    const mid = await js(`(() => { const r = document.querySelector('.stage-player').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mid.x - 40, y: mid.y - 30 });
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mid.x, y: mid.y }); mark('mouseOverVideo');
    await sleep(2500);
    out.afterTalk = await js(`({ vol: window.__vdj.S.curVol, slider: document.querySelector('#volMusic').value, setting: window.__vdj.S.settings.musicVolume, voice: window.__vdj.S.settings.voiceVolume, note: [...document.querySelectorAll('#pane-log *')].map(e => e.textContent).filter(t => /picture \\d/.test(t)).map(t => t.replace(/\\s+/g, ' ').slice(-70))[0] || '', toasts: [...document.querySelectorAll('.toast')].map(t => t.textContent.slice(0, 160)) })`);
    log('after the talk:', JSON.stringify(out.afterTalk));
    await js('window.scrollTo(0, 420)'); await sleep(600); mark('scrolledDown');
    out.stageScrolled = await stageBox(); log('stage after scrolling:', JSON.stringify(out.stageScrolled));
    await sleep(2500); await shot('cap-scrolled.png');
    await click('#btnSettings'); await sleep(700); mark('settingsOpen');
    await sleep(2500); await shot('cap-settings-open.png');
    await js(`document.querySelector('#dlgSettings').close()`); mark('settingsClosed');
    await js('window.scrollTo(0, 0)'); await sleep(2500); mark('scrolledBack');
    const s = await js(`(async () => { const st = await fetch('/api/live/status').then(r => r.json()); const v = window.__vdj; return { on: v.L.active, mb: st.megabytes, prog: st.progress, info: document.querySelector('#liveInfo').textContent, vol: v.S.curVol, cur: Math.round(v.S.cur) }; })()`);
    out.late = s; log('late:', JSON.stringify(s));
    // stop the way a person would: the red button, then Stop recording
    await click('#btnLive');
    await sleep(500);
    if (await js(`window.__vdj.L.active && document.querySelector('#dlgLive').open`)) await click('#btnLiveStart');
    await until('!window.__vdj.L.active', 15000, 'the recording to stop'); mark('stopped');
    await sleep(1500);
    out.after = await js(`(async () => { const st = await fetch('/api/live/status').then(r => r.json()); return { status: st, err: document.querySelector('#liveError').hidden ? '' : document.querySelector('#liveError').textContent, bodyLive: document.body.classList.contains('is-live') }; })()`);
    out.console = consoleLines.slice(0, 12);
    out.ok = true;
    try { await send('Browser.close'); } catch { /* closing */ }
  } catch (e) {
    out.error = e.message; log('FAILED', e.message);
    try { if (ws) ws.send(JSON.stringify({ id: 100000, method: 'Browser.close' })); } catch { /* gone */ }
  }
  await sleep(1500);
  if (chrome.exitCode === null) chrome.kill();
  for (const k of kids) k.kill();
  fs.writeFileSync(path.join(SCR, 'cap-result.json'), JSON.stringify({ out, lines }, null, 1));
  console.log('\nRESULT ' + JSON.stringify(out, null, 1));
  console.log(`\nNow inspect it:  node tools/probe-recording.js "${DATA}" 2 24.5 31`);
  process.exit(out.ok ? 0 : 1);
})();
