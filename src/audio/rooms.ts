import { Hrtf } from "../dsp/hrtf";
import type { RoomConfig, RoomIr } from "../dsp/room";
import type { RoomRequest } from "../workers/room.worker";
import RoomWorker from "../workers/room.worker.ts?worker";

interface Waiting {
  ok: (v: never) => void;
  fail: (e: Error) => void;
}

/** Computes impulse responses in the background and remembers the latest ones. */
export class Rooms {
  private readonly builder = this.spawn();
  /** Loudness matching is spread over several cores and does not hold up new rooms. */
  private readonly meters = Array.from({ length: Math.min(3, Math.max(1, (navigator.hardwareConcurrency || 2) - 1)) }, () => this.spawn());
  private readonly waiting = new Map<number, Waiting>();
  private readonly cache = new Map<string, Promise<RoomIr>>();
  private id = 0;

  private constructor(readonly hrtf: Hrtf, data: ArrayBuffer) {
    this.builder.postMessage({ id: -1, hrtf: data } satisfies RoomRequest);
  }

  private spawn(): Worker {
    const w = new RoomWorker();
    w.onmessage = (e: MessageEvent<{ id: number; value: never }>) => {
      this.waiting.get(e.data.id)?.ok(e.data.value);
      this.waiting.delete(e.data.id);
    };
    w.onerror = (e) => {
      for (const p of this.waiting.values()) p.fail(new Error(e.message || "Room calculation failed"));
      this.waiting.clear();
      this.cache.clear();
    };
    return w;
  }

  static async load(base: string): Promise<Rooms> {
    const r = await fetch(base + "hrtf.bin");
    if (!r.ok) throw new Error("hrtf.bin is missing");
    const data = await r.arrayBuffer();
    return new Rooms(new Hrtf(data), data);
  }

  private ask<T>(w: Worker, req: Omit<RoomRequest, "id">): Promise<T> {
    const id = this.id++;
    return new Promise<T>((ok, fail) => {
      this.waiting.set(id, { ok: ok as Waiting["ok"], fail });
      w.postMessage({ ...req, id } satisfies RoomRequest);
    });
  }

  /** Only these values define the room, everything else is a control in the graph. */
  static key(cfg: RoomConfig): RoomConfig {
    return { venue: cfg.venue, position: cfg.position, distance: Math.round(cfg.distance * 50) / 50, mode: cfg.mode };
  }

  get(cfg: RoomConfig): Promise<RoomIr> {
    const clean = Rooms.key(cfg);
    const key = JSON.stringify(clean);
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const p = this.ask<RoomIr>(this.builder, { cfg: clean });
    this.cache.set(key, p);
    p.catch(() => this.cache.delete(key));
    // Keep up to 12 seats, about 40 MB at most
    if (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }

  /** Ratio of original to live path as a linear factor, 1 for silence. */
  async match(cfg: RoomConfig, m: Omit<NonNullable<RoomRequest["match"]>, "ir">): Promise<number> {
    const ir = await this.get(cfg);
    const n = this.meters.length;
    const parts = await Promise.all(
      this.meters.map((w, i) => {
        const excerpts = m.excerpts.filter((_, k) => k % n === i);
        return excerpts.length ? this.ask<[number, number]>(w, { cfg: Rooms.key(cfg), match: { ...m, excerpts, ir } }) : ([0, 0] as const);
      }),
    );
    const orig = parts.reduce((a, p) => a + p[0], 0);
    const live = parts.reduce((a, p) => a + p[1], 0);
    return live > 1e-9 && orig > 1e-9 ? Math.sqrt(orig / live) : 1;
  }
}
