"use client";
/**
 * The panel of a dialog that lies on a page: named, the keyboard goes in and stays, Escape closes, and the focus goes back to
 * where it came from. The overlay around it and its place in the stack stay with the page.
 */
import { type HTMLAttributes, useEffect, useRef } from "react";
import { focusIfLost } from "../lib/focusLost";

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

export default function Dialog({ titleId, onClose, children, style, ...rest }: HTMLAttributes<HTMLDivElement> & { titleId: string; onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    panel.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      const node = panel.current;
      if (!node || event.isComposing || event.defaultPrevented) return;
      // Another dialog on top (the command palette) has its own keys.
      const other = (event.target as Element | null)?.closest?.('[role="dialog"]');
      if (other && other !== node) return;
      if (event.key === "Escape") { close.current(); return; }
      if (event.key !== "Tab") return;
      const items = Array.from(node.querySelectorAll<HTMLElement>(FOCUSABLE));
      const first = items[0], last = items[items.length - 1];
      const active = document.activeElement;
      const outside = !active || active === node || !node.contains(active);
      if (!first) { event.preventDefault(); node.focus(); }
      else if (event.shiftKey && (outside || active === first)) { event.preventDefault(); last!.focus(); }
      else if (!event.shiftKey && (active === last || !node.contains(active))) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("keydown", onKey); opener?.focus(); };
  }, []);
  // A button that went off while something is sent drops the keyboard to the page.
  useEffect(() => { focusIfLost(panel.current); });

  return (
    <div {...rest} ref={panel} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} style={{ outline: "none", ...style }}>
      {children}
    </div>
  );
}
