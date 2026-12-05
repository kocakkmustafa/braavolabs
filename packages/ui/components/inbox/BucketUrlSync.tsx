"use client";
/**
 * BRA-240 — URL'deki `?bucket=` değerini her değişimde okur (yalnız bayrak `NEXT_PUBLIC_UX_INBOX`, `JobsInbox waitingStrip`).
 * `/approvals` yönlenmesi, tarayıcı geri/ileri ve aynı sayfa içi gezinme bileşeni yeniden kurmaz; ilk yüklemede bir kez okumak yetmez.
 * Geçerli kova → o sekme; parametre yok ya da geçersiz → `null` (çağıran varsayılan sekmeyi seçer). Dış girdi beyaz listeyle süzülür.
 */
import { useEffect, useRef } from "react";
import { useSearchParams } from "next/navigation";
import type { InboxBucket } from "@ai-company-os/core";
import { INBOX_TABS } from "../../lib/inbox";
import { bucketFromQuery } from "../../lib/ux-inbox/waiting";

export default function BucketUrlSync({ onBucket }: { onBucket: (bucket: InboxBucket | null) => void }) {
  const param = useSearchParams().get("bucket");
  const latest = useRef(onBucket);
  latest.current = onBucket;
  useEffect(() => { latest.current(bucketFromQuery(param, INBOX_TABS)); }, [param]);
  return null;
}
