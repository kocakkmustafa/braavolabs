// BIL-02: `config.computerScopes` holds, per person, the apps, window titles and computers they
// allow a step (run/computer-scope.ts). Only that person reads their own part, at
// GET /pipelines/:id/computer-scope. Every other answer that carries a pipeline passes here.
export const scopesKey = "computerScopes";

/** The row without the scopes. A row without them, or without a plain object as config, is returned as it is. */
export function publicPipeline<T extends object>(row: T): T {
  // OTO-04: the two columns of the clock leave as `scheduleClock` only (schedule-clock.ts).
  const { scheduleTimeZone: _zone, scheduleMissedAt: _missed, ...kept } = row as Record<string, unknown>;
  const pipeline = kept as T;
  const config = (pipeline as { config?: unknown }).config;
  if (config === null || typeof config !== "object" || Array.isArray(config) || !Object.hasOwn(config, scopesKey)) return pipeline;
  const { [scopesKey]: _private, ...rest } = config as Record<string, unknown>;
  return { ...pipeline, config: rest };
}
