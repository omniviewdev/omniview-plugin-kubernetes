import { createContext, useContext } from 'react';

// The window's store holds the visual of every object, keyed by its address (`visual.ts`): the glyph a pack's rule or a person gave this ConfigMap, over the glyph of its type. The tab knows the address of the objects it read (`ObjectFacts.addressKey`), so every chip or name
// in it that stands for one asks this for the key to hand the kit as `visual`. An object the tab did not read, a kind it does not read (a claim, a service account) and a page that reads none (the Overview's table of volumes) have no key: the chip wears the glyph of its type.

/** The key of the visual of the object that a reference names, or none where the tab has not read it. */
export type ObjectVisualOf = (kind: string, name: string) => string | undefined;

const NONE: ObjectVisualOf = () => undefined;

export const ObjectVisualContext = createContext<ObjectVisualOf>(NONE);

export const useObjectVisual = (): ObjectVisualOf => useContext(ObjectVisualContext);
