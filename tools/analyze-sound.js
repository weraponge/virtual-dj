'use strict';
// Reads a recording of the tools/test-sound.js programme and reports, in numbers, what happened to the sound:
// level, pitch steadiness, noise and distortion, clicks, picture against sound, left/right, how much treble survives.
//   node tools/analyze-sound.js <file> [<file> ...]
// A healthy final.mp4 (2026-12-01): level -12.0, pitch 1000.00, clean-ness above 70 dB, 0 pieces with a click,
// picture within about 20 ms of the sound, high tones at -28.0 up to 18 kHz. The broken first version read:
// level -17.2 wobbling by 13 dB, clean-ness -3.6 dB, a click in 90 of 90 pieces.
// "Weak pieces" that are also in raw.mkv are the browser's own tiny pitch nudges while capturing, not clicks.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

function ffbin(name) {
  try {
    const pk = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
    for (const d of fs.readdirSync(pk).filter(n => /ffmpeg/i.test(n))) for (const s of fs.readdirSync(path.join(pk, d))) {
      const p = path.join(pk, d, s, 'bin', name + '.exe'); if (fs.existsSync(p)) return p;
    }
  } catch { /* not installed by winget */ }
  return name;
}
const FF = ffbin('ffmpeg'), FP = ffbin('ffprobe');
const RATE = 48000;
const db = x => (x > 0 ? 20 * Math.log10(x) : -Infinity);
const fx = (x, n = 1) => (Number.isFinite(x) ? x.toFixed(n) : String(x));

function decode(file) {
  const r = spawnSync(FF, ['-v', 'error', '-i', file, '-vn', '-f', 'f32le', '-ac', '2', '-ar', String(RATE), '-'], { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error('could not decode ' + file + ': ' + String(r.stderr).slice(0, 300));
  const f = new Float32Array(r.stdout.buffer.slice(r.stdout.byteOffset, r.stdout.byteOffset + (r.stdout.length & ~3)));
  const n = f.length >> 1, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = f[2 * i]; R[i] = f[2 * i + 1]; }
  return { L, R, n };
}
const rms = (x, a, b) => { let s = 0; for (let i = a; i < b; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, b - a)); };
// amplitude of the best-fitting sine near f0 in x[a..b), and what is left over once it is taken out
function fitSine(x, a, b, f0, span = 4, step = 0.25) {
  let best = { p: -1 };
  for (let f = f0 - span; f <= f0 + span + 1e-9; f += step) {
    const w = 2 * Math.PI * f / RATE; let s = 0, c = 0;
    for (let i = a; i < b; i++) { const v = x[i]; s += v * Math.sin(w * (i - a)); c += v * Math.cos(w * (i - a)); }
    const N = b - a; s *= 2 / N; c *= 2 / N; const p = s * s + c * c;
    if (p > best.p) best = { p, f, s, c, w };
  }
  let e = 0, pk = 0;
  for (let i = a; i < b; i++) { const d = x[i] - best.s * Math.sin(best.w * (i - a)) - best.c * Math.cos(best.w * (i - a)); e += d * d; if (Math.abs(d) > pk) pk = Math.abs(d); }
  return { f: best.f, amp: Math.sqrt(best.p), resid: Math.sqrt(e / (b - a)), residPeak: pk };
}
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) { let cr = 1, ci = 0; for (let k = 0; k < len / 2; k++) {
      const ur = re[i + k], ui = im[i + k], vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
      re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
      const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t; } }
  }
}
function spectrum(x, a, b) { // average power per bin, 4096-point frames
  const N = 4096, acc = new Float64Array(N / 2); let frames = 0;
  for (let p = a; p + N <= b; p += N / 2) {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = x[p + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
    fft(re, im); for (let k = 0; k < N / 2; k++) acc[k] += re[k] * re[k] + im[k] * im[k]; frames++;
  }
  for (let k = 0; k < N / 2; k++) acc[k] /= Math.max(1, frames);
  return { acc, hz: RATE / N };
}

function analyze(file) {
  const pr = spawnSync(FP, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,sample_rate,channels,bit_rate,sample_fmt', '-of', 'json', file], { encoding: 'utf8' });
  const st = (JSON.parse(pr.stdout || '{}').streams || [{}])[0];
  const { L, R, n } = decode(file);
  // the programme's tone starts 1 s into it: find it
  let t0 = -1;
  for (let i = 0; i + 480 < n; i += 48) if (rms(L, i, i + 480) > 0.05) { t0 = i; break; }
  const res = { file: path.basename(path.dirname(file)) + '/' + path.basename(file), codec: `${st.codec_name} ${st.sample_rate} Hz ${st.channels}ch ${st.sample_fmt || ''}${st.bit_rate ? ' ' + Math.round(st.bit_rate / 1000) + 'k' : ''}`, seconds: fx(n / RATE) };
  if (t0 < 0) { res.error = 'no test tone found (silence?)'; return res; }
  const at = s => t0 + Math.round(s * RATE);
  // 1) the steady 1 kHz tone, in 100 ms pieces
  const fs_ = [], amps = [], sinad = [], weak = []; let clicks = 0, worst = Infinity;
  for (let s = 0.5; s < 9.5 - 1e-9; s += 0.1) {
    const r = fitSine(L, at(s), at(s + 0.1), 1000);
    fs_.push(r.f); amps.push(r.amp); const q = db(r.amp / Math.SQRT2 / r.resid); sinad.push(q); if (q < worst) worst = q;
    if (q < 35) weak.push(fx(s));
    if (r.residPeak > 0.05) clicks++;
  }
  const med = a => a.slice().sort((x, y) => x - y)[a.length >> 1];
  const cents = f => 1200 * Math.log2(f / 1000);
  res.tone = {
    'level dBFS (sent -12.0)': fx(db(med(amps))), 'level wobble dB': fx(db(Math.max(...amps) / Math.min(...amps)), 2),
    'pitch Hz (sent 1000)': fx(med(fs_), 2), 'pitch wobble cents': fx(cents(Math.max(...fs_)) - cents(Math.min(...fs_)), 1),
    'clean-ness dB (higher is better)': fx(med(sinad)), 'worst 100 ms dB': fx(worst), 'pieces with a click': clicks + ' of ' + fs_.length,
    'weak pieces at s': weak.length ? weak.join(' ') : 'none',
  };
  // picture against sound: the stage turns white at the moment the tone starts
  const vs = spawnSync(FF, ['-v', 'error', '-i', file, '-an', '-vf', 'scale=64:36,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  let tFlash = NaN, pts = NaN;
  for (const line of vs.stdout.split(/\r?\n/)) {
    const m = /pts_time:([\d.]+)/.exec(line); if (m) pts = Number(m[1]);
    const y = /YAVG=([\d.]+)/.exec(line); if (y && Number(y[1]) > 150 && !Number.isFinite(tFlash)) { tFlash = pts; }
  }
  let onset = t0; for (let i = Math.max(0, t0 - 4800); i < t0 + 480; i++) if (Math.abs(L[i]) > 0.02) { onset = i; break; }
  res.sync = { 'tone starts at s': fx(onset / RATE, 3), 'stage turns white at s': fx(tFlash, 3), 'picture is later than sound by ms': fx((tFlash - onset / RATE) * 1000, 0) };
  // 2) left only, right only
  const lo = { l: rms(L, at(10.8), at(12.2)), r: rms(R, at(10.8), at(12.2)) }, ro = { l: rms(L, at(13.3), at(14.7)), r: rms(R, at(13.3), at(14.7)) };
  res.stereo = { 'left-only tone: right is quieter by dB': fx(db(lo.l / lo.r)), 'right-only tone: left is quieter by dB': fx(db(ro.r / ro.l)) };
  // 3) noise: treble that survives, relative to the 1-4 kHz band
  const sp = spectrum(L, at(16), at(25));
  const band = (a, b) => { let s = 0, c = 0; for (let k = Math.round(a / sp.hz); k < Math.round(b / sp.hz); k++) { s += sp.acc[k]; c++; } return 10 * Math.log10(s / c); };
  const ref = band(1000, 4000);
  res.treble = {};
  for (const [a, b] of [[4000, 8000], [8000, 12000], [12000, 14000], [14000, 16000], [16000, 18000], [18000, 20000]]) res.treble[`${a / 1000}-${b / 1000} kHz dB`] = fx(band(a, b) - ref);
  let cut = 0; for (let k = Math.round(1000 / sp.hz); k < sp.acc.length; k++) if (10 * Math.log10(sp.acc[k]) > ref - 20) cut = k * sp.hz;
  res.treble['sound reaches up to kHz'] = fx(cut / 1000);
  // 4) single high tones (each sent at -28.0 dBFS)
  res.highTones = {};
  for (const f of [5000, 10000, 14000, 16000, 18000, 20000]) { // short pieces: a long one needs the pitch to a hair
    let s = 0; for (let k = 0; k < 10; k++) s += fitSine(L, at(27 + k * 0.1), at(27.1 + k * 0.1), f, 3, 0.5).amp;
    res.highTones[f / 1000 + ' kHz dBFS (sent -28.0)'] = fx(db(s / 10));
  }
  return res;
}

const results = process.argv.slice(2).map(f => { try { return analyze(f); } catch (e) { return { file: f, error: e.message }; } });
for (const r of results) {
  console.log(`\n=== ${r.file}   [${r.codec || ''}]  ${r.seconds || ''} s`);
  if (r.error) { console.log('   ' + r.error); continue; }
  for (const sec of ['tone', 'sync', 'stereo', 'treble', 'highTones']) console.log(`  ${sec.padEnd(9)} ` + Object.entries(r[sec]).map(([k, v]) => `${k}: ${v}`).join(' | '));
}
