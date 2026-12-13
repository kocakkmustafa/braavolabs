"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAppStore } from "./store";
import { restoreSessionFromCookie } from "./api";
import { isCookieMode } from "./cookie-session";

/**
 * The guard decision, separated from React so it is unit-testable.
 * Flag OFF: no token -> /login at once (unchanged).
 * Cookie mode: no in-memory token after a reload is normal; rebuild the
 * session from the httpOnly cookie with one silent refresh first, and only
 * redirect if that fails. Resolves true when the caller should keep showing
 * the page.
 */
export async function runAuthGuard(opts: {
  hydrated: boolean;
  token: string | null;
  redirect: (path: string) => void;
}): Promise<boolean> {
  const { hydrated, token, redirect } = opts;
  if (!hydrated) return false;
  if (token) return true;
  if (isCookieMode() && (await restoreSessionFromCookie())) return true;
  redirect("/login");
  return false;
}

/**
 * Waits for Zustand hydration before checking auth.
 * Returns { token, hydrated } — render a loader until hydrated is true.
 * If hydrated and no token → redirects to /login.
 */
export function useAuthGuard() {
  const token = useAppStore((s) => s.token);
  const hydrated = useAppStore((s) => s._hydrated);
  const router = useRouter();
  // Cookie mode: stay on the loader while the silent refresh is in flight.
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    // replace, not push — see login/page.tsx for the full reasoning.
    // Symmetrical fix: anonymous user on /dashboard gets bounced to
    // /login. push() leaves /dashboard in history → back-button takes
    // them BACK to /dashboard → useEffect runs again → push /login →
    // infinite forward-back loop, makes the back button feel broken.
    // replace() collapses the redirect so back-button skips both pages.
    if (hydrated && !token && isCookieMode()) setRestoring(true);
    let live = true;
    void runAuthGuard({ hydrated, token, redirect: (p) => router.replace(p) })
      .finally(() => { if (live) setRestoring(false); });
    return () => { live = false; };
  }, [hydrated, token, router]);

  return { token, hydrated: hydrated && !restoring };
}
