"use client";

/**
 * Stands between an element of the shell and the page inside it. When the page has not arrived yet, React starts the piece
 * it waits for again. Directly inside an element that piece is the element itself, and React then looks for `<main>` among
 * the children of `<main>` and draws the whole page anew (error 418). With this between them only the page starts again.
 */
export default function PageSlot({ children }: { children: React.ReactNode }) {
  return children;
}
