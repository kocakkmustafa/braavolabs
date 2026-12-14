import type { Request, Response, NextFunction } from "express";
import { clientErrorCounter } from "../lib/telemetry";

interface CounterLike {
  add(value: number, attributes?: Record<string, string>): void;
}

const MAX_TEMPLATE_LENGTH = 120;
const UNMATCHED = "unmatched";

/**
 * Route template of the matched route (baseUrl + route.path), or "unmatched".
 * Never contains the raw URL, query string, or parameter values.
 */
function routeTemplate(req: Request): string {
  try {
    const path = req.route?.path;
    if (typeof path !== "string") return UNMATCHED;
    const template = `${req.baseUrl ?? ""}${path}`;
    return template.length > MAX_TEMPLATE_LENGTH ? UNMATCHED : template;
  } catch {
    return UNMATCHED;
  }
}

/**
 * Counts client-caused 4xx responses by status and route template.
 * The template is captured when headers are written (still inside the
 * matched handler, before Express rewinds req.baseUrl), not at "finish".
 */
export function createClientErrorMetrics(counter: CounterLike) {
  return function clientErrorMetrics(req: Request, res: Response, next: NextFunction) {
    let template: string | undefined;
    try {
      const originalWriteHead = res.writeHead;
      res.writeHead = function patchedWriteHead(this: Response, ...args: any[]) {
        if (template === undefined) template = routeTemplate(req);
        return (originalWriteHead as any).apply(this, args);
      } as typeof res.writeHead;

      res.on("finish", () => {
        try {
          const status = res.statusCode;
          if (status < 400 || status >= 500) return;
          counter.add(1, {
            status: String(status),
            route: template ?? routeTemplate(req),
          });
        } catch {
          // metrics must never affect the request
        }
      });
    } catch {
      // metrics must never affect the request
    }
    next();
  };
}

export const clientErrorMetrics = createClientErrorMetrics(clientErrorCounter);
