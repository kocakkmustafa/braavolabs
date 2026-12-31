"use client";
import { type ReactNode, useId } from "react";

/** A visible label tied to its control. */
export default function Field({ label, children }: { label: ReactNode; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="bv-micro block mb-1.5">{label}</label>
      {children(id)}
    </div>
  );
}
