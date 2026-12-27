/** The realtime player: same graph as the export, plus original path, timeline and gapless changes. */
import { bankSizes, CrowdPlayer, loadCrowdBank, planCrowd, PRE, TAIL, type CrowdBank, type CrowdPlan } from "../dsp/crowd";
import { type Controls, DEFAULTS, LATENCY, LiveGraph, loadProcessors, soon } from "../dsp/graph";
import type { Excerpt } from "../dsp/match";
import type { RoomIr } from "../dsp/room";
import { clamp, SR } from "../dsp/util";
import { VENUE_ORDER, VENUES } from "../dsp/venues";
import { baseLevels, excerpts, exportWav, type Levels, matchLoudness, type Scene, type Song } from "./render";
import { Rooms } from "./rooms";

export type Side = "live" | "original";

/** These controls change the seat in the room and need a new impulse response. */
const SEAT = ["venue", "position", "mode", "distance"] as const;
/** These controls change the loudness of the live path. */
const LOUD = [...SEAT, "bass", "treble", "drive", "width", "room", "early"] as const;

const AHEAD = 3.5;
/** Fade at the start and end of every played passage, in seconds. */
const EDGE = 0.012;

export class Engine {
  song: Song | null = null;
  controls: Controls = { ...DEFAULTS, venue: "arena", position: "middle", mode: "headphones" };
  side: Side = "live";
  playing = false;
  /** Is a new seat being computed right now? */
  busy = false;
  onChange: () => void = () => {};
  onError: (e: unknown) => void = () => {};
  /** Strongest limiter action since the start, for the tests. */
  limiter = 1;

  private roomsJob: Promise<Rooms> | null = null;
  private bankJob: Promise<CrowdBank> | null = null;
  private ctx: AudioContext | null = null;
  private graph: LiveGraph | null = null;
  private liveOut!: GainNode;
  private origOut!: GainNode;
  private origIn!: DelayNode;
  private bus!: GainNode;
  private master!: GainNode;
  private analyser!: AnalyserNode;
  private readonly spectrum = new Uint8Array(512);

  private levels: Levels | null = null;
  private parts: Excerpt[] = [];
  private readonly makeups = new Map<string, number>();
  private plan: CrowdPlan | null = null;
  private player: CrowdPlayer | null = null;
  private source: { node: AudioBufferSourceNode; gain: GainNode } | null = null;

  /** Controls the graph is actually playing. */
  private applied: Controls;
  private at = -PRE;
  private when = 0;
  private fresh = true;
  private volume = 0.85;
  private readonly fades = new Map<AudioParam, { from: number; to: number; t0: number; t1: number }>();
  private seatTimer = 0;
  private matchTimer = 0;
  private suspendTimer = 0;
  private ticker = 0;
  private seatJob = 0;
  private prefetchJob = 0;

  constructor(private readonly base: string) {
    this.applied = this.controls;
  }

  /** The sound data (7 MB) is only fetched when somebody actually needs it. */
  private get rooms(): Promise<Rooms> {
    if (!this.roomsJob) (this.roomsJob = Rooms.load(this.base)).catch(() => (this.roomsJob = null));
    return this.roomsJob;
  }
  private get bank(): Promise<CrowdBank> {
    if (!this.bankJob) (this.bankJob = loadCrowdBank(this.base + "crowd/")).catch(() => (this.bankJob = null));
    return this.bankJob;
  }

  /** Impulse response of the chosen venue at its default seat, for the clap test. */
  async room(): Promise<RoomIr> {
    return (await this.rooms).get({ ...this.controls, distance: 0 });
  }

  /** Limits of the timeline in song time: live has an intro and a tail, the original does not. */
  get from(): number {
    return this.side === "live" ? -PRE : 0;
  }
  get to(): number {
    return (this.song?.buffer.duration ?? 0) + (this.side === "live" ? TAIL : 0);
  }

  get position(): number {
    if (!this.ctx || this.fresh) return this.at;
    const late = this.playing ? Math.min(this.ctx.outputLatency || 0, 0.5) : 0;
    return clamp(this.at + this.ctx.currentTime - this.when - late, this.from, this.to);
  }

  // --- Song ------------------------------------------------------------------------

  /** A failed download is retried on the next attempt. */
  private assets(): Promise<[Rooms, CrowdBank]> {
    return Promise.all([this.rooms, this.bank]);
  }

  /** Starts the downloads early, as soon as a visitor reaches for a song. */
  warm(): void {
    this.assets().catch(() => {});
  }

  async setSong(song: Song): Promise<void> {
    const [rooms, bank] = await this.assets();
    this.halt();
    this.song = song;
    this.makeups.clear();
    this.parts = excerpts(song);
    this.levels = baseLevels(song.analysis);
    this.at = this.from;
    this.replan(bank);
    const [ir] = await Promise.all([rooms.get(this.controls), this.match(this.controls)]);
    await this.build(rooms);
    this.applied = { ...this.controls };
    this.graph!.setSeat(ir, this.applied, this.levels.song, true);
    this.fades.delete(this.origOut.gain);
    this.origOut.gain.value = this.side === "original" ? this.levels.original : 0;
    this.applyMakeup(true);
    this.onChange();
    void this.prefetch();
  }

  unload(): void {
    this.prefetchJob++;
    this.seatJob++;
    this.halt();
    this.song = null;
    this.parts = [];
    this.plan = null;
    this.levels = null;
    this.at = -PRE;
    this.onChange();
  }

  private async build(rooms: Rooms): Promise<void> {
    if (this.graph) return;
    const ctx = this.context();
    await loadProcessors(ctx);
    const gain = (v: number): GainNode => {
      const g = ctx.createGain();
      g.gain.value = v;
      return g;
    };
    this.graph = new LiveGraph(ctx, rooms.hrtf, this.controls, this.levels!.song);
    this.graph.output.port.onmessage = (e: MessageEvent<{ reduction: number }>) => {
      this.limiter = Math.min(this.limiter, e.data.reduction);
    };
    this.liveOut = gain(this.side === "live" ? 1 : 0);
    this.origOut = gain(0);
    this.origIn = ctx.createDelay(1);
    this.origIn.delayTime.value = LATENCY;
    this.bus = gain(0);
    this.master = gain(this.volume ** 2);
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.75;
    this.graph.output.connect(this.liveOut).connect(this.bus);
    this.origIn.connect(this.origOut).connect(this.bus);
    this.bus.connect(this.analyser);
    this.bus.connect(this.master).connect(ctx.destination);
  }

  /** Has to be called once from a user action. */
  private context(): AudioContext {
    if (!this.ctx) {
      // iOS: play even with the ringer muted
      const session = (navigator as { audioSession?: { type: string } }).audioSession;
      if (session) session.type = "playback";
      this.ctx = new AudioContext({ sampleRate: SR, latencyHint: 0.06 });
      this.ctx.addEventListener("statechange", () => {
        // A call or another app took over the sound
        if (this.playing && this.ctx!.state !== "running") {
          this.playing = false;
          clearInterval(this.ticker);
          this.onChange();
        }
      });
    }
    return this.ctx;
  }

  // --- Transport ---------------------------------------------------------------------

  async play(): Promise<void> {
    if (!this.graph || !this.song || this.playing) return;
    const ctx = this.ctx!;
    clearTimeout(this.suspendTimer);
    await ctx.resume();
    if (this.playing) return;
    if (this.fresh || this.position >= this.to - 0.02) {
      if (this.position >= this.to - 0.02) this.at = this.from;
      this.launch(this.at);
    } else this.fade(this.bus.gain, 1, 0.03);
    this.playing = true;
    clearInterval(this.ticker);
    this.ticker = window.setInterval(() => this.tick(), 200);
    this.onChange();
  }

  /** Pauses the whole graph. On resume the reverb continues seamlessly. */
  pause(): void {
    if (!this.playing) return;
    this.playing = false;
    clearInterval(this.ticker);
    this.sleep(this.fade(this.bus.gain, 0, 0.03));
    this.onChange();
  }

  /** Suspends the graph once the fade-out at context time `t` is safely done. */
  private sleep(t: number): void {
    const ctx = this.ctx!;
    clearTimeout(this.suspendTimer);
    this.suspendTimer = window.setTimeout(() => void ctx.suspend(), Math.max(0, t - ctx.currentTime) * 1000 + 40);
  }

  seek(t: number): void {
    if (!this.song) return;
    this.at = clamp(t, this.from, this.to - 0.05);
    this.fresh = true;
    if (this.playing) this.launch(this.at);
    else if (this.graph) this.stopSources();
    this.onChange();
  }

  private halt(): void {
    clearInterval(this.ticker);
    clearTimeout(this.suspendTimer);
    this.playing = false;
    if (this.graph) {
      this.fade(this.bus.gain, 0, 0.03);
      this.stopSources();
    }
    this.fresh = true;
  }

  private stopSources(): void {
    this.player?.stop();
    this.player = null;
    if (this.source) {
      const { node, gain } = this.source;
      const t = soon(this.ctx!);
      gain.gain.cancelScheduledValues(t);
      gain.gain.setValueAtTime(1, t);
      gain.gain.linearRampToValueAtTime(0, t + EDGE);
      node.stop(t + EDGE + 0.005);
      this.source = null;
    }
  }

  private launch(t: number): void {
    const ctx = this.ctx!;
    const graph = this.graph!;
    const song = this.song!;
    // Fade out the old passage, fade in the new one: no click when seeking, and the reverb rings on
    this.stopSources();
    // Aligned to a render block, so the preview computes sample for sample like the export
    const start = (Math.ceil(((soon(ctx) + EDGE) * SR) / 128 + 0.5) * 128) / SR;
    this.at = t;
    this.when = start;
    this.fresh = false;
    this.fade(this.bus.gain, 1, 0.004);
    const end = song.buffer.duration + TAIL;
    graph.clock.cancelScheduledValues(0);
    graph.clock.setValueAtTime(t, start);
    graph.clock.linearRampToValueAtTime(end, start + end - t);
    if (t < song.buffer.duration) {
      const src = ctx.createBufferSource();
      src.buffer = song.buffer;
      const gain = ctx.createGain();
      if (t > 0) {
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(1, start + EDGE);
      }
      src.connect(gain);
      gain.connect(graph.input);
      gain.connect(this.origIn);
      src.start(start + Math.max(0, -t), Math.max(0, t));
      src.onended = () => gain.disconnect();
      this.source = { node: src, gain };
    }
    void this.bank.then((bank) => {
      if (this.when !== start || !this.plan) return;
      this.player = new CrowdPlayer(graph, bank, this.plan);
      this.player.start(t, start);
      this.player.schedule(t + AHEAD);
    });
  }

  private tick(): void {
    const t = this.at + this.ctx!.currentTime - this.when;
    this.graph!.collect();
    if (t >= this.to) {
      this.halt();
      this.at = this.from;
      this.sleep(soon(this.ctx!) + 0.1);
      this.onChange();
      return;
    }
    this.player?.schedule(t + AHEAD);
  }

  /** Linear fade. Remembers its course, so an interrupted fade continues seamlessly. */
  private fade(p: AudioParam, to: number, time: number): number {
    const t = soon(this.ctx!);
    const run = this.fades.get(p);
    const from = run ? run.from + (run.to - run.from) * clamp((t - run.t0) / (run.t1 - run.t0), 0, 1) : p.value;
    p.cancelScheduledValues(t);
    p.setValueAtTime(from, t);
    p.linearRampToValueAtTime(to, t + time);
    this.fades.set(p, { from, to, t0: t, t1: t + time });
    return t + time;
  }

  // --- A/B and volume -----------------------------------------------------------------------

  setSide(side: Side): void {
    if (side === this.side) return;
    const pos = this.position;
    this.side = side;
    if (this.graph && this.levels) {
      this.fade(this.liveOut.gain, side === "live" ? 1 : 0, 0.02);
      this.fade(this.origOut.gain, side === "original" ? this.levels.original : 0, 0.02);
      // Intro and tail only exist live
      if (side === "original" && pos < 0) this.seek(0);
      else if (this.fresh) this.at = clamp(this.at <= 0 && side === "live" ? -PRE : this.at, this.from, this.to);
    }
    this.onChange();
  }

  setVolume(v: number): void {
    this.volume = clamp(v, 0, 1);
    if (this.graph) this.master.gain.setTargetAtTime(this.volume ** 2, soon(this.ctx!), 0.02);
  }

  // --- Controls ------------------------------------------------------------------------------

  set(change: Partial<Controls>): void {
    const old = this.controls;
    this.controls = { ...old, ...change };
    const c = this.controls;
    const changed = (keys: readonly (keyof Controls)[]): boolean => keys.some((k) => c[k] !== old[k]);
    if (!this.song || !this.graph || !this.levels) return this.onChange();
    if (changed(SEAT)) {
      this.busy = true;
      this.prefetchJob++;
      clearTimeout(this.seatTimer);
      const job = ++this.seatJob;
      const quick = c.venue !== old.venue || c.position !== old.position || c.mode !== old.mode;
      this.seatTimer = window.setTimeout(() => void this.changeSeat(job), quick ? 0 : 140);
    } else if (changed(LOUD)) {
      clearTimeout(this.matchTimer);
      this.matchTimer = window.setTimeout(() => void this.rematch(), 220);
    }
    // Whatever needs no new room takes effect immediately
    const seat = this.applied;
    this.applied = { ...c, venue: seat.venue, position: seat.position, mode: seat.mode, distance: seat.distance };
    this.graph.setControls(this.applied, this.levels.song);
    if (changed(["reactions", "claps"])) void this.bank.then((b) => this.replan(b));
    this.onChange();
  }

  private async changeSeat(job: number): Promise<void> {
    try {
      const rooms = await this.rooms;
      const [ir] = await Promise.all([rooms.get(this.controls), this.match(this.controls)]);
      while (job === this.seatJob && this.graph!.fading && this.ctx!.state === "running") await new Promise((r) => setTimeout(r, 40));
      if (job !== this.seatJob || !this.graph || !this.levels) return;
      const venue = this.applied.venue;
      this.applied = { ...this.controls };
      this.graph.setSeat(ir, this.applied, this.levels.song, this.ctx!.state !== "running");
      this.applyMakeup(this.ctx!.state !== "running");
      if (venue !== this.applied.venue) this.replan(await this.bank);
    } catch (e) {
      this.onError(e);
    }
    if (job !== this.seatJob) return;
    this.busy = false;
    this.onChange();
    void this.prefetch();
  }

  private async rematch(): Promise<void> {
    try {
      await this.match(this.controls);
      if (!this.busy) this.applyMakeup(false);
    } catch (e) {
      this.onError(e);
    }
  }

  private key(c: Controls): string {
    return LOUD.map((k) => c[k]).join("|");
  }

  private async match(c: Controls): Promise<number> {
    const key = this.key(c);
    const hit = this.makeups.get(key);
    if (hit !== undefined) return hit;
    const { parts, levels } = this;
    const v = await matchLoudness(await this.rooms, parts, c, levels!);
    if (parts === this.parts) this.makeups.set(key, v);
    return v;
  }

  private applyMakeup(instant: boolean): void {
    const v = this.makeups.get(this.key(this.controls));
    if (v !== undefined) this.graph!.setMakeup(v, this.levels!.crowd, instant);
  }

  private replan(bank: CrowdBank): void {
    if (!this.song) return;
    const { venue, reactions, claps } = this.controls;
    this.plan = planCrowd(this.song.analysis, VENUES[venue], bankSizes(bank), { reactions, claps });
    if (this.player && !this.fresh) {
      const t = this.at + this.ctx!.currentTime - this.when;
      this.player.replace(this.plan, t);
      this.player.schedule(t + AHEAD);
    }
  }

  /** Precomputes the other venues in the background, so switching is instant. */
  private async prefetch(): Promise<void> {
    const job = ++this.prefetchJob;
    const base = this.controls;
    const next: Partial<Controls>[] = [
      ...VENUE_ORDER.filter((v) => v !== base.venue).map((venue) => ({ venue })),
      ...(["front", "middle", "back"] as const).filter((p) => p !== base.position).map((position) => ({ position })),
    ];
    for (const n of next) {
      await new Promise((r) => setTimeout(r, 300));
      if (job !== this.prefetchJob || !this.song) return;
      const c = { ...base, ...n };
      await Promise.all([this.rooms.then((r) => r.get(c)), this.match(c)]).catch(() => {});
    }
  }

  // --- Export and display -------------------------------------------------------------------

  async scene(): Promise<Scene> {
    const [rooms, bank] = await this.assets();
    const controls = { ...this.controls };
    const song = this.song!;
    const [ir, makeup] = await Promise.all([rooms.get(controls), this.match(controls)]);
    const plan = planCrowd(song.analysis, VENUES[controls.venue], bankSizes(bank), { reactions: controls.reactions, claps: controls.claps });
    return { song, controls, ir, hrtf: rooms.hrtf, bank, plan, levels: { ...this.levels!, makeup } };
  }

  async export(onProgress: (p: number) => void, signal: AbortSignal): Promise<Blob> {
    this.pause();
    return exportWav(await this.scene(), onProgress, signal);
  }

  /** Energy in bass and mids, 0..1, for the stage lights. */
  energy(): [number, number] {
    if (!this.graph || !this.playing) return [0, 0];
    this.analyser.getByteFrequencyData(this.spectrum);
    const mean = (a: number, b: number): number => {
      let s = 0;
      for (let i = a; i < b; i++) s += this.spectrum[i];
      return s / (b - a) / 255;
    };
    return [mean(1, 4), mean(6, 90)];
  }

  /** For the tests only: tap after the limiter, before the volume. */
  get tap(): { ctx: AudioContext; node: AudioNode; started: number; at: number } | null {
    return this.graph ? { ctx: this.ctx!, node: this.bus, started: this.when, at: this.at } : null;
  }
}
