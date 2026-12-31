/**
 * The one shape in which a crash report leaves this product, for the server, the worker and the web app alike.
 *
 * A report is built from a short list of fields: the class of the error, the places in our own code, the version, and a
 * few tags with a fixed form. Everything else stays behind, above all the message of the error, because it can repeat
 * what a person typed. The message is in the log of the server, found by the request id.
 */

/** The fields read here; the event types of the Sentry packages fit it. */
export interface CrashEvent {
  type?: undefined;
  event_id?: string;
  timestamp?: number;
  platform?: string;
  level?: unknown;
  environment?: string;
  release?: string;
  tags?: Record<string, unknown>;
  exception?: { values?: CrashException[] };
  debug_meta?: { images?: unknown[] };
}
interface CrashException {
  type?: string;
  mechanism?: { type?: unknown; handled?: unknown };
  stacktrace?: { frames?: CrashFrame[] };
}
interface CrashFrame {
  filename?: string;
  module?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
}

/** A tag leaves only in its own form: no free text, no name, no id of an account, a run or a job. */
const TAGS: Record<string, RegExp> = {
  requestId: /^[0-9a-f-]{32,36}$/i,
  code: /^[A-Z][A-Z0-9_]{1,39}$/,
  source: /^[A-Za-z][A-Za-z-]{0,39}$/,
  queue: /^[a-z][a-z-]{0,39}$/,
  jobName: /^[a-z][a-z-]{0,39}$/,
  /** The pattern of the route ("/api/v1/runs/:id"), never the address that was called. */
  route: /^\/[\w:/*.-]{0,199}$/,
};
const CLASS_NAME = /^[A-Za-z_$][\w$.]{0,79}$/;

/** A browser names the page itself for code written into it, and that address can hold ids and a search. */
function file(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  if (!/^[a-z][a-z0-9+.-]+:/i.test(name) || /^(?:node|file):/.test(name)) return name.slice(0, 300);
  const chunk = /\/_next\/[^?#]*/.exec(name);
  return chunk ? `app://${chunk[0]}`.slice(0, 300) : "<page>";
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value.slice(0, 200) : undefined);

/** What may leave of this event, or null when it is not the report of an error. */
export function faultOnly<E>(event: E): E | null {
  const from = event as CrashEvent;
  const values = from.exception?.values;
  if (from.type !== undefined || !Array.isArray(values) || values.length === 0) return null;
  const tags: Record<string, string> = {};
  for (const [name, form] of Object.entries(TAGS)) {
    const value = from.tags?.[name];
    if (typeof value === "string" && form.test(value)) tags[name] = value;
  }
  const images = (from.debug_meta?.images ?? []).flatMap((image) => {
    const { type, code_file, debug_id } = image as Record<string, unknown>;
    return type === "sourcemap" ? [{ type, code_file: file(code_file), debug_id }] : [];
  });
  return {
    event_id: from.event_id,
    timestamp: from.timestamp,
    platform: from.platform,
    level: from.level,
    environment: from.environment,
    release: from.release,
    tags,
    exception: {
      values: values.map((value) => ({
        type: typeof value.type === "string" && CLASS_NAME.test(value.type) ? value.type : "Error",
        ...(value.mechanism ? { mechanism: { type: text(value.mechanism.type) ?? "generic", handled: value.mechanism.handled === true } } : {}),
        ...(value.stacktrace?.frames ? {
          stacktrace: {
            frames: value.stacktrace.frames.map((frame) => ({
              filename: file(frame.filename), module: text(frame.module), function: text(frame.function),
              lineno: frame.lineno, colno: frame.colno, in_app: frame.in_app,
            })),
          },
        } : {}),
      })),
    },
    ...(images.length ? { debug_meta: { images } } : {}),
  } as E;
}

const cleared = new WeakSet<object>();

/** Marks a finished report: only what is marked passes `sendOnlyCleared`. */
export function clearToSend<E extends object>(event: E | null): E | null {
  if (event) cleared.add(event);
  return event;
}

interface CrashTransport { send(envelope: unknown): PromiseLike<unknown> }

/**
 * The last door: the transport takes marked reports and nothing else. Sessions, traces, statistics about dropped events
 * and the SDK's reports about its own faults pass no hook before the network, so they are stopped here.
 */
export function sendOnlyCleared(client: { getTransport(): unknown } | undefined): void {
  const transport = client?.getTransport() as CrashTransport | undefined;
  if (!transport) return;
  const send = transport.send.bind(transport);
  transport.send = (envelope) => {
    const items = (envelope as [unknown, Array<[unknown, unknown]>])[1];
    const allowed = items.length > 0 && items.every(([, item]) => typeof item === "object" && item !== null && cleared.has(item));
    return allowed ? send(envelope) : Promise.resolve({});
  };
}

/** What an init of the SDK gets everywhere: no traces, no sessions, no logs, no measurements, nothing personal by default. */
export const REPORTS_ONLY = {
  // Said out loud: without a value the SDK reads a rate from the environment.
  tracesSampleRate: 0,
  sendDefaultPii: false,
  sendClientReports: false,
  enableLogs: false,
  enableMetrics: false,
  maxBreadcrumbs: 0,
} as const;
