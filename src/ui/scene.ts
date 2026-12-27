/**
 * The view from the crowd, drawn from the same measurements the sound is computed with: room,
 * speaker height and listener distance. The stage lights follow the music slowly.
 */
import { clamp, lerp, rng, smoothstep } from "../dsp/util";
import { GELS } from "./gels";
import { listenerX, VENUES, type PositionId, type VenueId } from "../dsp/venues";

interface View {
  venue: VenueId;
  position: PositionId;
  distance: number;
}
interface Cam {
  x: number;
  z: number;
}
type P = [number, number];

const BLACK = "#0b0b0c";

const OPEN: Partial<Record<VenueId, true>> = { stadium: true, festival: true };

export class StageScene {
  private readonly g: CanvasRenderingContext2D;
  private readonly back = document.createElement("canvas");
  private readonly front = document.createElement("canvas");
  private view: View;
  private cam: Cam;
  private from: Cam;
  private moved = 0;
  private w = 0;
  private h = 0;
  private dpr = 1;
  private stale = true;
  private bass = 0;
  private mid = 0;
  /** House light while the venue changes: 1 = on, 0 = dark. */
  private house = 1;
  private next: View | null = null;
  private last = 0;
  private raf = 0;
  private sway = 0;
  private readonly calm = matchMedia("(prefers-reduced-motion: reduce)");

  constructor(
    private readonly canvas: HTMLCanvasElement,
    view: View,
    private readonly energy: () => [number, number],
    private readonly playing: () => boolean,
  ) {
    this.g = canvas.getContext("2d")!;
    this.view = view;
    this.cam = this.camera(view);
    this.from = this.cam;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.calm.addEventListener("change", () => this.wake());
    this.resize();
  }

  show(view: View): void {
    if (view.venue !== (this.next ?? this.view).venue) {
      // Lights off, rebuild, lights on
      this.next = view;
      if (this.calm.matches) this.swap();
    } else if (this.next) this.next = view;
    else {
      this.from = this.cam;
      this.view = view;
      this.moved = this.calm.matches ? 1 : 0;
      if (this.calm.matches) this.cam = this.camera(view);
    }
    this.stale = true;
    this.wake();
  }

  private swap(): void {
    this.view = this.next!;
    this.next = null;
    this.cam = this.from = this.camera(this.view);
    this.moved = 1;
    this.stale = true;
  }

  private camera(v: View): Cam {
    const p = VENUES[v.venue].positions[v.position];
    return { x: listenerX(VENUES[v.venue], v.position, v.distance), z: Math.max(p.z, 1.65) + 0.1 };
  }

  private resize(): void {
    const r = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(devicePixelRatio || 1, 2);
    this.w = Math.max(1, Math.round(r.width));
    this.h = Math.max(1, Math.round(r.height));
    for (const c of [this.canvas, this.back, this.front]) {
      c.width = Math.round(this.w * this.dpr);
      c.height = Math.round(this.h * this.dpr);
    }
    this.stale = true;
    this.draw();
  }

  /** Starts the frame loop. It stops by itself once nothing moves any more. */
  wake(): void {
    if (!this.raf) this.raf = requestAnimationFrame((t) => this.frame(t));
  }

  private frame(t: number): void {
    this.raf = 0;
    const dt = Math.min(0.1, (t - this.last) / 1000 || 0.016);
    // 30 frames per second are enough for the lights and leave computing time to the sound
    if (t - this.last < 30) return this.wake();
    this.last = t;
    const still = this.calm.matches;
    const [b, m] = still ? [0.65, 0.4] : this.energy();
    // Slow enough never to flash: about 0.2 s up, one second down
    const follow = (now: number, to: number): number => now + (to - now) * (1 - Math.exp(-dt / (to > now ? 0.22 : 0.9)));
    const [toBass, toMid] = [smoothstep(0.35, 0.95, b), smoothstep(0.15, 0.7, m)];
    this.bass = follow(this.bass, toBass);
    this.mid = follow(this.mid, toMid);
    const settling = Math.abs(toBass - this.bass) + Math.abs(toMid - this.mid) > 0.01;
    if (!still) this.sway += dt * (this.playing() ? 1 : 0.25);
    if (this.next) {
      this.house -= dt / 0.22;
      if (this.house <= 0) {
        this.house = 0;
        this.swap();
      }
    } else if (this.house < 1) this.house = Math.min(1, this.house + dt / 0.6);
    if (this.moved < 1) {
      this.moved = Math.min(1, this.moved + dt / 0.9);
      const e = 1 - Math.pow(1 - this.moved, 3);
      const to = this.camera(this.view);
      this.cam = { x: Math.exp(lerp(Math.log(this.from.x), Math.log(to.x), e)), z: lerp(this.from.z, to.z, e) };
      this.stale = true;
    }
    this.draw();
    if ((this.playing() && !still) || this.moved < 1 || this.next || this.house < 1 || settling) this.wake();
  }

  // --- Drawing -----------------------------------------------------------------------

  private get focal(): number {
    return Math.max(this.w * 0.62, this.h * 0.95);
  }
  private get horizon(): number {
    // From the balcony you look down, so the hall moves into view
    return this.h * (this.cam.z > 3 ? lerp(0.66, 0.5, smoothstep(3, 5, this.cam.z)) : 0.66);
  }
  /** Projection: x = distance from the stage, y = across, z = height. */
  private at(x: number, y: number, z: number): P {
    const d = Math.max(0.35, this.cam.x - x);
    const f = this.focal / d;
    return [this.w / 2 + y * f, this.horizon - (z - this.cam.z) * f];
  }

  private draw(): void {
    if (this.stale) {
      this.paint(this.back, (g) => this.room(g));
      this.paint(this.front, (g) => this.crowd(g));
      this.stale = false;
    }
    const g = this.g;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalCompositeOperation = "source-over";
    g.globalAlpha = 1;
    g.drawImage(this.back, 0, 0);
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.globalCompositeOperation = "lighter";
    this.beams(g);
    g.globalCompositeOperation = "source-over";
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.drawImage(this.front, 0, 0);
    if (this.house < 1) {
      g.globalAlpha = 1 - this.house;
      g.fillStyle = BLACK;
      g.fillRect(0, 0, this.canvas.width, this.canvas.height);
      g.globalAlpha = 1;
    }
  }

  private paint(c: HTMLCanvasElement, f: (g: CanvasRenderingContext2D) => void): void {
    const g = c.getContext("2d")!;
    g.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    g.clearRect(0, 0, this.w, this.h);
    f(g);
  }

  /** A dark surface that picks up `k` of the light. */
  private shade(k: number, floor = 10): string {
    return `rgb(${GELS[this.view.venue].rgb.map((c) => Math.round(floor + (c - floor) * k)).join(", ")})`;
  }
  private get light(): string {
    return GELS[this.view.venue].rgb.join(", ");
  }

  private poly(g: CanvasRenderingContext2D, pts: P[], fill: string | CanvasGradient): void {
    g.beginPath();
    pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
    g.closePath();
    g.fillStyle = fill;
    g.fill();
  }

  private get stage(): { half: number; deck: number; top: number; deep: number } {
    const v = VENUES[this.view.venue];
    const s = clamp(v.pa.y / 8, 0.36, 2);
    return { half: v.pa.y * 0.86, deck: lerp(0.7, 2, clamp(s, 0, 1)), top: v.pa.z + 1.2 * s, deep: 9 * s };
  }

  private room(g: CanvasRenderingContext2D): void {
    const { w, h } = this;
    const v = VENUES[this.view.venue];
    const st = this.stage;
    const open = OPEN[this.view.venue];
    g.fillStyle = BLACK;
    g.fillRect(0, 0, w, h);
    const near = this.cam.x - 0.8;

    if (open) {
      // Last light in the sky behind the stage
      const sky = g.createLinearGradient(0, 0, 0, this.horizon);
      sky.addColorStop(0, BLACK);
      sky.addColorStop(0.55, this.shade(0.06));
      sky.addColorStop(1, this.shade(this.view.venue === "festival" ? 0.24 : 0.12));
      g.fillStyle = sky;
      g.fillRect(0, 0, w, this.horizon);
      const r = rng(5);
      g.fillStyle = "#d6d8dc";
      for (let i = 0; i < 46; i++) {
        g.globalAlpha = 0.1 + 0.3 * r();
        const s = 0.5 + r() * 0.7;
        g.fillRect(r() * w, r() * this.horizon * 0.6, s, s);
      }
      g.globalAlpha = 1;
      if (this.view.venue === "festival") {
        // Trees behind the stage
        g.beginPath();
        g.moveTo(0, this.horizon);
        for (let x = 0; x <= w; x += 6) g.lineTo(x, this.at(-70, 0, 7 + 2.4 * Math.sin(x * 0.021) + 1.3 * Math.sin(x * 0.083 + 1) + r() * 1.1)[1]);
        g.lineTo(w, this.horizon);
        g.fillStyle = "#0c0c0d";
        g.fill();
      }
    } else {
      const [, W, H] = v.room;
      // Walls and ceiling, grazed by the light towards the stage
      const quad = (a: P, b: P, c: P, d: P, lit: number): void => {
        // End the gradient at the edge of the picture, otherwise a close wall looks evenly bright
        const f = g.createLinearGradient(a[0], 0, clamp(b[0], -0.05 * w, 1.05 * w), 0);
        f.addColorStop(0, `rgba(${this.light}, ${lit})`);
        f.addColorStop(0.35, `rgba(${this.light}, ${lit * 0.4})`);
        f.addColorStop(1, `rgba(${this.light}, 0)`);
        this.poly(g, [a, b, c, d], f);
      };
      for (const s of [-1, 1])
        quad(this.at(0, (s * W) / 2, 0), this.at(near, (s * W) / 2, 0), this.at(near, (s * W) / 2, H), this.at(0, (s * W) / 2, H), 0.13);
      const A = this.at(0, 0, H);
      const B = this.at(near, 0, H);
      const f = g.createLinearGradient(A[0], A[1], A[0], Math.min(B[1], A[1] - 1));
      f.addColorStop(0, `rgba(${this.light}, .08)`);
      f.addColorStop(1, `rgba(${this.light}, 0)`);
      this.poly(g, [this.at(0, -W / 2, H), this.at(0, W / 2, H), this.at(near, W / 2, H), this.at(near, -W / 2, H)], f);
      this.poly(g, [this.at(0, -W / 2, 0), this.at(0, W / 2, 0), this.at(0, W / 2, H), this.at(0, -W / 2, H)], this.shade(0.07));
      // Ceiling beams
      g.strokeStyle = `rgba(${this.light}, .1)`;
      const step = Math.max(2.4, v.room[0] / 9);
      for (let x = step; x < near; x += step) {
        g.lineWidth = clamp(this.focal / (this.cam.x - x) / 16, 0.5, 5);
        g.beginPath();
        g.moveTo(...this.at(x, -W / 2, H * 0.96));
        g.lineTo(...this.at(x, W / 2, H * 0.96));
        g.stroke();
      }
    }

    if (this.view.venue === "arena" || this.view.venue === "stadium") this.stands(g);

    // Floor with light spill
    const y0 = this.at(0, 0, 0)[1];
    const floor = g.createLinearGradient(0, y0, 0, h);
    floor.addColorStop(0, `rgba(${this.light}, .16)`);
    floor.addColorStop(0.4, `rgba(${this.light}, .03)`);
    floor.addColorStop(1, `rgba(${this.light}, 0)`);
    g.fillStyle = BLACK;
    g.fillRect(0, y0, w, h - y0);
    g.fillStyle = floor;
    g.fillRect(0, y0, w, h - y0);

    // Stage: back wall with glow, deck, roof
    const [lx, ty] = this.at(-st.deep, -st.half, st.top);
    const [rx, by] = this.at(-st.deep, st.half, st.deck);
    g.fillStyle = this.shade(0.08);
    g.fillRect(lx, ty, rx - lx, by - ty);
    const glow = g.createRadialGradient(w / 2, by, 0, w / 2, by, (rx - lx) * 0.6);
    glow.addColorStop(0, `rgba(${this.light}, .62)`);
    glow.addColorStop(0.45, `rgba(${this.light}, .2)`);
    glow.addColorStop(1, `rgba(${this.light}, 0)`);
    g.fillStyle = glow;
    g.fillRect(lx, ty, rx - lx, by - ty);
    this.poly(g, [this.at(-st.deep, -st.half, st.deck), this.at(-st.deep, st.half, st.deck), this.at(0, st.half, st.deck), this.at(0, -st.half, st.deck)], this.shade(0.27));
    this.poly(g, [this.at(0, -st.half, st.deck), this.at(0, st.half, st.deck), this.at(0, st.half, 0), this.at(0, -st.half, 0)], this.shade(0.05));
    this.band(g);
    // Truss and sides
    g.fillStyle = "#050506";
    const t0 = this.at(0, -st.half * 1.02, st.top + st.half * 0.09);
    const t1 = this.at(0, st.half * 1.02, st.top);
    g.fillRect(t0[0], t0[1], t1[0] - t0[0], t1[1] - t0[1]);
    for (const s of [-1, 1]) {
      const a = this.at(0, s * st.half * 1.02, st.top);
      const b = this.at(0, s * st.half * 0.95, 0);
      g.fillRect(Math.min(a[0], b[0]), a[1], Math.abs(a[0] - b[0]), b[1] - a[1]);
    }
    this.speakers(g);
  }

  /** Musicians as silhouettes against the light. */
  private band(g: CanvasRenderingContext2D): void {
    const st = this.stage;
    g.fillStyle = "#060607";
    const spots: [number, number, number][] = [[0.1, 0.86, 0], [-0.52, 0.55, 0.3], [0.5, 0.6, -0.3], [-0.04, 0.28, 0]];
    for (const [y, back, lean] of spots) {
      const x = -st.deep * back;
      const [cx, foot] = this.at(x, y * st.half, st.deck);
      const u = this.focal / (this.cam.x - x);
      const drum = back > 0.8;
      g.beginPath();
      if (drum) {
        const disc = (x: number, y: number, a: number, b: number, tilt = 0): void => {
          g.beginPath();
          g.ellipse(cx + x * u, foot - y * u, a * u, b * u, tilt, 0, 7);
          g.fill();
        };
        disc(0, 0.42, 0.32, 0.36);
        disc(-0.55, 0.62, 0.24, 0.2);
        disc(0.55, 0.6, 0.26, 0.24);
        disc(-0.22, 0.92, 0.2, 0.14);
        disc(0.2, 0.92, 0.2, 0.14);
        disc(-0.78, 1.28, 0.3, 0.03, -0.18);
        disc(0.78, 1.32, 0.32, 0.03, 0.2);
        disc(0, 1.1, 0.2, 0.32);
        disc(0, 1.5, 0.11, 0.14);
        continue;
      }
      g.moveTo(cx - 0.27 * u, foot);
      g.lineTo(cx - 0.2 * u, foot - 0.9 * u);
      g.lineTo(cx - 0.25 * u, foot - 1.42 * u);
      g.quadraticCurveTo(cx, foot - 1.58 * u, cx + 0.25 * u, foot - 1.42 * u);
      g.lineTo(cx + 0.2 * u, foot - 0.9 * u);
      g.lineTo(cx + 0.29 * u, foot);
      g.lineTo(cx + 0.12 * u, foot);
      g.lineTo(cx, foot - 0.75 * u);
      g.lineTo(cx - 0.1 * u, foot);
      g.closePath();
      g.fill();
      g.beginPath();
      g.ellipse(cx, foot - 1.66 * u, 0.115 * u, 0.14 * u, 0, 0, 7);
      g.fill();
      g.lineWidth = Math.max(0.6, 0.07 * u);
      g.strokeStyle = "#060607";
      g.beginPath();
      if (lean) {
        // Guitar neck
        g.moveTo(cx - lean * 0.9 * u, foot - 0.9 * u);
        g.lineTo(cx + lean * 2.5 * u, foot - 1.35 * u);
      } else {
        // Microphone stand
        g.moveTo(cx + 0.36 * u, foot);
        g.lineTo(cx + 0.36 * u, foot - 1.15 * u);
        g.lineTo(cx + 0.1 * u, foot - 1.52 * u);
      }
      g.stroke();
    }
  }

  /** The hanging line arrays, exactly where the sound comes from. */
  private speakers(g: CanvasRenderingContext2D): void {
    const v = VENUES[this.view.venue];
    const s = clamp(v.pa.y / 9, 0.4, 1.6);
    const n = v.id === "club" ? 3 : 9;
    for (const side of [-1, 1]) {
      let x = v.pa.x;
      let z = v.pa.z + (n / 2) * 0.36 * s;
      for (let i = 0; i < n; i++) {
        const c = 0.34 * s;
        const bend = (i / n) ** 2 * 0.24 * s;
        const [px, py] = this.at(x, side * v.pa.y, z);
        const u = this.focal / Math.max(0.35, this.cam.x - x);
        const bw = 1.25 * s * u;
        g.fillStyle = "#050506";
        g.fillRect(px - bw / 2, py, bw, c * u);
        g.fillStyle = `rgba(${this.light}, .2)`;
        g.fillRect(px - bw / 2, py, bw, Math.max(0.5, 0.03 * u * s));
        x -= bend * 0.5;
        z -= c * 1.06;
      }
      // Subwoofers in front of the stage
      const [qx, qy] = this.at(0.6, side * v.pa.y * 0.62, 0.55 * s + 0.2);
      const u = this.focal / Math.max(0.35, this.cam.x - 0.6);
      g.fillStyle = "#070708";
      g.fillRect(qx - 2.2 * s * u, qy, 4.4 * s * u, (0.55 * s + 0.2) * u);
    }
  }

  private stands(g: CanvasRenderingContext2D): void {
    const big = this.view.venue === "stadium";
    const r = rng(77);
    const y0 = big ? 50 : 23;
    const y1 = big ? 78 : 35;
    const z1 = big ? 30 : 17;
    const end = Math.min(this.cam.x - 2, big ? 150 : 84);
    const rows = 9;
    for (const s of [-1, 1]) {
      for (let i = 0; i < rows; i++) {
        const a = i / rows;
        const b = (i + 1) / rows;
        const Y = (t: number): number => s * lerp(y0, y1, t);
        const Z = (t: number): number => lerp(3, z1, t);
        const p0 = this.at(-6, Y(a), Z(a));
        const p1 = this.at(end, Y(a), Z(a));
        const f = g.createLinearGradient(p0[0], 0, p1[0], 0);
        const lit = i === 4 ? 0.05 : 0.17 - a * 0.09;
        f.addColorStop(0, `rgba(${this.light}, ${lit})`);
        f.addColorStop(0.5, `rgba(${this.light}, ${lit * 0.35})`);
        f.addColorStop(1, `rgba(${this.light}, .01)`);
        this.poly(g, [p0, p1, this.at(end, Y(b), Z(b * 0.985)), this.at(-6, Y(b), Z(b * 0.985))], f);
      }
      // A few phone lights on the stands
      g.fillStyle = "#ffffff";
      for (let i = 0; i < (big ? 130 : 80); i++) {
        const t = r();
        const [x, y] = this.at(lerp(-4, end, r() ** 1.6), s * lerp(y0, y1, t), lerp(3, z1, t) + 1.2);
        g.globalAlpha = 0.12 + 0.45 * r();
        g.beginPath();
        g.arc(x, y, 0.6 + r() * 0.6, 0, 7);
        g.fill();
      }
      g.globalAlpha = 1;
    }
  }

  /** Light cones from the truss into the crowd. */
  private beams(g: CanvasRenderingContext2D): void {
    const st = this.stage;
    const n = this.view.venue === "club" ? 5 : 9;
    const base = 0.1 + 0.17 * this.mid + 0.1 * this.bass;
    for (let i = 0; i < n; i++) {
      const u = n > 1 ? i / (n - 1) : 0.5;
      const k = u * 2 - 1;
      const [fx, fy] = this.at(-0.4, k * st.half * 0.9, st.top);
      const swing = Math.sin(this.sway * 0.23 + i * 0.9) * 0.16 + Math.sin(this.sway * 0.11 + i * 2.1) * 0.1;
      const len = Math.max(this.h * 0.75, this.focal * 0.5);
      const a = k * 0.62 + swing;
      const wide = 0.055 + 0.02 * (i % 3);
      const end = (d: number): P => [fx + Math.sin(a + d) * len, fy + Math.cos(a + d) * len * 0.92];
      const f = g.createRadialGradient(fx, fy, 0, fx, fy, len);
      const lvl = base * (0.75 + 0.25 * Math.sin(this.sway * 0.31 + i * 1.7));
      f.addColorStop(0, `rgba(${this.light}, ${lvl * 1.7})`);
      f.addColorStop(0.25, `rgba(${this.light}, ${lvl * 0.62})`);
      f.addColorStop(1, `rgba(${this.light}, 0)`);
      const half = clamp(this.focal / this.cam.x / 9, 0.6, 7);
      for (const m of [1, 0.45]) this.poly(g, [[fx - half * m, fy], end(-wide * m), end(wide * m), [fx + half * m, fy]], f);
      g.fillStyle = `rgba(255, 255, 255, ${0.5 + 0.4 * this.mid})`;
      g.beginPath();
      g.arc(fx, fy, half * 0.9, 0, 7);
      g.fill();
    }
    // Haze above the stage, breathes with the bass
    const [cx, cy] = this.at(-st.deep * 0.5, 0, st.deck + 1);
    const rad = Math.max(60, (st.half * 1.5 * this.focal) / this.cam.x);
    const haze = g.createRadialGradient(cx, cy, 0, cx, cy, rad);
    haze.addColorStop(0, `rgba(${this.light}, ${0.1 + 0.16 * this.bass})`);
    haze.addColorStop(1, `rgba(${this.light}, 0)`);
    g.fillStyle = haze;
    g.fillRect(cx - rad, cy - rad, rad * 2, rad * 2);
  }

  /** Heads and arms between listener and stage: lit far away, black up close. */
  private crowd(g: CanvasRenderingContext2D): void {
    const v = VENUES[this.view.venue];
    const r = rng(31 + v.name.length);
    const reach = this.cam.x - 2.2;
    const rows: number[] = [];
    for (let d = 1.15; d < Math.min(reach, 95); d *= d < 8 ? 1.24 : 1.13) rows.push(d);
    const raised = this.cam.z > 3;
    const half = OPEN[v.id] ? 90 : v.id === "arena" ? 22 : v.room[1] / 2 - 0.3;
    for (const d of rows.reverse()) {
      const x = this.cam.x - d;
      const u = this.focal / d;
      const span = Math.min(half, (this.w / 2 / u) * 1.08);
      const step = Math.max(0.52, 9 / u);
      const t = clamp(d / 34, 0, 1);
      g.fillStyle = this.shade(0.17 * t, 5);
      const rim = `rgba(${this.light}, ${0.34 * smoothstep(2, 9, d) * (1 - 0.6 * t)})`;
      for (let y = -span; y < span; y += step * (0.8 + 0.4 * r())) {
        const tall = 1.7 + (r() - 0.5) * 0.24;
        // On the balcony the rows in front sit lower
        const z = raised && d < 5 ? this.cam.z - 0.3 - d * 0.11 + (r() - 0.5) * 0.12 : tall;
        // Right in front of the eyes the view stays clear
        if (d < 3 && Math.abs(y) < (raised ? 0.2 : 0.5) + d * 0.12) {
          r();
          continue;
        }
        if (raised && d >= 5 && d < 9) continue;
        this.person(g, x, y + (r() - 0.5) * step * 0.4, z, u, r, rim, !raised && d > 2.6 && r() < 0.12);
      }
    }
    // Crowd barrier when standing at the very front
    if (reach < 14 && !raised) {
      const bx = Math.max(1.5, this.cam.x - 1.05);
      const [, y] = this.at(bx, 0, 1.12);
      const [, y2] = this.at(bx, 0, 1.04);
      g.fillStyle = "#060607";
      g.fillRect(0, y, this.w, this.h - y);
      g.fillStyle = `rgba(${this.light}, .3)`;
      g.fillRect(0, y, this.w, Math.max(1, (y2 - y) * 0.16));
    }
  }

  private person(g: CanvasRenderingContext2D, x: number, y: number, z: number, u: number, r: () => number, rim: string, arms: boolean): void {
    const [cx, top] = this.at(x, y, z);
    const hw = 0.1 * u;
    const hh = 0.135 * u;
    const lean = (r() - 0.5) * 0.05 * u;
    g.beginPath();
    g.ellipse(cx + lean, top + hh, hw, hh, 0, 0, 7);
    g.fill();
    g.beginPath();
    g.moveTo(cx - 0.27 * u, this.h);
    g.lineTo(cx - 0.25 * u, top + 0.44 * u);
    g.quadraticCurveTo(cx - 0.2 * u, top + 0.3 * u, cx - 0.06 * u, top + 0.27 * u);
    g.lineTo(cx + 0.06 * u, top + 0.27 * u);
    g.quadraticCurveTo(cx + 0.2 * u, top + 0.3 * u, cx + 0.25 * u, top + 0.44 * u);
    g.lineTo(cx + 0.27 * u, this.h);
    g.fill();
    if (arms) {
      g.strokeStyle = g.fillStyle;
      g.lineCap = "round";
      g.lineJoin = "round";
      const s = r() < 0.5 ? -1 : 1;
      const px = (x: number): number => cx + s * x * u;
      const py = (y: number): number => top + y * u;
      // Upper arm, forearm, hand with two or four fingers
      g.lineWidth = 0.1 * u;
      g.beginPath();
      g.moveTo(px(0.19), py(0.4));
      g.lineTo(px(0.29), py(0.12));
      g.stroke();
      g.lineWidth = 0.068 * u;
      g.beginPath();
      g.moveTo(px(0.29), py(0.12));
      g.lineTo(px(0.23), py(-0.16));
      g.stroke();
      g.lineWidth = 0.026 * u;
      const fingers = r() < 0.5 ? [-0.045, 0.045] : [-0.05, -0.018, 0.016, 0.05];
      g.beginPath();
      for (const f of fingers) {
        g.moveTo(px(0.225 + f * 0.7), py(-0.21));
        g.lineTo(px(0.22 + f * 1.25), py(-0.31 + Math.abs(f) * 0.5));
      }
      g.stroke();
      g.beginPath();
      g.ellipse(px(0.225), py(-0.2), 0.046 * u, 0.05 * u, 0, 0, 7);
      g.fill();
    }
    if (u > 6 && u < 260) {
      g.strokeStyle = rim;
      g.lineWidth = Math.max(0.5, 0.012 * u);
      g.beginPath();
      g.ellipse(cx + lean, top + hh, hw, hh, 0, Math.PI * 1.12, Math.PI * 1.88);
      g.stroke();
    }
  }
}
