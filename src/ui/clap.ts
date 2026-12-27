/** "Clap in a room": one real clap through the same room calculation the player uses. */
import type { RoomIr } from "../dsp/room";
import { db, SR } from "../dsp/util";

const SPAN = 1.2;
const FLOOR = -60;
const STEP = 0.004;

interface Echo {
  buffer: AudioBuffer;
  /** Level at the left ear per 4 ms, 0 dB = strongest arrival. */
  curve: Float32Array;
}

/** Sums both PA sides, early reflections and reverb into one stereo response. */
function respond(ir: RoomIr): Echo {
  const parts = [ir.direct, ir.early, ir.late];
  const n = Math.max(...parts.map((p) => p[0].length));
  const buffer = new AudioBuffer({ numberOfChannels: 2, length: n, sampleRate: SR });
  let power = 0;
  for (let ear = 0; ear < 2; ear++) {
    const out = buffer.getChannelData(ear);
    for (const p of parts) for (const side of [0, 2]) p[side + ear].forEach((v, i) => (out[i] += v));
    for (const v of out) power += v * v;
  }
  const g = 1 / Math.sqrt(power / 2 + 1e-12);
  const step = Math.round(STEP * SR);
  const curve = new Float32Array(Math.round(SPAN / STEP)).fill(FLOOR);
  const left = buffer.getChannelData(0);
  buffer.getChannelData(1).forEach((v, i, a) => (a[i] = v * g));
  left.forEach((v, i, a) => (a[i] = v * g));
  let top = 1e-12;
  const energy = curve.map((_, k) => {
    let e = 0;
    for (let i = k * step; i < Math.min(n, (k + 1) * step); i++) e += left[i] * left[i];
    top = Math.max(top, e);
    return e;
  });
  energy.forEach((e, k) => (curve[k] = Math.max(FLOOR, 10 * Math.log10(e / top + 1e-9))));
  return { buffer, curve };
}

export class ClapRoom {
  private ctx: AudioContext | null = null;
  private clap: Promise<AudioBuffer> | null = null;
  private echo: Echo | null = null;
  private from: Float32Array | null = null;
  private changed = 0;
  private started = -1;
  private raf = 0;
  private readonly g: CanvasRenderingContext2D;
  private readonly calm = matchMedia("(prefers-reduced-motion: reduce)");

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly url: string,
    private readonly colour: () => string,
  ) {
    this.g = canvas.getContext("2d")!;
    new ResizeObserver(() => this.draw()).observe(canvas);
  }

  show(ir: RoomIr): void {
    this.from = this.shape();
    this.echo = respond(ir);
    this.changed = performance.now();
    this.wake();
  }

  async play(): Promise<void> {
    const ctx = (this.ctx ??= new AudioContext({ sampleRate: SR }));
    await ctx.resume();
    this.clap ??= fetch(this.url)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`clap ${r.status}`))))
      .then((b) => ctx.decodeAudioData(b));
    this.clap.catch(() => (this.clap = null));
    const clap = await this.clap;
    if (!this.echo) return;
    const src = new AudioBufferSourceNode(ctx, { buffer: clap });
    const room = new ConvolverNode(ctx, { buffer: this.echo.buffer, disableNormalization: true });
    const gain = new GainNode(ctx, { gain: db(-7) });
    src.connect(room).connect(gain).connect(ctx.destination);
    const t = ctx.currentTime + 0.03;
    src.start(t);
    window.setTimeout(() => gain.disconnect(), (this.echo.buffer.duration + clap.duration + 0.5) * 1000);
    this.started = performance.now() + 30 + (ctx.outputLatency || 0) * 1000;
    this.wake();
  }

  /** The drawn curve, blended while the room changes. */
  private shape(): Float32Array | null {
    if (!this.echo) return null;
    const p = this.calm.matches ? 1 : Math.min(1, (performance.now() - this.changed) / 450);
    const e = 1 - (1 - p) ** 3;
    return this.from && e < 1 ? this.echo.curve.map((v, i) => this.from![i] + (v - this.from![i]) * e) : this.echo.curve;
  }

  private wake(): void {
    if (!this.raf) this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      this.draw();
      const now = performance.now();
      if (now - this.changed < 460 || (this.started > 0 && now - this.started < SPAN * 1000 + 60)) this.wake();
      else if (this.started > 0) {
        this.started = -1;
        this.draw();
      }
    });
  }

  private draw(): void {
    const r = this.canvas.getBoundingClientRect();
    if (!r.width) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.round(r.width * dpr);
    const h = Math.round(r.height * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) [this.canvas.width, this.canvas.height] = [w, h];
    const g = this.g;
    g.clearRect(0, 0, w, h);
    const base = h - 26 * dpr;
    g.font = `${13 * dpr}px "Instrument Sans", sans-serif`;
    g.textBaseline = "alphabetic";
    const ticks = r.width < 560 ? [0, 400, 800] : [0, 200, 400, 600, 800, 1000];
    for (const ms of ticks) {
      const x = (ms / 1000 / SPAN) * w;
      g.fillStyle = "#a4a5a9";
      g.fillText(ms ? `${ms} ms` : "0", x, h - 6 * dpr);
      g.fillStyle = "#3a3b3f";
      g.fillRect(x, base, dpr, 6 * dpr);
    }
    const curve = this.shape();
    if (!curve) return;
    const at = this.started > 0 ? (performance.now() - this.started) / 1000 / SPAN : 2;
    const pitch = Math.max(5 * dpr, w / 200);
    const n = Math.floor(w / pitch);
    for (let i = 0; i < n; i++) {
      const a = Math.floor((i / n) * curve.length);
      const b = Math.max(a + 1, Math.floor(((i + 1) / n) * curve.length));
      let v = FLOOR;
      for (let k = a; k < b; k++) v = Math.max(v, curve[k]);
      const size = Math.max(2 * dpr, (1 - v / FLOOR) * (base - 4 * dpr));
      g.fillStyle = i / n <= at ? this.colour() : "#4a4b50";
      g.fillRect(i * pitch, base - size, pitch * 0.6, size);
    }
  }
}
