/* Virtual DJ: the studio page. Plain JavaScript, no build step. */
(() => {
  'use strict';

  // ------------------------------------------------------------ helpers
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function h(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid);
    return e;
  }
  const fmtTime = s => {
    s = Number.isFinite(s) && s > 0 ? s : 0;
    return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  };
  const plain = text => String(text || '').replace(/<[^>]{1,30}>/g, ' ').replace(/\s+/g, ' ').trim(); // drop <laugh> style tags
  const hhmm = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  function debounce(fn, ms) {
    let t;
    return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  }
  async function api(path, body, timeoutMs) {
    const init = body === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-VDJ': '1' }, body: JSON.stringify(body),
    };
    if (timeoutMs) init.signal = AbortSignal.timeout(timeoutMs);
    let r;
    try { r = await fetch(path, init); } catch (e) { if (e.name === 'TimeoutError') throw new Error('The request took too long. Try again.'); throw new Error('The Virtual DJ window (server) is not running. Start it again.'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `Request failed (${r.status})`), { status: r.status, reason: j.reason });
    return j;
  }
  function toast(msg, opts = {}) {
    const t = h('div', { class: 'toast' + (opts.error ? ' is-error' : ''), text: msg });
    $('#toasts').append(t);
    setTimeout(() => t.remove(), opts.ms || (opts.error ? 7000 : 4000));
  }
  const toldOnce = new Set();
  function tellOnce(key, msg, opts) { if (!toldOnce.has(key)) { toldOnce.add(key); toast(msg, opts); } }

  // Tidy a YouTube title for the big now-playing line.
  function niceTitle(t) {
    if (!t) return { title: '', artist: '' };
    let title = (t.title || '').replace(/[\[(【][^\])】]*(official|video|audio|lyric|visuali[sz]er|\bmv\b|m\/v|\bhd\b|\bhq\b|4k|remaster)[^\])】]*[\])】]/gi, ' ')
      .replace(/\s*[|｜•·-]?\s*\b(official\s+(music\s+|lyric\s+)?(video|audio|visuali[sz]er|mv)|lyric\s+video|music\s+video)\b/gi, ' ').replace(/\s+/g, ' ').trim();
    let artist = (t.author || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim();
    const m = title.split(/\s[-–—]\s/);
    if (m.length >= 2) { artist = m[0].trim(); title = m.slice(1).join(' - ').trim(); }
    title = title.split(/\s[|｜]\s/)[0].trim() || title; // "Song | Genre | Channel tagline" -> "Song"
    return { title: title || t.title || 'Video ' + t.id, artist };
  }

  // ------------------------------------------------------------ state
  const S = {
    server: null, settings: null, commercials: [],
    tracks: [], index: -1, nextIndex: null, history: [],
    loadToken: 0, endHandled: -1, transId: 0, duckToken: 0,
    playing: false, started: false, ducked: false, speaking: false, curVol: 80,
    cur: 0, dur: 0, seeking: false, errStreak: 0,
    songsSinceTalk: 0, songsSinceAd: 0, adCursor: 0, songsPlayed: 0, showStartedAt: 0, openerDone: false,
    prep: null, mentions: [], recent: [], lastWeatherAt: 0, lastTimeAt: 0, weather: null,
    talkBusy: false,
  };
  const P = { main: null, mainReady: null, resolver: null, resolverErr: null };
  const A = { ctx: null, gain: null, stop: null, noBrowserVoice: false };
  const adAudio = new Map(); // text+voice -> Promise<{buffer, engine}>
  const L = { stream: null, rec: null, chain: Promise.resolve(), poll: null, active: false, failed: false, startedAt: 0, target: 'youtube' };

  const currentTrack = () => S.tracks[S.index] || null;

  // ------------------------------------------------------------ sound: the DJ's voice and the jingle
  function audioCtx() {
    if (!A.ctx) {
      A.ctx = new (window.AudioContext || window.webkitAudioContext)();
      A.gain = A.ctx.createGain();
      A.gain.connect(A.ctx.destination);
    }
    if (A.ctx.state === 'suspended') A.ctx.resume().catch(() => {});
    A.gain.gain.value = S.settings.voiceVolume / 100;
    return A.ctx;
  }
  async function decodeB64(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return audioCtx().decodeAudioData(bytes.buffer);
  }
  function playBuffer(buffer) {
    return new Promise(resolve => {
      const ctx = audioCtx();
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.connect(A.gain);
      let done = false;
      const finish = () => { if (done) return; done = true; clearTimeout(guard); if (A.stop === stop) A.stop = null; resolve(); };
      const stop = () => { try { src.stop(); } catch { /* already stopped */ } finish(); };
      // If the browser has not unlocked sound yet, the clip never "ends": never let that stall the show.
      const guard = setTimeout(stop, buffer.duration * 1000 + 2500);
      src.onended = finish;
      A.stop = stop;
      src.start();
    });
  }
  function stopVoice() {
    if (A.stop) A.stop();
    try { window.speechSynthesis && window.speechSynthesis.cancel(); } catch { /* no speech engine */ }
  }
  const LANGS = { english: 'en', thai: 'th', 'ไทย': 'th', spanish: 'es', french: 'fr', german: 'de', japanese: 'ja', korean: 'ko', chinese: 'zh', mandarin: 'zh', vietnamese: 'vi', indonesian: 'id', portuguese: 'pt', hindi: 'hi', italian: 'it', filipino: 'fil', russian: 'ru', arabic: 'ar', dutch: 'nl', turkish: 'tr', polish: 'pl' };
  // The three languages the studio's switch offers. They set what the DJ speaks and the words viewers see on the stage.
  const SHOW = {
    en: { name: 'English', locale: 'en-US', next: 'Up next', idle: 'Nothing playing yet', play: 'Press Play to start the show', paste: 'Paste a YouTube playlist link to start your show', end: 'End of the playlist' },
    th: { name: 'Thai', locale: 'th-TH', next: 'เพลงถัดไป', idle: 'ยังไม่มีเพลงเล่น', play: 'กด Play เพื่อเริ่มรายการ', paste: 'วางลิงก์เพลย์ลิสต์ YouTube เพื่อเริ่มรายการ', end: 'จบเพลย์ลิสต์' },
    ja: { name: 'Japanese', locale: 'ja-JP', next: '次の曲', idle: 'まもなくスタート', play: '再生ボタンで番組スタート', paste: 'YouTubeの再生リストのリンクを貼り付けてください', end: 'プレイリスト終了' },
  };
  // 'en', 'th', 'ja', or '' for any other language typed in Settings (the DJ still speaks it; the stage stays English)
  function showLang() {
    const l = String((S.settings && S.settings.language) || ''); // the clock is drawn once before the settings arrive
    return /thai|ไทย/i.test(l) ? 'th' : /japan|日本/i.test(l) ? 'ja' : !l || /english/i.test(l) ? 'en' : '';
  }
  const stageWords = () => SHOW[showLang()] || SHOW.en;
  function langCode(text) {
    if (/\p{Script=Thai}/u.test(text)) return 'th';
    if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return 'ja';
    const l = S.settings.language.toLowerCase();
    for (const [name, code] of Object.entries(LANGS)) if (l.includes(name)) return code;
    return '';
  }
  // The computer's own voice: used when there is no key or today's free AI voice is spent.
  function browserSpeak(text) {
    return new Promise(resolve => {
      const synth = window.speechSynthesis;
      const readMs = Math.min(40000, 1500 + text.length * 65);
      let done = false, timer = null;
      const finish = () => { if (done) return; done = true; clearTimeout(timer); if (A.stop === stop) A.stop = null; resolve(); };
      const stop = () => { try { synth && synth.cancel(); } catch { /* nothing to cancel */ } finish(); };
      A.stop = stop;
      if (!synth || typeof SpeechSynthesisUtterance === 'undefined' || A.noBrowserVoice) { timer = setTimeout(finish, readMs); return; }
      const want = langCode(text);
      const voices = synth.getVoices();
      const voice = voices.find(v => want && v.lang.toLowerCase().startsWith(want)) || null;
      if (want && want !== 'en' && !voice && voices.length) {
        // An English voice reading Thai or Japanese gives silence or noise: keep the words on screen, and say why once.
        const name = { th: 'Thai', ja: 'Japanese' }[want] || S.settings.language;
        tellOnce('novoice:' + want, `The free AI voice is not available right now, and this computer has no ${name} voice of its own, so the DJ's words are shown but not spoken. Windows can add one: Settings → Time & language → Speech.`, { ms: 15000 });
        timer = setTimeout(finish, readMs);
        return;
      }
      const parts = (text.match(/[^.!?…]+[.!?…]*\s*/g) || [text]).map(p => p.trim()).filter(Boolean);
      let i = 0, started = false;
      const next = () => {
        if (done) return;
        if (i >= parts.length) return finish();
        const u = new SpeechSynthesisUtterance(parts[i++]);
        if (voice) { u.voice = voice; u.lang = voice.lang; } else if (want) u.lang = want;
        u.volume = S.settings.voiceVolume / 100;
        u.rate = 1.04;
        u.onstart = () => { started = true; };
        u.onend = next;
        u.onerror = finish;
        synth.speak(u);
      };
      try { synth.cancel(); } catch { /* fresh start */ }
      next();
      // No speech engine answering: keep the words on screen for as long as they take to read.
      setTimeout(() => {
        if (done || started) return;
        A.noBrowserVoice = true;
        try { synth.cancel(); } catch { /* ignore */ }
        timer = setTimeout(finish, Math.max(500, readMs - 2500));
      }, 2500);
      timer = setTimeout(finish, readMs + 20000);
    });
  }
  // A short synthesized jingle that marks a commercial break.
  function jingle(opening) {
    return new Promise(resolve => {
      let ctx;
      try { ctx = audioCtx(); } catch { return resolve(); }
      const notes = opening ? [523.25, 659.25, 783.99, 1046.5] : [1046.5, 783.99, 659.25, 523.25];
      const t0 = ctx.currentTime + 0.03;
      notes.forEach((f, i) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.type = 'triangle';
        o.frequency.value = f;
        const t = t0 + i * 0.13;
        g.gain.setValueAtTime(0.0001, t);
        g.gain.exponentialRampToValueAtTime(0.22, t + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
        o.connect(g); g.connect(A.gain);
        o.start(t); o.stop(t + 0.55);
      });
      setTimeout(resolve, 1000);
    });
  }

  // ------------------------------------------------------------ music volume and ducking
  let fade = null;
  function setMusicVolume(v) {
    S.curVol = v;
    try { if (P.main && P.main.setVolume) P.main.setVolume(Math.round(v)); } catch { /* player not ready */ }
  }
  function fadeMusic(to, ms = 600) {
    if (fade) { clearInterval(fade.timer); fade.resolve(); fade = null; }
    return new Promise(resolve => {
      const from = S.curVol, t0 = performance.now();
      const me = fade = { resolve, timer: setInterval(() => {
        const k = Math.min(1, (performance.now() - t0) / ms);
        setMusicVolume(from + (to - from) * k);
        if (k >= 1) { clearInterval(me.timer); if (fade === me) fade = null; resolve(); }
      }, 40) };
    });
  }
  // Lower the music, run fn (the DJ talking), then bring the music back up.
  async function overMusic(fn) {
    const my = ++S.duckToken;
    S.ducked = true;
    await fadeMusic(S.settings.duckVolume, 350);
    try { await fn(); } finally {
      if (my === S.duckToken) { S.ducked = false; await fadeMusic(S.settings.musicVolume, 1100); }
    }
  }

  // ------------------------------------------------------------ on-screen: stage, log, chips
  let captionTimers = [];
  function showCaption(text, kind, seconds) {
    hideCaption();
    const words = plain(text);
    const chunks = [];
    let buf = '';
    for (const part of words.match(/[^.!?…]+[.!?…]*\s*/g) || [words]) {
      if (buf && (buf + part).length > 150) { chunks.push(buf.trim()); buf = ''; }
      buf += part;
    }
    if (buf.trim()) chunks.push(buf.trim());
    const total = (seconds && seconds > 0 ? seconds * 1000 : 1500 + words.length * 65);
    const who = $('#captionWho');
    who.textContent = kind === 'ad' ? 'SPONSOR' : S.settings.djName.toUpperCase();
    who.classList.toggle('is-ad', kind === 'ad');
    $('#caption').hidden = false;
    $('#stage').classList.add('is-talking');
    let at = 0;
    for (const c of chunks) {
      captionTimers.push(setTimeout(() => { $('#captionText').textContent = c; }, at));
      at += total * (c.length / Math.max(1, words.length));
    }
  }
  function hideCaption() {
    captionTimers.forEach(clearTimeout);
    captionTimers = [];
    $('#caption').hidden = true;
    $('#captionText').textContent = '';
    $('#stage').classList.remove('is-talking');
  }
  function addLog(kind, text, notes = []) {
    $('#logEmpty').hidden = true;
    const tag = kind === 'ad' ? h('span', { class: 'tag is-ad', text: 'SPONSOR' })
      : kind === 'note' ? h('span', { class: 'tag is-note', text: 'NOTE' }) : h('span', { class: 'tag', text: 'DJ' });
    const item = h('li', { class: 'logitem' },
      h('div', { class: 'logmeta' }, tag, h('span', { text: hhmm(Date.now()) }), ...notes.filter(Boolean).map(n => h('span', { text: '· ' + n }))),
      h('div', { text: plain(text) }));
    $('#logList').prepend(item);
    while ($('#logList').children.length > 80) $('#logList').lastChild.remove();
  }
  function renderOnAir() {
    const on = S.playing || S.speaking;
    const pill = $('#onAir');
    pill.textContent = L.active && L.target === 'youtube' ? 'LIVE' : on ? 'ON AIR' : 'OFF AIR';
    pill.classList.toggle('is-on', on || L.active);
    const eq = $('#eq');
    eq.classList.toggle('is-voice', S.speaking);
    eq.classList.toggle('is-music', S.playing && !S.speaking);
  }
  function renderClock() {
    const d = new Date(), lang = showLang();
    // the stage's clock and date follow the show's language; in English they keep this browser's own style
    const loc = lang === 'th' || lang === 'ja' ? SHOW[lang].locale : /^en/i.test(navigator.language || '') ? [] : 'en-US';
    const timeZone = S.settings.timeZone || undefined;
    $('#sideClock').textContent = d.toLocaleTimeString(loc, { timeZone, hour: '2-digit', minute: '2-digit' });
    $('#sideDate').textContent = d.toLocaleDateString(loc, { timeZone, weekday: 'long', day: 'numeric', month: 'long' });
  }
  function renderLang() {
    const cur = showLang();
    for (const b of $$('#langSeg button')) b.setAttribute('aria-pressed', String(!!SHOW[cur] && SHOW[cur].name === b.dataset.lang));
    $('#langSeg').title = `The DJ speaks ${S.settings.language}. For another language, type it in Settings.`;
    $('#lblNext').textContent = stageWords().next;
    $('#stage').lang = cur || 'en'; // lets the browser pick the right letter shapes and line breaks
  }
  async function setShowLanguage(name) {
    if (S.settings.language === name) return;
    await saveSettings({ language: name });
    discardPrep(); // a break already written in the old language is not aired
    renderLang(); renderClock(); renderStage();
    refreshWeather(); // the place name and the sky come back in the new language
    addLog('note', `DJ language: ${name}.`);
    toast(`The DJ now speaks ${name}, starting with the next break.`);
  }
  function renderWeather() {
    const w = S.weather, chip = $('#chipWeather');
    if (!w) { chip.hidden = true; $('#sideWeather').textContent = ''; return; }
    const line = `${w.temp}${w.unit} · ${w.textShow || w.text}`;
    chip.hidden = false;
    chip.textContent = `${w.place}: ${line}`;
    $('#sideWeather').textContent = `${w.place} ${line}`;
  }
  function upcoming(from, n) {
    const out = [];
    if (from == null || S.settings.shuffle) return out;
    let i = from;
    for (let k = 0; k < S.tracks.length && out.length < n; k++) {
      i++;
      if (i >= S.tracks.length) { if (!S.settings.loop) break; i = 0; }
      if (i === from || i === S.index) break;
      if (!S.tracks[i].bad) out.push(S.tracks[i]);
    }
    return out;
  }
  function renderStage() {
    const t = currentTrack();
    const n = niceTitle(t);
    const words = stageWords();
    $('#npTitle').textContent = t ? n.title : words.idle;
    $('#npArtist').textContent = t ? n.artist : '';
    $('#stageIdle').hidden = S.started && !!t;
    $('#idleText').textContent = S.tracks.length ? words.play : words.paste;
    const list = $('#upNext');
    list.replaceChildren();
    const nexts = S.nextIndex != null && S.tracks[S.nextIndex] ? [S.tracks[S.nextIndex], ...upcoming(S.nextIndex, 2)] : [];
    for (const x of nexts) {
      const nn = niceTitle(x);
      list.append(h('li', {}, nn.title, nn.artist ? h('small', { text: nn.artist }) : null));
    }
    if (!nexts.length) list.append(h('li', { class: 'muted', text: S.tracks.length ? words.end : '—' }));
    document.title = t && S.playing ? `▶ ${n.title} · ${S.settings.stationName}` : `${S.settings.stationName} · Virtual DJ`;
    renderOnAir();
  }
  function renderTransport() {
    $('#icoPlay').toggleAttribute('hidden', S.playing); // SVG has no .hidden property, only the attribute
    $('#icoPause').toggleAttribute('hidden', !S.playing);
    $('#btnPlay').title = S.playing ? 'Pause' : 'Play';
    $('#btnPlay').setAttribute('aria-label', S.playing ? 'Pause' : 'Play');
    $('#tglShuffle').setAttribute('aria-pressed', String(S.settings.shuffle));
    $('#tglLoop').setAttribute('aria-pressed', String(S.settings.loop));
    $('#tglAuto').checked = S.settings.autoDj;
    renderOnAir();
  }
  function renderStation() {
    $('#stationTitle').textContent = S.settings.stationName;
    $('#sideStation').textContent = S.settings.stationName;
    $('#djTitle').textContent = S.settings.djName;
    $('#volMusic').value = S.settings.musicVolume;
    $('#volVoice').value = S.settings.voiceVolume;
    $('#adEvery').value = String(S.settings.adEvery);
    if ($('#adEvery').value !== String(S.settings.adEvery)) {
      $('#adEvery').append(h('option', { value: S.settings.adEvery, text: `every ${S.settings.adEvery} songs` }));
      $('#adEvery').value = String(S.settings.adEvery);
    }
    $('#adJingle').checked = S.settings.adJingle;
    renderLang();
    renderClock();
    renderTransport();
    renderStage();
  }
  function applyUsage(u) {
    if (!u) return;
    S.server.usage = u;
    const chip = $('#chipVoice');
    chip.classList.remove('is-good', 'is-warn');
    if (!u.hasKey) { chip.textContent = 'Built-in voice · add free AI voice'; chip.classList.add('is-warn'); }
    else if (u.voiceReady) { chip.textContent = `AI voice on · ${u.voiceUsedToday} used today`; chip.classList.add('is-good'); }
    else {
      const until = Math.min(...u.voice.map(v => v.until || u.resetAt));
      chip.textContent = `AI voice resting until ${hhmm(until)} · built-in voice`;
      chip.classList.add('is-warn');
    }
  }
  function openBudget() {
    const u = S.server.usage;
    $('#budgetLead').textContent = !u.hasKey
      ? 'No Gemini key yet, so the DJ uses your computer\'s built-in voice. Add a free key in Settings for the natural AI voice.'
      : u.voiceReady ? `The AI voice has spoken ${u.voiceUsedToday} time${u.voiceUsedToday === 1 ? '' : 's'} today.`
        : 'Today\'s free AI voice is used up. The DJ keeps going with your computer\'s built-in voice.';
    const list = $('#budgetList');
    list.replaceChildren();
    for (const v of u.voice) {
      const badge = v.status === 'ready' ? h('span', { class: 'badge', text: 'Ready' })
        : v.status === 'used_up' ? h('span', { class: 'badge is-out', text: `Used up until ${hhmm(v.until)}` })
          : h('span', { class: 'badge is-rest', text: v.status === 'unavailable' ? 'Not available' : `Resting until ${hhmm(v.until)}` });
      list.append(h('li', {}, h('div', {}, h('code', { text: v.model }),
        h('small', { text: `${v.used} used today` + (v.limit ? ` · stopped at ${v.limit} on an earlier day` : '') })), badge));
    }
    $('#budgetReset').textContent = `Free limits start fresh at ${hhmm(u.resetAt)} your time (midnight Pacific).`;
    openDialog('#dlgBudget');
  }
  function openDialog(sel) {
    const d = $(sel);
    d.returnValue = ''; // so Esc after an earlier Save is not taken for another Save
    if (!d.open) d.showModal();
  }

  // ------------------------------------------------------------ settings on the server
  async function saveSettings(patch) {
    Object.assign(S.settings, patch);
    try {
      const st = await api('/api/settings', patch);
      S.server = st;
      S.settings = Object.assign(st.settings, soonPatch); // a slider moved meanwhile is newer than the server's copy
      applyUsage(st.usage);
    } catch (e) { toast(e.message, { error: true }); }
    return S.settings;
  }
  // Quick changes (sliders) are gathered and sent together: two sliders moved within half a second must both be saved.
  let soonPatch = {};
  const flushSettingsSoon = debounce(() => { const patch = soonPatch; soonPatch = {}; saveSettings(patch); }, 500);
  const saveSettingsSoon = patch => { Object.assign(soonPatch, patch); flushSettingsSoon(); };
  const saveAdsSoon = debounce(async () => {
    // The cards on screen edit these same objects, so the list is sent, never swapped for the server's copy.
    try { await api('/api/commercials', { commercials: S.commercials }); } catch (e) { toast(e.message, { error: true }); }
    $('#countAds').textContent = activeAds().length ? `(${activeAds().length})` : '';
  }, 600);
  async function refreshWeather() {
    if (!S.settings.city) { S.weather = null; renderWeather(); return; }
    try { S.weather = (await api('/api/weather')).weather; } catch (e) { S.weather = null; tellOnce('wx:' + S.settings.city, `Weather: ${e.message}`, { error: true }); }
    renderWeather();
  }

  // ------------------------------------------------------------ YouTube players
  const ytReady = new Promise(resolve => { window.onYouTubeIframeAPIReady = resolve; });
  function loadYouTubeApi() {
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => toast('Could not reach YouTube. Check your internet connection and reload.', { error: true, ms: 12000 });
    document.head.append(s);
  }
  function mainPlayer() {
    if (!P.mainReady) {
      P.mainReady = ytReady.then(() => new Promise(resolve => {
        P.main = new YT.Player('player', {
          width: '100%', height: '100%',
          playerVars: { playsinline: 1, rel: 0, iv_load_policy: 3, origin: location.origin },
          events: { onReady: () => resolve(P.main), onStateChange: onPlayerState, onError: onPlayerError },
        });
      }));
    }
    return P.mainReady;
  }
  // A second, hidden player reads which videos are in a playlist without touching what is on air.
  async function playlistIds(listId) {
    if (!P.resolverReady) {
      P.resolverReady = ytReady.then(() => new Promise(resolve => {
        const p = new YT.Player('resolver', {
          width: 320, height: 200, playerVars: { origin: location.origin },
          events: { onReady: () => resolve(p), onError: e => { P.resolverErr = e.data; } },
        });
      }));
    }
    P.resolver = await Promise.race([P.resolverReady, sleep(4500).then(() => null)]);
    if (!P.resolver) throw new Error('The YouTube player did not start in time.');
    P.resolverErr = null;
    P.resolver.cuePlaylist({ listType: 'playlist', list: listId, index: 0 });
    const t0 = Date.now();
    while (Date.now() - t0 < 6000) { // a playlist that shares its list answers within a second
      await sleep(300);
      let ids = null;
      try { ids = P.resolver.getPlaylist(); } catch { /* not ready yet */ }
      if (ids && ids.length) {
        await sleep(400); // long playlists arrive in one go, a beat after the first video
        try { ids = P.resolver.getPlaylist() || ids; P.resolver.stopVideo(); } catch { /* keep what we have */ }
        return ids.slice();
      }
      if (P.resolverErr != null && Date.now() - t0 > 2500) break;
    }
    throw new Error('Could not read that playlist. Check the link, and that the playlist is Public or Unlisted.');
  }
  function parseInput(text) {
    const out = { listId: null, videoIds: [] };
    for (const raw of String(text).split(/[\s,]+/).filter(Boolean)) {
      let u = null;
      try { u = new URL(/^https?:\/\//i.test(raw) ? raw : 'https://' + raw); } catch { /* not a link */ }
      if (u && /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i.test(u.hostname)) {
        const list = u.searchParams.get('list');
        let v = u.searchParams.get('v');
        if (!v && /youtu\.be$/i.test(u.hostname)) v = u.pathname.slice(1).split('/')[0];
        const m = /^\/(?:embed|shorts|live|v)\/([\w-]{11})/.exec(u.pathname);
        if (!v && m) v = m[1];
        const okV = v && /^[\w-]{11}$/.test(v);
        if (list && !out.listId) { out.listId = list; if (okV) out.listVideo = v; }
        else if (okV) out.videoIds.push(v);
      } else if (/^(PL|UU|OL|FL|LL|RD)[\w-]{10,}$/.test(raw)) { if (!out.listId) out.listId = raw; }
      else if (/^[\w-]{11}$/.test(raw)) out.videoIds.push(raw);
    }
    return out;
  }
  async function handleLoad(text) {
    const hint = $('#loadHint'), btn = $('#btnLoad');
    const setHint = (msg, error) => { hint.textContent = msg; hint.classList.toggle('is-error', !!error); };
    const parsed = parseInput(text);
    if (!parsed.listId && !parsed.videoIds.length) return setHint('That does not look like a YouTube link. Paste a playlist or video link.', true);
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add('is-busy');
    setHint(parsed.listId ? 'Reading the playlist…' : 'Looking up the song…');
    try {
      let ids = parsed.videoIds, known = {}, partial = false;
      if (parsed.listId) {
        const list = parsed.listId;
        const useItems = items => { for (const it of items) known[it.id] = it; ids = [...items.map(it => it.id), ...parsed.videoIds]; };
        // Three official ways to read a playlist, best first: the Data API (if a key allows it),
        // the embedded player (up to 200 songs), then the public feed (first 15 songs).
        let got = null;
        try { got = (await api('/api/playlist', { list, via: 'api' }, 18000)).items; } catch { /* try the player and feed */ }
        if (got && got.length) useItems(got);
        else {
          const feed = api('/api/playlist', { list, via: 'feed' }, 13000).then(r => r.items, () => null);
          const viaPlayer = await playlistIds(list).catch(() => null);
          const viaFeed = await feed;
          if (viaPlayer && viaPlayer.length >= (viaFeed ? viaFeed.length : 1)) ids = [...viaPlayer, ...parsed.videoIds];
          else if (viaFeed?.length) { useItems(viaFeed); partial = viaFeed.length >= 15; }
          else if (parsed.listVideo) {
            // A link to one song inside a private list or a YouTube "mix": take just that song.
            ids = [parsed.listVideo, ...parsed.videoIds];
            parsed.listId = null;
            toast('That playlist cannot be read (private, or a YouTube mix), so only the song in the link was added.');
          } else throw new Error('Could not read that playlist. Check the link, and that the playlist is Public or Unlisted.');
        }
      }
      ids = [...new Set(ids)];
      setHint(`Found ${ids.length} song${ids.length === 1 ? '' : 's'}. Fetching titles…`);
      let meta = {};
      const unknown = ids.filter(id => !known[id]);
      if (unknown.length) { try { meta = (await api('/api/tracks/meta', { ids: unknown }, 5000)).meta || {}; } catch { /* titles fill in as songs play */ } }
      const fresh = ids.map(id => {
        const m = known[id] || meta[id] || {};
        return { id, title: m.title || '', author: m.author || '', bad: !!m.gone, warn: m.warn || '' };
      });
      const added = appendTracks(fresh);

      const gone = added.filter(t => t.bad).length;
      const playable = added.length - gone;
      const duplicates = fresh.length - added.length;
      setHint(`Added ${playable} song${playable === 1 ? '' : 's'} to the queue` +
        (gone ? ` (${gone} unavailable)` : '') +
        (duplicates ? ` (${duplicates} already in the queue)` : '') +
        (S.playing || !playable ? '.' : '. Press Play to start the show.') +
        (partial ? ' This playlist only shares its first 15 songs with other apps; to load all of it, add a YouTube Data API key under Settings → Advanced.' : ''));
      $('#loadInput').value = '';
    } catch (e) { setHint(e.message, true); } finally { btn.disabled = false; btn.classList.remove('is-busy'); }
  }

  // ------------------------------------------------------------ the queue
  function appendTracks(tracks) {
    const have = new Set(S.tracks.map(t => t.id));
    const added = [];
    for (const track of tracks) {
      if (have.has(track.id)) continue;
      have.add(track.id);
      added.push(track);
    }
    if (added.length) {
      S.tracks.push(...added);
      if (S.nextIndex == null) S.nextIndex = computeNext(S.index);
      saveQueue();
      renderQueue(false);
      renderStage();
    }
    showTab('queue');
    return added;
  }
  function computeNext(i) {
    const n = S.tracks.length;
    if (!n) return null;
    const ok = j => S.tracks[j] && !S.tracks[j].bad;
    if (S.settings.shuffle) {
      const recent = new Set(S.history.slice(-Math.min(10, Math.max(0, n - 2))));
      let pool = S.tracks.map((_, j) => j).filter(j => j !== i && ok(j) && !recent.has(j));
      if (!pool.length) pool = S.tracks.map((_, j) => j).filter(j => j !== i && ok(j));
      if (pool.length) return pool[Math.floor(Math.random() * pool.length)];
      return S.settings.loop && ok(i) ? i : null;
    }
    for (let k = 1; k <= n; k++) {
      const j = i + k;
      if (j >= n && !S.settings.loop) return null;
      const jj = ((j % n) + n) % n;
      if (ok(jj) && (jj !== i || n === 1)) return jj;
    }
    return null;
  }
  function saveQueue() {
    try {
      localStorage.setItem('vdj.queue.v1', JSON.stringify({
        tracks: S.tracks.map(({ id, title, author, bad }) => ({ id, title, author, bad })), index: S.index >= 0 ? S.index : S.resumeIndex,
      }));
    } catch { /* storage full or blocked: not important */ }
  }
  function restoreQueue() {
    try {
      const q = JSON.parse(localStorage.getItem('vdj.queue.v1') || 'null');
      if (q && Array.isArray(q.tracks)) {
        S.tracks = q.tracks.filter(t => t && /^[\w-]{11}$/.test(t.id)).map(t => ({ id: t.id, title: t.title || '', author: t.author || '', bad: !!t.bad, warn: '' }));
        S.resumeIndex = Number.isInteger(q.index) && S.tracks[q.index] ? q.index : -1;
      }
    } catch { /* start empty */ }
  }
  let draggedTrack = null;

  function renderQueue(scrollToCurrent = true) {
    const list = $('#queueList');
    list.replaceChildren();
    S.tracks.forEach((t, i) => {
      const cls = 'qitem' + (i === S.index ? ' is-current' : '') + (i === S.nextIndex ? ' is-next' : '') + (t.bad ? ' is-bad' : '');
      const sub = t.bad ? (t.warn || 'Cannot be played here') : i === S.index ? `Now playing · ${t.author}` : i === S.nextIndex ? `Up next · ${t.author}` : t.author;
      const actions = h('div', { class: 'qactions' });
      for (const [direction, label, symbol] of [[-1, 'Move up', '↑'], [1, 'Move down', '↓']]) {
        actions.append(h('button', {
          class: 'qmove', type: 'button', title: label, 'aria-label': label + ': ' + (t.title || t.id),
          disabled: !S.tracks[i + direction],
          onclick: ev => {
            ev.stopPropagation();
            moveTrack(i, i + direction);
            const buttons = $('#queueList').children[i + direction].querySelectorAll('.qmove:not(:disabled)');
            buttons[direction === 1 ? buttons.length - 1 : 0]?.focus();
          },
        }, symbol));
      }
      const dropAfter = ev => {
        const { top, height } = ev.currentTarget.getBoundingClientRect();
        return ev.clientY >= top + height / 2;
      };
      list.append(h('li', {
        class: cls, title: t.title, draggable: 'true',
        onclick: ev => { if (!draggedTrack && !t.bad && !ev.target.closest('.qgrip')) userPlay(i); },
        ondragstart: ev => {
          draggedTrack = t;
          ev.dataTransfer.effectAllowed = 'move';
          ev.dataTransfer.setData('text/plain', t.id);
        },
        ondragend: () => {
          draggedTrack = null;
          list.querySelector('.drop-before, .drop-after')?.classList.remove('drop-before', 'drop-after');
        },
        ondragover: ev => {
          if (!draggedTrack) return;
          ev.preventDefault();
          ev.dataTransfer.dropEffect = 'move';
          const after = dropAfter(ev);
          ev.currentTarget.classList.toggle('drop-before', !after);
          ev.currentTarget.classList.toggle('drop-after', after);
        },
        ondragleave: ev => {
          if (!ev.currentTarget.contains(ev.relatedTarget)) ev.currentTarget.classList.remove('drop-before', 'drop-after');
        },
        ondrop: ev => {
          if (!draggedTrack) return;
          ev.preventDefault();
          const from = S.tracks.indexOf(draggedTrack);
          const boundary = i + Number(dropAfter(ev));
          draggedTrack = null;
          ev.currentTarget.classList.remove('drop-before', 'drop-after');
          moveTrack(from, boundary - Number(from < boundary));
        },
      },
        h('span', { class: 'qgrip', title: 'Drag to reorder', 'aria-hidden': 'true' }, '⠿'),
        h('span', { class: 'qnum', text: i === S.index ? '♪' : String(i + 1) }),
        h('img', { class: 'qthumb', src: `https://i.ytimg.com/vi/${t.id}/mqdefault.jpg`, alt: '', loading: 'lazy', draggable: 'false' }),
        h('div', { class: 'qtext' }, h('div', { class: 'qtitle', text: t.title || 'Video ' + t.id }), h('div', { class: 'qsub', text: sub })),
        actions));
      actions.append(h('button', { class: 'qdel', type: 'button', title: 'Remove from the queue', 'aria-label': 'Remove from the queue', onclick: ev => { ev.stopPropagation(); removeTrack(i); } }, '×'));
    });
    $('#queueEmpty').hidden = S.tracks.length > 0;
    $('#queueFoot').hidden = S.tracks.length === 0;
    $('#countQueue').textContent = S.tracks.length ? `(${S.tracks.length})` : '';
    const cur = $('.qitem.is-current', list);
    if (scrollToCurrent && cur && !$('#pane-queue').hidden) cur.scrollIntoView({ block: 'nearest' });
  }
  function moveTrack(i, j) {
    if (i === j || !S.tracks[i] || !S.tracks[j]) return;
    const movedIndex = index => {
      if (!Number.isInteger(index) || index < 0) return index;
      if (index === i) return j;
      if (i < index && index <= j) return index - 1;
      if (j <= index && index < i) return index + 1;
      return index;
    };
    const previousNext = movedIndex(S.nextIndex);
    const [track] = S.tracks.splice(i, 1);
    S.tracks.splice(j, 0, track);
    S.index = movedIndex(S.index);
    S.resumeIndex = movedIndex(S.resumeIndex);
    S.history = S.history.map(movedIndex);
    S.nextIndex = S.settings.shuffle ? previousNext : S.resumeIndex >= 0 && !S.started
      ? S.resumeIndex : computeNext(S.index);
    if (S.prep) {
      if (movedIndex(S.prep.nextIndex) === S.nextIndex) S.prep.nextIndex = S.nextIndex;
      else discardPrep();
    }
    saveQueue();
    renderQueue(false);
    renderStage();
  }

  function removeTrack(i) {
    const wasNext = i === S.nextIndex;
    S.tracks.splice(i, 1);
    if (i === S.resumeIndex) S.resumeIndex = -1;
    else if (i < S.resumeIndex) S.resumeIndex--;
    S.history = [];
    if (i < S.index) S.index--;
    else if (i === S.index) S.index = -1; // the song on air plays out, then the queue carries on from here
    if (wasNext) discardPrep();
    S.nextIndex = S.index >= 0 ? computeNext(S.index) : (S.tracks.length ? Math.min(i, S.tracks.length - 1) : null);
    if (S.nextIndex != null && S.tracks[S.nextIndex] && S.tracks[S.nextIndex].bad) S.nextIndex = computeNext(S.nextIndex);
    if (S.prep && S.prep.nextIndex !== S.nextIndex) discardPrep();
    saveQueue();
    renderQueue();
    renderStage();
  }

  // ------------------------------------------------------------ playing songs
  async function playTrack(i, opts = {}) {
    const t = S.tracks[i];
    if (!t) return;
    const p = await mainPlayer();
    i = S.tracks.indexOf(t);
    if (i < 0) return;
    if (!opts.keepTransition) { S.transId++; stopVoice(); }
    if (S.index >= 0 && S.index !== i) S.history.push(S.index);
    S.index = i;
    S.loadToken++;
    S.prep = null;
    S.nextIndex = computeNext(i);
    S.started = true;
    S.cur = 0; S.dur = 0;
    if (!S.showStartedAt) S.showStartedAt = Date.now();
    if (fade) { clearInterval(fade.timer); fade.resolve(); fade = null; }
    S.duckToken++;
    S.ducked = !!opts.ducked;
    setMusicVolume(opts.ducked ? S.settings.duckVolume : S.settings.musicVolume);
    try { audioCtx(); } catch { /* sound unlocks on the first click */ }
    p.loadVideoById(t.id);
    saveQueue();
    renderQueue();
    renderStage();
  }
  function userPlay(i) {
    discardPrep();
    playTrack(i);
  }
  function onPlayerState(e) {
    const Y = YT.PlayerState;
    if (e.data === Y.PLAYING) {
      S.playing = true;
      S.errStreak = 0;
      fillTitleFromPlayer();
      maybeOpener();
    } else if (e.data === Y.PAUSED) {
      S.playing = false;
    } else if (e.data === Y.ENDED) {
      S.playing = false;
      if (S.endHandled !== S.loadToken) {
        S.endHandled = S.loadToken;
        S.songsPlayed++;
        advance(true);
      }
    }
    renderTransport();
    renderStage();
  }
  function onPlayerError(e) {
    const t = currentTrack();
    if (!t) return;
    const blocked = e.data === 101 || e.data === 150;
    t.bad = true;
    t.warn = blocked ? 'The owner does not allow playing it outside YouTube' : 'Cannot be played';
    S.errStreak++;
    addLog('note', `Skipped “${t.title || t.id}”: ${t.warn.toLowerCase()}.`);
    saveQueue();
    if (S.errStreak >= 6) { toast('Several songs in a row could not be played. Stopping here.', { error: true }); S.playing = false; renderQueue(); renderTransport(); return; }
    S.nextIndex = computeNext(S.index);
    if (S.prep && S.prep.nextIndex !== S.nextIndex) discardPrep();
    if (S.nextIndex == null) { S.playing = false; renderQueue(); renderStage(); return; }
    S.endHandled = S.loadToken;
    advance(false);
  }
  function fillTitleFromPlayer() {
    const t = currentTrack();
    if (!t || (t.title && t.author)) return;
    try {
      const d = P.main.getVideoData();
      if (d && d.video_id === t.id) {
        if (!t.title && d.title) t.title = d.title;
        if (!t.author && d.author) t.author = d.author;
        saveQueue();
        renderQueue();
      }
    } catch { /* titles are a nicety */ }
  }
  function togglePlay() {
    if (!S.tracks.length) { $('#loadInput').focus(); return toast('Paste a YouTube playlist link first.'); }
    try { audioCtx(); } catch { /* fine */ }
    if (S.index < 0 || !S.started) {
      const start = S.resumeIndex >= 0 && S.tracks[S.resumeIndex] && !S.tracks[S.resumeIndex].bad ? S.resumeIndex
        : S.nextIndex != null ? S.nextIndex : S.tracks.findIndex(t => !t.bad);
      if (start < 0 || start == null) return toast('None of these songs can be played here.', { error: true });
      return playTrack(start);
    }
    if (!P.main) return;
    if (S.playing) P.main.pauseVideo(); else P.main.playVideo();
  }
  function userPrev() {
    if (!P.main || S.index < 0) return;
    if (S.cur > 5 || !S.history.length) { try { P.main.seekTo(0, true); } catch { /* ignore */ } return; }
    const i = S.history.pop();
    discardPrep();
    playTrack(i).then(() => { S.history.pop(); });
  }
  function userNext() {
    if (S.index < 0 && S.tracks.length) return togglePlay();
    if (S.nextIndex == null) return toast('That was the last song. Switch Repeat on to keep going.');
    S.endHandled = S.loadToken;
    advance(false);
  }

  // ------------------------------------------------------------ the DJ
  function clockInfo(d = new Date()) {
    const timeZone = S.settings.timeZone || undefined;
    const parts = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', hour: 'numeric', minute: 'numeric' }).formatToParts(d);
    const hr = Number(parts.find(p => p.type === 'hour').value);
    const minute = Number(parts.find(p => p.type === 'minute').value);
    return {
      time: d.toLocaleTimeString('en-US', { timeZone, hour: 'numeric', minute: '2-digit' }),
      date: d.toLocaleDateString('en-US', { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }),
      part: hr < 5 ? 'late night' : hr < 12 ? 'morning' : hr < 17 ? 'afternoon' : hr < 21 ? 'evening' : 'night',
      hour: hr, minute, // for the ready-made Thai and Japanese lines, which say the time their own way
    };
  }
  const brief = t => (t ? { title: t.title, author: t.author } : null);
  function voiceNotes(r) {
    const notes = [];
    if (r.source === 'template') notes.push('simple script');
    if (r.audio || r.buffer) notes.push(r.engine === 'saved' ? 'saved clip' : 'AI voice');
    else notes.push('built-in voice');
    return notes;
  }
  function explainVoice(r) {
    if (r.voiceNote === 'quota') tellOnce('quota', 'Today\'s free AI voice is used up. The DJ carries on with the built-in voice.', { ms: 8000 });
    else if (r.voiceNote === 'badkey' || r.textNote === 'badkey') tellOnce('badkey', 'Gemini did not accept your key. Check it in Settings.', { error: true });
    else if (r.voiceNote === 'error') tellOnce('voiceerr', `The AI voice had a problem (${r.voiceError || 'unknown'}). Using the built-in voice for now.`, { error: true });
  }
  // Ask the server to write a break and voice it. Returns something speak() can play.
  async function makeBreak(type, ctx = {}) {
    const set = S.settings, now = Date.now();
    const includeWeather = set.topics.weather && !!set.city && (type === 'opener' || now - S.lastWeatherAt > 20 * 60000);
    const includeTime = set.topics.time && (type === 'opener' || now - S.lastTimeAt > 10 * 60000);
    const mentions = ctx.mentions || S.mentions.splice(0);
    renderMentions();
    let r;
    try {
      r = await api('/api/dj/break', {
        type, prev: brief(ctx.prev), next: brief(ctx.next), current: brief(ctx.current), later: (ctx.later || []).map(brief),
        clock: clockInfo(), includeWeather, includeTime, afterAd: !!ctx.afterAd, mentions, recent: S.recent.slice(-3),
        showMinutes: S.showStartedAt ? Math.round((now - S.showStartedAt) / 60000) : 0, songsPlayed: S.songsPlayed,
      });
    } catch (e) {
      S.mentions.unshift(...mentions); // keep the messages for the next try
      renderMentions();
      throw e;
    }
    applyUsage(r.usage);
    explainVoice(r);
    let buffer = null;
    if (r.audio) { try { buffer = await decodeB64(r.audio); } catch { /* fall back to the built-in voice */ } }
    return { kind: 'dj', script: r.script, buffer, notes: voiceNotes({ ...r, buffer }), mentions, includeWeather, includeTime, spoken: false };
  }
  async function speak(item) {
    stopVoice();
    const my = ++S.speakToken;
    S.speaking = true;
    item.spoken = true;
    showCaption(item.script, item.kind, item.buffer ? item.buffer.duration : 0);
    addLog(item.kind, item.script, item.kind === 'ad' ? [item.name, ...item.notes] : item.notes);
    renderOnAir();
    try {
      if (item.buffer) await playBuffer(item.buffer);
      else await browserSpeak(plain(item.script));
    } finally {
      if (my === S.speakToken) { S.speaking = false; hideCaption(); renderOnAir(); }
    }
    if (item.kind === 'dj') {
      S.recent.push(plain(item.script));
      if (S.recent.length > 4) S.recent.shift();
      if (item.includeWeather) S.lastWeatherAt = Date.now();
      if (item.includeTime) S.lastTimeAt = Date.now();
    }
  }
  S.speakToken = 0;
  // A break that was written but never aired gives its listener messages back.
  function discardPrep() {
    const prep = S.prep;
    S.prep = null;
    if (!prep) return;
    const giveBack = item => { if (item && !item.spoken && item.mentions.length) { S.mentions.unshift(...item.mentions); renderMentions(); } };
    if (prep.brk) giveBack(prep.brk);
    else if (prep.brkPromise) { prep.cancelled = true; prep.brkPromise.then(giveBack); }
  }
  const activeAds = () => S.commercials.filter(a => a.enabled && a.text.trim());
  function adClip(ad) {
    const key = (S.settings.adVoice || S.settings.voice) + '|' + ad.text.trim();
    if (!adAudio.has(key)) {
      const p = api('/api/dj/say', { text: ad.text.trim(), kind: 'ad' }).then(async r => {
        applyUsage(r.usage);
        explainVoice(r);
        let buffer = null;
        if (r.audio) { try { buffer = await decodeB64(r.audio); } catch { /* built-in voice */ } }
        if (!buffer) adAudio.delete(key); // try the AI voice again next time
        return { buffer, notes: voiceNotes({ ...r, buffer }) };
      }).catch(e => { adAudio.delete(key); throw e; });
      adAudio.set(key, p);
    }
    return adAudio.get(key);
  }
  async function airAd(ad) {
    const clip = await adClip(ad).catch(() => ({ buffer: null, notes: ['built-in voice'] }));
    await speak({ kind: 'ad', name: ad.name || 'Commercial', script: ad.text.trim(), buffer: clip.buffer, notes: clip.notes, mentions: [] });
  }
  async function airAds(ads, tid) {
    if (S.settings.adJingle) await jingle(true);
    for (const ad of ads) {
      if (tid !== S.transId) return;
      await airAd(ad);
    }
    if (tid === S.transId && S.settings.adJingle) await jingle(false);
  }

  // Get the next break ready while the current song is still playing, so there is no dead air.
  function prepareTransition() {
    const set = S.settings, next = S.nextIndex;
    const prep = S.prep = { token: S.loadToken, nextIndex: next, ads: [], brk: null, brkPromise: null, cancelled: false };
    const ads = activeAds();
    const adDue = next != null && set.adEvery > 0 && ads.length > 0 && S.songsSinceAd + 1 >= set.adEvery;
    if (adDue) {
      const ad = ads[S.adCursor % ads.length];
      S.adCursor++;
      prep.ads = [ad];
      adClip(ad).catch(() => {});
    }
    const talkOn = set.autoDj && set.talkEvery > 0;
    const talkDue = talkOn && (S.songsSinceTalk + 1 >= set.talkEvery || S.mentions.length > 0);
    if (talkDue || (talkOn && next == null)) {
      prep.brkPromise = makeBreak(next == null ? 'closer' : 'between', {
        prev: currentTrack(), next: next == null ? null : S.tracks[next], later: upcoming(next, 2), afterAd: adDue,
      }).then(item => { prep.brk = item; return item; }).catch(e => { addLog('note', `The DJ could not prepare a break: ${e.message}`); return null; });
    }
  }
  // Move on from the current song: commercials, then the DJ, then the next song.
  async function advance(natural) {
    const tid = ++S.transId;
    stopVoice();
    const prep = S.prep && S.prep.token === S.loadToken ? S.prep : null;
    const next = S.nextIndex;
    const nextTrack = S.tracks[next];
    if (natural) { S.songsSinceTalk++; S.songsSinceAd++; }
    if (next == null) {
      if (natural && prep && prep.brkPromise) {
        const item = prep.brk || await prep.brkPromise;
        if (item && tid === S.transId) await speak(item);
      }
      if (tid === S.transId) { S.prep = null; renderTransport(); renderStage(); }
      return;
    }
    if (natural && prep && prep.ads.length) {
      await airAds(prep.ads, tid);
      if (tid !== S.transId) return;
      S.songsSinceAd = 0;
    }
    let item = null;
    const matches = prep && prep.brkPromise && prep.nextIndex === next;
    if (matches) {
      item = prep.brk || (natural ? await Promise.race([prep.brkPromise, sleep(4000).then(() => null)]) : null);
      if (tid !== S.transId) return;
    }
    if (item) {
      S.songsSinceTalk = 0;
      if (S.settings.talkOverIntro) {
        await playTrack(S.tracks.indexOf(nextTrack), { ducked: true, keepTransition: true });
        const duck = S.duckToken;
        await speak(item);
        if (duck === S.duckToken) { S.ducked = false; await fadeMusic(S.settings.musicVolume, 1100); }
      } else {
        await speak(item);
        if (tid !== S.transId) return;
        await playTrack(S.tracks.indexOf(nextTrack), { keepTransition: true });
      }
      return;
    }
    await playTrack(S.tracks.indexOf(nextTrack), { keepTransition: true });
    if (matches && natural && !prep.brk) {
      // The break was not ready in time: let the song start, and talk over its first seconds when it arrives.
      prep.brkPromise.then(late => {
        if (!late || late.spoken || prep.cancelled || tid !== S.transId) return;
        if (S.cur > 40) { if (late.mentions.length) { S.mentions.unshift(...late.mentions); renderMentions(); } return; }
        S.songsSinceTalk = 0;
        overMusic(() => speak(late));
      });
    } else if (matches && !natural && !prep.brk) {
      prep.cancelled = true;
      prep.brkPromise.then(late => { if (late && late.mentions.length) { S.mentions.unshift(...late.mentions); renderMentions(); } });
    }
  }
  // The very first song of a show gets a welcome.
  function maybeOpener() {
    if (S.openerDone) return;
    S.openerDone = true;
    if (!S.settings.autoDj || S.settings.talkEvery <= 0) return;
    const tid = S.transId, token = S.loadToken;
    makeBreak('opener', { current: currentTrack(), next: S.nextIndex != null ? S.tracks[S.nextIndex] : null }).then(item => {
      if (tid !== S.transId || token !== S.loadToken || S.cur > 60) {
        if (item.mentions.length) { S.mentions.unshift(...item.mentions); renderMentions(); }
        return;
      }
      S.songsSinceTalk = 0;
      return overMusic(() => speak(item));
    }).catch(e => addLog('note', `The DJ could not open the show: ${e.message}`));
  }
  async function talkNow() {
    if (S.talkBusy) return;
    try { audioCtx(); } catch { /* fine */ }
    S.talkBusy = true;
    $('#btnTalk').classList.add('is-busy');
    try {
      const tid = S.transId;
      const item = await makeBreak(currentTrack() ? 'now' : 'opener', { current: currentTrack(), next: S.nextIndex != null ? S.tracks[S.nextIndex] : null });
      if (tid !== S.transId) { if (item.mentions.length) { S.mentions.unshift(...item.mentions); renderMentions(); } return; }
      S.songsSinceTalk = 0;
      await overMusic(() => speak(item));
    } catch (e) { toast(e.message, { error: true }); } finally {
      S.talkBusy = false;
      $('#btnTalk').classList.remove('is-busy');
    }
  }
  async function sayNow(text) {
    const btn = $('#btnSayNow');
    try { audioCtx(); } catch { /* fine */ }
    btn.classList.add('is-busy');
    try {
      const r = await api('/api/dj/say', { text, kind: 'say' });
      applyUsage(r.usage);
      explainVoice(r);
      let buffer = null;
      if (r.audio) { try { buffer = await decodeB64(r.audio); } catch { /* built-in voice */ } }
      $('#tellText').value = '';
      await overMusic(() => speak({ kind: 'dj', script: text, buffer, notes: voiceNotes({ ...r, source: 'you', buffer }), mentions: [] }));
    } catch (e) { toast(e.message, { error: true }); } finally { btn.classList.remove('is-busy'); }
  }
  function renderMentions() {
    const box = $('#mentions');
    box.replaceChildren();
    S.mentions.forEach((m, i) => box.append(h('span', { class: 'mention', title: m }, h('span', { text: 'Next break: ' + m }),
      h('button', { type: 'button', 'aria-label': 'Remove', onclick: () => { S.mentions.splice(i, 1); renderMentions(); } }, '×'))));
  }

  // ------------------------------------------------------------ commercials panel
  function renderAds() {
    const list = $('#adList');
    list.replaceChildren();
    S.commercials.forEach((ad, i) => {
      const state = h('span', { class: 'ad-state' });
      const card = h('li', { class: 'ad' + (ad.enabled ? '' : ' is-off') },
        h('div', { class: 'ad-head' },
          h('label', { class: 'switch', title: 'Include this one in the rotation' },
            h('input', { type: 'checkbox', checked: ad.enabled, onchange: ev => { ad.enabled = ev.target.checked; card.classList.toggle('is-off', !ad.enabled); saveAdsSoon(); } }),
            h('span', { class: 'track' })),
          h('input', { type: 'text', value: ad.name, placeholder: 'Sponsor or name', maxlength: 60, 'aria-label': 'Name', oninput: ev => { ad.name = ev.target.value; saveAdsSoon(); } })),
        h('textarea', { rows: 3, maxlength: 700, placeholder: 'Type the words the DJ should read, e.g. “This hour is brought to you by Sunny Café, home of the best iced coffee in town.”', oninput: ev => { ad.text = ev.target.value; saveAdsSoon(); } }, ad.text),
        h('div', { class: 'ad-foot' },
          h('button', { class: 'btn', type: 'button', onclick: async ev => {
            if (!ad.text.trim()) return toast('Type the commercial\'s words first.');
            const b = ev.currentTarget;
            b.classList.add('is-busy');
            try { audioCtx(); await adClip(ad).catch(() => {}); b.classList.remove('is-busy'); await overMusic(() => airAd(ad)); } finally { b.classList.remove('is-busy'); }
          } }, '▶ Read it now'),
          state,
          h('button', { class: 'link', type: 'button', onclick: () => { S.commercials.splice(i, 1); renderAds(); saveAdsSoon(); } }, 'Delete')));
      list.append(card);
    });
    $('#countAds').textContent = activeAds().length ? `(${activeAds().length})` : '';
  }
  function addAd() {
    S.commercials.push({ id: Math.random().toString(36).slice(2, 12), name: '', text: '', enabled: true });
    renderAds();
    const last = $('#adList').lastElementChild;
    if (last) $('input[type=text]', last).focus();
  }

  // ------------------------------------------------------------ settings dialog
  function openSettings() {
    const f = $('#formSettings'), s = S.settings;
    for (const k of ['stationName', 'djName', 'language', 'city', 'timeZone', 'units', 'persona', 'delivery', 'duckVolume']) f.elements[k].value = s[k];
    for (const k of ['talkEvery', 'talkSeconds']) {
      const sel = f.elements[k];
      if (![...sel.options].some(o => o.value === String(s[k]))) sel.append(h('option', { value: s[k], text: k === 'talkEvery' ? `every ${s[k]} songs` : `${s[k]} seconds` }));
      sel.value = String(s[k]);
    }
    f.elements.talkOverIntro.checked = s.talkOverIntro;
    f.elements.topicSongs.checked = s.topics.songs;
    f.elements.topicWeather.checked = s.topics.weather;
    f.elements.topicTime.checked = s.topics.time;
    f.elements.ttsModels.value = s.ttsModels.join(', ');
    f.elements.textModels.value = s.textModels.join(', ');
    const voices = S.server.voices.map(([name, feel]) => h('option', { value: name, text: `${name} · ${feel}` }));
    $('#selVoice').replaceChildren(...voices);
    $('#selAdVoice').replaceChildren(h('option', { value: '', text: 'Same as the DJ' }), ...voices.map(o => o.cloneNode(true)));
    $('#selVoice').value = s.voice;
    $('#selAdVoice').value = s.adVoice;
    $('#geminiKey').value = '';
    renderKeyStatus();
    openDialog('#dlgSettings');
  }
  function renderKeyStatus() {
    const has = S.server.hasGeminiKey;
    $('#keyStatus').textContent = has
      ? 'A key is saved. The DJ writes and speaks with Gemini; paste a new key below to replace it.'
      : 'No key yet: the DJ uses simple lines and your computer\'s built-in voice. Add a free key for a natural voice that really talks about the songs.';
    $('#btnForgetKey').hidden = !has;
    $('#geminiKey').placeholder = has ? 'Paste a new key to replace the saved one' : 'Paste your Gemini API key';
    $('#youtubeKeyStatus').textContent = S.server.hasYoutubeKey ? 'A YouTube key is saved (encrypted on this PC).' : 'No YouTube key saved.';
    $('#youtubeKey').value = '';
  }
  async function saveGeminiKey(value) {
    const st = await api('/api/secrets', { geminiKey: value });
    S.server = st;
    applyUsage(st.usage);
    toldOnce.clear();
    adAudio.clear();
    $('#geminiKey').value = '';
    renderKeyStatus();
  }
  function readSettingsForm() {
    const f = $('#formSettings');
    return {
      stationName: f.elements.stationName.value, djName: f.elements.djName.value, language: f.elements.language.value,
      city: f.elements.city.value, timeZone: f.elements.timeZone.value, units: f.elements.units.value, persona: f.elements.persona.value, delivery: f.elements.delivery.value,
      voice: f.elements.voice.value, adVoice: f.elements.adVoice.value,
      talkEvery: Number(f.elements.talkEvery.value), talkSeconds: Number(f.elements.talkSeconds.value),
      talkOverIntro: f.elements.talkOverIntro.checked, duckVolume: Number(f.elements.duckVolume.value),
      topics: { songs: f.elements.topicSongs.checked, weather: f.elements.topicWeather.checked, time: f.elements.topicTime.checked },
      ttsModels: f.elements.ttsModels.value, textModels: f.elements.textModels.value,
    };
  }
  async function testVoice() {
    const btn = $('#btnTestVoice');
    btn.classList.add('is-busy');
    try {
      await saveSettings(readSettingsForm());
      const lang = showLang();
      const text = lang === 'th' ? `สวัสดี ที่นี่ ${S.settings.stationName} กับ ${S.settings.djName}`
        : lang === 'ja' ? `こんにちは、${S.settings.djName}です。${S.settings.stationName}をお聴きいただいています。`
        : `Hello! This is ${S.settings.djName}, and you're listening to ${S.settings.stationName}.`;
      const r = await api('/api/dj/say', { text, kind: 'say' });
      applyUsage(r.usage);
      let buffer = null;
      if (r.audio) buffer = await decodeB64(r.audio);
      if (!buffer) toast(r.voiceNote === 'nokey' ? 'No key saved yet, so this is the built-in voice.' : r.voiceNote === 'quota' ? 'Today\'s free AI voice is used up, so this is the built-in voice.' : r.voiceNote === 'badkey' ? 'Gemini did not accept that key.' : `The AI voice did not answer (${r.voiceError || 'unknown'}). This is the built-in voice.`, { error: r.voiceNote !== 'nokey' && r.voiceNote !== 'quota' });
      await overMusic(() => (buffer ? playBuffer(buffer) : browserSpeak(text)));
    } catch (e) { toast(e.message, { error: true }); } finally { btn.classList.remove('is-busy'); }
  }

  // ------------------------------------------------------------ Go Live
  function renderLiveDialog() {
    const ff = S.server.ffmpeg;
    $('#ffState').textContent = ff.found ? `Ready (ffmpeg ${ff.version}).` : 'Not installed yet.';
    $('#ffHelp').hidden = ff.found;
    $('#streamKeyStatus').textContent = S.server.hasStreamKey ? 'A stream key is saved (encrypted on this PC). Paste a new one to replace it.' : 'No stream key saved yet.';
    $('#rtmpUrl').value = S.settings.rtmpUrl;
    $('#liveQuality').value = S.settings.liveQuality;
    const target = $('input[name=liveTarget]:checked').value;
    $('#ytFields').hidden = target !== 'youtube';
    const existing = !L.active && S.server.live?.active;
    $('#existingLive').hidden = !existing;
    $('#btnLiveStart').disabled = !!existing;
    $('#liveSetup').hidden = L.active || existing;
    $('#liveState').hidden = !L.active;
    $('#liveVoiceNote').hidden = !!(S.server.usage.hasKey && S.server.usage.voiceReady);
    $('#btnLiveStartLabel').textContent = L.active ? (L.target === 'file' ? 'Stop recording' : 'Stop streaming') : target === 'file' ? 'Start recording' : 'Go live';
    $('#btnLiveStart').classList.toggle('is-on', L.active);
  }
  function applyLiveOverlays() {
    document.body.classList.toggle('hide-live-side', L.active && !$('#liveShowSide').checked);
    document.body.classList.toggle('hide-live-bottom', L.active && !$('#liveShowBottom').checked);
  }
  function bindLiveOverlays() {
    for (const id of ['liveShowSide', 'liveShowBottom']) {
      const input = $('#' + id);
      const key = 'vdj.' + id;
      try { input.checked = localStorage.getItem(key) !== 'off'; } catch { /* use the default */ }
      input.addEventListener('change', () => {
        try { localStorage.setItem(key, input.checked ? 'on' : 'off'); } catch { /* use the current choice */ }
        applyLiveOverlays();
      });
    }
  }
  function renderLiveButton() {
    $('#btnLive').classList.toggle('is-on', L.active);
    document.body.classList.toggle('is-live', !!L.active); // pins the stage in view (styles.css) so scrolling cannot cut the picture
    applyLiveOverlays();
    $('#btnLiveLabel').textContent = L.active ? `${L.target === 'file' ? 'REC' : 'LIVE'} ${fmtTime((Date.now() - L.startedAt) / 1000)}` : 'Go Live';
    renderOnAir();
  }
  async function sendChunk(blob, id) {
    const r = await fetch('/api/live/chunk', { method: 'POST', headers: { 'X-VDJ': '1', 'Content-Type': 'application/octet-stream', 'X-VDJ-Live': id }, body: blob });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'The stream stopped');
  }
  async function liveStart() {
    const target = $('input[name=liveTarget]:checked').value;
    $('#liveError').hidden = true;
    await saveSettings({ liveQuality: $('#liveQuality').value, rtmpUrl: $('#rtmpUrl').value });
    if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia || typeof MediaRecorder === 'undefined') {
      throw new Error('This browser cannot capture the page. Open Virtual DJ in Chrome or Edge to go live.');
    }
    if (!S.server.ffmpeg.found) throw new Error('Install ffmpeg first (step 1), then press “Check again”.');
    if (target === 'youtube' && !S.server.hasStreamKey) throw new Error('Paste your YouTube stream key and press “Save key” first.');
    $('#dlgLive').close(); // the dialog would otherwise sit in front of the stage, in the picture
    let stream;
    const askedAt = Date.now();
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30, width: { ideal: 1920 }, height: { ideal: 1080 }, cursor: 'never' },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        preferCurrentTab: true, selfBrowserSurface: 'include', systemAudio: 'include',
      });
    } catch (e) {
      // A refusal faster than anyone could click means the browser never showed its sharing question.
      if (e.name === 'NotAllowedError' && Date.now() - askedAt < 700) {
        throw new Error('This browser did not offer to share the page. Open Virtual DJ in Chrome or Edge (http://localhost:' + location.port + ') to go live.');
      }
      throw new Error(e.name === 'NotAllowedError' ? 'Sharing was cancelled, so nothing was started.' : 'Could not capture the page: ' + e.message);
    }
    const stopTracks = () => stream.getTracks().forEach(t => t.stop());
    if (!stream.getAudioTracks().length) {
      stopTracks();
      throw new Error('No sound was shared. Start again, choose this tab, and keep “Also share tab audio” switched on.');
    }
    const [video] = stream.getVideoTracks();
    // Send only the stage. Element Capture (newer Chrome and Edge) takes the stage itself, so a dialog, a message or
    // the top bar in front of it stays out of the picture; Region Capture takes whatever is on screen in its place.
    L.capture = 'tab';
    try {
      if (window.RestrictionTarget && video.restrictTo) { await video.restrictTo(await RestrictionTarget.fromElement($('#stage'))); L.capture = 'element'; }
    } catch { /* try the older way */ }
    if (L.capture === 'tab') {
      try { if (window.CropTarget && video.cropTo) { await video.cropTo(await CropTarget.fromElement($('#stage'))); L.capture = 'region'; } } catch { /* the whole tab is sent instead */ }
    }
    // Sound goes to the app uncompressed where the browser can do that (Chrome, Edge): it is then compressed once,
    // for YouTube, instead of twice. The app is on this PC, so the extra size costs nothing.
    const mime = ['video/x-matroska;codecs=avc1,pcm', 'video/webm;codecs=h264,pcm', 'video/webm;codecs=vp8,pcm',
      'video/webm;codecs=h264,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find(m => MediaRecorder.isTypeSupported(m));
    let rec, session;
    try {
      rec = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), videoBitsPerSecond: 6000000, audioBitsPerSecond: 256000 });
      session = await api('/api/live/start', { target });
    } catch (e) { stopTracks(); throw e; }
    Object.assign(L, { id: session.id, stream, rec, chain: Promise.resolve(), active: true, failed: false, startedAt: Date.now(), target });
    rec.ondataavailable = ev => {
      if (!ev.data || !ev.data.size || L.failed || !L.active) return;
      L.chain = L.chain.then(() => sendChunk(ev.data, session.id)).catch(err => { void liveStop(err.message); });
    };
    video.addEventListener('ended', () => liveStop()); // the browser's own “Stop sharing” button
    renderLiveButton();
    try { rec.start(500); } catch (e) { await liveStop(e.message); throw e; }
    L.poll = setInterval(async () => {
      renderLiveButton();
      try {
        const st = await api('/api/live/status');
        $('#liveClock').textContent = fmtTime(st.seconds);
        $('#liveInfo').textContent = st.progress ? st.progress.replace(/^.*?(bitrate=\s*\S+).*?(speed=\s*\S+).*$/, '$1 · $2') : `${st.megabytes} MB sent`;
        if ((!st.active || st.id !== L.id) && L.active) liveStop(st.error || 'The stream ended.');
      } catch { /* server hiccup: keep going */ }
    }, 1000);
    // The stage is sent at the size it has on screen, so say so when that is small.
    await sleep(60);
    const box = $('#stage').getBoundingClientRect();
    const sentW = Math.round(box.width * devicePixelRatio), sentH = Math.round(box.height * devicePixelRatio);
    addLog('note', `${target === 'file' ? 'Recording started' : 'Went live on YouTube'} (picture ${sentW}×${sentH}).`);
    if (L.capture !== 'tab' && sentW < 1000) {
      toast(`${target === 'file' ? 'Recording' : 'You are live'}, but the stage is small on your screen (${sentW}×${sentH}), so the picture will look soft. Make the browser window bigger, or press F11.`, { ms: 12000 });
    } else {
      toast(target === 'file' ? 'Recording. Press the red button to stop.' : 'You are live. It takes a few seconds to appear on YouTube.');
    }
  }
  async function liveStop(error) {
    if (!L.active) return;
    const id = L.id;
    L.active = false;
    L.failed = !!error;
    clearInterval(L.poll);
    try { if (L.rec && L.rec.state !== 'inactive') L.rec.stop(); } catch { /* already stopped */ }
    try { L.stream.getTracks().forEach(t => t.stop()); } catch { /* already stopped */ }
    await sleep(300);
    await L.chain.catch(() => {});
    let st = {};
    try { S.server.live = st = await api('/api/live/stop', { id }); } catch { /* server gone */ }
    renderLiveButton();
    if (error) {
      const msg = `The ${L.target === 'file' ? 'recording' : 'stream'} stopped: ${error}`;
      addLog('note', msg);
      toast(msg, { error: true, ms: 12000 });
      $('#liveError').textContent = msg + (st.log && st.log.length ? ` (${st.log.slice(-2).join(' ')})` : '');
      $('#liveError').hidden = false;
    } else {
      const msg = L.target === 'file' && st.file ? `Recording saved: ${st.file}` : 'The stream has ended.';
      addLog('note', msg);
      toast(msg, { ms: 9000 });
    }
    if ($('#dlgLive').open) renderLiveDialog();
  }

  // ------------------------------------------------------------ wiring
  function showTab(name) {
    for (const t of $$('.tab')) t.classList.toggle('is-on', t.dataset.tab === name);
    for (const p of $$('.tabpane')) p.hidden = p.id !== 'pane-' + name;
  }
  function tick() {
    renderClock();
    if (L.active) renderLiveButton();
    const p = P.main;
    if (!p || !p.getCurrentTime) return;
    let cur = 0, dur = 0;
    try { cur = p.getCurrentTime() || 0; dur = p.getDuration() || 0; } catch { return; }
    S.cur = cur; S.dur = dur;
    if (!S.seeking) $('#seek').value = dur ? Math.round((cur / dur) * 1000) : 0;
    $('#timeCur').textContent = fmtTime(cur);
    $('#timeDur').textContent = fmtTime(dur);
    if (S.playing && dur > 0 && S.index >= 0 && (!S.prep || S.prep.token !== S.loadToken) && dur - cur <= Math.min(60, dur * 0.6)) prepareTransition();
  }
  function bind() {
    $('#loadForm').addEventListener('submit', ev => { ev.preventDefault(); handleLoad($('#loadInput').value); });
    $('#btnPlay').addEventListener('click', togglePlay);
    $('#btnPrev').addEventListener('click', userPrev);
    $('#btnNext').addEventListener('click', userNext);
    $('#btnTalk').addEventListener('click', talkNow);
    $('#tglAuto').addEventListener('change', ev => saveSettings({ autoDj: ev.target.checked }));
    for (const b of $$('#langSeg button')) b.addEventListener('click', () => setShowLanguage(b.dataset.lang));
    $('#tglShuffle').addEventListener('click', async () => { await saveSettings({ shuffle: !S.settings.shuffle }); discardPrep(); S.nextIndex = computeNext(S.index); renderTransport(); renderQueue(); renderStage(); });
    $('#tglLoop').addEventListener('click', async () => { await saveSettings({ loop: !S.settings.loop }); discardPrep(); S.nextIndex = computeNext(S.index); renderTransport(); renderQueue(); renderStage(); });
    $('#volMusic').addEventListener('input', ev => { S.settings.musicVolume = Number(ev.target.value); if (!S.ducked) setMusicVolume(S.settings.musicVolume); saveSettingsSoon({ musicVolume: S.settings.musicVolume }); });
    $('#volVoice').addEventListener('input', ev => { S.settings.voiceVolume = Number(ev.target.value); if (A.gain) A.gain.gain.value = S.settings.voiceVolume / 100; saveSettingsSoon({ voiceVolume: S.settings.voiceVolume }); });
    const seek = $('#seek');
    seek.addEventListener('input', () => { S.seeking = true; $('#timeCur').textContent = fmtTime((seek.value / 1000) * S.dur); });
    seek.addEventListener('change', () => { S.seeking = false; if (P.main && S.dur) { try { P.main.seekTo((seek.value / 1000) * S.dur, true); } catch { /* ignore */ } } });

    $('#btnSayNow').addEventListener('click', () => { const t = $('#tellText').value.trim(); if (t) sayNow(t); else $('#tellText').focus(); });
    $('#btnMention').addEventListener('click', () => {
      const t = $('#tellText').value.trim();
      if (!t) return $('#tellText').focus();
      if (S.mentions.length >= 5) return toast('Five messages are already waiting for the next break.');
      S.mentions.push(t);
      $('#tellText').value = '';
      renderMentions();
      if (!S.settings.autoDj || S.settings.talkEvery <= 0) toast('Auto DJ is off, so press “DJ, talk now” to hear it.');
    });

    for (const t of $$('.tab')) t.addEventListener('click', () => showTab(t.dataset.tab));
    $('#btnClearQueue').addEventListener('click', () => {
      discardPrep();
      S.tracks = []; S.index = -1; S.nextIndex = null; S.history = []; S.resumeIndex = -1;
      saveQueue(); renderQueue(); renderStage();
    });
    $('#btnAddAd').addEventListener('click', addAd);
    $('#adEvery').addEventListener('change', ev => saveSettings({ adEvery: Number(ev.target.value) }));
    $('#adJingle').addEventListener('change', ev => saveSettings({ adJingle: ev.target.checked }));

    $('#chipVoice').addEventListener('click', openBudget);
    $('#btnSettings').addEventListener('click', openSettings);
    $('#personaPresets').addEventListener('click', ev => { const b = ev.target.closest('[data-persona]'); if (b) $('#formSettings').elements.persona.value = b.dataset.persona; });
    $('#btnSaveKey').addEventListener('click', async () => {
      const v = $('#geminiKey').value.trim();
      if (!v) return $('#geminiKey').focus();
      try { await saveGeminiKey(v); toast('Key saved. Press “Test voice” to hear it.'); } catch (e) { toast(e.message, { error: true }); }
    });
    $('#btnForgetKey').addEventListener('click', async () => { try { await saveGeminiKey(''); toast('The saved key was removed.'); } catch (e) { toast(e.message, { error: true }); } });
    $('#btnTestVoice').addEventListener('click', testVoice);
    $('#btnSaveYoutubeKey').addEventListener('click', async () => {
      const v = $('#youtubeKey').value.trim();
      if (!v) return $('#youtubeKey').focus();
      try { S.server = await api('/api/secrets', { youtubeKey: v }); renderKeyStatus(); toast('YouTube key saved.'); } catch (e) { toast(e.message, { error: true }); }
    });
    $('#youtubeKey').addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); $('#btnSaveYoutubeKey').click(); } });
    $('#dlgSettings').addEventListener('close', async () => {
      if ($('#dlgSettings').returnValue !== 'save') return;
      const cityBefore = S.settings.city + S.settings.units, langBefore = S.settings.language;
      const timeZoneBefore = S.settings.timeZone;
      await saveSettings(readSettingsForm());
      adAudio.clear();
      renderStation();
      if (langBefore !== S.settings.language || timeZoneBefore !== S.settings.timeZone) discardPrep();
      if (cityBefore !== S.settings.city + S.settings.units || langBefore !== S.settings.language) { toldOnce.clear(); refreshWeather(); }
    });

    $('#btnLive').addEventListener('click', async () => {
      try { S.server = await api('/api/state?recheck=1'); } catch { /* use what we have */ }
      renderLiveDialog();
      openDialog('#dlgLive');
    });
    for (const b of $$('dialog [data-close]')) b.addEventListener('click', () => b.closest('dialog').close('cancel'));
    $('#geminiKey').addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); $('#btnSaveKey').click(); } });
    $('#streamKey').addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); $('#btnSaveStreamKey').click(); } });
    bindLiveOverlays();
    $('#liveTarget').addEventListener('change', renderLiveDialog);
    $('#btnRecheck').addEventListener('click', async () => {
      try { S.server = await api('/api/state?recheck=1'); } catch (e) { toast(e.message, { error: true }); }
      renderLiveDialog();
      if (!S.server.ffmpeg.found) toast('Still not found. If you just installed it, close the Virtual DJ window and start it again.');
    });
    $('#btnSaveStreamKey').addEventListener('click', async () => {
      const v = $('#streamKey').value.trim();
      if (!v) return $('#streamKey').focus();
      try { S.server = await api('/api/secrets', { streamKey: v }); $('#streamKey').value = ''; renderLiveDialog(); toast('Stream key saved.'); } catch (e) { toast(e.message, { error: true }); }
    });
    $('#btnEndExistingLive').addEventListener('click', async ev => {
      const button = ev.currentTarget;
      button.disabled = true;
      try {
        S.server.live = await api('/api/live/stop', { id: S.server.live.id });
        $('#liveError').hidden = true;
      } catch (e) { toast(e.message, { error: true }); }
      finally { button.disabled = false; renderLiveDialog(); }
    });
    $('#btnLiveStart').addEventListener('click', async ev => {
      const button = ev.currentTarget;
      button.disabled = true;
      if (L.active) { await liveStop(); renderLiveDialog(); return; }
      try { await liveStart(); } catch (e) {
        try { S.server.live = await api('/api/live/status'); } catch { /* show the original error */ }
        $('#liveError').textContent = e.message;
        $('#liveError').hidden = false;
        renderLiveDialog();
        openDialog('#dlgLive');
      } finally { renderLiveDialog(); }
    });

    document.addEventListener('keydown', ev => {
      if (ev.code !== 'Space' || ev.target.closest('input, textarea, select, button, dialog, a')) return;
      ev.preventDefault();
      togglePlay();
    });
    window.addEventListener('beforeunload', ev => { if (L.active) { ev.preventDefault(); ev.returnValue = ''; } });
  }

  async function init() {
    const load = $('#btnLoad'), hint = $('#loadHint');
    load.disabled = true;
    try {
      S.server = await api('/api/state', undefined, 10000);
      if (!S.server?.settings) throw new Error('Could not load Virtual DJ settings. Restart the app and reload this page.');
    } catch (e) {
      hint.textContent = e.message;
      hint.classList.add('is-error');
      toast(e.message, { error: true, ms: 60000 });
      return;
    }
    S.settings = S.server.settings;
    S.commercials = S.server.commercials;
    S.curVol = S.settings.musicVolume;
    S.resumeIndex = -1;
    restoreQueue();
    S.nextIndex = S.tracks.length ? (S.resumeIndex >= 0 ? S.resumeIndex : computeNext(-1)) : null;
    renderStation();
    applyUsage(S.server.usage);
    renderQueue();
    renderAds();
    renderMentions();
    bind();
    load.disabled = false;
    loadYouTubeApi();
    mainPlayer();
    setInterval(tick, 500);
    refreshWeather();
    setInterval(refreshWeather, 10 * 60 * 1000);
  }
  window.__vdj = { S, P, A, L }; // a peek inside for troubleshooting from the browser console
  init();
})();
