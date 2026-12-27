/**
 * The complete signal path. The realtime preview (AudioContext) and the export
 * (OfflineAudioContext) both build exactly this graph. There is no second one.
 *
 *   Song -> PA (worklet) -> direct sound / early reflections / reverb / subwoofer
 *        -> + crowd -> true-peak limiter -> output
 */
import processorsUrl from "../worklets/processors.ts?worker&url";
import { CROWD_DIRS, crowdDirection } from "./crowd-space";
import type { Hrtf } from "./hrtf";
import { speakerGains, type OutputMode } from "./hrtf";
import { LimiterCore } from "./limiter";
import { PaCore, type PaSettings } from "./pa";
import { IR_PRE, type RoomIr } from "./room";
import { clamp, db, SR } from "./util";
import { VENUES, type PositionId, type Venue, type VenueId } from "./venues";

export interface Controls {
  venue: VenueId;
  position: PositionId;
  mode: OutputMode;
  /** Main sliders: bass in dB, room and crowd 0..1 (0.5 = default), distance −1..1. */
  bass: number;
  room: number;
  crowd: number;
  distance: number;
  /** Fine tuning. */
  treble: number;
  drive: number;
  width: number;
  early: number;
  wind: number;
  reactions: number;
  claps: number;
}

export const DEFAULTS = {
  bass: 0,
  room: 0.5,
  crowd: 0.5,
  distance: 0,
  treble: 0,
  drive: 1,
  width: 1,
  early: 0,
  wind: 1,
  reactions: 1,
  claps: 1,
} as const;

/** Delay of the live path against the original, so A/B stays in sync. */
export const LATENCY = (PaCore.LATENCY + IR_PRE + LimiterCore.LATENCY) / SR;

export const FADE = 0.35;

/** Slider 0..1 to dB: 0 = off, 0.5 = default, 1 = +max. */
export function sliderGain(v: number, maxDb: number): number {
  if (v <= 0.001) return 0;
  return v < 0.5 ? db((v - 0.5) * 2 * 26) * clamp(v * 8, 0, 1) : db((v - 0.5) * 2 * maxDb);
}

/** Levels for early reflections and reverb. The room slider affects the reverb twice as much. */
export function roomGains(c: Controls): [number, number] {
  const r = sliderGain(c.room, 7);
  return [Math.sqrt(r) * db(c.early), r];
}

export function paSettings(c: Controls, songGain: number): PaSettings {
  const venue = VENUES[c.venue];
  const pos = venue.positions[c.position];
  return {
    voice: venue.voice,
    input: songGain,
    width: clamp(pos.width * Math.pow(0.75, c.distance) * c.width, 0, 1.1),
    bass: c.bass,
    treble: c.treble,
    drive: c.drive,
    wind: venue.wind * c.wind * clamp(0.5 + pos.x / 80, 0.5, 1.4),
  };
}

/**
 * Earliest time that has certainly not been rendered yet. The browser renders ahead in
 * blocks; ramps starting at `currentTime` would partly be over already and would jump.
 */
export function soon(ctx: BaseAudioContext): number {
  return ctx.currentTime + (ctx instanceof OfflineAudioContext ? 0 : (ctx as AudioContext).baseLatency + 0.03);
}

const loaded = new WeakSet<BaseAudioContext>();
export async function loadProcessors(ctx: BaseAudioContext): Promise<void> {
  if (loaded.has(ctx)) return;
  await ctx.audioWorklet.addModule(processorsUrl);
  loaded.add(ctx);
}

function buffer(ctx: BaseAudioContext, ch: Float32Array[]): AudioBuffer {
  const b = ctx.createBuffer(ch.length, ch[0].length, SR);
  ch.forEach((d, i) => b.copyToChannel(d as Float32Array<ArrayBuffer>, i));
  return b;
}

function convolver(ctx: BaseAudioContext, ch: Float32Array[], inputs: number): ConvolverNode {
  const c = ctx.createConvolver();
  c.normalize = false;
  c.channelCountMode = "clamped-max";
  c.channelCount = inputs;
  c.buffer = buffer(ctx, ch);
  return c;
}

/** One complete seat in the room. During a change two of them run briefly and crossfade. */
class Seat {
  readonly direct: GainNode;
  readonly room: GainNode;
  readonly sub: GainNode;
  readonly crowd: GainNode;
  readonly out: GainNode;
  private readonly earlyGain: GainNode;
  private readonly lateGain: GainNode;
  private readonly nodes: AudioNode[] = [];

  constructor(
    private readonly ctx: BaseAudioContext,
    ir: RoomIr,
    early: number,
    late: number,
  ) {
    const gain = (v = 1): GainNode => {
      const g = ctx.createGain();
      g.gain.value = v;
      this.nodes.push(g);
      return g;
    };
    this.direct = gain();
    this.room = gain();
    this.sub = gain();
    this.crowd = gain();
    this.out = gain();
    this.earlyGain = gain(early);
    this.lateGain = gain(late);
    const d = convolver(ctx, ir.direct, 2);
    const e = convolver(ctx, ir.early, 2);
    const l = convolver(ctx, ir.late, 2);
    const s = convolver(ctx, ir.sub, 1);
    this.nodes.push(d, e, l, s);
    this.direct.connect(d).connect(this.out);
    this.room.connect(e).connect(this.earlyGain).connect(this.out);
    this.room.connect(l).connect(this.lateGain).connect(this.out);
    this.crowd.connect(l);
    this.sub.connect(s).connect(this.out);
  }

  /** Fades the running signal into the fresh convolvers, otherwise every reflection returns a switch-on click. */
  open(): void {
    const t = soon(this.ctx);
    for (const { gain } of [this.direct, this.room, this.sub, this.crowd]) {
      gain.value = 0;
      gain.setValueAtTime(0, t - 0.02);
      gain.linearRampToValueAtTime(1, t);
    }
  }

  mix(early: number, late: number, t: number): void {
    this.earlyGain.gain.setTargetAtTime(early, t, 0.04);
    this.lateGain.gain.setTargetAtTime(late, t, 0.04);
  }

  fade(from: number, to: number, t: number): void {
    const g = this.out.gain;
    g.cancelScheduledValues(t);
    g.setValueAtTime(from, t);
    g.linearRampToValueAtTime(to, t + FADE);
  }

  dispose(): void {
    for (const n of this.nodes) n.disconnect();
  }
}

/** Inputs for the crowd: a near, middle and far layer per direction. */
export type CrowdLayer = "near" | "mid" | "far";

export class LiveGraph {
  readonly input: GainNode;
  readonly output: AudioWorkletNode;
  readonly pa: AudioWorkletNode;
  readonly clock: AudioParam;
  /** Time-controlled crowd levels. */
  readonly bedLevel: GainNode;
  private readonly makeup: [GainNode, GainNode, GainNode];
  private readonly crowdOut: GainNode;
  private readonly crowdSend: GainNode;
  private readonly crowdTrim: GainNode;
  private readonly sendTrim: GainNode;
  private readonly layers: Record<CrowdLayer, GainNode[]> = { near: [], mid: [], far: [] };
  private readonly bedInputs: GainNode[] = [];
  private readonly ears: ConvolverNode[] = [];
  private readonly sum: GainNode;
  private seat: Seat | null = null;
  private old: { seat: Seat; until: number }[] = [];
  private mode: OutputMode | null = null;
  private controls: Controls;

  constructor(
    readonly ctx: BaseAudioContext,
    private readonly hrtf: Hrtf,
    controls: Controls,
    songGain: number,
  ) {
    this.controls = controls;
    const gain = (v = 1): GainNode => {
      const g = ctx.createGain();
      g.gain.value = v;
      return g;
    };
    this.input = gain();
    this.input.channelCount = 2;
    this.input.channelCountMode = "explicit";
    this.pa = new AudioWorkletNode(ctx, "standing-room-pa", {
      numberOfInputs: 1,
      numberOfOutputs: 3,
      outputChannelCount: [2, 2, 1],
      channelCount: 2,
      channelCountMode: "explicit",
      processorOptions: paSettings(controls, songGain),
    });
    this.clock = this.pa.parameters.get("clock")!;
    this.output = new AudioWorkletNode(ctx, "standing-room-limiter", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: "explicit",
    });
    this.sum = gain();
    this.sum.connect(this.output);
    this.makeup = [gain(), gain(), gain()];
    this.input.connect(this.pa);
    this.makeup.forEach((g, i) => this.pa.connect(g, i));

    // Crowd
    this.crowdOut = gain(0);
    this.crowdTrim = gain();
    this.sendTrim = gain();
    this.crowdOut.connect(this.crowdTrim).connect(this.sum);
    this.crowdSend = gain(0);
    this.crowdSend.channelCount = 2;
    this.crowdSend.channelCountMode = "explicit";
    this.crowdSend.connect(this.sendTrim);
    this.bedLevel = gain(0);
    const bedBus: GainNode[] = [];
    // Distant voices lose treble and arrive mostly through the room.
    const spec: Record<CrowdLayer, { cut: number; send: number }> = {
      near: { cut: 15000, send: 0.12 },
      mid: { cut: 7500, send: 0.35 },
      far: { cut: 4200, send: 0.8 },
    };
    const sides = [gain(), gain()];
    const merger = ctx.createChannelMerger(2);
    sides.forEach((g, i) => {
      g.channelCount = 1;
      g.channelCountMode = "explicit";
      g.connect(merger, 0, i);
    });
    merger.connect(this.crowdSend);
    for (let i = 0; i < CROWD_DIRS.length; i++) {
      const ear = ctx.createConvolver();
      ear.normalize = false;
      ear.channelCount = 1;
      ear.channelCountMode = "explicit";
      this.ears.push(ear);
      const pan = CROWD_DIRS[i];
      const left = Math.sqrt((1 + Math.sin((pan * Math.PI) / 180)) / 2);
      const right = Math.sqrt((1 - Math.sin((pan * Math.PI) / 180)) / 2);
      for (const name of ["near", "mid", "far"] as const) {
        const inp = gain();
        inp.channelCount = 1;
        inp.channelCountMode = "explicit";
        const lp = ctx.createBiquadFilter();
        lp.type = "lowpass";
        lp.frequency.value = spec[name].cut;
        lp.Q.value = -3;
        inp.connect(lp).connect(ear);
        for (const [k, g] of [left, right].entries()) {
          const send = gain(spec[name].send * g);
          lp.connect(send).connect(sides[k]);
        }
        this.layers[name].push(inp);
      }
      const bed = gain();
      bed.connect(this.layers.far[i]);
      bedBus.push(bed);
      ear.connect(this.crowdOut);
    }
    // The crowd bed runs through one shared, time-controlled level.
    const split = ctx.createChannelSplitter(CROWD_DIRS.length);
    const join = ctx.createChannelMerger(CROWD_DIRS.length);
    this.bedLevel.channelCount = CROWD_DIRS.length;
    this.bedLevel.channelCountMode = "explicit";
    this.bedLevel.channelInterpretation = "discrete";
    for (let i = 0; i < CROWD_DIRS.length; i++) {
      const g = gain();
      g.channelCount = 1;
      g.channelCountMode = "explicit";
      g.connect(join, 0, i);
      this.bedInputs.push(g);
      split.connect(bedBus[i], i);
    }
    join.connect(this.bedLevel).connect(split);
    this.setMode(controls.mode);
    this.applyMix(controls, ctx.currentTime, true);
  }

  crowdInput(layer: CrowdLayer | "bed", dir: number): AudioNode {
    return layer === "bed" ? this.bedInputs[dir] : this.layers[layer][dir];
  }

  get venue(): Venue {
    return VENUES[this.controls.venue];
  }

  private setMode(mode: OutputMode): void {
    if (mode === this.mode) return;
    this.mode = mode;
    CROWD_DIRS.forEach((az, i) => {
      const d = crowdDirection(az);
      if (mode === "speakers") {
        const [l, r] = speakerGains(d);
        this.ears[i].buffer = buffer(this.ctx, [new Float32Array([l]), new Float32Array([r])]);
      } else {
        const f = this.hrtf.at(d);
        this.ears[i].buffer = buffer(this.ctx, hrirTaps(f));
      }
    });
  }

  /** Sets the impulse responses of a seat, crossfaded in realtime. */
  setSeat(ir: RoomIr, controls: Controls, songGain: number, instant = false): void {
    const t = soon(this.ctx);
    this.controls = controls;
    const [e, l] = roomGains(controls);
    const next = new Seat(this.ctx, ir, e, l);
    this.makeup[0].connect(next.room);
    this.makeup[1].connect(next.direct);
    this.makeup[2].connect(next.sub);
    this.sendTrim.connect(next.crowd);
    next.out.connect(this.sum);
    this.collect();
    if (this.seat && !instant) {
      next.out.gain.value = 0;
      next.open();
      next.fade(0, 1, t);
      this.seat.fade(1, 0, t);
      this.old.push({ seat: this.seat, until: t + FADE + 0.05 });
    } else if (this.seat) this.drop(this.seat);
    this.seat = next;
    this.setMode(controls.mode);
    this.setControls(controls, songGain);
  }

  private drop(seat: Seat): void {
    this.makeup[0].disconnect(seat.room);
    this.makeup[1].disconnect(seat.direct);
    this.makeup[2].disconnect(seat.sub);
    this.sendTrim.disconnect(seat.crowd);
    seat.dispose();
  }

  /** Removes seats that have faded out. Called regularly. */
  collect(): void {
    const t = this.ctx.currentTime;
    this.old = this.old.filter((o) => {
      if (o.until > t) return true;
      this.drop(o.seat);
      return false;
    });
  }
  /** Is a crossfade running? Then the next change waits. */
  get fading(): boolean {
    return this.old.some((o) => o.until > this.ctx.currentTime);
  }

  setControls(c: Controls, songGain: number): void {
    this.controls = c;
    this.pa.port.postMessage(paSettings(c, songGain));
    this.applyMix(c, soon(this.ctx), false);
  }

  /** Matches the loudness of the live path to the original. */
  setMakeup(music: number, crowd: number, instant = false): void {
    const set = (p: AudioParam, v: number): void => {
      if (instant) p.value = v;
      else p.setTargetAtTime(v, soon(this.ctx), 0.08);
    };
    for (const m of this.makeup) set(m.gain, music);
    set(this.crowdTrim.gain, crowd);
    set(this.sendTrim.gain, crowd);
  }

  private applyMix(c: Controls, t: number, instant: boolean): void {
    const v = VENUES[c.venue];
    const pos = v.positions[c.position];
    const crowd = sliderGain(c.crowd, 9);
    const room = sliderGain(c.room, 7);
    const set = (p: AudioParam, x: number): void => {
      if (instant) p.value = x;
      else p.setTargetAtTime(x, t, 0.05);
    };
    set(this.crowdOut.gain, crowd * db(v.crowd.level));
    // Fixed level of the room share, measured from the venue's impulse response
    set(this.crowdSend.gain, crowd * db(v.crowd.level + CROWD_ROOM_DB[v.id]) * Math.sqrt(room));
    CROWD_DIRS.forEach((az, i) => {
      const front = Math.cos((az * Math.PI) / 180);
      const tilt = db(front * pos.crowdFront * 7);
      const base = Math.SQRT2 / Math.sqrt(CROWD_DIRS.length);
      const near = pos.near + (c.distance > 0 ? -c.distance * 2 : 0);
      set(this.layers.near[i].gain, 0.8 * db(near + v.crowd.near) * Math.sqrt(tilt));
      set(this.layers.mid[i].gain, base * tilt * db((pos.near + pos.mass) / 2) * 1.5);
      set(this.layers.far[i].gain, base * tilt * db(pos.mass) * 1.5);
    });
    if (this.seat) {
      const [e, l] = roomGains(c);
      this.seat.mix(e, l, t);
    }
  }
}

/** Compensates for the room responses being relative to the direct sound of the PA. */
const CROWD_ROOM_DB: Record<VenueId, number> = { club: 4, hall: 5, arena: 6, stadium: 9, festival: 9 };

function hrirTaps(f: ReturnType<Hrtf["at"]>): Float32Array[] {
  const n = 512;
  const out: Float32Array[] = [];
  for (let e = 0; e < 2; e++) {
    const a = new Float32Array(192);
    // Small inverse DFT, only needed when the output mode changes
    for (let i = 0; i < 160; i++) {
      let s = f.re[e][0];
      for (let k = 1; k < n / 2; k++) {
        const ph = (2 * Math.PI * k * i) / n;
        s += 2 * (f.re[e][k] * Math.cos(ph) - f.im[e][k] * Math.sin(ph));
      }
      a[Math.min(191, i + Math.round(f.delay[e]))] += s / n;
    }
    out.push(a);
  }
  return out;
}
