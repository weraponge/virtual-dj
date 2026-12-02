'use strict';
// Tests Go Live with the real ffmpeg:  node tools/test-live.js   (about a minute; needs ffmpeg installed)
// It starts a scratch copy of the app on port 8790 with its own data folder in the temp directory (your real
// settings and keys are not touched) and feeds it browser-style WebM in half-second pieces.
// A: record VP8+Opus to MP4.  B: record H.264+Opus to MP4.  C: stream FLV to a local RTMP listener (a stand-in
// for YouTube) at 1080p.  D: a dead address ends with a plain-words error.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const APP = path.join(__dirname, '..');
const HERE = path.join(os.tmpdir(), 'vdj-live-test');
const WORK = path.join(HERE, 'work');
const DATA = path.join(HERE, 'data');
const PORT = 8790;
const BASE = `http://localhost:${PORT}`;
const H = { 'Content-Type': 'application/json', 'X-VDJ': '1' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '  -> ' + detail : '')); if (!ok) fails++; };
const post = async (p, body) => { const r = await fetch(BASE + p, { method: 'POST', headers: H, body: JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => null) }; };

function findBin() { // the folder winget installs to; else whatever "ffmpeg" means on the PATH
  try {
    const pk = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
    for (const d of fs.readdirSync(pk).filter(n => /ffmpeg/i.test(n))) {
      for (const sub of fs.readdirSync(path.join(pk, d))) {
        const bin = path.join(pk, d, sub, 'bin');
        if (fs.existsSync(path.join(bin, 'ffmpeg.exe'))) return bin;
      }
    }
  } catch { /* not installed by winget */ }
  return '';
}
const BIN = findBin();
const FFMPEG = BIN ? path.join(BIN, 'ffmpeg.exe') : 'ffmpeg';
const FFPROBE = BIN ? path.join(BIN, 'ffprobe.exe') : 'ffprobe';
const probe = file => JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' }));
const describe = p => {
  const v = p.streams.find(s => s.codec_type === 'video') || {}, a = p.streams.find(s => s.codec_type === 'audio') || {};
  return { v: v.codec_name, w: v.width, h: v.height, fps: v.avg_frame_rate, pix: v.pix_fmt, a: a.codec_name, ar: a.sample_rate, ch: a.channels, dur: Number(p.format.duration), vdur: Number(v.duration), adur: Number(a.duration) };
};

async function feed(file, pieces, gapMs, mayFail) {
  const buf = fs.readFileSync(file);
  const size = Math.ceil(buf.length / pieces);
  for (let i = 0; i < buf.length; i += size) {
    const r = await fetch(BASE + '/api/live/chunk', { method: 'POST', headers: { 'X-VDJ': '1', 'Content-Type': 'application/octet-stream' }, body: buf.subarray(i, i + size) });
    if (r.status !== 200) { const t = await r.text(); if (mayFail) { console.log('INFO a piece was refused:', r.status, t); } else check('chunk accepted', false, 'status ' + r.status + ' ' + t); return false; }
    await sleep(gapMs);
  }
  return true;
}

(async () => {
  fs.mkdirSync(WORK, { recursive: true });
  fs.rmSync(DATA, { recursive: true, force: true });
  console.log('ffmpeg:', FFMPEG);

  // Sources shaped like a browser recording: 1920x1080 tab picture, 48 kHz stereo Opus, clusters every half second.
  const vp8 = path.join(WORK, 'src-vp8.webm');
  const h264 = path.join(WORK, 'src-h264.mkv');
  const common = ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '12', '-ac', '2', '-c:a', 'libopus', '-b:a', '128k'];
  execFileSync(FFMPEG, [...common, '-c:v', 'libvpx', '-b:v', '3M', '-deadline', 'realtime', '-cpu-used', '8', '-g', '60', '-live', '1', '-cluster_time_limit', '500', '-f', 'webm', vp8]);
  execFileSync(FFMPEG, [...common, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '60', '-live', '1', '-cluster_time_limit', '500', '-f', 'matroska', h264]);
  console.log('sources:', fs.statSync(vp8).size, fs.statSync(h264).size, 'bytes');

  const app = spawn(process.execPath, [path.join(APP, 'server.js')], { env: { ...process.env, VDJ_PORT: String(PORT), VDJ_DATA_DIR: DATA }, stdio: ['ignore', 'pipe', 'pipe'] });
  let appLog = '';
  app.stdout.on('data', d => appLog += d); app.stderr.on('data', d => appLog += d);
  let listener = null;
  try {
    for (let i = 0; i < 40; i++) { try { await fetch(BASE + '/api/state'); break; } catch { await sleep(250); } }
    let st = await fetch(BASE + '/api/state?recheck=1').then(r => r.json());
    check('the app finds the installed ffmpeg', st.ffmpeg.found && /^\d/.test(st.ffmpeg.version), st.ffmpeg.version);

    // A: VP8 + Opus (what Firefox and some Chrome builds record) -> MP4 file
    for (const [label, src] of [['A  VP8+Opus', vp8], ['B  H.264+Opus', h264]]) {
      let r = await post('/api/live/start', { target: 'file' });
      check(`${label}: recording starts`, r.status === 200 && r.json.active, r.json && (r.json.error || r.json.file));
      const ok = await feed(src, 24, 250);
      await sleep(600);
      const mid = await fetch(BASE + '/api/live/status').then(x => x.json());
      check(`${label}: ffmpeg reports progress while fed`, ok && mid.active && /frame=/.test(mid.progress), mid.progress || JSON.stringify(mid.log));
      r = await post('/api/live/stop', {});
      check(`${label}: stops cleanly`, r.json.active === false && r.json.exitCode === 0 && !r.json.error, JSON.stringify({ code: r.json.exitCode, err: r.json.error, log: r.json.log }));
      const d = describe(probe(path.join(DATA, 'recordings', path.basename(r.json.file || 'none'))));
      check(`${label}: MP4 is 1280x720 H.264 + AAC, about 12 s, picture and sound the same length`,
        d.v === 'h264' && d.w === 1280 && d.h === 720 && d.pix === 'yuv420p' && d.a === 'aac' && d.ar === '48000' && d.ch === 2 && Math.abs(d.dur - 12) < 0.6,
        JSON.stringify(d));
      await sleep(1100); // the file name has one-second resolution
    }

    // C: the YouTube path (FLV over RTMP) against a local listener, at 1080p
    const flv = path.join(WORK, 'received.flv');
    fs.rmSync(flv, { force: true });
    listener = spawn(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-listen', '1', '-timeout', '30', '-i', 'rtmp://127.0.0.1:19350/live2/test-key-1234', '-c', 'copy', '-f', 'flv', flv], { stdio: ['ignore', 'ignore', 'pipe'] });
    let listenErr = ''; listener.stderr.on('data', d => listenErr += d);
    await sleep(1200);
    let r = await post('/api/settings', { rtmpUrl: 'rtmp://127.0.0.1:19350/live2', liveQuality: '1080p' });
    check('C  settings take a custom RTMP address and 1080p', r.status === 200, JSON.stringify(r.json && r.json.settings && { u: r.json.settings.rtmpUrl, q: r.json.settings.liveQuality }));
    await post('/api/secrets', { streamKey: 'test-key-1234' });
    r = await post('/api/live/start', { target: 'youtube' });
    check('C  stream starts', r.status === 200 && r.json.active && r.json.target === 'youtube', r.json && r.json.error);
    const ok = await feed(h264, 24, 500); // real-time pace
    await sleep(800);
    const mid = await fetch(BASE + '/api/live/status').then(x => x.json());
    check('C  stream is flowing, and the key is not in the status', ok && mid.active && /bitrate=/.test(mid.progress) && !JSON.stringify(mid).includes('test-key-1234'), mid.progress || JSON.stringify(mid.log));
    r = await post('/api/live/stop', {});
    check('C  stream stops cleanly', r.json.active === false && r.json.exitCode === 0 && !r.json.error, JSON.stringify({ code: r.json.exitCode, err: r.json.error, log: r.json.log }));
    await Promise.race([new Promise(res => listener.on('exit', res)), sleep(8000)]);
    const d = fs.existsSync(flv) ? describe(probe(flv)) : null;
    check('C  the listener received 1920x1080 H.264 + AAC, about 12 s', !!d && d.v === 'h264' && d.w === 1920 && d.h === 1080 && d.a === 'aac' && Math.abs(d.dur - 12) < 0.8, d ? JSON.stringify(d) : 'nothing received: ' + listenErr.slice(0, 300));

    // D: a wrong address must end with a readable error, not hang
    await post('/api/settings', { rtmpUrl: 'rtmp://127.0.0.1:19351/live2' });
    r = await post('/api/live/start', { target: 'youtube' });
    await feed(h264, 6, 200, true);
    await sleep(2500);
    const bad = await fetch(BASE + '/api/live/status').then(x => x.json());
    check('D  nobody listening: the stream ends with a plain-words error that does not show the key', bad.active === false && /Could not reach the streaming address/.test(bad.error) && !JSON.stringify(bad).includes('test-key-1234'), bad.error + ' | ' + JSON.stringify(bad.log.slice(-2)));
    check('no listener pile-up or cut lines in the app log', !/MaxListeners/.test(appLog), appLog.match(/MaxListeners[^\n]*/) ? appLog.match(/MaxListeners[^\n]*/)[0] : '');
    const whole = [mid.progress].every(p => /^frame=.*bitrate=.*speed=/.test(p));
    check('progress lines arrive whole', whole, mid.progress);
    await post('/api/live/stop', {});
  } catch (e) {
    check('test ran to the end', false, e.stack || String(e));
  } finally {
    if (listener && listener.exitCode === null) listener.kill();
    app.kill();
    await sleep(300);
    if (/Error|error/.test(appLog)) console.log('--- app log ---\n' + appLog.slice(-1500));
  }
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
  process.exit(fails ? 1 : 0);
})();
