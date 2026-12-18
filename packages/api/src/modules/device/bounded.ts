// ioredis may wait across reconnects indefinitely. Optional activity must
// never hold up normal pushes. Timed-out reads cannot authorize suppression.
export async function bounded<T>(operation: Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([operation, new Promise<T>(resolve => {
      timer = setTimeout(() => resolve(fallback), 500);
    })]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}
