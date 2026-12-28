/** Safari does not focus a button that was pressed. Give the button the focus before a Sheet opens, so that the Sheet can give it back when it closes. */
export function focusPressed(): void {
  const target = window.event?.target;
  if (target instanceof Element) target.closest('button')?.focus({ preventScroll: true });
}
