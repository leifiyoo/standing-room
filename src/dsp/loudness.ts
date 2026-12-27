import { coefTable } from "./oversample";
import { SR } from "./util";

/** K-weighting according to ITU-R BS.1770 for 48 kHz. */
class KFilter {
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;
  private u1 = 0;
  private u2 = 0;
  run(x: number): number {
    const y =
      1.53512485958697 * x - 2.69169618940638 * this.x1 + 1.19839281085285 * this.x2 + 1.69065929318241 * this.y1 - 0.73248077421585 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    const u = y - 2 * this.y1 + this.y2 + 1.99004745483398 * this.u1 - 0.99007225036621 * this.u2;
    this.y2 = this.y1;
    this.y1 = y;
    this.u2 = this.u1;
    this.u1 = u;
    return u;
  }
}

/** Loudness, short-term curve and true peak, fed in blocks. */
export class Loudness {
  /** Energy per 100 ms. */
  readonly blocks: number[] = [];
  peak = 0;
  private readonly k = [new KFilter(), new KFilter()];
  private acc = 0;
  private n = 0;
  private readonly hist = [new Float64Array(24), new Float64Array(24)];
  private hp = 0;

  push(l: Float32Array, r: Float32Array, truePeak = true): void {
    const T = coefTable;
    const io = [l, r];
    const [h0, h1] = this.hist;
    for (let i = 0; i < l.length; i++) {
      const a = this.k[0].run(l[i]);
      const b = this.k[1].run(r[i]);
      this.acc += a * a + b * b;
      if (++this.n === SR / 10) {
        this.blocks.push(this.acc / this.n);
        this.acc = 0;
        this.n = 0;
      }
      if (!truePeak) continue;
      this.hp = this.hp === 11 ? 0 : this.hp + 1;
      h0[this.hp] = h0[this.hp + 12] = l[i];
      h1[this.hp] = h1[this.hp + 12] = r[i];
      // Only compute in-between values where they can exceed the current peak
      const m = Math.max(Math.abs(io[0][i]), Math.abs(io[1][i]));
      if (m * 1.6 < this.peak) continue;
      if (m > this.peak) this.peak = m;
      const base = this.hp + 12;
      for (const h of this.hist)
        for (let p = 1; p < 4; p++) {
          let y = 0;
          for (let k = 0; k < 12; k++) y += T[p * 12 + k] * h[base - k];
          y = Math.abs(y);
          if (y > this.peak) this.peak = y;
        }
    }
  }

  /** Integrated loudness in LUFS with absolute and relative gate. */
  integrated(): number {
    return gated(this.blocks);
  }
}

export const lufs = (e: number): number => -0.691 + 10 * Math.log10(Math.max(e, 1e-12));

export function gated(b: number[]): number {
  const w: number[] = [];
  for (let i = 0; i + 4 <= b.length; i++) w.push((b[i] + b[i + 1] + b[i + 2] + b[i + 3]) / 4);
  if (!w.length && b.length) w.push(b.reduce((x, y) => x + y, 0) / b.length);
  const mean = (a: number[]): number => a.reduce((x, y) => x + y, 0) / a.length;
  const abs = w.filter((e) => lufs(e) > -70);
  if (!abs.length) return -70;
  const gate = lufs(mean(abs)) - 10;
  return lufs(mean(abs.filter((e) => lufs(e) > gate)));
}
