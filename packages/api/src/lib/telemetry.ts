import { api, metrics, resources, tracing } from "./otel-imports";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";

// Operator opt-in at process startup. An endpoint alone never grants consent.
// Private providers avoid environment resource detectors, log exporters and
// unrelated global instrumentation (including ambient request trace context).
function createProviders(endpoint: string) {
  const resource = resources.resourceFromAttributes({ "service.name": process.env.OTEL_SERVICE_NAME === "ai-company-os-worker"
      ? "ai-company-os-worker" : "ai-company-os-api" });
  const traces = new tracing.BasicTracerProvider({
    resource,
    spanProcessors: [
      new tracing.BatchSpanProcessor(new OTLPTraceExporter({ url: endpoint + "/v1/traces" })),
    ],
  });
  const measurements = new metrics.MeterProvider({
    resource,
    readers: [
      new metrics.PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({ url: endpoint + "/v1/metrics" }),
        exportIntervalMillis: 30_000,
      }),
    ],
  });
  return {
    traces,
    measurements,
    tracer: traces.getTracer("ai-company-os"),
    meter: measurements.getMeter("ai-company-os"),
  };
}

let providers: ReturnType<typeof createProviders> | undefined;

export function initTelemetry(): void {
  const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (providers || process.env.TELEMETRY_OPT_IN !== "true" || !endpoint ||
      process.env.OTEL_SDK_DISABLED?.trim().toLowerCase() === "true") return;
  providers = createProviders(endpoint.replace(/\/+$/, ""));
}

export async function shutdownTelemetry(): Promise<void> {
  const current = providers;
  providers = undefined;
  if (current) await Promise.all([current.traces.shutdown(), current.measurements.shutdown()]);
}

// Never expose the recording span. Even callback-added names, exceptions,
// events, links, status messages and attributes can contain arbitrary text.
export function startSpan(_name: string, _attributes?: api.Attributes): api.Span {
  const span = providers?.tracer.startSpan("operation", {}, api.ROOT_CONTEXT);
  const safe = api.trace.wrapSpanContext(api.INVALID_SPAN_CONTEXT);
  if (span) {
    safe.end = () => span.end();
    safe.isRecording = () => span.isRecording();
    safe.setStatus = ({ code }) => {
      if (code === api.SpanStatusCode.ERROR || code === api.SpanStatusCode.OK) {
        span.setStatus({ code });
      }
      return safe;
    };
  }
  return safe;
}

export async function withSpan<T>(
  name: string,
  attributes: api.Attributes,
  fn: (span: api.Span) => Promise<T>,
): Promise<T> {
  const span = startSpan(name, attributes);
  try {
    const result = await fn(span);
    span.setStatus({ code: api.SpanStatusCode.OK });
    return result;
  } catch (error) {
    span.setStatus({ code: api.SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}

// Imports precede init in both API and worker. Bind lazily and cache per
// provider. Only fixed dimensions may leave the process, never route text,
// run IDs, step names or free-form governance reasons.
type Labels = Record<string, string>;
function counter(name: string, filter?: (labels: Labels) => Labels) {
  const instruments = new WeakMap<api.Meter, api.Counter>();
  return {
    add(value: number, labels: Labels = {}) {
      const meter = providers?.meter;
      if (!meter) return;
      let instrument = instruments.get(meter);
      if (!instrument) {
        instrument = meter.createCounter(name);
        instruments.set(meter, instrument);
      }
      instrument.add(value, filter?.(labels), api.ROOT_CONTEXT);
    },
  };
}

function histogram(name: string, options: api.MetricOptions, filter?: (labels: Labels) => Labels) {
  const instruments = new WeakMap<api.Meter, api.Histogram>();
  return {
    record(value: number, labels: Labels = {}) {
      const meter = providers?.meter;
      if (!meter) return;
      let instrument = instruments.get(meter);
      if (!instrument) {
        instrument = meter.createHistogram(name, options);
        instruments.set(meter, instrument);
      }
      instrument.record(value, filter?.(labels), api.ROOT_CONTEXT);
    },
  };
}

export const runCounter = counter("aicos.runs.total");
export const runCompletedCounter = counter("aicos.runs.completed");
export const runFailedCounter = counter("aicos.runs.failed");
export const toolCallCounter = counter("aicos.tool_calls.total");
export const governanceStopCounter = counter("aicos.governance.stops");
export const clientErrorCounter = counter("aicos.http.client_errors", ({ status }) => ({
  status: typeof status === "string" && /^4[0-9]{2}$/.test(status) ? status : "unknown",
}));

export const accountMailFailedCounter = counter("aicos.account_mail.failed", ({ kind }) => ({
  kind: kind === "welcome" || kind === "verify" || kind === "reset" || kind === "connect" || kind === "second-step" ? kind : "unknown",
}));

const scopeCodes = [
  "APPLE_BUNDLE_MISMATCH", "APPLE_ENVIRONMENT_NOT_ACCEPTED", "APPLE_BUNDLE_NOT_CONFIGURED",
  "APPLE_APP_ID_MISMATCH", "APPLE_APP_ID_MISSING", "APPLE_NOTIFICATION_STALE", "APPLE_NOTIFICATION_FROM_FUTURE",
];
const rejectionReasons = [
  "payload_too_large", "body_too_large", "internal", "stale_certificate", "source_ip_outside_range", "source_ip_logged",
];
export const appleScopeRefusedCounter = counter("aicos.iap.apple_scope_refused", ({ code, mode }) => ({
  code: code && scopeCodes.includes(code) ? code : "unknown",
  mode: mode === "legacy" || mode === "reliable" ? mode : "unknown",
}));
export const appleNotifyRejectedCounter = counter("aicos.iap.apple_notify_rejected", ({ reason }) => ({
  reason: reason && rejectionReasons.includes(reason) ? reason : "unknown",
}));

export function createReadDurationHistogram() {
  return histogram("aicos.http.read.duration_ms", {
    unit: "ms",
    advice: { explicitBucketBoundaries: [5, 10, 25, 50, 100, 200, 300, 400, 500, 600, 750, 1000, 2500, 5000, 10000] },
  });
}

export const runDurationHistogram = histogram("aicos.runs.duration_ms", { unit: "ms" }, ({ status }) => ({
  status: status === "FAILED" || status === "COMPLETED" ? status : "unknown",
}));
export const runCostHistogram = histogram("aicos.runs.cost_usd", { unit: "usd" });
export const stepDurationHistogram = histogram("aicos.steps.duration_ms", { unit: "ms" });
