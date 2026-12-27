/**
 * Loudness matching for the A/B comparison. Instead of rendering the song, a few excerpts
 * run through the PA stage, then the effect of the room is applied in the frequency domain
 * and measured with K-weighting. This takes about a second and runs in workers.
 */
import { FFT } from "./fft";
import { PaCore, type PaSettings } from "./pa";
import type { RoomIr } from "./room";
import { SR } from "./util";

export const MATCH_LEN = 131072;
const WARM = 24000;
export const MATCH_LEAD = WARM / SR;
const N = MATCH_LEN;
const H = N / 2 + 1;

type Spec = [Float64Array, Float64Array];

export interface Excerpt {
  /** Starts MATCH_LEAD seconds before the measurement, length WARM + MATCH_LEN. */
  l: Float32Array;
  r: Float32Array;
}

const fft = new FFT(N);

/** Spectrum of a signal. Longer impulse responses fold in, which equals the settled state. */
function spectrum(x: Float32Array): Spec {
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  for (let i = 0; i < x.length; i++) re[i & (N - 1)] += x[i];
  fft.forward(re, im);
  return [re.slice(0, H), im.slice(0, H)];
}

const weight = ((): Float64Array => {
  const w = new Float64Array(H);
  const mag2 = (b: number[], a: number[], om: number): number => {
    const c1 = Math.cos(om);
    const s1 = Math.sin(om);
    const c2 = Math.cos(2 * om);
    const s2 = Math.sin(2 * om);
    const n = (b[0] + b[1] * c1 + b[2] * c2) ** 2 + (b[1] * s1 + b[2] * s2) ** 2;
    const d = (1 + a[0] * c1 + a[1] * c2) ** 2 + (a[0] * s1 + a[1] * s2) ** 2;
    return n / d;
  };
  for (let k = 0; k < H; k++) {
    const om = (2 * Math.PI * k) / N;
    w[k] =
      mag2([1.53512485958697, -2.69169618940638, 1.19839281085285], [-1.69065929318241, 0.73248077421585], om) *
      mag2([1, -2, 1], [-1.99004745483398, 0.99007225036621], om);
  }
  return w;
})();

export class RoomSpectra {
  readonly direct: Spec[];
  readonly early: Spec[];
  readonly late: Spec[];
  readonly sub: Spec[];
  constructor(ir: RoomIr) {
    this.direct = ir.direct.map(spectrum);
    this.early = ir.early.map(spectrum);
    this.late = ir.late.map(spectrum);
    this.sub = ir.sub.map(spectrum);
  }
}

/** Weighted energy of original and live path, summed over the excerpts. */
export function measureMatch(excerpts: Excerpt[], room: RoomSpectra, pa: PaSettings, early: number, late: number): [number, number] {
  let live = 0;
  let orig = 0;
  for (const x of excerpts) {
    const n = x.l.length;
    const out = Array.from({ length: 5 }, () => new Float32Array(n));
    const core = new PaCore(pa);
    for (let i = 0; i < n; i += 4096) {
      const m = Math.min(4096, n - i);
      const v = out.map((o) => o.subarray(i, i + m));
      core.process(x.l.subarray(i, i + m), x.r.subarray(i, i + m), [v[0], v[1]], [v[2], v[3]], v[4], m, 0);
    }
    const [rl, rr, dl, dr, sb] = out.map((o) => spectrum(o.subarray(WARM)));
    const ol = spectrum(x.l.subarray(WARM));
    const or = spectrum(x.r.subarray(WARM));
    for (let k = 1; k < H; k++) {
      const w = weight[k];
      orig += w * (ol[0][k] ** 2 + ol[1][k] ** 2 + or[0][k] ** 2 + or[1][k] ** 2);
      for (let e = 0; e < 2; e++) {
        let re = 0;
        let im = 0;
        const add = (s: Spec, hr: number, hi: number): void => {
          re += s[0][k] * hr - s[1][k] * hi;
          im += s[0][k] * hi + s[1][k] * hr;
        };
        const a = room.early;
        const b = room.late;
        add(dl, room.direct[e][0][k], room.direct[e][1][k]);
        add(dr, room.direct[2 + e][0][k], room.direct[2 + e][1][k]);
        add(rl, a[e][0][k] * early + b[e][0][k] * late, a[e][1][k] * early + b[e][1][k] * late);
        add(rr, a[2 + e][0][k] * early + b[2 + e][0][k] * late, a[2 + e][1][k] * early + b[2 + e][1][k] * late);
        add(sb, room.sub[e][0][k], room.sub[e][1][k]);
        live += w * (re * re + im * im);
      }
    }
  }
  return [orig, live];
}
