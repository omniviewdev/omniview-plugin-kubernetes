import { useEffect, useEffectEvent } from 'react';

// Says whether the person is on a section of the page, by the pointer or by the keyboard. The host draws a section from data and tells a page nothing of either; it marks each card with its section's id, which is what this looks for.
// Drawn in the page's layer, and it draws nothing itself. No timer: the person is there until the pointer and the focus are elsewhere.
export function WhileOnSection({ section, onChange }: { readonly section: string; readonly onChange: (on: boolean) => void }) {
  const change = useEffectEvent(onChange);
  useEffect(() => {
    const within = (node: EventTarget | null) => node instanceof Element && node.closest(`[data-detail-section="${section}"]`) !== null;
    let pointer = false;
    let focus = false;
    let on = false;
    const say = () => {
      if (on !== (pointer || focus)) {
        on = !on;
        change(on);
      }
    };
    const listeners = {
      pointerover: (event: Event) => {
        pointer = within(event.target);
        say();
      },
      // The pointer left the window.
      pointerout: (event: Event) => {
        if ((event as PointerEvent).relatedTarget === null) {
          pointer = false;
          say();
        }
      },
      focusin: (event: Event) => {
        focus = within(event.target);
        say();
      },
      focusout: (event: Event) => {
        focus = within((event as FocusEvent).relatedTarget);
        say();
      },
    };
    for (const [type, listener] of Object.entries(listeners)) {
      document.addEventListener(type, listener, true);
    }

    return () => {
      for (const [type, listener] of Object.entries(listeners)) {
        document.removeEventListener(type, listener, true);
      }

      if (on) {
        change(false);
      }
    };
  }, [section]);
  return null;
}
