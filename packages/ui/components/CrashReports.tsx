"use client";
import { useEffect } from "react";
import { followCrashReports, stopCrashReports } from "../lib/crash-reports";
import { useAppStore } from "../lib/store";

/** Follows the session of this page: another account or a sign-out ends the crash reports of the one before. */
export default function CrashReports() {
  const session = useAppStore((s) => (s.token ? `${s.sessionRevision}:${s.tenantId}` : null));
  useEffect(() => {
    if (session !== null) void followCrashReports();
    return stopCrashReports;
  }, [session]);
  return null;
}
