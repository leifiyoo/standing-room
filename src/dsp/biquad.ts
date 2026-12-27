import { SR } from "./util";

/** Two-channel biquad in transposed direct form II. */
export class Biquad {
  b0 = 1;
  b1 = 0;
  b2 = 0;
  a1 = 0;
  a2 = 0;
  private readonly z = new Float64Array(4);

  set(kind: "low" | "high" | "peak" | "lowshelf" | "highshelf", f: number, q: number, gainDb = 0): this {
    const w = (2 * Math.PI * Math.min(f, SR * 0.49)) / SR;
    const c = Math.cos(w);
    const al = Math.sin(w) / (2 * q);
    const A = Math.pow(10, gainDb / 40);
    let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;
    if (kind === "low" || kind === "high") {
      const s = kind === "low" ? 1 - c : 1 + c;
      b0 = b2 = s / 2;
      b1 = kind === "low" ? s : -s;
      a0 = 1 + al;
      a1 = -2 * c;
      a2 = 1 - al;
    } else if (kind === "peak") {
      b0 = 1 + al * A;
      b1 = a1 = -2 * c;
      b2 = 1 - al * A;
      a0 = 1 + al / A;
      a2 = 1 - al / A;
    } else {
      const s = kind === "lowshelf" ? 1 : -1;
      const r = 2 * Math.sqrt(A) * al;
      b0 = A * (A + 1 - s * (A - 1) * c + r);
      b1 = 2 * s * A * (A - 1 - s * (A + 1) * c);
      b2 = A * (A + 1 - s * (A - 1) * c - r);
      a0 = A + 1 + s * (A - 1) * c + r;
      a1 = -2 * s * (A - 1 + s * (A + 1) * c);
      a2 = A + 1 + s * (A - 1) * c - r;
    }
    this.b0 = b0 / a0;
    this.b1 = b1 / a0;
    this.b2 = b2 / a0;
    this.a1 = a1 / a0;
    this.a2 = a2 / a0;
    return this;
  }

  run(x: number, ch: 0 | 1): number {
    const z = this.z;
    const i = ch * 2;
    const y = this.b0 * x + z[i];
    z[i] = this.b1 * x - this.a1 * y + z[i + 1];
    z[i + 1] = this.b2 * x - this.a2 * y;
    return y;
  }

  /** Prevents denormals and keeps the filter alive after broken input values. */
  clean(): void {
    for (let i = 0; i < 4; i++) {
      const v = this.z[i];
      if (!(Math.abs(v) > 1e-18) || !Number.isFinite(v)) this.z[i] = 0;
    }
  }
}
