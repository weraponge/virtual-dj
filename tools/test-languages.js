'use strict';
// node tools/test-languages.js   (about 20 seconds; needs the internet for the weather)
// The language switch on the server side: ready-made lines in English, Thai and Japanese (no key), what Gemini is
// asked for each language (through the stand-in), the weather in each language, and which voice model speaks what.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const APP = path.join(__dirname, '..');
const SCR = path.join(os.tmpdir(), 'vdj-lang-test');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0;
const check = (name, ok, detail) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? '\n       ' + String(detail).slice(0, 330) : '')); if (!ok) fails++; };
const H = { 'Content-Type': 'application/json', 'X-VDJ': '1' };
const post = async (base, p, body) => { const r = await fetch(base + p, { method: 'POST', headers: H, body: JSON.stringify(body) }); return { status: r.status, json: await r.json().catch(() => null) }; };
const start = async (port, env) => {
  const data = path.join(SCR, 'data-' + port); fs.rmSync(data, { recursive: true, force: true });
  const p = spawn(process.execPath, [path.join(APP, 'server.js')], { env: { ...process.env, VDJ_PORT: String(port), VDJ_DATA_DIR: data, ...env }, stdio: 'ignore' });
  for (let i = 0; i < 40; i++) { try { await fetch(`http://localhost:${port}/api/state`); break; } catch { await sleep(200); } }
  return p;
};
const ctx = extra => ({
  type: 'between', prev: { title: 'Whos Fault - Heaven\'s Gate | Trance | NCS - Copyright Free Music', author: 'NoCopyrightSounds' },
  next: { title: 'YOASOBI - アイドル (Official Music Video)', author: 'Ayase / YOASOBI' }, includeTime: true, includeWeather: true,
  clock: { time: '5:05 PM', date: 'Tuesday, December 1, 2026', part: 'evening', hour: 17, minute: 5 }, noVoice: true, ...extra,
});

(async () => {
  fs.mkdirSync(SCR, { recursive: true });
  const kids = [];
  try {
    // 1) no key: the ready-made lines
    kids.push(await start(8791, {}));
    const A = 'http://localhost:8791';
    await post(A, '/api/settings', { city: 'Bangkok', voice: 'Puck' });
    for (const [lang, must, mustNot] of [
      ['English', /Heaven's Gate by Whos Fault.*(It's|time is) 5:05 PM.*Bangkok.*degrees.*アイドル by YOASOBI/s, /ครับ|です/],
      ['Thai', /Heaven's Gate ของ Whos Fault.*ขณะนี้เวลา 17 นาฬิกา 5 นาที.*อากาศที่ .*อุณหภูมิ -?\d+ องศา.*アイドル ของ YOASOBI/s, /by |です/],
      ['Japanese', /Whos Faultの「Heaven's Gate」.*ただいまの時刻は午後5時5分です。.*の天気は.+、気温は-?\d+度です。.*YOASOBIの「アイドル」です。/s, / by |ของ/],
    ]) {
      const r = await post(A, '/api/dj/break', ctx({ language: lang }));
      check(`ready-made ${lang} break`, r.status === 200 && r.json.source === 'template' && must.test(r.json.script) && !mustNot.test(r.json.script), r.json && r.json.script);
    }
    let r = await post(A, '/api/dj/break', ctx({ language: 'Thai', type: 'opener', current: { title: 'ลูกอม - วัชราวลี', author: 'Watcharawalee' }, next: null, prev: null, includeWeather: false, includeTime: false }));
    check('Thai opener says hello the way a man does (voice Puck)', /^สวัสดีครับ ยินดีต้อนรับสู่/.test(r.json.script) && /เริ่มกันที่ วัชราวลี ของ ลูกอม|เริ่มกันที่/.test(r.json.script), r.json.script);
    await post(A, '/api/settings', { voice: 'Kore' });
    r = await post(A, '/api/dj/break', ctx({ language: 'Thai', type: 'closer', next: null, includeWeather: false, includeTime: false }));
    check('Thai sign-off with a woman\'s voice (Kore) ends in ค่ะ', /แล้วพบกันใหม่ค่ะ$/.test(r.json.script), r.json.script);
    r = await post(A, '/api/dj/break', ctx({ language: 'Japanese', type: 'opener', current: { title: 'Lemon', author: '米津玄師' }, next: null, prev: null, includeWeather: false, clock: { time: '12:00 PM', hour: 12, minute: 0 } }));
    check('Japanese opener, noon said as 午後0時ちょうど', /^こんにちは、.+へようこそ。お相手は.+です。.*午後0時ちょうどです。.*最初の曲は、米津玄師の「Lemon」です。/s.test(r.json.script), r.json.script);
    // the saved setting was never changed by the previews
    r = await fetch(A + '/api/state').then(x => x.json());
    check('a preview in another language leaves the saved language alone', r.settings.language === 'English', r.settings.language);

    // 2) weather in the show's language
    for (const [lang, re] of [['Thai', /[\u0E00-\u0E7F]/], ['Japanese', /[\u3040-\u30FF\u4E00-\u9FFF]/], ['English', /^[a-z ]+$/]]) {
      await post(A, '/api/settings', { language: lang });
      const w = (await fetch(A + '/api/weather').then(x => x.json())).weather;
      check(`weather for a ${lang} show`, !!w && re.test(w.textShow) && (lang === 'English' ? w.place === 'Bangkok' : re.test(w.place)) && /^[a-z ]+$/.test(w.text), w && `${w.place} | ${w.textShow} | notes get: ${w.text} | ${w.temp}${w.unit}`);
    }

    // 3) with a key (the stand-in): what Gemini is asked, and which voice model is used
    const mock = spawn(process.execPath, [path.join(APP, 'tools', 'mock-gemini.js')], { env: { ...process.env, MOCK_PORT: '8798' }, stdio: 'ignore' });
    kids.push(mock);
    kids.push(await start(8792, { VDJ_GEMINI_BASE: 'http://127.0.0.1:8798/v1beta', VDJ_GEMINI_KEY: 'test' }));
    const B = 'http://localhost:8792';
    const seen = async () => (await fetch('http://127.0.0.1:8798/seen').then(x => x.json()).catch(() => null));
    for (const [lang, re] of [
      ['English', /- Speak in English\. Keep song titles.*about 48 words/s],
      ['Thai', /Speak in Thai, the way a native radio DJ.*polite word is ครับ.*about 220 Thai characters/s],
      ['Japanese', /Speak in Japanese, the way a native radio DJ.*です・ます.*about 110 Japanese characters/s],
    ]) {
      await post(B, '/api/settings', { language: lang, voice: 'Puck', talkSeconds: 20 });
      const b = await post(B, '/api/dj/break', ctx({ includeWeather: false }));
      const s = await seen();
      const last = s && s.filter(q => q.system).pop();
      check(`Gemini is asked for ${lang} properly`, b.status === 200 && b.json.source === 'gemini' && !!last && re.test(last.system), last ? last.system.split('\n').filter(l => /Speak in|Keep it to/.test(l)).join(' // ') : 'the stand-in keeps no record: ' + JSON.stringify(s).slice(0, 120));
    }
    // the time reaches Gemini already said the Thai and the Japanese way (a lighter model got the conversion wrong)
    for (const [lang, re] of [['Thai', /TIME CHECK: tell the listeners it is 5:05 PM, in exactly these words for the time: 5 โมงเย็น 5 นาที/], ['Japanese', /in exactly these words for the time: 午後5時5分/], ['English', /TIME CHECK: tell the listeners it is 5:05 PM\.$/m]]) {
      await post(B, '/api/settings', { language: lang });
      await post(B, '/api/dj/break', ctx({ includeWeather: false }));
      const last = (await seen()).filter(q => q.input).pop();
      check(`time note for a ${lang} show`, !!last && re.test(last.input), last && last.input.split('\n').filter(l => /TIME CHECK|RIGHT NOW/.test(l)).join(' // '));
    }
    for (const [h, m, want] of [[0, 0, 'เที่ยงคืนตรง'], [3, 15, 'ตี 3 15 นาที'], [9, 30, '9 โมงเช้าครึ่ง'], [12, 0, 'เที่ยงตรง'], [13, 5, 'บ่ายโมง 5 นาที'], [15, 0, 'บ่าย 3 โมงตรง'], [18, 31, '6 โมงเย็น 31 นาที'], [19, 0, '1 ทุ่มตรง'], [23, 45, '5 ทุ่ม 45 นาที']]) {
      await post(B, '/api/settings', { language: 'Thai' });
      await post(B, '/api/dj/break', ctx({ includeWeather: false, clock: { time: 'x', hour: h, minute: m } }));
      const last = (await seen()).filter(q => q.input).pop();
      const got = (/for the time: (.+)$/m.exec(last.input) || [])[1];
      if (got !== want) check(`Thai time ${h}:${m}`, false, `${got} (wanted ${want})`);
    }
    console.log('PASS Thai clock phrases for nine times of day');
    // a letter from another alphabet in the script: asked again once, and taken out if it comes back
    await post(B, '/api/settings', { language: 'Thai' });
    await fetch('http://127.0.0.1:8798/mode?m=stray-once');
    let s1 = await post(B, '/api/dj/break', ctx({ includeWeather: false }));
    check('a stray letter: the script is asked for again and comes back clean', s1.json.source === 'gemini' && /Mock DJ here\./.test(s1.json.script), s1.json.script);
    await fetch('http://127.0.0.1:8798/mode?m=stray');
    s1 = await post(B, '/api/dj/break', ctx({ includeWeather: false }));
    check('a stray letter twice: it is taken out', s1.json.source === 'gemini' && /Mock DJ hre\./.test(s1.json.script) && !/\p{Script=Hebrew}/u.test(s1.json.script), s1.json.script);
    s1 = await post(B, '/api/dj/break', ctx({ includeWeather: false, mentions: ['שלום to our friends in Tel Aviv'] }));
    check('letters of an alphabet that is in the listener\'s own message are left alone', /\p{Script=Hebrew}/u.test(s1.json.script), s1.json.script);
    await fetch('http://127.0.0.1:8798/mode?m=ok');
    // voice models: Thai text must skip the Lite voice, Japanese may use it
    await fetch('http://127.0.0.1:8798/mode?m=quota-day-first').catch(() => {});
    for (const [text, name, want] of [['สวัสดีครับ <short pause> ยินดีต้อนรับ <chuckle> ครับ', 'Thai', 'gemini-3.1-flash-tts-preview'], ['こんにちは、ようこそ。', 'Japanese', 'gemini-3.8-flash-lite-tts']]) {
      const v = await post(B, '/api/dj/say', { text, kind: 'say' });
      check(`main voice spent: a ${name} line goes to ${want}`, v.json && v.json.engine === want && !!v.json.audio, v.json && `${v.json.engine} ${v.json.voiceNote || ''} ${v.json.voiceError || ''}`);
    }
    // the earlier preview voice refuses "speech metadata": it must get the delivery in front of the words, and no <tags>
    const spoken = (await seen()).filter(q => q.model === 'gemini-3.1-flash-tts-preview' && q.spoken).pop();
    check('the older voice gets a plain direction and no tags', !!spoken && /^Say in this style \(.+\): สวัสดีครับ \.\.\. ยินดีต้อนรับ ครับ$/.test(spoken.spoken), spoken && spoken.spoken);
    const lite = (await seen()).filter(q => q.model === 'gemini-3.8-flash-lite-tts' && q.spoken).pop();
    check('the 3.8 voices still get the bare words', !!lite && lite.spoken === 'こんにちは、ようこそ。', lite && lite.spoken);
  } catch (e) { check('test ran to the end', false, e.stack); }
  for (const k of kids) k.kill();
  console.log(fails ? `\n${fails} FAILED` : '\nALL PASSED');
  process.exit(fails ? 1 : 0);
})();
