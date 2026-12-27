/** Waveform with crowd intro and tail, also the slider for seeking. */
import type { SongAnalysis } from "../dsp/analysis";
import { clamp } from "../dsp/util";

const REST = "#77787c";

export function clock(t: number): string {
  const s = Math.max(0, Math.floor(Math.abs(t)));
  return `${t < 0 && s > 0 ? "−" : ""}${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export class Wave {
  private readonly canvas: HTMLCanvasElement;
  private data: SongAnalysis["wave"] | null = null;
  private duration = 1;
  private t = 0;
  private drag: number | null = null;
  private drawn = "";
  private colour = "#fff";
  /** Limits of the whole axis and of the side being heard. */
  private range: [number, number] = [0, 1];
  private active: [number, number] = [0, 1];

  constructor(
    private readonly box: HTMLElement,
    private readonly onSeek: (t: number) => void,
    current: () => number,
  ) {
    this.canvas = box.querySelector("canvas")!;
    new ResizeObserver(() => this.draw(true)).observe(box);
    const at = (e: PointerEvent): number => {
      const r = box.getBoundingClientRect();
      const [a, b] = this.range;
      return clamp(a + ((e.clientX - r.left) / r.width) * (b - a), ...this.active);
    };
    box.addEventListener("pointerdown", (e) => {
      if (e.button) return;
      box.setPointerCapture(e.pointerId);
      this.drag = at(e);
      this.draw();
    });
    box.addEventListener("pointermove", (e) => {
      if (this.drag === null) return;
      this.drag = at(e);
      this.draw();
    });
    box.addEventListener("pointerup", (e) => {
      if (this.drag === null) return;
      const t = at(e);
      this.drag = null;
      this.t = t;
      onSeek(t);
      this.draw();
    });
    box.addEventListener("pointercancel", () => {
      this.drag = null;
      this.draw();
    });
    box.addEventListener("keydown", (e) => {
      const step: Record<string, number> = { ArrowRight: 5, ArrowUp: 5, ArrowLeft: -5, ArrowDown: -5, PageUp: 30, PageDown: -30 };
      let t: number | null = null;
      if (e.key in step) t = current() + step[e.key];
      if (e.key === "Home") t = this.active[0];
      if (e.key === "End") t = this.active[1] - 5;
      if (t === null) return;
      e.preventDefault();
      e.stopPropagation();
      this.onSeek(clamp(t, ...this.active));
    });
  }

  setSong(a: SongAnalysis, duration: number, range: [number, number]): void {
    this.data = a.wave;
    this.duration = duration;
    this.range = range;
    this.draw(true);
  }

  setActive(range: [number, number]): void {
    this.active = range;
    this.box.ariaValueMin = String(Math.round(range[0]));
    this.box.ariaValueMax = String(Math.round(range[1]));
    this.draw(true);
  }

  setColour(c: string): void {
    this.colour = c;
    this.draw(true);
  }

  update(t: number): void {
    this.t = t;
    this.draw();
    const s = String(Math.round(t));
    if (this.box.ariaValueNow !== s) {
      this.box.ariaValueNow = s;
      this.box.ariaValueText = t < 0 ? "Before the show" : t > this.duration ? "After the last note" : `${clock(t)} of ${clock(this.duration)}`;
    }
  }

  /** While dragging the finger counts, otherwise playback. */
  get shown(): number {
    return this.drag ?? this.t;
  }

  private draw(force = false): void {
    const r = this.box.getBoundingClientRect();
    if (!this.data || !r.width) return;
    const dpr = Math.min(2, devicePixelRatio || 1);
    const w = Math.round(r.width * dpr);
    const h = Math.round(r.height * dpr);
    const [a, b] = this.range;
    const x0 = Math.round(((this.shown - a) / (b - a)) * w);
    const key = `${x0}|${w}|${h}`;
    if (!force && key === this.drawn) return;
    this.drawn = key;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    const g = this.canvas.getContext("2d")!;
    g.clearRect(0, 0, w, h);
    const { peak, rms } = this.data;
    const step = 3 * dpr;
    const bar = 2 * dpr;
    for (let x = 0; x + bar <= w; x += step) {
      const t = a + ((x + bar / 2) / w) * (b - a);
      let v = 0;
      if (t >= 0 && t < this.duration) {
        const i0 = Math.floor((t / this.duration) * peak.length);
        const i1 = Math.min(peak.length, Math.max(i0 + 1, Math.ceil(((t + ((b - a) * step) / w) / this.duration) * peak.length)));
        for (let i = i0; i < i1; i++) v = Math.max(v, 0.35 * peak[i] + 0.65 * rms[i]);
      }
      g.fillStyle = x < x0 ? this.colour : REST;
      g.globalAlpha = t >= this.active[0] && t <= this.active[1] ? 1 : 0.35;
      // Intro and tail: crowd only, drawn as dots
      const size = v ? Math.max(bar, v * h * 0.94) : bar;
      g.beginPath();
      g.roundRect(x, (h - size) / 2, bar, size, bar / 2);
      g.fill();
    }
    g.globalAlpha = 1;
    g.fillStyle = "#ffffff";
    g.beginPath();
    g.roundRect(clamp(x0 - dpr, 0, w - 2 * dpr), 0, 2 * dpr, h, dpr);
    g.fill();
  }
}
