import { useCallback, useEffect, useRef } from 'react';

/** Longer than the second press of a double press takes, in milliseconds. It is measured with a clock that nobody can set back. */
const YOUNG = 600;
type Press = { readonly button: Element | null; readonly about: string | undefined; readonly at: number; readonly held: boolean };
const buttonOf = ({ target }: Event) => target instanceof Element ? target.closest('button') : null;

/** Runs something only for a press that began on its button while the same thing had been on screen for a moment. The second press of a double press on the page before, a key that is held, and a press on what another plan took the place of do nothing. A screen reader presses without a beginning: then only the moment counts. */
export function useBegun(about: string | undefined, run: () => void) {
  const shown = useRef({ about, at: 0 }), press = useRef<Press>(undefined), clicked = useRef<Element | null>(null);
  useEffect(() => { shown.current = { about, at: performance.now() }; }, [about]);
  useEffect(() => {
    const begins = (event: Event) => { press.current = { button: buttonOf(event), about: shown.current.about, at: performance.now(), held: event instanceof KeyboardEvent && event.repeat }; };
    const ends = (event: Event) => { clicked.current = buttonOf(event); };
    window.addEventListener('pointerdown', begins, true); window.addEventListener('keydown', begins, true); window.addEventListener('click', ends, true);
    return () => { window.removeEventListener('pointerdown', begins, true); window.removeEventListener('keydown', begins, true); window.removeEventListener('click', ends, true); };
  }, []);
  return useCallback(() => {
    const { current: began } = press, own = began && began.button !== null && began.button === clicked.current ? began : undefined;
    press.current = undefined;
    if (about === undefined || shown.current.about !== about || own?.held || (own && own.about !== about) || (own?.at ?? performance.now()) - shown.current.at < YOUNG) return;
    run();
  }, [about, run]);
}
