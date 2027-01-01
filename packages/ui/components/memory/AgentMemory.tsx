"use client";
/** SOH-06, SOH-07: the memory of a company. The server says which parts are open (memory/options.ts); nothing open: `children`, the page as it was. */
import { useEffect, useState, type ReactNode } from "react";
import { NO_OPTIONS, type MemoryOptions } from "../../lib/agent-memory/options";
import { MemoryCandidates } from "./MemoryCandidates";
import { SavedMemory } from "./SavedMemory";
import { useMemoryConnection } from "./parts";
import { WriteMemory } from "./WriteMemory";

export default function AgentMemory({ companyId, children }: { companyId: string; children: ReactNode }) {
  const connection = useMemoryConnection(companyId);
  const [open, setOpen] = useState<{ of: typeof connection; key: number; options: MemoryOptions } | null>(null);
  const [written, setWritten] = useState(0);
  const [allowed, setAllowed] = useState(0);
  useEffect(() => {
    const leave = new AbortController();
    void connection.options(leave.signal).then(options => { if (!leave.signal.aborted) setOpen(before => ({ of: connection, key: (before?.key ?? 0) + 1, options })); });
    return () => leave.abort();
  }, [connection]);
  // An answer for another company or sign-in opens nothing here.
  const { read, review, edit, recovery, capture, roles } = open?.of === connection ? open.options : NO_OPTIONS;
  if (!open || (!read && !review && !capture)) return <>{children}</>;
  return (
    <div key={open.key} className="grid gap-4" style={{ maxWidth: 760 }}>
      {read && <SavedMemory connection={connection} companyId={companyId} edit={edit} recovery={recovery} roles={roles} stamp={allowed} />}
      {review && <MemoryCandidates connection={connection} companyId={companyId} roles={roles} stamp={written} onAllowed={() => setAllowed(n => n + 1)} />}
      {capture && <WriteMemory connection={connection} companyId={companyId} onWritten={() => setWritten(n => n + 1)} />}
    </div>
  );
}
