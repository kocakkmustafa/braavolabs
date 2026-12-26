/** A control that was disabled or removed while it had the focus drops the keyboard to the page: it goes on at `target`. Focus elsewhere stays. */
export function focusIfLost(target: Pick<HTMLElement, "focus"> | null, page: Pick<Document, "activeElement" | "body"> = document): void {
  if (!page.activeElement || page.activeElement === page.body) target?.focus({ preventScroll: true });
}
