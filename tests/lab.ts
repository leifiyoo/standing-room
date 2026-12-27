/** Measuring lab: runs in a real browser and uses exactly the code of the website. */
import { Rooms } from "../src/audio/rooms";
import { baseLevels, excerpts, exportWav, matchLoudness, renderSegment, type Scene, type Song } from "../src/audio/render";
import { SongAnalyzer } from "../src/dsp/analysis";
import { bankSizes, loadCrowdBank, planCrowd, PRE, TAIL } from "../src/dsp/crowd";
import { type Controls, DEFAULTS } from "../src/dsp/graph";
import { Loudness } from "../src/dsp/loudness";
import { SR } from "../src/dsp/util";
import { VENUES, type PositionId, type VenueId } from "../src/dsp/venues";
import { demoSong } from "./demo-song";
import { badSamples, band, corr, dB, energy, octaves, ringing, rt } from "./metrics";

const base = "/audio/";
const rooms = await Rooms.load(base);
const bank = await loadCrowdBank(base + "crowd/");
const r1 = (x: number): number => Math.round(x * 10) / 10;
const r2 = (x: number): number => Math.round(x * 100) / 100;

const controls = (venue: VenueId, position: PositionId, over: Partial<Controls> = {}): Controls => ({
  ...DEFAULTS, venue, position, mode: "headphones", ...over,
});

function toSong(l: Float32Array, r: Float32Array, name = "Test"): Song {
  const buffer = new AudioBuffer({ numberOfChannels: 2, length: l.length, sampleRate: SR });
  buffer.copyToChannel(l as Float32Array<ArrayBuffer>, 0);
  buffer.copyToChannel(r as Float32Array<ArrayBuffer>, 1);
  const a = new SongAnalyzer();
  for (let i = 0; i < l.length; i += 48000) a.push(l.subarray(i, i + 48000), r.subarray(i, i + 48000));
  return { name, buffer, analysis: a.finish() };
}

async function scene(song: Song, c: Controls, match = true): Promise<Scene> {
  const ir = await rooms.get(c);
  const levels = baseLevels(song.analysis);
  const plan = planCrowd(song.analysis, VENUES[c.venue], bankSizes(bank), { reactions: c.reactions, claps: c.claps });
  const s: Scene = { song, controls: c, ir, hrtf: rooms.hrtf, bank, plan, levels };
  if (match) s.levels = { ...levels, makeup: await matchLoudness(rooms, excerpts(song), c, levels) };
  return s;
}

const measure = (l: Float32Array, r: Float32Array): { lufs: number; tp: number } => {
  const m = new Loudness();
  m.push(l, r);
  return { lufs: r2(m.integrated()), tp: r2(20 * Math.log10(m.peak + 1e-9)) };
};

let demo: Song | null = null;
const getDemo = (): Song => {
  if (!demo) {
    const d = demoSong();
    demo = toSong(d.l, d.r, "Demo");
  }
  return demo;
};
let current: Song | null = null;

function b64(l: Float32Array, r: Float32Array): string {
  const f = new Float32Array(l.length * 2);
  for (let i = 0; i < l.length; i++) {
    f[i * 2] = l[i];
    f[i * 2 + 1] = r[i];
  }
  const u = new Uint8Array(f.buffer);
  let s = "";
  for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768));
  return btoa(s);
}

const lab = {
  /** Key figures of the room response for a mono signal over both PA sides. */
  async room(venue: VenueId, position: PositionId, over: Partial<Controls> = {}) {
    const c = controls(venue, position, over);
    const t = performance.now();
    const ir = await rooms.get(c);
    const ms = Math.round(performance.now() - t);
    const len = Math.max(ir.late[0].length, ir.early[0].length);
    const mono = (part: Float32Array[], ear: number): Float32Array => {
      const o = new Float32Array(len);
      for (const s of [0, 2]) for (let i = 0; i < part[s + ear].length; i++) o[i] += part[s + ear][i];
      return o;
    };
    const ears = [0, 1].map((e) => {
      const d = mono(ir.direct, e);
      const x = mono(ir.early, e);
      const y = mono(ir.late, e);
      return { d, x, y, all: d.map((v, i) => v + x[i] + y[i]) };
    });
    const L = ears[0];
    const R = ears[1];
    const mid = band(L.all, 354, 2828);
    const t30 = [125, 500, 1000, 4000].map((f) => r2(rt(band(L.all, f / 1.414, f * 1.414), -5, -30)));
    const tail = L.y;
    const reverb = [125, 500, 1000, 4000].map((f) => r2(rt(band(L.y, f / 1.414, f * 1.414), -5, -30)));
    const at = Math.round(Math.min(0.35, VENUES[venue].rt[4] * 0.3) * SR);
    // Energy over time: clear returns after 80 ms compared with their surroundings
    const step = Math.round(0.01 * SR);
    const etc: number[] = [];
    for (let i = 0; i < len; i += step) etc.push(dB(energy(mid, i, i + step)));
    const echoes: string[] = [];
    for (let i = 8; i < etc.length - 6; i++) {
      const around = Math.min(...etc.slice(Math.max(4, i - 12), i));
      if (etc[i] - around > 5 && etc[i] === Math.max(...etc.slice(i - 5, i + 6)) && etc[i] - etc[0] > -34)
        echoes.push(`${i * 10} ms (${r1(etc[i] - etc[0])} dB)`);
    }
    const e80 = Math.round(0.08 * SR);
    const hi = (a: Float32Array): Float32Array => band(a, 500, 6000);
    // Delay of the left PA side between the ears: only present with HRTF
    const lag = ((): number => {
      const a = band(ir.direct[0].slice(0, 2048), 300, 600);
      const b = band(ir.direct[1].slice(0, 2048), 300, 600);
      let best = [0, 0];
      for (let d = -48; d <= 48; d++) {
        let e = 0;
        for (let i = 48; i < 2000; i++) e += a[i] * b[i + d];
        if (e > best[0]) best = [e, d];
      }
      return best[1] / 48;
    })();
    return {
      ms,
      earDelay: r2(lag),
      distance: r1(ir.info.distance),
      width: VENUES[venue].positions[position].width,
      t30,
      reverb,
      edt: r2(rt(mid, 0, -10)),
      c80: r1(dB(energy(mid, 0, e80)) - dB(energy(mid, e80))),
      dr: r1(dB(energy(band(L.d, 354, 2828))) - dB(energy(band(L.x, 354, 2828)) + energy(band(L.y, 354, 2828)))),
      echoes: echoes.slice(0, 5),
      reverbCorr: r2(corr(hi(L.y), hi(R.y), at)),
      reverbCorrLow: r2(corr(band(L.y, 100, 250), band(R.y, 100, 250), at)),
      earlyCorr: r2(corr(hi(L.x), hi(R.x))),
      ringing: r1(ringing(tail, at, Math.min(16384, tail.length - at))),
      directSpectrum: octaves(L.d.slice(0, 4096)).map((v, _, a) => r1(v - a[4])),
      roomSpectrum: octaves(L.x.map((v, i) => v + L.y[i])).map((v, _, a) => r1(v - a[4])),
      subCorr: r2(corr(ir.sub[0], ir.sub[1])),
      subDirect: r1(dB(energy(band(ir.sub[0], 30, 90), 0, 3000)) - dB(energy(band(ir.sub[0], 30, 90), 3000))),
    };
  },

  async testSong() {
    const s = getDemo();
    const a = s.analysis;
    return {
      duration: r1(a.duration), lufs: r1(a.loudness), peak: r2(a.peak), start: a.start, end: a.end, fadeOut: a.fadeOut, bpm: r1(a.bpm),
      beat: r2(a.beatConfidence), events: a.events.map((e) => `${e.type}@${r1(e.time)} (${r2(e.strength)})`), sections: demoSong().sections.map((x) => `${x.name}@${r1(x.time)}`),
    };
  },
  setCurrent(l: number[], r: number[]) {
    current = toSong(new Float32Array(l), new Float32Array(r));
  },
  async loadUrl(url: string) {
    const ctx = new OfflineAudioContext(2, 1, SR);
    const b = await ctx.decodeAudioData(await (await fetch(url)).arrayBuffer());
    current = toSong(b.getChannelData(0), b.getChannelData(Math.min(1, b.numberOfChannels - 1)), url);
    const a = current.analysis;
    return {
      url, duration: r1(a.duration), lufs: r1(a.loudness), bpm: r1(a.bpm), beat: r2(a.beatConfidence), start: a.start, end: a.end, fadeOut: a.fadeOut,
      events: a.events.map((e) => `${e.type}@${r1(e.time)} (${r2(e.strength)})`),
      calm: r2(a.calm.reduce((x, y) => x + y, 0) / a.calm.length),
    };
  },

  /** Renders the song and compares it with the original. */
  async song(venue: VenueId, position: PositionId, over: Partial<Controls> = {}, from = 0, to = 0, audio = false) {
    const song = current ?? getDemo();
    const s = await scene(song, controls(venue, position, over));
    const end = to || song.buffer.duration;
    const t = performance.now();
    const live = await renderSegment(s, from, end, 0);
    const ms = performance.now() - t;
    const dry = await renderSegment(s, from, end, 0, false);
    const L = live.getChannelData(0);
    const R = live.getChannelData(1);
    const DL = dry.getChannelData(0);
    const DR = dry.getChannelData(1);
    const crowd = L.map((v, i) => v - DL[i]);
    const crowdR = R.map((v, i) => v - DR[i]);
    const n0 = Math.round(from * SR);
    const o = song.buffer.getChannelData(0).slice(n0, n0 + L.length).map((v) => v * s.levels.original);
    const or = song.buffer.getChannelData(1).slice(n0, n0 + L.length).map((v) => v * s.levels.original);
    const low = [band(DL, 30, 90), band(DR, 30, 90)];
    const monoLow = low[0].map((v, i) => (v + low[1][i]) / 2);
    return {
      speed: r1((end - from) / (ms / 1000)),
      makeup: r2(s.levels.makeup), target: r1(s.levels.target),
      original: measure(o, or), live: measure(L, R), musicOnly: measure(DL, DR), audience: measure(crowd, crowdR),
      ...badSamples([L, R]),
      correlation: r2(corr(DL, DR)),
      bassCorr: r2(corr(low[0], low[1])),
      bassMonoLoss: r2(dB(energy(monoLow)) - dB((energy(low[0]) + energy(low[1])) / 2)),
      spectrum: octaves(DL).map((v, _, a) => r1(v - a[4])),
      spectrumOriginal: octaves(o).map((v, _, a) => r1(v - a[4])),
      audio: audio ? b64(L, R) : undefined,
    };
  },

  /** Computing times for a seat change. */
  async speed(venue: VenueId, position: PositionId, over: Partial<Controls> = {}) {
    const song = current ?? getDemo();
    const c = controls(venue, position, over);
    const t0 = performance.now();
    await rooms.get(c);
    const t1 = performance.now();
    const ex = excerpts(song);
    const levels = baseLevels(song.analysis);
    await matchLoudness(rooms, ex, c, levels);
    const t2 = performance.now();
    await matchLoudness(rooms, ex, { ...c, bass: 2 }, levels);
    return { room: Math.round(t1 - t0), matchCheck: Math.round(t2 - t1), controlsOnly: Math.round(performance.now() - t2) };
  },

  /** Music only, whole song: loudness of original against live. */
  async matchCheck(venue: VenueId, position: PositionId, over: Partial<Controls> = {}, cap = 60) {
    const song = current ?? getDemo();
    const t0 = performance.now();
    const s = await scene(song, controls(venue, position, { ...over, crowd: 0 }));
    const matchMs = Math.round(performance.now() - t0);
    const end = Math.min(cap, song.buffer.duration);
    const x = await renderSegment(s, 0, end, 0, false);
    const g = s.levels.original;
    const n = Math.round(end * SR);
    const o = measure(song.buffer.getChannelData(0).slice(0, n).map((v) => v * g), song.buffer.getChannelData(1).slice(0, n).map((v) => v * g));
    const l = measure(x.getChannelData(0), x.getChannelData(1));
    // Limiter: the same pass 12 dB quieter stays untouched, the difference per 100 ms is its action
    const q = await renderSegment({ ...s, levels: { ...s.levels, makeup: s.levels.makeup / 4 } }, 0, end, 0, false);
    const dip: number[] = [];
    for (let i = SR; i + 4800 < n; i += 4800) {
      const a = energy(x.getChannelData(0), i, i + 4800) + energy(x.getChannelData(1), i, i + 4800);
      const b = 16 * (energy(q.getChannelData(0), i, i + 4800) + energy(q.getChannelData(1), i, i + 4800));
      if (b > 1e-3) dip.push(dB(a) - dB(b));
    }
    dip.sort((a, b) => a - b);
    return {
      limiterMean: r2(dip.reduce((a, b) => a + b, 0) / dip.length), limiterStrong: r2(dip[Math.floor(dip.length * 0.02)]), original: o.lufs, live: l.lufs, difference: r2(l.lufs - o.lufs), tp: l.tp, matchMs };
  },

  /** Crowd alone, loudness per two seconds, plus the music on the same grid. */
  async crowd(venue: VenueId, position: PositionId, over: Partial<Controls> = {}) {
    const song = current ?? getDemo();
    const s = await scene(song, controls(venue, position, over));
    const mute = { ...s, levels: { ...s.levels, makeup: 0 } };
    const x = await renderSegment(mute, -PRE, song.buffer.duration + TAIL);
    const m = new Loudness();
    m.push(x.getChannelData(0), x.getChannelData(1));
    const o = new Loudness();
    const g = s.levels.original;
    o.push(song.buffer.getChannelData(0).map((v) => v * g), song.buffer.getChannelData(1).map((v) => v * g), false);
    const row = (b: number[], shift: number): number[] => {
      const out: number[] = [];
      for (let i = -PRE * 10; i < (song.buffer.duration + TAIL) * 10; i += 20) {
        const w = b.slice(Math.max(0, i + shift), Math.max(0, i + shift + 20));
        out.push(w.length ? Math.round(-0.7 + 10 * Math.log10(w.reduce((p, q) => p + q, 0) / w.length + 1e-9)) : -90);
      }
      return out;
    };
    return {
      audience: row(m.blocks, PRE * 10), music: row(o.blocks, 0), tp: r1(20 * Math.log10(m.peak)), voices: s.plan.voices.length,
      claps: [...new Set(s.plan.voices.filter((v) => v.id.startsWith("clap")).map((v) => v.id.split(":")[0]))].length,
      correlation: r2(corr(x.getChannelData(0), x.getChannelData(1))),
    };
  },

  /** Kick pattern with a sustained voice tone: bass definition and pumping of the voice. */
  async kick(venue: VenueId, position: PositionId) {
    const n = SR * 12;
    const mk = (withKick: boolean): Song => {
      const x = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const t = i / SR;
        const p = t % 0.5;
        x[i] = 0.12 * (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 1320 * t) * 0.6 + Math.sin(2 * Math.PI * 2200 * t) * 0.4);
        if (withKick) x[i] += 0.7 * Math.sin(2 * Math.PI * (50 * p + 7 * (1 - Math.exp(-p * 40)))) * Math.exp(-p * 12);
      }
      const s = toSong(x, x.slice());
      return s;
    };
    const s = await scene(mk(true), controls(venue, position, { crowd: 0 }));
    const out = await renderSegment(s, 0, 12, 0, false);
    const L = out.getChannelData(0);
    const lo = band(L, 35, 90);
    // Bass before the next hit compared with the hit itself
    let hit = 0;
    let rest = 0;
    for (let k = 8; k < 20; k++) {
      const a = Math.round(k * 0.5 * SR);
      hit += energy(lo, a, a + 0.09 * SR);
      rest += energy(lo, a + 0.4 * SR, a + 0.49 * SR);
    }
    // Voice tone (2200 Hz) in time with the kick: swing of the envelope
    const v = band(out.getChannelData(0), 2000, 2420);
    const env: number[] = [];
    for (let i = 0; i < 25; i++) {
      let e = 0;
      for (let k = 8; k < 20; k++) e += energy(v, Math.round((k * 0.5 + i * 0.02) * SR), Math.round((k * 0.5 + (i + 1) * 0.02) * SR));
      env.push(dB(e));
    }
    // Harmonics: energy at 100 to 250 Hz relative to the fundamental
    return {
      definition: r1(dB(hit) - dB(rest)),
      voiceSwing: r1(Math.max(...env) - Math.min(...env)),
      harmonics: r1(dB(energy(band(L, 100, 260))) - dB(energy(lo))),
      crest: r1(20 * Math.log10(Math.max(...lo.subarray(4 * SR, 5 * SR)) / Math.sqrt(energy(lo, 4 * SR, 5 * SR) / SR))),
    };
  },

  /** Sine sweep: frequency response of the whole path. */
  async sweep(venue: VenueId, position: PositionId) {
    const T = 6;
    const x = new Float32Array(SR * T);
    const k = Math.log(16000 / 30);
    for (let i = 0; i < x.length; i++) x[i] = 0.5 * Math.sin(((2 * Math.PI * 30 * T) / k) * (Math.exp((k * i) / SR / T) - 1));
    const s = await scene(toSong(x, x.slice()), controls(venue, position, { crowd: 0, room: 0, wind: 0 }), false);
    s.levels = { ...s.levels, song: 0.1, makeup: 1 };
    const out = (await renderSegment(s, 0, T + 0.5, 0, false)).getChannelData(0);
    const f = [40, 50, 63, 80, 100, 125, 160, 200, 315, 500, 800, 1000, 1600, 2500, 4000, 6300, 8000, 10000, 12500];
    const g = f.map((hz) => {
      const c = (Math.log(hz / 30) / k) * T;
      const a = Math.round((c - 0.06) * SR);
      const b = Math.round((c + 0.06) * SR);
      return dB(energy(out, a, b)) - dB(energy(x, a, b));
    });
    return Object.fromEntries(f.map((hz, i) => [hz, r1(g[i] - g[11])]));
  },

  /** Exported file against one continuous pass. Identical only where the segments join cleanly. */
  async exportCheck(venue: VenueId, position: PositionId, seconds = 45) {
    const d = demoSong();
    const s = await scene(toSong(d.l.slice(0, seconds * SR), d.r.slice(0, seconds * SR)), controls(venue, position));
    const t = performance.now();
    const blob = await exportWav(s, () => {}, new AbortController().signal);
    const ms = performance.now() - t;
    const file = await blob.arrayBuffer();
    const dv = new DataView(file);
    const n = (file.byteLength - 44) / 6;
    const ch = [new Float32Array(n), new Float32Array(n)];
    for (let i = 0, p = 44; i < n; i++)
      for (let c = 0; c < 2; c++, p += 3) ch[c][i] = ((dv.getInt8(p + 2) << 16) | (dv.getUint8(p + 1) << 8) | dv.getUint8(p)) / 8388608;
    const whole = await renderSegment(s, -PRE, s.song.buffer.duration + TAIL);
    const w = whole.getChannelData(0);
    const diff = ch[0].map((v, i) => v - (w[i] ?? 0));
    const worst: number[] = [];
    for (let i = 0; i < n; i += SR) worst.push(dB(energy(diff, i, i + SR) / (energy(w, i, i + SR) + 1e-9)));
    return {
      seconds: r1(n / SR), expected: r1(PRE + s.song.buffer.duration + TAIL), renderSeconds: r1(ms / 1000), ...measure(ch[0], ch[1]), ...badSamples(ch),
      deviation: r1(dB(energy(diff) / energy(w))), worstSecond: r1(Math.max(...worst)),
    };
  },
};
/** Test song as a WAV file, so the browser test can upload a real file. */
export function demoWav(seconds = 85): string {
  const d = demoSong();
  const n = Math.min(d.l.length, Math.round(seconds * SR));
  const v = new DataView(new ArrayBuffer(44 + n * 4));
  const text = (o: number, t: string): void => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  text(0, "RIFF");
  v.setUint32(4, 36 + n * 4, true);
  text(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 2, true);
  v.setUint32(24, SR, true);
  v.setUint32(28, SR * 4, true);
  v.setUint16(32, 4, true);
  v.setUint16(34, 16, true);
  text(36, "data");
  v.setUint32(40, n * 4, true);
  for (let i = 0; i < n; i++) {
    v.setInt16(44 + i * 4, Math.max(-1, Math.min(1, d.l[i])) * 32767, true);
    v.setInt16(46 + i * 4, Math.max(-1, Math.min(1, d.r[i])) * 32767, true);
  }
  const u = new Uint8Array(v.buffer);
  let s = "";
  for (let i = 0; i < u.length; i += 32768) s += String.fromCharCode(...u.subarray(i, i + 32768));
  return btoa(s);
}
Object.assign(lab, { demoWav });
export type Lab = typeof lab;
(window as unknown as { lab: Lab }).lab = lab;
