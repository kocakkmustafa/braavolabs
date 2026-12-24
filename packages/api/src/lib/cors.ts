import type { CorsOptions } from "cors";

/** The addresses our own web client may call from. */
export function webOrigins(nodeEnv: string, appUrl: string, allowedOrigins?: string): string[] {
  const extras = (allowedOrigins ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return nodeEnv === "production" ? [appUrl, ...extras] : [appUrl, "http://localhost:3000", "http://localhost:3001", ...extras];
}

// Keep the existing policy independent of boot-time services so the real
// middleware contract can be tested without starting workers or a database.
export function createCorsOptions(
  nodeEnv: string,
  appUrl: string,
  allowedOrigins?: string,
): CorsOptions {
  return {
    origin: webOrigins(nodeEnv, appUrl, allowedOrigins),
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    // Cookie-mode requests retain the explicit CSRF custom-header preflight.
    allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
    // BRA-P0-04b: tarayıcı web istemcisi sayfalı /approvals yanıtının imlecini okuyabilsin.
    // BRA-121: sayfasız listelerde 100 satır tavanı kesildiğinde X-Result-Truncated da okunabilsin.
    exposedHeaders: ["X-Next-Cursor", "X-Result-Truncated"],
    maxAge: 86400,
  };
}
