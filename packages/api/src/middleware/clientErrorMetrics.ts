import type { Request, Response, NextFunction } from "express";
import { clientErrorCounter } from "../lib/telemetry";

interface CounterLike {
  add(value: number, attributes?: Record<string, string>): void;
}

const MAX_TEMPLATE_LENGTH = 120;
const UNMATCHED = "unmatched";

/** param name -> every value Express has assigned to it during this request */
type SeenParams = Map<string, Set<string>>;

/**
 * req.baseUrl is the REAL mount path, so a parameterised mount ("/x/:tenant") shows its value there. Every whole
 * baseUrl segment equal to ANY param value seen so far in this request becomes ":name". A value that happens to
 * equal a literal segment only garbles that label; it cannot leak a value. Fail-closed: if a percent-escape is
 * still left after masking (an encoded value we could not match), the whole label is "unmatched".
 *
 * Depends on Express 4 internals (router/index.js): the router assigns req.params for EVERY layer it matches
 * (mount layers too, with or without mergeParams) before it descends, and assigns req.route when a route layer
 * matches, at which point req.baseUrl is that router's mount path. Hence the accessors installed below.
 */
function prefixTemplate(baseUrl: string, seen: SeenParams): string | undefined {
  const masked = baseUrl
    .split("/")
    .map((seg) => {
      if (seg === "") return seg;
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        // keep the raw segment; the "%" check below fails closed
      }
      for (const [name, values] of seen) {
        if (values.has(decoded) || values.has(seg)) return `:${name}`;
      }
      return seg;
    })
    .join("/");
  return masked.includes("%") ? undefined : masked;
}

/**
 * Template for a matched route: the router's mount path (req.baseUrl, masked) plus the route path, or
 * "unmatched". Never contains the raw URL, the query string, or parameter values.
 */
function templateFor(req: Request, route: unknown, seen: SeenParams): string {
  const path = (route as { path?: unknown } | undefined)?.path;
  if (typeof path !== "string") return UNMATCHED; // array / RegExp route paths
  const prefix = prefixTemplate(req.baseUrl ?? "", seen);
  if (prefix === undefined) return UNMATCHED;
  const template = `${prefix}${path}`;
  return template.length > MAX_TEMPLATE_LENGTH ? UNMATCHED : template;
}

function remember(seen: SeenParams, params: unknown): void {
  if (!params || typeof params !== "object") return;
  for (const [name, value] of Object.entries(params as Record<string, unknown>)) {
    if (typeof value !== "string" || value === "") continue;
    const set = seen.get(name) ?? new Set<string>();
    set.add(value);
    seen.set(name, set);
  }
}

/**
 * Counts client-caused 4xx responses by status and route template.
 *
 * Express 4 rewinds req.baseUrl when a request leaves a sub-router (e.g. via next(err) or a throw into the
 * app-level error handler) while req.route stays set, so reading baseUrl + route.path at "finish" would give a
 * partial template. Instead the template is captured the moment Express assigns req.route (an accessor on this
 * request only); the getter still returns the route unchanged. req.params gets the same kind of accessor so every
 * assigned params object is recorded for masking.
 */
export function createClientErrorMetrics(counter: CounterLike) {
  return function clientErrorMetrics(req: Request, res: Response, next: NextFunction) {
    try {
      let template = UNMATCHED;
      const seen: SeenParams = new Map();

      let params: unknown = req.params;
      remember(seen, params);
      Object.defineProperty(req, "params", {
        configurable: true,
        enumerable: true,
        get: () => params,
        set: (value: unknown) => {
          params = value;
          try {
            remember(seen, value);
          } catch {
            // metrics must never affect the request
          }
        },
      });

      let route: unknown = (req as { route?: unknown }).route;
      Object.defineProperty(req, "route", {
        configurable: true,
        enumerable: true,
        get: () => route,
        set: (value: unknown) => {
          route = value;
          try {
            template = value ? templateFor(req, value, seen) : UNMATCHED;
          } catch {
            template = UNMATCHED;
          }
        },
      });

      res.on("finish", () => {
        try {
          const status = res.statusCode;
          if (status < 400 || status >= 500) return;
          counter.add(1, { status: String(status), route: template });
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
