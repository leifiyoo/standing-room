# Standing Room

Load a song and hear it as if you were standing in the crowd. A concert PA, five venues, three seats in each, and an audience that reacts to the music. Everything is calculated in the browser. No file leaves the device, there is no server and no account.

## Run it

You need [Node.js](https://nodejs.org) 22 or later.

```bash
npm install
```

```bash
npm run dev
```

Then open the address it prints, usually http://localhost:5173.

## Host it on Vercel

Import the repository in Vercel and deploy. `vercel.json` holds the build settings, security headers and caching, so there is nothing to configure.

Any other static host works too: run `npm run build` and upload `dist`. It needs **https** or `localhost`, otherwise browsers block audio processing. Copy the headers from `vercel.json` if the host supports them.

## Security

- There is no backend, no database, no API and no secret that could be attacked.
- A strict content security policy only allows code, styles and data from the site itself. Songs can’t be sent anywhere, not even by injected code.
- The site can’t be framed by others and asks for no permissions such as camera, microphone or location.
- `robots.txt` lets search engines in and turns away crawlers that collect training data. It is a request, not a lock. To enforce it, switch on **Bot Protection** and **AI Bots** in the Vercel dashboard under Firewall.

## Keys

| Key | Action |
| --- | --- |
| Space | Play, pause |
| O | Switch between original and live |
| Left, right | Jump 5 seconds |

Every venue remembers its own slider positions. “Reset sliders” applies to the chosen venue, and a double-click resets a single slider.

## Your own crowd recordings

Add files (MP3, WAV, M4A, FLAC) to the folders in `public/audio/crowd/` or delete some, then restart. Levels are matched automatically.

| Folder | Content | Length |
| --- | --- | --- |
| `ambience` | steady noise of a crowd | 8 s or more |
| `murmur` | quiet murmur | 8 s or more |
| `cheers` | cheering | 3 to 15 s |
| `applause` | applause | 4 to 15 s |
| `shouts` | single shouts | under 3 s |
| `claps` | one single clap, hit at the start | under 0.5 s |

Please add new sources to [CREDITS.md](CREDITS.md).

## Code

| Path | Job |
| --- | --- |
| `src/dsp/graph.ts` | the one signal path for preview and export |
| `src/dsp/pa.ts`, `limiter.ts` | PA system and limiter |
| `src/dsp/room.ts`, `venues.ts`, `hrtf.ts` | rooms, dimensions, localisation |
| `src/dsp/analysis.ts`, `crowd.ts` | song analysis and crowd schedule |
| `src/audio/engine.ts`, `render.ts` | realtime player and export |
| `src/ui/`, `src/main.ts` | interface |

## Tests

```bash
npm run test:sound
```

```bash
npm run test:app
```

```bash
npm run test:build
```

They need `npx playwright install chromium` once. Add a group name to run one part, for example `npm run test:sound room` (`room`, `music`, `loudness`, `signals`, `export`) or `npm run test:app flow` (`landing`, `flow`, `changes`, `parity`, `formats`, `views`). `test:build` checks the finished build with the security headers from `vercel.json`.

Sources of recordings and data: [CREDITS.md](CREDITS.md)
