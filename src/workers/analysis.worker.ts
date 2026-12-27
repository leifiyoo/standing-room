import { SongAnalyzer } from "../dsp/analysis";

let job = new SongAnalyzer();

self.onmessage = (e: MessageEvent<{ start?: true; l?: Float32Array; r?: Float32Array; done?: true }>) => {
  const m = e.data;
  if (m.start) job = new SongAnalyzer();
  if (m.l && m.r) {
    job.push(m.l, m.r);
    (self as unknown as Worker).postMessage({ ack: true });
  }
  if (m.done) (self as unknown as Worker).postMessage({ result: job.finish() });
};
