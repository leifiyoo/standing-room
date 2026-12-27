/** Look-ahead true-peak limiter, both channels linked. */
import { coefTable } from "./oversample";
import { db, lerp, SR } from "./util";

const LOOK = 240; // 5 ms
const FIR_DELAY = 6;

export class LimiterCore {
  static readonly LATENCY = LOOK + FIR_DELAY;
  /** Current gain reduction (linear), for display and measurement. */
  reduction = 1;
  private readonly ceiling: number;
  private readonly hist = [new Float64Array(32), new Float64Array(32)];
  private hp = 0;
  private readonly buf = [new Float64Array(512), new Float64Array(512)];
  private pos = 0;
  /** Sliding minimum as a deque. */
  private readonly dq = new Float64Array(512);
  private readonly dt = new Int32Array(512);
  private head = 0;
  private tail = 0;
  private time = 0;
  private rel = 1;
  private slow = 1;
  private readonly box = new Float64Array(LOOK).fill(1);
  private boxSum = LOOK;
  private bp = 0;

  constructor(ceilingDb = -1.2) {
    this.ceiling = db(ceilingDb);
  }

  process(l: Float32Array, r: Float32Array, outL: Float32Array, outR: Float32Array, n: number): void {
    const relFast = Math.exp(-1 / (0.07 * SR));
    const relSlow = Math.exp(-1 / (0.45 * SR));
    const io = [l, r];
    const T = coefTable;
    for (let i = 0; i < n; i++) {
      this.hp = (this.hp + 1) & 15;
      let peak = 0;
      for (let ch = 0; ch < 2; ch++) {
        let x = io[ch][i];
        if (!Number.isFinite(x)) x = 0;
        const h = this.hist[ch];
        h[this.hp] = h[this.hp + 16] = x;
        this.buf[ch][this.pos] = x;
        const base = this.hp + 16;
        for (let p = 0; p < 4; p++) {
          let y = 0;
          for (let k = 0; k < 12; k++) y += T[p * 12 + k] * h[base - k];
          const a = Math.abs(y);
          if (a > peak) peak = a;
        }
      }
      const need = peak > this.ceiling ? this.ceiling / peak : 1;
      // Minimum over the look-ahead window
      while (this.tail !== this.head && this.dq[(this.tail - 1) & 511] >= need) this.tail = (this.tail - 1) & 511;
      this.dq[this.tail] = need;
      this.dt[this.tail] = this.time;
      this.tail = (this.tail + 1) & 511;
      while (this.time - this.dt[this.head] >= LOOK + 2) this.head = (this.head + 1) & 511;
      this.time = (this.time + 1) | 0;
      const min = this.dq[this.head];
      // Two release times: short peaks recover quickly, sustained level calmly
      this.slow = min < this.slow ? lerp(min, this.slow, 0.9995) : lerp(1, this.slow, relSlow);
      const goal = Math.min(1, Math.max(this.slow, min));
      this.rel = min < this.rel ? min : Math.min(min, lerp(goal, this.rel, relFast));
      this.boxSum += this.rel - this.box[this.bp];
      this.box[this.bp] = this.rel;
      this.bp = this.bp + 1 === LOOK ? 0 : this.bp + 1;
      if (this.bp === 0) {
        let s = 0;
        for (let k = 0; k < LOOK; k++) s += this.box[k];
        this.boxSum = s;
      }
      const g = Math.min(1, this.boxSum / LOOK);
      this.reduction = g;
      const d = (this.pos - LOOK - FIR_DELAY) & 511;
      outL[i] = this.buf[0][d] * g;
      outR[i] = this.buf[1][d] * g;
      this.pos = (this.pos + 1) & 511;
    }
  }
}
