// Test support only: finds what says the name of a connection with no tile beside it.

/** How far above the text of a name its tile may be: the name, the box that cuts it, the row. */
const REACH = 3;
const TILE = '[data-ov-part="avatar"]';
/** What says it in words alone: what assistive technology reads, and the heads and filters that the kit draws from text. */
const WORDS = '[hidden], [role="status"], [aria-live], [role="columnheader"], thead, [class*="Checkbox"], [role="listbox"]:not(:has([data-ov-part="avatar"]))';

/** The elements that say `name` and have no tile, by their text. Nothing that says it at all is a fault of the test. */
export function untiled(name: string, root: ParentNode = document.body): readonly string[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT), found: string[] = [];
  let said = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const { parentElement } = node;
    if (!parentElement || !node.textContent?.includes(name) || parentElement.closest(WORDS)) continue;
    said += 1;
    let near = parentElement;
    for (let step = 0; step < REACH && near.parentElement && !near.querySelector(TILE); step += 1) near = near.parentElement;
    if (!near.querySelector(TILE)) found.push(parentElement.outerHTML.slice(0, 200));
  }
  return said ? found : ['nothing says the name'];
}
