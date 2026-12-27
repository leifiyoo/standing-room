/** The other side of the comparison: the file as it is. Black bars on a plain surface, no room. */
import { SR } from "../dsp/util";

const RATE = 40;

export class Flat {
  private readonly g: CanvasRenderingContext2D;
  private bars: Float32Array;
  private t = 0;
  private drawn = "";

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.g = canvas.getContext("2d")!;
    // Before a song is loaded: a plain four-to-the-bar pattern as a stand-in
    this.bars = Float32Array.from({ length: RATE * 12 }, (_, i) => {
      const beat = i % 20;
      return 0.16 + 0.74 * Math.exp(-beat / 4.5) * (i % 40 < 20 ? 1 : 0.72) + 0.1 * Math.abs(Math.sin(i * 1.7)) + 0.08 * Math.abs(Math.sin(i * 0.61));
    });
    this.t = 5;
    new ResizeObserver(() => this.draw(true)).observe(canvas);
  }

  setSong(buffer: AudioBuffer): void {
    const x = buffer.getChannelData(0);
    const step = SR / RATE;
    this.bars = new Float32Array(Math.ceil(x.length / step));
    for (let i = 0; i < this.bars.length; i++) {
      let peak = 0;
      const end = Math.min(x.length, (i + 1) * step);
      for (let k = i * step; k < end; k += 3) peak = Math.max(peak, Math.abs(x[k]));
      this.bars[i] = peak;
    }
    this.draw(true);
  }

  show(t: number): void {
    this.t = t;
    this.draw();
  }

  private draw(force = false): void {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.round(r.width * dpr);
    const h = Math.round(r.height * dpr);
    const pitch = Math.max(8, r.width / 110) * dpr;
    const key = `${Math.round(this.t * RATE * pitch)}|${w}|${h}`;
    if (!force && key === this.drawn) return;
    this.drawn = key;
    if (this.canvas.width !== w || this.canvas.height !== h) [this.canvas.width, this.canvas.height] = [w, h];
    const g = this.g;
    g.clearRect(0, 0, w, h);
    const now = this.t * RATE;
    const first = Math.floor(now - w / 2 / pitch) - 1;
    for (let i = first; i < now + w / 2 / pitch + 1; i++) {
      const x = w / 2 + (i - now) * pitch;
      const size = Math.max(pitch * 0.5, (this.bars[i] ?? 0) * h * 0.72);
      g.fillStyle = "#111112";
      g.globalAlpha = i <= now ? 1 : 0.38;
      g.fillRect(x, (h - size) / 2, pitch * 0.5, size);
    }
    g.globalAlpha = 1;
  }
}
