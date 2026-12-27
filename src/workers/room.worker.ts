import { Hrtf } from "../dsp/hrtf";
import { type Excerpt, measureMatch, RoomSpectra } from "../dsp/match";
import type { PaSettings } from "../dsp/pa";
import { buildRoom, type RoomConfig, type RoomIr } from "../dsp/room";

export interface RoomRequest {
  id: number;
  hrtf?: ArrayBuffer;
  cfg?: RoomConfig;
  match?: { ir: RoomIr; excerpts: Excerpt[]; pa: PaSettings; early: number; late: number };
}

let hrtf: Hrtf | null = null;
const spectra = new Map<string, RoomSpectra>();

self.onmessage = (e: MessageEvent<RoomRequest>) => {
  const { id, hrtf: data, cfg, match } = e.data;
  const post = (m: unknown, t: Transferable[] = []): void => (self as unknown as Worker).postMessage(m, t);
  if (data) hrtf = new Hrtf(data);
  if (!cfg) return;
  if (match) {
    const key = JSON.stringify(cfg);
    let s = spectra.get(key);
    if (!s) {
      s = new RoomSpectra(match.ir);
      spectra.set(key, s);
      if (spectra.size > 2) spectra.delete(spectra.keys().next().value!);
    }
    post({ id, value: measureMatch(match.excerpts, s, match.pa, match.early, match.late) });
    return;
  }
  const ir = buildRoom(cfg, hrtf!);
  post({ id, value: ir }, [...ir.direct, ...ir.early, ...ir.late, ...ir.sub].map((a) => a.buffer as ArrayBuffer));
};
