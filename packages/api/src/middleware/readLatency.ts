import type { RequestHandler } from "express";
import { createReadDurationHistogram } from "../lib/telemetry";

/** BRA-019. Mount after probes. Pipeline launches are POSTs, event streams are long-lived. */
export function createReadLatencyMetrics(
  histogram: { record(value: number): void } = createReadDurationHistogram(),
  nowMs = () => performance.now(),
): RequestHandler {
  return (req, res, next) => {
    if (req.method !== "GET") return next();
    const start = nowMs();
    res.once("finish", () => {
      try {
        const status = res.statusCode;
        if (status < 200 || status >= 300 || status === 204 || status === 205) return;
        const type = res.getHeader("content-type");
        if (!type || /^text\/event-stream\b/i.test(String(type))) return;
        if (String(res.getHeader("content-length")) === "0") return;
        // One distribution across all reads. No request or route attributes.
        histogram.record(nowMs() - start);
      } catch {
        // A failed measurement must never interrupt response processing.
      }
    });
    next();
  };
}
