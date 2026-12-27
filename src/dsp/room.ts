/**
 * Computes the impulse responses of one seat in the room.
 *
 *  direct  PA left/right -> ears, with distance, dispersion, air and HRTF
 *  early   mirror sources and scattering surfaces, each with its own direction
 *  late    dense, binaurally decorrelated reverb with its own decay per band
 *  bass    subwoofer without HRTF, with few reflections and a short room share
 *
 * All levels are relative to the direct sound, so the ratio of direct sound to reverb
 * follows from distance, room volume and reverb time instead of being guessed.
 */
import { FFT } from "./fft";
import { type Hrtf, type OutputMode, speakerGains, type EarFilter } from "./hrtf";
import { AIR_DB_PER_M, bandAt, C, clamp, db, gauss, rng, smoothstep, SR, type Vec3 } from "./util";
import { listenerX, type PositionId, type Venue, VENUES, type VenueId } from "./venues";

const N = 512;
const H = N / 2 + 1;
/** Lead-in of the impulse responses, so fractional delays interpolate cleanly. */
export const IR_PRE = 16;

export interface RoomConfig {
  venue: VenueId;
  position: PositionId;
  distance: number;
  mode: OutputMode;
}

export interface RoomIr {
  /** Channel order: L->left, L->right, R->left, R->right. */
  direct: Float32Array[];
  early: Float32Array[];
  late: Float32Array[];
  /** Subwoofer mono -> left, right. */
  sub: Float32Array[];
  info: { distance: number; directDelay: number };
}

const DIR_MAX = [0, 2, 6, 11, 15, 18, 20, 22, 24];
const DIR_V = [200, 120, 70, 40, 28, 22, 18, 16, 14];
const DIR_H = [200, 150, 110, 90, 80, 70, 65, 60, 50];
/** Directivity of the line array per band. */
const Q = [1.5, 2.5, 5, 8, 12, 15, 18, 20, 20];

const sub3 = (a: Vec3, b: Vec3): [number, number, number] => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const len = (a: Vec3): number => Math.hypot(a[0], a[1], a[2]);
const deg = 180 / Math.PI;

function directivityDb(axis: Vec3, v: Vec3, band: number): number {
  const h = Math.abs(Math.atan2(axis[0] * v[1] - axis[1] * v[0], axis[0] * v[0] + axis[1] * v[1])) * deg;
  const el = (d: Vec3): number => Math.atan2(d[2], Math.hypot(d[0], d[1])) * deg;
  const ve = Math.abs(el(v) - el(axis));
  const e = (h / DIR_H[band]) ** 2 + (ve / DIR_V[band]) ** 2;
  return -DIR_MAX[band] * (1 - Math.exp(-e));
}

class IrWriter {
  private readonly fft = new FFT(N);
  private readonly cr = new Float64Array(N);
  private readonly ci = new Float64Array(N);
  private readonly mr = new Float64Array(N);
  private readonly mi = new Float64Array(N);
  private readonly wr = new Float64Array(N);
  private readonly wi = new Float64Array(N);
  private readonly pos: Float64Array;

  constructor(
    private readonly hrtf: Hrtf,
    private readonly mode: OutputMode,
  ) {
    this.pos = new Float64Array(H);
    for (let k = 0; k < H; k++) this.pos[k] = clamp(Math.log2(Math.max((k * SR) / N, 1) / 62.5), 0, 8);
  }

  /** Minimum-phase filter with the given band levels in dB. */
  private shape(bandDb: ArrayLike<number>, extra?: Float64Array): void {
    const { cr, ci, mr, mi, fft } = this;
    for (let k = 0; k < H; k++) {
      const p = this.pos[k];
      const i = Math.min(7, p | 0);
      let v = bandDb[i] + (bandDb[i + 1] - bandDb[i]) * (p - i);
      if (extra) v += extra[k];
      cr[k] = Math.max(v, -120) * 0.1151292546;
      if (k > 0 && k < N / 2) cr[N - k] = cr[k];
    }
    ci.fill(0);
    fft.inverse(cr, ci);
    for (let i = 1; i < N / 2; i++) {
      cr[i] *= 2;
      cr[N - i] = 0;
    }
    ci.fill(0);
    fft.forward(cr, ci);
    for (let k = 0; k < N; k++) {
      const m = Math.exp(cr[k]);
      mr[k] = m * Math.cos(ci[k]);
      mi[k] = m * Math.sin(ci[k]);
    }
  }

  /** Adds a sound arriving from `dir` (head coordinates) after `delay` samples. */
  add(
    out: [Float32Array, Float32Array],
    delay: number,
    gain: number,
    bandDb: ArrayLike<number>,
    dir: Vec3,
    filter?: EarFilter,
    extra?: Float64Array,
  ): void {
    this.shape(bandDb, extra);
    const ears = this.mode === "headphones" ? (filter ?? this.hrtf.at(dir)) : null;
    const pan = ears ? null : speakerGains(dir);
    for (let e = 0; e < 2; e++) {
      const g = gain * (pan ? pan[e] : 1);
      if (g === 0) continue;
      const t = delay + IR_PRE + (ears ? ears.delay[e] : 0);
      const base = Math.floor(t) - IR_PRE;
      const frac = t - base;
      const { mr, mi, wr, wi } = this;
      for (let k = 0; k <= N / 2; k++) {
        const ph = (-2 * Math.PI * k * frac) / N;
        const c = Math.cos(ph) * g;
        const s = Math.sin(ph) * g;
        let a = mr[k] * c - mi[k] * s;
        let b = mr[k] * s + mi[k] * c;
        if (ears) {
          const hr = ears.re[e][k];
          const hi = ears.im[e][k];
          const x = a * hr - b * hi;
          b = a * hi + b * hr;
          a = x;
        }
        if (k === N / 2) b = 0;
        wr[k] = a;
        wi[k] = b;
        if (k > 0 && k < N / 2) {
          wr[N - k] = a;
          wi[N - k] = -b;
        }
      }
      this.fft.inverse(wr, wi);
      const o = out[e];
      const end = Math.min(N, o.length - base);
      for (let i = Math.max(0, -base); i < end; i++) o[base + i] += wr[i];
    }
  }
}

/** Head coordinates: the listener faces the stage (−x). */
const toHead = (v: Vec3): Vec3 => {
  const l = len(v) || 1;
  return [-v[0] / l, -v[1] / l, v[2] / l];
};

function jitter(d: Vec3, amount: number, r: () => number): Vec3 {
  const v: Vec3 = [d[0] + amount * gauss(r), d[1] + amount * gauss(r), d[2] + amount * gauss(r)];
  const l = len(v) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

/**
 * A sound engineer tunes the system so the centre is balanced at the seat. This curve
 * removes the worst cancellations and bumps from the sum of the left and right PA.
 */
function systemEq(ears: [EarFilter, EarFilter], delays: [number, number]): Float64Array {
  const p = new Float64Array(H);
  for (let e = 0; e < 2; e++) {
    for (let k = 0; k < H; k++) {
      let re = 0;
      let im = 0;
      for (let s = 0; s < 2; s++) {
        const ph = (-2 * Math.PI * k * (delays[s] + ears[s].delay[e])) / N;
        const c = Math.cos(ph);
        const n = Math.sin(ph);
        re += ears[s].re[e][k] * c - ears[s].im[e][k] * n;
        im += ears[s].re[e][k] * n + ears[s].im[e][k] * c;
      }
      p[k] += (re * re + im * im) / 8;
    }
  }
  const eq = new Float64Array(H);
  for (let k = 1; k < H; k++) {
    const lo = Math.max(1, Math.floor(k * 0.78));
    const hi = Math.min(H - 1, Math.ceil(k * 1.28));
    let sum = 0;
    for (let i = lo; i <= hi; i++) sum += p[i];
    const f = (k * SR) / N;
    const w = smoothstep(250, 700, f) * (1 - smoothstep(11000, 15000, f));
    eq[k] = clamp(-10 * Math.log10(sum / (hi - lo + 1)) - 1.5, -5, 6) * 0.8 * w;
  }
  return eq;
}

export function buildRoom(cfg: RoomConfig, hrtf: Hrtf): RoomIr {
  const venue: Venue = VENUES[cfg.venue];
  const pos = venue.positions[cfg.position];
  const lx = listenerX(venue, cfg.position, cfg.distance);
  const ear: Vec3 = [lx, 0.05, pos.z];
  const pa: Vec3[] = [
    [venue.pa.x, -venue.pa.y, venue.pa.z],
    [venue.pa.x, venue.pa.y, venue.pa.z],
  ];
  const writer = new IrWriter(hrtf, cfg.mode);
  const random = rng(0x51a + lx * 7);
  const [L, W, HT] = venue.room;

  const paths = pa.map((s) => sub3(s, ear));
  const dists = paths.map(len);
  const ref = (dists[0] + dists[1]) / 2;
  const t0 = Math.min(dists[0], dists[1]);
  const samples = (d: number): number => ((d - t0) / C) * SR;
  /** The mono sum of both sides should be 1 in the bass. */
  const unit = 0.5;
  const speaker = cfg.mode === "speakers";
  const roomScale = speaker ? db(-3) : 1;

  // The system engineer compensates part of the air absorption at the mixing desk.
  const foh = len(sub3(pa[0], venue.aim));
  const comp = AIR_DB_PER_M.map((a) => Math.min(6, a * foh * 0.55));

  const stereo = (n: number): [Float32Array, Float32Array] => [new Float32Array(n), new Float32Array(n)];
  const bands = new Float64Array(9);

  // --- Direct sound --------------------------------------------------------------
  const nDirect = Math.max(2048, Math.ceil(samples(Math.max(...dists))) + 1024);
  const direct = [stereo(nDirect), stereo(nDirect)];
  const heads = paths.map(toHead) as [Vec3, Vec3];
  const filters = heads.map((h) => hrtf.at(h)) as [EarFilter, EarFilter];
  const eq = speaker ? undefined : systemEq(filters, [samples(dists[0]), samples(dists[1])]);
  const axes = pa.map((s) => sub3(venue.aim, s));
  for (let s = 0; s < 2; s++) {
    const v: Vec3 = [-paths[s][0], -paths[s][1], -paths[s][2]];
    for (let b = 0; b < 9; b++) {
      const dirDb = Math.max(-4.5, directivityDb(axes[s], v, b) * 0.5);
      bands[b] = comp[b] - AIR_DB_PER_M[b] * dists[s] + dirDb;
    }
    // In speaker mode each PA side comes straight from its speaker.
    const h: Vec3 = speaker ? [1, s === 0 ? 0.75 : -0.75, 0] : heads[s];
    writer.add(direct[s], samples(dists[s]), (unit * ref) / dists[s], bands, h, speaker ? undefined : filters[s], eq);
  }
  // Front fills at the stage edge cover the first rows.
  const fill = 1 - smoothstep(venue.aim[0] * 0.22, venue.aim[0] * 0.5, lx);
  if (fill > 0.01 && !speaker) {
    for (let s = 0; s < 2; s++) {
      const v = sub3([0.2, s === 0 ? -1.6 : 1.6, 1.3], ear);
      for (let b = 0; b < 9; b++) bands[b] = [-24, -18, -12, -8, -6, -5, -5, -6, -8][b];
      writer.add(direct[s], samples(t0) + 0.0025 * SR, unit * fill, bands, toHead(v));
    }
  }

  // --- Early reflections ---------------------------------------------------------
  const zoneTime = venue.zones.length ? 0.95 : 0;
  const nEarly = Math.ceil(SR * Math.max(venue.mixing * 2.2 + 0.04, zoneTime));
  const early = [stereo(nEarly), stereo(nEarly)];
  const w = venue.walls;
  const O = venue.maxOrder;
  const y0 = W / 2;
  for (let s = 0; s < 2; s++) {
    const src: Vec3 = [pa[s][0], pa[s][1] + y0, pa[s][2]];
    const lis: Vec3 = [ear[0], ear[1] + y0 * 1.02, ear[2]];
    for (let qx = 0; qx < 2; qx++)
      for (let qy = 0; qy < 2; qy++)
        for (let qz = 0; qz < 2; qz++)
          for (let mx = -O; mx <= O; mx++)
            for (let my = -O; my <= O; my++)
              for (let mz = -O; mz <= O; mz++) {
                const hits = [Math.abs(mx - qx), Math.abs(mx), Math.abs(my - qy), Math.abs(my), Math.abs(mz - qz), Math.abs(mz)];
                const order = hits.reduce((a, b) => a + b, 0);
                if (order === 0 || order > O) continue;
                const surf = [w.stage, w.rear, w.left, w.right, w.floor, w.ceiling];
                if (surf.some((k, i) => hits[i] > 0 && k.absorb[4] >= 1)) continue;
                const img: Vec3 = [
                  (1 - 2 * qx) * src[0] + 2 * mx * L,
                  (1 - 2 * qy) * src[1] + 2 * my * W,
                  (1 - 2 * qz) * src[2] + 2 * mz * HT,
                ];
                const v = sub3(img, lis);
                const d = len(v);
                const delay = samples(d);
                if (delay < 0 || delay > nEarly - N) continue;
                const axis: Vec3 = [axes[s][0] * (1 - 2 * qx), axes[s][1] * (1 - 2 * qy), axes[s][2] * (1 - 2 * qz)];
                const back: Vec3 = [-v[0], -v[1], -v[2]];
                let spec = 1;
                for (let i = 0; i < 6; i++) spec *= Math.pow(1 - surf[i].scatter, hits[i]);
                for (let b = 0; b < 9; b++) {
                  let e = 1;
                  for (let i = 0; i < 6; i++) if (hits[i]) e *= Math.pow(1 - surf[i].absorb[b], hits[i]);
                  bands[b] = comp[b] - AIR_DB_PER_M[b] * d + directivityDb(axis, back, b) + 10 * Math.log10(e) + venue.lateShape[b] * 0.35;
                }
                const g = ((unit * ref) / d) * roomScale;
                const head = toHead(v);
                writer.add(early[s], delay, g * Math.sqrt(spec), bands, head);
                // The scattered share smears the reflection, which prevents comb filtering.
                const parts = order === 1 ? 9 : order === 2 ? 5 : 3;
                const spread = (0.0025 + 0.0012 * Math.sqrt(L * W) * 0.12) * order;
                const gs = g * Math.sqrt((1 - spec) / parts);
                for (let p = 0; p < parts; p++) {
                  const extra = -Math.log(1 - random() * 0.98) * spread * SR;
                  writer.add(early[s], delay + 12 + extra, gs * (random() < 0.5 ? -1 : 1), bands, jitter(head, 0.22, random));
                }
              }
  }
  // People all around scatter the sound. This keeps the stage outside the head even outdoors.
  for (let i = 0; i < 44; i++) {
    const phi = random() * 2 * Math.PI;
    const r = 0.9 + 7 * random() ** 1.3;
    const body: Vec3 = [ear[0] + r * Math.cos(phi), ear[1] + r * Math.sin(phi), ear[2] - 0.1 - 0.4 * random()];
    if (body[0] < venue.pa.x + 1) continue;
    const toEar = sub3(body, ear);
    const head = toHead(toEar);
    const sign = random() < 0.5 ? -1 : 1;
    for (let s = 0; s < 2; s++) {
      const d1 = len(sub3(body, pa[s]));
      const path = d1 + len(toEar);
      for (let b = 0; b < 9; b++) bands[b] = comp[b] - AIR_DB_PER_M[b] * path + [-14, -10, -5, -2, 0, 0, -1, -3, -6][b];
      writer.add(early[s], Math.max(0, samples(path)), (sign * unit * roomScale * (ref / d1) * 0.17) / Math.max(1, len(toEar)), bands, head);
    }
  }
  for (const zone of venue.zones) {
    for (let i = 0; i < zone.points; i++) {
      const { p, n } = zone.sample((i + random()) / zone.points, random(), random());
      const toEar = sub3(p, ear);
      const d2 = Math.max(4, len(toEar));
      const cosOut = Math.max(0.08, -(n[0] * toEar[0] + n[1] * toEar[1] + n[2] * toEar[2]) / d2);
      const sign = random() < 0.5 ? -1 : 1;
      const head = toHead(toEar);
      for (let s = 0; s < 2; s++) {
        const v = sub3(p, pa[s]);
        const d1 = Math.max(4, len(v));
        const cosIn = Math.max(0.08, -(n[0] * v[0] + n[1] * v[1] + n[2] * v[2]) / d1);
        const delay = samples(d1 + d2);
        if (delay < 0 || delay > nEarly - N) continue;
        for (let b = 0; b < 9; b++)
          bands[b] =
            comp[b] -
            AIR_DB_PER_M[b] * (d1 + d2) +
            directivityDb(axes[s], v, b) +
            10 * Math.log10(1.0001 - zone.absorb[b]) +
            venue.lateShape[b] * 0.5;
        const g = db(venue.zoneTrim) * unit * ref * Math.sqrt(((zone.area / zone.points) * cosIn * cosOut) / Math.PI) / (d1 * d2);
        writer.add(early[s], delay, g * sign * roomScale, bands, head);
      }
    }
  }
  for (const ch of early) for (const e of ch) fadeEnd(e, 0.02 * SR);

  // --- Late reverb ----------------------------------------------------------------
  const volume = L * W * HT;
  const rtMax = Math.max(...venue.rt.slice(2, 6));
  const nLate = Math.ceil(SR * clamp(rtMax * 0.98 + 0.05, 0.6, 3.2));
  const late = [stereo(nLate), stereo(nLate)];
  const energy = venue.rt.map((t, b) => {
    // Barron's theory: the room share drops slightly with distance.
    const e = ((312 * t) / volume) * Math.exp((-0.04 * ref) / t) / Q[b];
    return 10 * Math.log10(e * ref * ref) + venue.lateTrim + venue.lateShape[b] + comp[b];
  });
  // At first more energy arrives from the front, later evenly from everywhere.
  const stages = speaker
    ? null
    : [
        hrtf.diffuse((d) => Math.max(0.12, 0.55 + 0.45 * d[0]) * (d[2] < -0.3 ? 0.35 : 1)),
        hrtf.diffuse((d) => (d[2] < -0.3 ? 0.4 : 1)),
      ];
  const fft = new FFT(N);
  const hop = N / 2;
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sin((Math.PI * (i + 0.5)) / N);
  const eDb = new Float64Array(H);
  const rate = new Float64Array(H);
  for (let k = 0; k < H; k++) {
    const f = (k * SR) / N;
    const t = bandAt(venue.rt, f);
    // Energy per sample for white noise with exponential decay
    eDb[k] = 0.5 * (bandAt(energy, f) * 0.2302585 + Math.log((13.8155 / t / SR) * N));
    rate[k] = 6.9078 / t;
  }
  eDb[0] = -30;
  const noise = rng(0xbeef + cfg.venue.length * 977 + venue.room[0]);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const re2 = new Float64Array(N);
  const im2 = new Float64Array(N);
  for (let s = 0; s < 2; s++) {
    for (let start = -hop; start < nLate; start += hop) {
      const t = (start + hop) / SR;
      const ramp = smoothstep(venue.mixing * 0.12, venue.mixing, t);
      const lateMix = clamp(t / (venue.mixing * 3), 0, 1);
      if (ramp <= 0) continue;
      for (let k = 1; k < N / 2; k++) {
        const m = unit * roomScale * ramp * Math.exp(eDb[k] - rate[k] * t) * Math.SQRT1_2;
        const r1 = gauss(noise) * m;
        const i1 = gauss(noise) * m;
        const r2 = gauss(noise) * m;
        const i2 = gauss(noise) * m;
        let a = 1;
        let br = 0.15;
        let bi = 0;
        let c = 0.988;
        if (stages) {
          const p = stages[0];
          const q = stages[1];
          a = p.a[k] + (q.a[k] - p.a[k]) * lateMix;
          br = p.bRe[k] + (q.bRe[k] - p.bRe[k]) * lateMix;
          bi = p.bIm[k] + (q.bIm[k] - p.bIm[k]) * lateMix;
          c = p.c[k] + (q.c[k] - p.c[k]) * lateMix;
        }
        re[k] = a * r1;
        im[k] = a * i1;
        re2[k] = br * r1 - bi * i1 + c * r2;
        im2[k] = br * i1 + bi * r1 + c * i2;
        re[N - k] = re[k];
        im[N - k] = -im[k];
        re2[N - k] = re2[k];
        im2[N - k] = -im2[k];
      }
      re[0] = im[0] = re2[0] = im2[0] = re[hop] = im[hop] = re2[hop] = im2[hop] = 0;
      fft.inverse(re, im);
      fft.inverse(re2, im2);
      for (let i = Math.max(0, -start); i < N && start + i < nLate; i++) {
        late[s][0][start + i] += re[i] * win[i];
        late[s][1][start + i] += re2[i] * win[i];
      }
    }
    for (const e of late[s]) fadeEnd(e, 0.1 * SR);
  }

  // --- Subwoofer -------------------------------------------------------------------
  const nSub = Math.ceil(SR * Math.max(0.2, venue.sub.rt * 1.1));
  const sub = stereo(nSub);
  const g0 = db(pos.sub);
  for (const e of sub) e[IR_PRE] = g0;
  const subPos: Vec3 = [venue.pa.x, y0, 0.6];
  for (const [hit, img] of [
    [w.rear, [2 * L - subPos[0], y0, 0.6]],
    [w.left, [subPos[0], -y0, 0.6]],
    [w.right, [subPos[0], 3 * y0, 0.6]],
    [w.ceiling, [subPos[0], y0, 2 * HT - 0.6]],
  ] as [typeof w.rear, Vec3][]) {
    if (hit.absorb[4] >= 1) continue;
    const d = len(sub3(img, [ear[0], y0, ear[2]]));
    const at = Math.round(samples(d)) + IR_PRE;
    const a = g0 * venue.sub.reflect * Math.sqrt(1 - hit.absorb[0]) * (ref / d) * roomScale;
    for (const e of sub) if (at > 0 && at < nSub) e[at] += a;
  }
  const tailGain = db(venue.sub.tail) * g0 * roomScale * Math.sqrt(13.8155 / venue.sub.rt / SR);
  for (let i = Math.floor(0.012 * SR); i < nSub; i++) {
    const env = tailGain * Math.exp((-6.9078 * i) / SR / venue.sub.rt);
    const common = gauss(noise) * 0.94;
    sub[0][i] += env * (common + 0.34 * gauss(noise));
    sub[1][i] += env * (common + 0.34 * gauss(noise));
  }
  for (const e of sub) fadeEnd(e, 0.02 * SR);

  return {
    direct: [...direct[0], ...direct[1]],
    early: [...early[0], ...early[1]],
    late: [...late[0], ...late[1]],
    sub: [...sub],
    info: { distance: ref, directDelay: t0 / C },
  };
}

function fadeEnd(a: Float32Array, n: number): void {
  const m = Math.min(a.length, Math.floor(n));
  for (let i = 0; i < m; i++) a[a.length - 1 - i] *= i / m;
}
