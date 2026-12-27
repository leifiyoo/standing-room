/**
 * The crowd: the song analysis becomes a fixed schedule of individual voices.
 * The schedule is deterministic, so preview and export play the same crowd.
 */
import type { SongAnalysis } from "./analysis";
import { CROWD_DIRS } from "./crowd-space";
import { type CrowdLayer, type LiveGraph, soon } from "./graph";
import { clamp, db, gauss, lerp, rng, smoothstep, SR } from "./util";
import type { Venue } from "./venues";

export const PRE = 4;
export const TAIL = 9;

const KINDS = ["ambience", "murmur", "cheers", "applause", "shouts", "claps"] as const;
type FileKind = (typeof KINDS)[number];
type Kind = FileKind | "whistles" | "clapsNear" | "clapsFar";

interface Clip {
  buffer: AudioBuffer;
  gain: number;
}
export type CrowdBank = Record<Kind, Clip[]>;

export interface Voice {
  id: string;
  time: number;
  kind: Kind;
  clip: number;
  offset: number;
  duration: number;
  gain: number;
  fadeIn: number;
  fadeOut: number;
  rate: number;
  layer: CrowdLayer | "bed";
  dir: number;
}

export interface CrowdPlan {
  voices: Voice[];
  /** Level of the crowd bed, 4 values per second starting at −PRE. */
  bed: Float32Array;
}
const BED_RATE = 4;

// --- Load recordings ----------------------------------------------------------------

export async function loadCrowdBank(base: string): Promise<CrowdBank> {
  const ctx = new OfflineAudioContext(1, 1, SR);
  const get = async (p: string): Promise<Response> => {
    const r = await fetch(base + p);
    if (!r.ok) throw new Error(`${p}: ${r.status}`);
    return r;
  };
  const manifest = (await (await get("manifest.json")).json()) as Partial<Record<FileKind, string[]>>;
  const bank = { whistles: [], clapsNear: [], clapsFar: [] } as unknown as CrowdBank;
  await Promise.all(
    KINDS.map(async (k) => {
      const clips = await Promise.all(
        (manifest[k] ?? []).map(async (p) => {
          try {
            return normalise(await ctx.decodeAudioData(await (await get(p)).arrayBuffer()), k === "claps");
          } catch {
            return null; // one broken replacement file should not stop everything
          }
        }),
      );
      bank[k] = clips.filter((c): c is Clip => c !== null);
    }),
  );
  bank.whistles = Array.from({ length: 6 }, (_, i) => whistle(ctx, i));
  if (bank.claps.length) {
    const r = rng(4711);
    bank.clapsNear = Array.from({ length: 14 }, () => clapCluster(ctx, bank.claps, 2, 0.016, r));
    bank.clapsFar = Array.from({ length: 18 }, () => clapCluster(ctx, bank.claps, 22, 0.026, r));
  }
  return bank;
}

function normalise(buffer: AudioBuffer, single: boolean): Clip {
  const x = buffer.getChannelData(0);
  if (single) {
    let p = 1e-6;
    for (const v of x) p = Math.max(p, Math.abs(v));
    return { buffer, gain: 0.5 / p };
  }
  // Level of the louder half, so pauses in the recording do not count
  const n = 4800;
  const e: number[] = [];
  for (let i = 0; i + n <= x.length; i += n) {
    let s = 0;
    for (let k = i; k < i + n; k++) s += x[k] * x[k];
    e.push(s / n);
  }
  e.sort((a, b) => b - a);
  const top = e.slice(0, Math.max(1, e.length >> 1));
  const rms = Math.sqrt(top.reduce((a, b) => a + b, 0) / Math.max(1, top.length)) || 1;
  return { buffer, gain: 0.1 / rms };
}

/** Several people clap the same beat, each with their own hands and timing. */
function clapCluster(ctx: BaseAudioContext, claps: Clip[], people: number, spread: number, r: () => number): Clip {
  const buffer = ctx.createBuffer(1, Math.round(SR * 0.5), SR);
  const out = buffer.getChannelData(0);
  for (let p = 0; p < people; p++) {
    const c = claps[Math.floor(r() * claps.length)];
    const x = c.buffer.getChannelData(0);
    const at = Math.max(0, Math.round((0.09 + gauss(r) * spread) * SR));
    const g = (c.gain * (0.45 + 0.55 * r())) / Math.pow(people, 0.55);
    const rate = 0.88 + 0.26 * r();
    for (let i = 0; at + i < out.length - 1; i++) {
      const s = i * rate;
      const k = Math.floor(s);
      if (k + 1 >= x.length) break;
      out[at + i] += g * (x[k] + (x[k + 1] - x[k]) * (s - k));
    }
  }
  for (let i = 0; i < 2400; i++) out[out.length - 1 - i] *= i / 2400;
  return { buffer, gain: 1 };
}

/** Finger whistle. No freely usable recording was available, so it is synthesised. */
function whistle(ctx: BaseAudioContext, n: number): Clip {
  const r = rng(900 + n * 17);
  const shapes = [
    [1900, 3000, 2150],
    [2300, 2350, 3100],
    [2000, 2900, 2850, 1950],
    [2600, 2500, 2550],
    [1800, 2500, 1900, 2700],
    [2750, 2100],
  ][n % 6];
  const len = 0.45 + 0.13 * shapes.length + r() * 0.2;
  const buffer = ctx.createBuffer(1, Math.round(len * SR), SR);
  const x = buffer.getChannelData(0);
  let ph = 0;
  let wob = 0;
  let nz = 0;
  for (let i = 0; i < x.length; i++) {
    const t = i / x.length;
    const p = t * (shapes.length - 1);
    const k = Math.min(shapes.length - 2, Math.floor(p));
    const u = p - k;
    const f0 = lerp(shapes[k], shapes[k + 1], u * u * (3 - 2 * u));
    wob = wob * 0.9994 + gauss(r) * 0.0011;
    ph += (2 * Math.PI * f0 * (1 + clamp(wob, -0.05, 0.05))) / SR;
    nz = nz * 0.82 + gauss(r) * 0.18;
    const env = Math.min(1, t * 14) * Math.min(1, (1 - t) * 7) * (0.8 + 0.2 * Math.sin(t * 19 + n));
    x[i] = env * (Math.sin(ph) * (0.24 + 0.1 * nz) + 0.022 * Math.sin(2 * ph) + nz * 0.018);
  }
  return { buffer, gain: 0.55 };
}

// --- Schedule ------------------------------------------------------------------------

/** Remembers the latest recordings so nothing repeats audibly. */
class Picker {
  private readonly recent = new Map<Kind, number[]>();
  constructor(private readonly r: () => number) {}
  pick(kind: Kind, count: number): number {
    if (count <= 1) return 0;
    const old = this.recent.get(kind) ?? [];
    let c = Math.floor(this.r() * count);
    for (let i = 0; i < 12 && old.includes(c); i++) c = Math.floor(this.r() * count);
    old.push(c);
    while (old.length > Math.floor(count * 0.6)) old.shift();
    this.recent.set(kind, old);
    return c;
  }
}

export interface CrowdSizes {
  counts: Record<Kind, number>;
  durations: Record<Kind, number[]>;
}

export function bankSizes(bank: CrowdBank): CrowdSizes {
  const counts = {} as CrowdSizes["counts"];
  const durations = {} as CrowdSizes["durations"];
  for (const k of Object.keys(bank) as Kind[]) {
    counts[k] = bank[k].length;
    durations[k] = bank[k].map((c) => c.buffer.duration);
  }
  return { counts, durations };
}

export function planCrowd(
  song: SongAnalysis,
  venue: Venue,
  sizes: CrowdSizes,
  amount: { reactions: number; claps: number },
): CrowdPlan {
  const seed = Math.round(song.duration * 1000) ^ Math.round(song.loudness * 977);
  const voices: Voice[] = [];
  const total = PRE + song.duration + TAIL;
  const at = (a: Float32Array, t: number): number => a[clamp(Math.round(t * 10), 0, a.length - 1)] ?? 0;
  const c = venue.crowd;
  const N = CROWD_DIRS.length;

  const add = (v: Omit<Voice, "id">, group: string): void => {
    if (!sizes.counts[v.kind] || v.duration < 0.05) return;
    voices.push({ ...v, id: `${group}:${voices.length}` });
  };

  // Crowd bed: follows the mood of the song
  const bed = new Float32Array(Math.ceil(total * BED_RATE) + 1);
  for (let i = 0; i < bed.length; i++) {
    const t = i / BED_RATE - PRE;
    let d: number;
    if (t < song.start) d = -7;
    else if (t > song.end) d = -8;
    else {
      const calm = at(song.calm, t);
      d = lerp(-15, -23, calm);
      const since = t - song.start;
      if (since < 9) d = lerp(-7, d, clamp(since / 9, 0, 1) ** 0.6);
    }
    for (const e of song.events) {
      if (e.type === "build" && t > e.time && t < e.time + 7) d += 5 * e.strength * ((t - e.time) / 7);
      if (e.type === "drop" && t >= e.time && t < e.time + 7) d += 6 * e.strength * (1 - (t - e.time) / 7);
    }
    const out = t - (song.duration + TAIL - 3.2);
    const fade = out > 0 ? clamp(1 - out / 3, 0, 1) ** 1.5 : 1;
    bed[i] = db(d) * fade * Math.min(1, (i / BED_RATE) * 1.6 + 0.15);
  }

  // Five independent chains of long, crossfaded excerpts. None of them loops.
  const chains = [0, 2, 4, 6, 8];
  chains.forEach((dir, k) => {
    const r = rng(seed + 100 + k);
    const pick = new Picker(r);
    let t = -PRE - r() * 5;
    while (t < song.duration + TAIL) {
      const len = 7 + r() * 6;
      const quiet = t > song.start + 6 && t < song.end - 3 && at(song.calm, t + len / 2) > 0.45;
      const kind: Kind = quiet && sizes.counts.murmur ? "murmur" : "ambience";
      const clip = pick.pick(kind, sizes.counts[kind]);
      const max = sizes.durations[kind][clip] ?? 0;
      const rate = 0.95 + r() * 0.1;
      const dur = Math.min(len, (max - 0.05) / rate);
      const fade = Math.min(2.2, dur * 0.3);
      add(
        {
          time: t, kind, clip, offset: r() * Math.max(0, max - dur * rate - 0.02), duration: dur, gain: 0.9,
          fadeIn: fade, fadeOut: fade, rate, layer: "bed", dir,
        },
        `bett${k}`,
      );
      t += dur - fade;
    }
  });

  // A single reaction of the crowd. `power` 0..1, `clap` mixes in applause.
  const react = (group: string, t0: number, power: number, length: number, clap: number, near: number): void => {
    const r = rng(seed ^ hash(group));
    const pick = new Picker(r);
    const g = power * amount.reactions;
    if (g < 0.02) return;
    const order = shuffle(N, r);
    const size = Math.round(lerp(4, 9, c.spread) * (0.55 + 0.45 * power));
    for (let i = 0; i < size; i++) {
      const applause = r() < clap;
      const kind: Kind = applause ? "applause" : "cheers";
      const clip = pick.pick(kind, sizes.counts[kind]);
      const max = sizes.durations[kind][clip] ?? 0;
      const rate = 0.94 + r() * 0.12;
      const late = 0.12 + Math.abs(gauss(r)) * 0.3 * (1 + c.spread) + (applause ? 0.4 : 0);
      const dur = Math.min((max - 0.05) / rate, length * (0.65 + 0.6 * r()));
      const far = r() < 0.35 + 0.45 * c.spread;
      add(
        {
          time: t0 + late, kind, clip, offset: r() * Math.max(0, max - dur * rate - 0.02), duration: dur,
          gain: g * (far ? 0.75 : 0.5) * (0.7 + 0.5 * r()), fadeIn: 0.12 + 0.45 * r(), fadeOut: dur * (0.4 + 0.2 * r()),
          rate, layer: far ? "far" : "mid", dir: order[i % N],
        },
        group,
      );
    }
    const calls = Math.round(near * c.near * (0.6 + 0.8 * r()));
    for (let i = 0; i < calls; i++) {
      const clip = pick.pick("shouts", sizes.counts.shouts);
      const rate = 0.93 + r() * 0.14;
      const dur = (sizes.durations.shouts[clip] ?? 0) / rate - 0.03;
      add(
        {
          time: t0 + 0.25 + r() * Math.min(2.6, length * 0.45), kind: "shouts", clip, offset: 0, duration: dur,
          gain: g * (0.28 + 0.3 * r()), fadeIn: 0.02, fadeOut: 0.12, rate, layer: r() < 0.55 ? "near" : "mid", dir: Math.floor(r() * N),
        },
        group,
      );
    }
    const pipes = Math.round(near * c.whistle * (0.4 + 1 * r()));
    for (let i = 0; i < pipes; i++) {
      const clip = pick.pick("whistles", sizes.counts.whistles);
      const rate = 0.9 + r() * 0.2;
      add(
        {
          time: t0 + 0.5 + r() * Math.min(4, length * 0.6), kind: "whistles", clip, offset: 0,
          duration: (sizes.durations.whistles[clip] ?? 0) / rate, gain: g * (0.12 + 0.16 * r()), fadeIn: 0.01, fadeOut: 0.04,
          rate, layer: r() < 0.3 ? "mid" : "far", dir: Math.floor(r() * N),
        },
        group,
      );
    }
  };

  // Before the start: lights go down, the crowd gets loud. First note: they cheer once more.
  react("opening", -PRE - 0.6, 0.75, 6.5, 0.25, 2);
  react("start", Math.max(-0.4, song.start - 0.1), 0.95, 6, 0.1, 2.4);
  // With classical or dynamically mastered music nobody cheers into every loud passage
  const mood = 0.15 + 0.85 * smoothstep(-19.5, -14.5, song.loudness);
  for (const [i, e] of song.events.entries()) {
    if (e.strength < 0.25 || mood < 0.3) continue;
    if (e.type === "drop") react(`drop${i}`, e.time, mood * (0.3 + 0.35 * e.strength), 3.5 + 2 * e.strength, 0, 1 + 1.6 * e.strength);
    // When the song drops into a quiet passage, only a few people shout
    if (e.type === "break") react(`quiet${i}`, e.time + 0.8, mood * (0.2 + 0.15 * e.strength), 2.6, 0, 1.1);
  }
  const close = song.fadeOut ? song.end - 5 : song.end - 0.15;
  react("end", close, 0.72, 8.5, 0.35, 3);
  react("end2", close + 1.4, 0.62, 9, 0.75, 2);
  react("end3", close + 4.2, 0.55, 8, 0.7, 2);

  if (amount.claps > 0.02) planClaps(song, venue, sizes, amount.claps, seed, add);

  // Closing fade
  const limit = song.duration + TAIL;
  const fadeAt = limit - 3;
  for (const v of voices) {
    if (v.layer === "bed") continue;
    const end = v.time + v.duration;
    if (end > limit - 0.05) v.duration = Math.max(0.1, limit - 0.05 - v.time);
    if (v.time + v.duration > fadeAt) v.fadeOut = Math.min(v.duration, Math.max(v.fadeOut, v.time + v.duration - fadeAt));
  }
  return { voices: voices.filter((v) => v.time < limit - 0.2).sort((a, b) => a.time - b.time), bed };
}

/** Clapping along only in suitable sections and only with a reliably detected beat. */
function planClaps(
  song: SongAnalysis,
  venue: Venue,
  sizes: CrowdSizes,
  amount: number,
  seed: number,
  add: (v: Omit<Voice, "id">, group: string) => void,
): void {
  const { beats } = song;
  if (song.beatConfidence < 0.45 || beats.length < 32) return;
  const beatLen = 60 / song.bpm;
  const step = beatLen < 0.43 ? 2 : 1;
  if (beatLen * step > 0.95) return;
  const at = (a: Float32Array, t: number): number => a[clamp(Math.round(t * 10), 0, a.length - 1)] ?? 0;
  const span = 20 * step;
  const cand: { i: number; score: number }[] = [];
  for (let i = 4; i + span < beats.length; i += 4) {
    const seg = beats.slice(i, i + span);
    const t0 = seg[0].time;
    const t1 = seg[span - 1].time;
    if (t0 < song.start + 1 || t1 > song.end - 2) continue;
    if (Math.min(...seg.map((b) => b.confidence)) < 0.42) continue;
    const lvl = (at(song.level, t0) + at(song.level, (t0 + t1) / 2) + at(song.level, t1)) / 3;
    // People clap when the beat is steady but leaves room: intros, build-ups, bridges
    let score = lvl < -11 ? -2 : lvl < -1.5 ? 1 : 0.1;
    for (const e of song.events) {
      if (e.type === "build" && e.time > t0 - 3 && e.time < t1) score += 1.2 * e.strength + 0.4;
      if (e.type === "drop" && e.time > t0 + 1 && e.time < t1 - 4) score -= 0.6;
    }
    if (t0 < song.start + 12) score += 0.4;
    if (score > 0.8) cand.push({ i, score: score + (i % 16 === 4 ? 0.05 : 0) });
  }
  cand.sort((a, b) => b.score - a.score);
  const chosen: number[] = [];
  const most = clamp(Math.round(song.duration / 55), 1, 5);
  for (const { i } of cand) {
    if (chosen.length >= most) break;
    if (chosen.every((j) => Math.abs(beats[j].time - beats[i].time) > 34)) chosen.push(i);
  }
  const N = CROWD_DIRS.length;
  for (const i of chosen) {
    const r = rng(seed ^ (i * 7919));
    const pick = new Picker(r);
    // In fast songs, clap on the accented beats
    let phase = 0;
    if (step === 2) {
      let a = 0;
      let b = 0;
      for (let k = i; k < i + span; k++) (k - i) % 2 ? (b += beats[k].accent) : (a += beats[k].accent);
      phase = b > a ? 1 : 0;
      // Without a clear strong and weak beat (a waltz, for instance) nobody claps every second one
      if (Math.abs(a - b) / (a + b + 1e-9) < 0.08) continue;
    }
    const count = span / step;
    // Distant rows hear the beat later and clap later
    const lag = Array.from({ length: N }, () => r() * 0.045 * venue.crowd.spread);
    for (let k = 0; k < count; k++) {
      const b = beats[i + k * step + phase];
      if (!b) break;
      const join = Math.min(1, (k + 1) / 6) * Math.min(1, (count - k) / 5);
      const g = amount * venue.crowd.clap * join * (0.88 + 0.24 * r());
      for (let d = 0; d < N; d++) {
        if (r() > 0.45 + 0.55 * join) continue;
        const clip = pick.pick("clapsFar", sizes.counts.clapsFar);
        add(
          {
            time: b.time - 0.09 + lag[d] + gauss(r) * 0.009, kind: "clapsFar", clip, offset: 0, duration: 0.49, gain: g * 0.42,
            fadeIn: 0, fadeOut: 0.02, rate: 0.96 + 0.08 * r(), layer: d % 2 ? "far" : "mid", dir: d,
          },
          `clap${i}`,
        );
      }
      for (const d of [2, 7]) {
        if (r() > 0.75 * join) continue;
        const clip = pick.pick("clapsNear", sizes.counts.clapsNear);
        add(
          {
            time: b.time - 0.09 + gauss(r) * 0.012, kind: "clapsNear", clip, offset: 0, duration: 0.49, gain: g * 0.2 * venue.crowd.near,
            fadeIn: 0, fadeOut: 0.02, rate: 0.95 + 0.1 * r(), layer: "near", dir: d,
          },
          `clap${i}`,
        );
      }
    }
  }
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

function shuffle(n: number, r: () => number): number[] {
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// --- Playback --------------------------------------------------------------------------

interface Active {
  id: string;
  src: AudioBufferSourceNode;
  env: GainNode;
  start: number;
  end: number;
}

/** Puts the scheduled voices on the audio graph, continuously or for one export segment. */
export class CrowdPlayer {
  private active: Active[] = [];
  private next = 0;
  private bedUntil = -Infinity;
  private t0 = 0;
  /** ctx time = song time + shift */
  private shift = 0;

  constructor(
    private readonly graph: LiveGraph,
    private readonly bank: CrowdBank,
    private plan: CrowdPlan,
  ) {}

  /** Starts at song time `t`, which sounds at context time `when`. */
  start(t: number, when: number): void {
    this.t0 = t;
    this.shift = when - t;
    this.next = 0;
    this.bedUntil = t;
    const g = this.graph.bedLevel.gain;
    g.cancelScheduledValues(0);
    g.setValueAtTime(bedAt(this.plan, t), when);
  }

  /** Schedules everything that starts before song time `until`. */
  schedule(until: number): void {
    const { voices } = this.plan;
    const playing = new Set(this.active.map((a) => a.id));
    while (this.next < voices.length && voices[this.next].time < until) {
      const v = voices[this.next++];
      if (v.time + v.duration > this.t0 + 0.05 && !playing.has(v.id)) this.play(v);
    }
    const g = this.graph.bedLevel.gain;
    for (let t = Math.floor(this.bedUntil * BED_RATE) / BED_RATE + 1 / BED_RATE; t <= until; t += 1 / BED_RATE) {
      g.linearRampToValueAtTime(bedAt(this.plan, t), t + this.shift);
      this.bedUntil = t;
    }
    const now = this.graph.ctx.currentTime;
    this.active = this.active.filter((a) => a.end > now);
  }

  /** New schedule during playback: running voices ring out, future ones are replaced. */
  replace(plan: CrowdPlan, songTime: number): void {
    const now = soon(this.graph.ctx);
    this.active = this.active.filter((a) => {
      if (a.start <= now) return a.end > now;
      a.src.stop();
      a.env.disconnect();
      return false;
    });
    this.plan = plan;
    this.t0 = songTime;
    this.next = 0;
    const g = this.graph.bedLevel.gain;
    g.cancelScheduledValues(now);
    g.setTargetAtTime(bedAt(plan, songTime + 0.3), now, 0.1);
    g.setValueAtTime(bedAt(plan, songTime + 0.3), now + 0.6);
    this.bedUntil = songTime + 0.6;
  }

  stop(): void {
    const now = soon(this.graph.ctx);
    for (const a of this.active) {
      a.env.gain.cancelScheduledValues(now);
      a.env.gain.setTargetAtTime(0, now, 0.03);
      a.src.stop(now + 0.25);
    }
    this.active = [];
  }

  private play(v: Voice): void {
    const clip = this.bank[v.kind][v.clip];
    if (!clip) return;
    const ctx = this.graph.ctx;
    const skip = Math.max(0, this.t0 - v.time, ctx.currentTime - (v.time + this.shift));
    const left = v.duration - skip;
    if (left < 0.03) return;
    const src = ctx.createBufferSource();
    src.buffer = clip.buffer;
    src.playbackRate.value = v.rate;
    const env = ctx.createGain();
    const level = v.gain * clip.gain;
    const at = v.time + this.shift;
    const fi = Math.max(0.002, v.fadeIn);
    const fo = Math.max(0.01, Math.min(v.fadeOut, v.duration - fi));
    const pts: [number, number][] = [
      [0, 0],
      [fi / 2, 0.707],
      [fi, 1],
      [v.duration - fo, 1],
      [v.duration - fo / 2, 0.707],
      [v.duration, 0],
    ];
    const value = (x: number): number => {
      for (let i = 1; i < pts.length; i++)
        if (x <= pts[i][0]) return lerp(pts[i - 1][1], pts[i][1], (x - pts[i - 1][0]) / Math.max(1e-6, pts[i][0] - pts[i - 1][0]));
      return 0;
    };
    const begin = at + skip;
    env.gain.setValueAtTime(value(skip) * level, begin);
    for (const [x, y] of pts) if (x > skip) env.gain.linearRampToValueAtTime(y * level, at + x);
    src.connect(env).connect(this.graph.crowdInput(v.layer, v.dir));
    src.start(begin, v.offset + skip * v.rate);
    src.stop(at + v.duration + 0.02);
    src.onended = () => env.disconnect();
    this.active.push({ id: v.id, src, env, start: begin, end: at + v.duration });
  }
}

function bedAt(plan: CrowdPlan, t: number): number {
  const p = clamp((t + PRE) * BED_RATE, 0, plan.bed.length - 1);
  const i = Math.min(plan.bed.length - 2, Math.floor(p));
  return lerp(plan.bed[i], plan.bed[i + 1], p - i);
}
