/** Offline rendering through the same graph as playback: loudness matching and export. */
import type { SongAnalysis } from "../dsp/analysis";
import { CrowdPlayer, PRE, TAIL, type CrowdBank, type CrowdPlan } from "../dsp/crowd";
import { type Controls, LiveGraph, loadProcessors, paSettings, roomGains } from "../dsp/graph";
import type { Hrtf } from "../dsp/hrtf";
import { type Excerpt, MATCH_LEAD, MATCH_LEN } from "../dsp/match";
import type { RoomIr } from "../dsp/room";
import { clamp, db, SR } from "../dsp/util";
import type { Rooms } from "./rooms";

export interface Song {
  name: string;
  buffer: AudioBuffer;
  analysis: SongAnalysis;
}

export interface Scene {
  song: Song;
  controls: Controls;
  ir: RoomIr;
  hrtf: Hrtf;
  bank: CrowdBank;
  plan: CrowdPlan;
  levels: Levels;
}

export interface Levels {
  /** Gain before the PA, brings every song to −16 LUFS. */
  song: number;
  /** Gain of the original in the A/B comparison. */
  original: number;
  /** Compensation after the PA, so live is as loud as the original. */
  makeup: number;
  /** Crowd level that fits the shared loudness. */
  crowd: number;
  /** Shared target loudness in LUFS. */
  target: number;
}

export function baseLevels(a: SongAnalysis): Levels {
  const loud = clamp(a.loudness, -50, 0);
  // −14 LUFS, unless the original would have to clip for it: then both stay quieter
  const original = Math.min(db(-14 - loud), db(-1) / Math.max(a.peak, 1e-3));
  const target = loud + 20 * Math.log10(original);
  return { song: db(clamp(-16 - loud, -24, 30)), original, makeup: 1, crowd: db(target + 14), target };
}

/** Copies an excerpt into its own small buffer. */
function slice(song: AudioBuffer, from: number, to: number): AudioBuffer {
  const a = clamp(Math.round(from * SR), 0, song.length);
  const b = clamp(Math.round(to * SR), a + 1, song.length + 1);
  const ch = Math.min(2, song.numberOfChannels);
  const out = new AudioBuffer({ numberOfChannels: ch, length: b - a, sampleRate: SR });
  for (let c = 0; c < ch; c++) out.copyToChannel(song.getChannelData(c).subarray(a, b), c);
  return out;
}

/** Renders song time `from` to `to`. `lead` seconds of run-up fill reverb and controls and are discarded. */
export async function renderSegment(s: Scene, from: number, to: number, lead = 0, crowd = true): Promise<AudioBuffer> {
  const begin = from - lead;
  const ctx = new OfflineAudioContext(2, Math.round((to - begin) * SR), SR);
  await loadProcessors(ctx);
  const graph = new LiveGraph(ctx, s.hrtf, s.controls, s.levels.song);
  graph.setSeat(s.ir, s.controls, s.levels.song, true);
  graph.setMakeup(s.levels.makeup, s.levels.crowd, true);
  graph.output.connect(ctx.destination);
  graph.clock.setValueAtTime(begin, 0);
  graph.clock.linearRampToValueAtTime(to, to - begin);
  if (to > 0 && begin < s.song.buffer.duration) {
    const a = Math.max(0, begin);
    const src = ctx.createBufferSource();
    src.buffer = slice(s.song.buffer, a, to);
    src.connect(graph.input);
    src.start(a - begin);
  }
  if (crowd) {
    const player = new CrowdPlayer(graph, s.bank, s.plan);
    player.start(begin, 0);
    player.schedule(to);
  }
  const full = await ctx.startRendering();
  if (!lead) return full;
  const skip = Math.round(lead * SR);
  const out = new AudioBuffer({ numberOfChannels: 2, length: full.length - skip, sampleRate: SR });
  for (let c = 0; c < 2; c++) out.copyToChannel(full.getChannelData(c).subarray(skip), c);
  return out;
}

/**
 * Evenly spread excerpts from all parts that count towards the song loudness.
 * Quiet passages below the gate (10 LU under the average) do not count, as in the standard.
 */
export function excerpts(song: Song): Excerpt[] {
  const a = song.analysis;
  const half = MATCH_LEN / SR / 2;
  const loud: number[] = [];
  for (let i = 0; i < a.level.length; i++) if (a.level[i] > -10) loud.push(i / 10);
  const parts = clamp(Math.floor(loud.length / 60), 1, 10);
  const out: Excerpt[] = [];
  for (let p = 0; p < parts; p++) {
    const centre = loud[Math.floor(((p + 0.5) * loud.length) / parts)] ?? a.duration / 2;
    const begin = clamp(centre - half, 0, Math.max(0, a.duration - 2 * half));
    const from = Math.round((begin - MATCH_LEAD) * SR);
    const n = MATCH_LEN + Math.round(MATCH_LEAD * SR);
    const cut = (c: number): Float32Array => {
      const x = new Float32Array(n);
      const src = song.buffer.getChannelData(Math.min(c, song.buffer.numberOfChannels - 1));
      const s = Math.max(0, from);
      if (s < src.length) x.set(src.subarray(s, Math.min(src.length, from + n)), s - from);
      return x;
    };
    out.push({ l: cut(0), r: cut(1) });
  }
  return out;
}

/** Measures how loud the live path is compared with the original and returns the correction. */
export async function matchLoudness(rooms: Rooms, parts: Excerpt[], c: Controls, levels: Levels): Promise<number> {
  const [early, late] = roomGains(c);
  const g = await rooms.match(c, { excerpts: parts, pa: paSettings(c, levels.song), early, late });
  return clamp(g * levels.original, 0.02, 8);
}

export class Cancelled extends Error {}

const CHUNK = 20;
const LEAD = 6;
const SEAM = 0.05;

/**
 * Renders the whole show in segments of 20 seconds. Each segment starts six seconds early,
 * so reverb and compressors have settled at the seam. This keeps memory use independent
 * of the song length.
 */
export async function exportWav(s: Scene, onProgress: (p: number) => void, signal: AbortSignal): Promise<Blob> {
  const total = PRE + s.song.buffer.duration + TAIL;
  const end = s.song.buffer.duration + TAIL;
  const parts: BlobPart[] = [new ArrayBuffer(44)];
  let frames = 0;
  let tail: Float32Array[] | null = null;
  const aborted = new Promise<never>((_, no) => signal.addEventListener("abort", () => no(new Cancelled()), { once: true }));
  aborted.catch(() => {});
  for (let from = -PRE; from < end - 1e-6; from += CHUNK) {
    if (signal.aborted) throw new Cancelled();
    const last = from + CHUNK >= end - 0.5;
    const to = last ? end : from + CHUNK + SEAM;
    const first = from === -PRE;
    const b = await Promise.race([renderSegment(s, from, to, first ? 0 : LEAD), aborted]);
    const ch = [b.getChannelData(0), b.getChannelData(1)];
    const n = last ? b.length : Math.round(CHUNK * SR);
    if (tail) {
      const m = tail[0].length;
      for (let c = 0; c < 2; c++) for (let i = 0; i < m; i++) ch[c][i] = tail[c][i] + (ch[c][i] - tail[c][i]) * (i / m);
    }
    parts.push(new Blob([pcm24(ch, n)]));
    tail = last ? null : ch.map((x) => x.slice(n));
    frames += n;
    onProgress(clamp((to + PRE) / total, 0, 1));
    if (last) break;
  }
  parts[0] = header(frames);
  return new Blob(parts, { type: "audio/wav" });
}

function pcm24(ch: Float32Array[], n: number): ArrayBuffer {
  const out = new Uint8Array(n * 6);
  let p = 0;
  for (let i = 0; i < n; i++)
    for (let c = 0; c < 2; c++) {
      const v = Math.round(clamp(ch[c][i], -1, 1) * 8388607);
      out[p++] = v & 255;
      out[p++] = (v >> 8) & 255;
      out[p++] = (v >> 16) & 255;
    }
  return out.buffer;
}

function header(frames: number): ArrayBuffer {
  const v = new DataView(new ArrayBuffer(44));
  const text = (o: number, s: string): void => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  const data = frames * 6;
  text(0, "RIFF");
  v.setUint32(4, 36 + data, true);
  text(8, "WAVEfmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 2, true);
  v.setUint32(24, SR, true);
  v.setUint32(28, SR * 6, true);
  v.setUint16(32, 6, true);
  v.setUint16(34, 24, true);
  text(36, "data");
  v.setUint32(40, data, true);
  return v.buffer;
}
