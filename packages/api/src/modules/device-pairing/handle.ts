import type { Request, RequestHandler } from "express";

export const pairingHeader = "x-braavo-pairing-handle";
const handles = new WeakMap<Request, string>();
const captured = new WeakSet<Request>();

// Native clients only. The trusted TLS edge must replace forwarded proto,
// reject duplicate headers and suppress this credential from upstream logs.
// Scrub Node's header views before auth and any downstream error handlers.
export const capturePairingHandle: RequestHandler = (req, res, next) => {
  const raw = req.rawHeaders;
  const normalized = req.headers[pairingHeader];
  if (normalized === undefined && !raw.some((key, i) => i % 2 === 0 && key.toLowerCase() === pairingHeader &&
      raw[i + 1] !== "[redacted]")) {
    next();
    return;
  }
  // A root capture can precede router-level capture. Leave the first
  // scrubbed value alone on re-entry, but never accept a replacement.
  const repeated = captured.has(req);
  captured.add(req);
  handles.delete(req);
  const distinct = req.headersDistinct;
  const values = distinct[pairingHeader];
  let count = 0;
  let handle: string | undefined;
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i].toLowerCase() !== pairingHeader) continue;
    count++;
    handle = raw[i + 1];
    raw[i + 1] = "[redacted]";
  }
  delete req.headers[pairingHeader];
  delete distinct[pairingHeader];
  res.set("Cache-Control", "private, no-store");

  // A malformed or missing handle supplies no authority. In particular, keep
  // ordinary relay mirrors working without acknowledging whether a grant exists.
  const auth = distinct.authorization;
  const forwarded = distinct["x-forwarded-proto"];
  if (!repeated && count === 1 && handle && handle === normalized && values?.length === 1 && values[0] === handle &&
      /^[a-f0-9]{64}$/.test(handle) && req.secure &&
      (!forwarded || (forwarded.length === 1 && forwarded[0] === "https")) &&
      auth?.length === 1 && auth[0] === req.headers.authorization && /^Bearer [^\s,]+$/.test(auth[0]) &&
      !req.originalUrl.includes("?") && (req.method === "GET" || req.method === "POST")) {
    handles.set(req, handle);
    const clear = () => { handles.delete(req); };
    res.once("finish", clear);
    res.once("close", clear);
  }
  next();
};

// A request-local secret is consumed only by the intended handler. The
// existing auth service resolves it against the authenticated account/side.
export function takePairingHandle(req: Request) {
  const handle = handles.get(req);
  handles.delete(req);
  return handle;
}
