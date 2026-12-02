# Virtual DJ

A radio DJ for your YouTube playlists. It plays the songs, talks between them about the music, the time and the
weather, reads the commercials you type, takes shout-outs, and can send the whole show to YouTube Live.

## Start it

Double-click **`Start Virtual DJ.bat`**. A small black window opens (keep it open: that is the app) and your browser
opens the studio at **http://localhost:8787**. Use Chrome or Edge.

Always open it as `localhost`, never `127.0.0.1`: YouTube refuses to play most label music on a page opened by IP
address. The app sends you to the right address by itself.

Needs Node.js 18 or newer (https://nodejs.org). Nothing else to install.

## Your first show

1. Paste a **YouTube playlist link** (or a single song link) on the right and press **Load**.
2. Press **Play**. The DJ welcomes the listeners and introduces the first song.
3. Open **Settings**: name your station and DJ, pick the language and your city (for the weather), choose a voice.

Without a key the DJ uses simple lines and your computer's built-in voice. For the real thing, add a free Gemini key:

1. Get one at https://aistudio.google.com/apikey (free, a Google account is enough).
2. Settings → paste it → **Save key** → **Test voice**.

## What the DJ knows

Each break is written fresh by Gemini from: the song that just ended, the one coming up, the next two after that, the
date and time of day, the weather in your city, how long the show has run, your listener messages, and its own last
three breaks (so it does not repeat itself). It is told to state only facts it is sure of.

- **Auto DJ**: talks after every N songs (Settings → When the DJ talks), over the start of the next song like radio.
- **DJ, talk now**: a break right now, over the music.
- **Tell the DJ → Say it now**: reads your exact words now. **In the next break**: works them in, in its own words.
- **Commercials** tab: type the sentences, switch each on or off, choose how often. Read word for word, with a jingle.

## Languages: English, Thai, Japanese

The **EN | ไทย | 日本語** switch next to Auto DJ changes the language the DJ speaks. It takes effect from the next
break (a break already prepared in the old language is thrown away), and you can switch in the middle of a show.

- The words viewers see on the stage follow it too: the date, the weather and the city, "Up next".
- Song titles and artist names stay as they are written.
- In Thai the DJ says ครับ or ค่ะ to match the voice you chose (Settings → Voice).
- Commercials and "Say it now" are read exactly as you typed them, in whatever language you typed.
- The controls around the stage stay in English.
- Any other language still works: type it in Settings → Language the DJ speaks. The stage then stays in English.

Voice: the main AI voice (`gemini-3.8-flash-tts`) speaks all three, but its free allowance is small: on 2026-12-01
Google stopped it after 11 breaks in a day. When it is used up for the day:

- English and Japanese carry on with the lighter voice (`gemini-3.8-flash-lite-tts`).
- Thai cannot use that one (it does not speak Thai) and carries on with the earlier preview voice
  (`gemini-3.1-flash-tts-preview`), which may sound a little plainer.
- When those are used up too, the computer's own voice takes over. For Thai or Japanese that needs a Windows voice
  in that language (Settings → Time & language → Speech); without one the DJ's words are shown but not spoken.

The **AI voice** chip at the top shows each model's count for today. The allowance comes back at midnight Pacific time.

## Making the free AI voice last

Google gives each voice model a free daily allowance and does not publish the numbers. The app:

- uses three free voice models in turn (`gemini-3.8-flash-tts`, then `-flash-lite-tts`, then `gemini-3.1-flash-tts-preview`);
  when one says "limit reached" it moves to the next and remembers where each one stopped;
- skips the Flash-Lite voice for Thai, which it does not speak;
- saves every commercial's voice clip, so repeats cost nothing;
- prepares a break only when one is due, one request per break;
- falls back to the built-in voice when all three are spent, and goes back to the AI voice after the daily reset
  (midnight Pacific time).

Click the **AI voice** chip at the top to see today's count. To stretch a day: talk every 2 or 3 songs, 15 to 20 seconds.

## Playlists

- A normal public or unlisted playlist loads in full (up to 200 songs).
- Some playlists do not share their song list with other apps. Then you get the first 15 songs. To load those in full,
  add a YouTube Data API key (Settings → Advanced): a free key from Google Cloud Console with "YouTube Data API v3"
  switched on.
- A song whose owner blocks playing outside YouTube is skipped and noted in the DJ log.
- The app plays songs with YouTube's own player. It never downloads them.

## Go Live on YouTube

1. Install ffmpeg once: `winget install Gyan.FFmpeg`, then restart Virtual DJ.
2. **Go Live** → paste your stream key (YouTube Studio → Go live → Stream) → **Save key**.
3. Try **Record to a file** first: it makes an MP4 in `data\recordings` so you can check picture and sound.
4. Choose **YouTube Live** → **Go live**. The browser asks what to share: pick **this tab** and keep
   **Also share tab audio** on.

Viewers see only the stage (video, station panel, now-playing bar), not your controls, your mouse pointer, or a
dialog you open. While live:

- Keep this tab visible in its own window (a hidden or minimised tab stops sending a picture).
- The stage stays pinned at the top while you scroll, and the video does not react to the mouse. Use the app's own
  Play, Next and seek bar.
- The picture is as sharp as the stage is large on your screen: make the browser window big (F11 for full screen)
  before you start. The DJ log notes the size that is being sent.
- The computer's built-in voice is not picked up by the stream, only the AI voice is.
- Use a current Chrome or Edge. In an old one (before version 132) a dialog or message in front of the stage is in
  the picture.

**Music rights.** YouTube checks live streams for copyrighted music and may mute, block or strike a stream that plays
songs you have no right to broadcast. Go live with your own music or music licensed for streaming (for example
royalty-free playlists). Playing a playlist for yourself in the studio is ordinary YouTube viewing.

## Where things are kept

Everything stays on this PC, in the `data` folder next to this file:

| File | What |
| --- | --- |
| `data\secrets.json` | Your Gemini key, stream key and YouTube key, encrypted for your Windows account (DPAPI) |
| `data\state.json` | Station settings and commercials |
| `data\usage.json` | Today's voice counts |
| `data\tts-cache\` | Saved commercial voice clips |
| `data\recordings\` | Recordings |

What leaves the PC: song titles, your settings text and your messages go to Google's Gemini API to write and voice the
breaks; your city name goes to Open-Meteo for the weather (free for non-commercial use: if your station earns money,
check their terms); video IDs go to YouTube for titles. The server listens on this PC only.

## If something is off

- **A song will not play**: its owner blocks outside players. It is skipped by itself.
- **The DJ is silent**: check the DJ voice slider, then the AI voice chip. Press Test voice in Settings.
- **"Gemini did not accept your key"**: paste the key again in Settings.
- **Thai sounds wrong on the built-in voice**: Windows needs a Thai voice (Settings → Time & language → Speech), or add
  the Gemini key: its main voice speaks Thai.
- **Go Live says ffmpeg is not installed** after installing: press **Check again**, or close the black window and start
  the app again.
- **Go Live says the browser did not offer to share the page**: open http://localhost:8787 in Chrome or Edge.
- **Go Live says it could not reach the streaming address**: check the internet connection and paste the stream key
  again (YouTube Studio → Go live → Stream).

## For developers

- `server.js`: the whole server, no dependencies. `public/`: the studio page (plain HTML, CSS, JS, no build step).
- `node server.js` runs it without opening a browser. `VDJ_PORT` changes the port, `VDJ_DATA_DIR` the data folder.
- `tools/mock-gemini.js` stands in for Gemini (canned script, beep for a voice) so the app can be tested without a key:
  set `VDJ_GEMINI_BASE=http://127.0.0.1:8799/v1beta` and `VDJ_GEMINI_KEY=test`.
- Gemini is called through the Interactions API (`POST /v1beta/interactions`). Model names are in Settings → Advanced.
- `node tools/test-live.js` tests Go Live with the real ffmpeg (about a minute): it records two browser-style videos to
  MP4 and streams one to a local RTMP listener, on a scratch copy of the app that does not touch your settings or keys.
- `node tools/test-capture.js` records a real show from a throwaway Chrome window (playlist, Go Live to a file, a DJ
  break, scrolling, a dialog) without sound in the room; `node tools/probe-recording.js` then shows the recording's
  streams, its loudness second by second, and saves frames to look at. Run both after any change to Go Live or the stage.
- `node tools/test-sound.js` then `node tools/analyze-sound.js` measure what Go Live does to sound with test tones
  (level, pitch, clicks, treble, picture against sound). Run them after any change to the sound settings in
  `liveStart` (server.js) or the recorder in `app.js`: loudness alone does not show chopped sound.
- `node tools/test-languages.js` checks the three languages on the server side: the ready-made lines, the weather,
  what Gemini is asked, and which voice model gets a Thai or a Japanese line.
- Sound path while live: the tab's sound reaches the app uncompressed (PCM), ffmpeg compresses it once (AAC, 192k,
  48 kHz) and must not stretch it to follow the browser's uneven time stamps.
