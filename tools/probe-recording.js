'use strict';
// Inspects the newest recording in <data>/recordings: streams, lengths, loudness second by second, frames as PNGs.
//   node tools/probe-recording.js <data folder> [second ...]      e.g.  node tools/probe-recording.js data 5 30
// Needs ffmpeg installed by winget (Gyan.FFmpeg).
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const dir = path.join(process.argv[2], 'recordings');
const pk = path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
let BIN = '';
for (const d of fs.readdirSync(pk).filter(n => /ffmpeg/i.test(n))) for (const s of fs.readdirSync(path.join(pk, d))) if (fs.existsSync(path.join(pk, d, s, 'bin', 'ffmpeg.exe'))) BIN = path.join(pk, d, s, 'bin');
const ff = path.join(BIN, 'ffmpeg.exe');
const files = fs.readdirSync(dir).filter(f => f.endsWith('.mp4')).sort();
const file = path.join(dir, files[files.length - 1]);
console.log('file:', files[files.length - 1], fs.statSync(file).size, 'bytes');
const p = JSON.parse(execFileSync(path.join(BIN, 'ffprobe.exe'), ['-v', 'error', '-count_frames', '-show_streams', '-show_format', '-of', 'json', file], { encoding: 'utf8' }));
for (const s of p.streams) console.log(s.codec_type, s.codec_name, s.width ? `${s.width}x${s.height} ${s.pix_fmt} ${s.avg_frame_rate} frames=${s.nb_read_frames}` : `${s.sample_rate} Hz ch=${s.channels}`, 'start=' + s.start_time, 'dur=' + s.duration);
console.log('format duration:', p.format.duration);
// loudness per second (RMS level of each 1 s window)
const a = spawnSync(ff, ['-hide_banner', '-i', file, '-vn', '-af', 'asetnsamples=44100,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-'], { encoding: 'utf8' });
const levels = (a.stdout.match(/RMS_level=(-?[\d.]+|-inf)/g) || []).map(s => s.split('=')[1]).map(v => v === '-inf' ? '-inf' : Math.round(Number(v)));
console.log('loudness by second (dB):', levels.join(' '));
// are frames really changing? count distinct frames by scene-change-insensitive hash over time
const md = spawnSync(ff, ['-hide_banner', '-loglevel', 'error', '-i', file, '-an', '-vf', 'fps=2,scale=160:90', '-f', 'framemd5', '-'], { encoding: 'utf8' });
const hashes = md.stdout.split(/\r?\n/).filter(l => l && !l.startsWith('#')).map(l => l.split(',').pop().trim());
console.log('half-second samples:', hashes.length, 'distinct pictures:', new Set(hashes).size);
for (const t of process.argv.slice(3)) {
  const png = path.join(process.argv[2], `frame-${t}.png`);
  spawnSync(ff, ['-y', '-hide_banner', '-loglevel', 'error', '-ss', t, '-i', file, '-frames:v', '1', png]);
  console.log('frame', t, fs.existsSync(png) ? png : 'NOT SAVED');
}
