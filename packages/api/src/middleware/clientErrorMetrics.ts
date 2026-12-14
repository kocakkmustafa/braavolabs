import type { Request, Response, NextFunction } from "express";
import { clientErrorCounter } from "../lib/telemetry";

interface CounterLike {
  add(value: number, attributes?: Record<string, string>): void;
}

const MAX_TEMPLATE_LENGTH = 120;
const UNMATCHED = "unmatched";

/**
 * req.baseUrl is the REAL mount path, so a parameterised mount ("/companies/:companyId") shows its value there.
 * Every whole segment equal to a (decoded) value in req.params, other than the route's own parameters, is turned
 * back into ":name". Params of a mount are visible only to routers created with { mergeParams: true }; the one
 * parameterised mount in this API (company members) does so.
 */
function prefixTemplate(req: Request, routePath: string): string {
  const base = req.baseUrl ?? "";
  const params = (req.params ?? {}) as Record<string, unknown>;
  const own = new Set([...routePath.matchAll(/:(\w+)/g)].map((m) => m[1]));
  const prefixKeys = Object.keys(params).filter((k) => !own.has(k) && typeof params[k] === "string");
  if (prefixKeys.length === 0) return base;
  return base
    .split("/")
    .map((seg) => {
      let decoded = seg;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        // keep the raw segment
      }
      const key = seg === "" ? undefined : prefixKeys.find((k) => params[k] === decoded);
      return key ? `:${key}` : seg;
    })
    .join("/");
}

/**
 * Template for a matched route: the router's mount path (req.baseUrl) plus the route path, or "unmatched".
 * Only called at the moment Express assigns req.route, so baseUrl is that router's own mount path. Never contains
 * the raw URL, the query string, or parameter values.
 */
function templateFor(req: Request, route: unknown): string {
  const path = (route as { path?: unknown } | undefined)?.path;
  if (typeof path !== "string") return UNMATCHED; // array / RegExp route paths
  const template = `${prefixTemplate(req, path)}${path}`;
  return template.length > MAX_TEMPLATE_LENGTH ? UNMATCHED : template;
}

/**
 * Counts client-caused 4xx responses by status and route template.
 *
 * Express 4 rewinds req.baseUrl when a request leaves a sub-router (e.g. via next(err) or a throw into the
 * app-level error handler) while req.route stays set, so reading baseUrl + route.path at "finish" would give a
 * partial template. Instead the template is captured the moment Express assigns req.route (an accessor on this
 * request only); the getter still returns the route unchanged.
 */
export function createClientErrorMetrics(counter: CounterLike) {
  return function clientErrorMetrics(req: Request, res: Response, next: NextFunction) {
    try {
      let template = UNMATCHED;
      let route: unknown = (req as { route?: unknown }).route;
      Object.defineProperty(req, "route", {
        configurable: true,
        enumerable: true,
        get: () => route,
        set: (value: unknown) => {
          route = value;
          try {
            template = value ? templateFor(req, value) : UNMATCHED;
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
