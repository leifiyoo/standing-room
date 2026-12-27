import { LimiterCore } from "../dsp/limiter";
import { PaCore, type PaSettings } from "../dsp/pa";

declare const currentTime: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}
declare function registerProcessor(name: string, ctor: unknown): void;

const silent = new Float32Array(128);

class PaProcessor extends AudioWorkletProcessor {
  private readonly core: PaCore;
  static get parameterDescriptors() {
    return [{ name: "clock", defaultValue: 0, minValue: -3.4e38, maxValue: 3.4e38, automationRate: "k-rate" }];
  }
  constructor(options: { processorOptions: PaSettings }) {
    super();
    this.core = new PaCore(options.processorOptions);
    this.port.onmessage = (e: MessageEvent<PaSettings>) => this.core.set(e.data);
  }
  process(inputs: Float32Array[][], outputs: Float32Array[][], params: Record<string, Float32Array>): boolean {
    const i = inputs[0];
    const l = i[0] ?? silent;
    const r = i[1] ?? l;
    const [room, direct, sub] = outputs;
    this.core.process(
      l,
      r,
      room as [Float32Array, Float32Array],
      direct as [Float32Array, Float32Array],
      sub[0],
      room[0].length,
      params.clock[0],
    );
    return true;
  }
}

class LimiterProcessor extends AudioWorkletProcessor {
  private readonly core = new LimiterCore();
  private peak = 0;
  private min = 1;
  private n = 0;
  process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const i = inputs[0];
    const o = outputs[0];
    const l = i[0] ?? silent;
    const r = i[1] ?? l;
    this.core.process(l, r, o[0], o[1], o[0].length);
    if (this.core.reduction < this.min) this.min = this.core.reduction;
    for (let k = 0; k < o[0].length; k++) this.peak = Math.max(this.peak, Math.abs(o[0][k]), Math.abs(o[1][k]));
    if (++this.n % 24 === 0) {
      this.port.postMessage({ reduction: this.min, peak: this.peak, time: currentTime });
      this.min = 1;
      this.peak = 0;
    }
    return true;
  }
}

registerProcessor("standing-room-pa", PaProcessor);
registerProcessor("standing-room-limiter", LimiterProcessor);
