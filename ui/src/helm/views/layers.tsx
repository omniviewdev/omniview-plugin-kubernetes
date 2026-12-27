import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';

import styles from './layers.module.css';

// A map that reads from left to right: lanes, rows of what belongs together, cards, and the lines between them.
// The canvas of the kit shrinks a graph to its pane, gives a card one line and has no place for Pods on it. This one has no camera: a card is as wide as there is room and as high as its text, and the page scrolls.

export type Lane = { readonly id: string; readonly label: string };
export type Strand = { readonly id: string; readonly cells: Readonly<Record<string, readonly string[]>> };
export type LayerLine = { readonly id: string; readonly from: string; readonly to: string; readonly tone?: 'weak' | 'broken' | undefined };
type Point = readonly [number, number];

const RADIUS = 7;
/** Straight runs with round corners. */
function rounded(points: readonly Point[]): string {
  let path = `M${points[0].join(' ')}`;
  for (let i = 1; i < points.length; i += 1) {
    const [x, y] = points[i], next = points[i + 1], [px, py] = points[i - 1];
    if (!next) return `${path}L${x} ${y}`;
    const before = Math.hypot(x - px, y - py), after = Math.hypot(next[0] - x, next[1] - y), r = Math.min(RADIUS, before / 2, after / 2);
    path += r < 0.5 ? `L${x} ${y}` : `L${x - (x - px) / before * r} ${y - (y - py) / before * r}Q${x} ${y} ${x + (next[0] - x) / after * r} ${y + (next[1] - y) / after * r}`;
  }
  return path;
}
type Route = { readonly path: string; readonly end: Point; /** Of the head, in degrees. */ readonly turn: number };
type Drawn = LayerLine & Route;
export type Box = { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number; readonly lane: number };
/** The way from one card to another. It turns only between the lanes, where no card stands. `track` tells the sources of a lane apart. */
export function routeOf(a: Box, b: Box, track: number, stacked: boolean, boxes: Iterable<Box>): Route {
  const ay = (a.top + a.bottom) / 2, by = (b.top + b.bottom) / 2, apart = 5 * track;
  if (stacked) { const x = a.left - 10 - apart; return { path: rounded([[a.left, ay], [x, ay], [x, by], [b.left - 2, by]]), end: [b.left - 2, by], turn: 0 }; }
  const on = b.left >= a.right;
  // What leads back leaves where lines come in and ends where they leave. Below the middle it lies on none of those.
  const [from, y1, first] = on ? [a.right, ay, a.right + 14 + apart] : [a.left, a.bottom - 10, a.left - 10 - apart], [end, y2, last] = on ? [b.left - 2, by, b.left - 14 - apart] : [b.right + 2, b.bottom - 10, b.right + 10 + apart];
  const turn = on ? 0 : 180;
  if (Math.abs(a.lane - b.lane) < 2) { const x = on ? last : first; return { path: rounded(Math.abs(y1 - y2) < 1 ? [[from, y1], [end, y2]] : [[from, y1], [x, y1], [x, y2], [end, y2]]), end: [end, y2], turn }; }
  // Past the lanes between them it goes at a height where none of their cards stands, the nearest one to its end.
  const between = [...boxes].filter(({ lane }) => (lane - a.lane) * (lane - b.lane) < 0), isFree = (y: number) => between.every(({ top, bottom }) => y <= top - 2 || y >= bottom + 2);
  const y = [y2, y1, ...between.flatMap(({ top, bottom }) => [top - 4, bottom + 4])].filter(isFree).sort((one, other) => Math.abs(one - y2) - Math.abs(other - y2))[0] ?? y2;
  return { path: rounded([[from, y1], [first, y1], [first, y], [last, y], [last, y2], [end, y2]]), end: [end, y2], turn };
}
/** How far the page has to go so that what a person looks at stays: as far as most of the cards on the screen went. */
export function shiftOf(before: ReadonlyMap<string, number>, after: ReadonlyMap<string, number>, top: number, height: number): number {
  const votes = new Map<number, number>();
  let best = 0;
  for (const [id, was] of [...before].filter(([, at]) => at >= top && at < top + height).sort(([, a], [, b]) => a - b)) {
    const is = after.get(id);
    if (is === undefined) continue;
    const by = Math.round(is - was), count = (votes.get(by) ?? 0) + 1;
    votes.set(by, count);
    if (count > (votes.get(best) ?? 0)) best = by;
  }
  return best;
}
const scrolls = (element: HTMLElement) => element.scrollHeight > element.clientHeight && /auto|scroll/.test(getComputedStyle(element).overflowY);
function scrollerOf(root: HTMLElement): HTMLElement | undefined {
  for (let at = root.parentElement; at; at = at.parentElement) if (scrolls(at)) return at;
  return undefined;
}
/** The lines between the cards as they stand. */
function linesIn(root: HTMLElement, lines: readonly LayerLine[]): readonly Drawn[] {
  const origin = root.getBoundingClientRect(), boxes = new Map<string, Box>();
  for (const card of root.querySelectorAll<HTMLElement>('[data-node]')) {
    const { left, right, top, bottom } = card.getBoundingClientRect();
    boxes.set(card.dataset.node!, { left: left - origin.left, right: right - origin.left, top: top - origin.top, bottom: bottom - origin.top, lane: Number(card.dataset.lane) });
  }
  const stacked = getComputedStyle(root).getPropertyValue('--stacked').trim() === '1';
  // Every source has a track of its own before the lane that it leads to, so two of them never look like one.
  const tracks = new Map<number, string[]>();
  return lines.flatMap((line): Drawn | [] => {
    const a = boxes.get(line.from), b = boxes.get(line.to);
    if (!a || !b) return [];
    const own = tracks.get(b.lane) ?? [];
    if (!own.includes(line.from)) { own.push(line.from); tracks.set(b.lane, own); }
    return { ...line, ...routeOf(a, b, own.indexOf(line.from) % 3, stacked, boxes.values()) };
  });
}

type LayersProps = {
  readonly label: string; readonly lanes: readonly Lane[]; readonly strands: readonly Strand[]; readonly lines: readonly LayerLine[];
  readonly card: (id: string) => ReactNode; readonly nameOf: (id: string) => string;
  readonly selected?: string | undefined; /** What a person chose. An answer can change `selected`, and this never. */ readonly choice?: string | undefined; readonly line?: string | undefined; readonly onSelect: (id: string | undefined) => void; readonly onOpen?: ((id: string) => void) | undefined;
  /** Makes a line that has a name something to press. */
  readonly onLine?: ((id: string) => void) | undefined; readonly lineName?: ((id: string) => string | undefined) | undefined;
  /** What stays strong while a person looks at a part. Without it everything does. */
  readonly strong?: ReadonlySet<string> | undefined;
};
export function Layers({ label, lanes, strands, lines, card, nameOf, selected, choice, line: chosen, onSelect, onOpen, onLine, lineName, strong }: LayersProps) {
  const root = useRef<HTMLDivElement>(null), [drawn, setDrawn] = useState<readonly Drawn[]>([]), [focused, setFocused] = useState<string>();
  const order = strands.flatMap(({ cells }) => lanes.flatMap(({ id }) => cells[id] ?? []));
  const stop = focused && order.includes(focused) ? focused : selected && order.includes(selected) ? selected : order[0];
  // A card that something happens to goes up, and the engine of a browser that keeps the place of a card would go up with it. So the place is kept here: of the cards that stay beside each other.
  const places = useRef<ReadonlyMap<string, number>>(new Map()), seen = useRef<{ readonly of: HTMLElement; /** Where a person wants it, */ readonly top: number; /** and as far as it can go for now: a map can be short for a moment. */ readonly at: number }>(undefined);
  const measure = useCallback(() => {
    const map = root.current;
    if (!map) return;
    const last = seen.current, from = map.getBoundingClientRect().top;
    const next = new Map([...map.querySelectorAll<HTMLElement>('[data-node]')].map(card => [card.dataset.node!, card.getBoundingClientRect().top - from] as const));
    if (last?.of.isConnected && last.top > 0) {
      // Where the map begins in what scrolls. What is above it does not move with it.
      const start = from - last.of.getBoundingClientRect().top + last.of.scrollTop, by = shiftOf(places.current, next, last.top - start, last.of.clientHeight);
      if (by || last.top !== last.at) last.of.scrollTop = last.top + by;
      seen.current = { of: last.of, top: last.top + by, at: last.of.scrollTop };
    }
    // Room under the last row, so that a map that scrolls can keep the place at its end too.
    const pane = map.parentElement!;
    map.toggleAttribute('data-long', map.lastElementChild !== null && map.lastElementChild.getBoundingClientRect().bottom - from > pane.clientHeight);
    places.current = next;
    setDrawn(linesIn(map, lines));
  }, [lines]);
  useLayoutEffect(() => {
    const note = ({ target }: Event) => { if (target instanceof HTMLElement && root.current && target.contains(root.current) && target === scrollerOf(root.current) && (target !== seen.current?.of || target.scrollTop !== seen.current.at)) seen.current = { of: target, top: target.scrollTop, at: target.scrollTop }; };
    document.addEventListener('scroll', note, { capture: true, passive: true });
    return () => { document.removeEventListener('scroll', note, { capture: true }); };
  }, []);
  useLayoutEffect(() => {
    measure();
    const observer = new ResizeObserver(measure);
    if (root.current) for (const element of [root.current, ...root.current.querySelectorAll('[data-node]')]) observer.observe(element);
    return () => { observer.disconnect(); };
  }, [measure, strands]);
  // What held the focus can go away with the choice, such as a row of the panel beside the map. The keyboard goes on at the card then. Only a person's choice does that, and nothing scrolls.
  const last = useRef(choice);
  useLayoutEffect(() => {
    if (last.current === choice) return;
    last.current = choice;
    if (choice !== undefined && document.activeElement === document.body) [...root.current?.querySelectorAll<HTMLElement>('[data-node]') ?? []].find(item => item.dataset.node === selected)?.querySelector('button')?.focus({ preventScroll: true });
  }, [choice, selected]);
  // The map is one stop of the Tab key. Inside, Left and Right follow the lines of a card, Up and Down go to its Pods and to the next card.
  const move = (event: KeyboardEvent<HTMLElement>) => {
    const box = root.current, { key, target } = event;
    if (!box || !(target instanceof Element)) return;
    const card = target.closest<HTMLElement>('[data-node]'), line = target.closest<SVGElement>('[data-line]');
    const go = (next: Element | null | undefined) => { if (next instanceof HTMLElement || next instanceof SVGElement) { event.preventDefault(); next.focus(); } };
    const cardOf = (id: string | undefined) => [...box.querySelectorAll<HTMLElement>('[data-node]')].find(item => item.dataset.node === id)?.querySelector('button');
    if (key === 'Escape') {
      if (line) go(cardOf(line.dataset.from));
      else if (selected || chosen) { event.preventDefault(); onSelect(undefined); }
      return;
    }
    const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
    const linesOf = (id: string | undefined, end: 'from' | 'to') => [...box.querySelectorAll<SVGElement>('[data-line]')].filter(item => item.dataset[end] === id);
    if (line) {
      if (key === 'Enter' || key === ' ') { event.preventDefault(); onLine?.(line.dataset.line!); }
      else if (step?.[0]) go(cardOf(step[0] > 0 ? line.dataset.to : line.dataset.from));
      else if (step) { const all = linesOf(line.dataset.from, 'from'); go(all[all.indexOf(line) + step[1]]); }
      return;
    }
    if (!card || !step) return;
    const [hit, ...parts] = card.querySelectorAll('button'), at = parts.indexOf(target as HTMLButtonElement);
    if (at >= 0 && step[0]) { go(parts[at + step[0]]); return; }
    if (at >= 0 && step[1] < 0) { go(hit); return; }
    if (at < 0 && step[1] > 0 && parts.length) { go(parts[0]); return; }
    const [way] = step[0] ? linesOf(card.dataset.node, step[0] > 0 ? 'from' : 'to') : [];
    if (way) { go(way); return; }
    const lane = Number(card.dataset.lane), { top } = card.getBoundingClientRect();
    const far = (item: { readonly lane: number; readonly top: number }) => Math.abs(item.lane - lane) * 1e6 + Math.abs(item.top - top);
    const near = [...box.querySelectorAll<HTMLElement>('[data-node]')].map(element => ({ element, lane: Number(element.dataset.lane), top: element.getBoundingClientRect().top }))
      .filter(item => step[0] ? (item.lane - lane) * step[0] > 0 : item.lane === lane && (item.top - top) * step[1] > 1).sort((a, b) => far(a) - far(b));
    go(near[0]?.element.querySelector('button'));
  };
  const alive = ({ id, from, to }: LayerLine) => chosen ? id === chosen : !strong || (strong.has(from) && strong.has(to));
  // The buttons inside take the keys. The group only moves the focus from one to the next.
  // eslint-disable-next-line jsx-a11y-x/no-noninteractive-element-interactions
  return <div className={styles.scroll} data-layers=""><div ref={root} className={styles.map} role="group" aria-label={label} onKeyDown={move} style={{ '--lanes': lanes.length } as CSSProperties}>
    <div className={styles.heads}>{lanes.map(lane => <div key={lane.id}>{lane.label}</div>)}</div>
    <svg className={styles.lines}>
      {/* What stands back is drawn first, so that nothing of it lies over what a person looks at. */}
      {[...drawn].sort((a, b) => Number(alive(a)) - Number(alive(b))).map(item => <g key={item.id} data-tone={item.tone} data-back={!alive(item) || undefined} data-strong={((strong || chosen) && alive(item)) || undefined}>
        <path className={styles.line} d={item.path} aria-hidden="true" /><path className={styles.arrow} aria-hidden="true" d="M-5 -3.5L0 0L-5 3.5" transform={`translate(${item.end[0]} ${item.end[1]}) rotate(${item.turn})`} />
        {onLine && lineName?.(item.id) !== undefined && <path className={styles.press} d={item.path} role="button" tabIndex={-1} aria-label={lineName(item.id)} aria-pressed={item.id === chosen} data-line={item.id} data-from={item.from} data-to={item.to} onClick={() => { onLine(item.id); }} />}
      </g>)}
    </svg>
    {strands.map(({ id: row, cells }) => <div key={row} className={styles.strand}>{lanes.map((lane, index) => <div key={lane.id} className={styles.cell} data-empty={!cells[lane.id]?.length || undefined}>
      {(cells[lane.id] ?? []).map(id => <div key={id} data-node={id} data-lane={index} className={styles.node} data-on={id === selected || undefined} data-back={(strong && !strong.has(id)) || undefined}>
        <button type="button" className={styles.hit} aria-label={nameOf(id)} aria-pressed={id === selected} tabIndex={id === stop ? 0 : -1} onFocus={() => { setFocused(id); }} onClick={() => { onSelect(id); }} onDoubleClick={() => { onOpen?.(id); }} />
        {card(id)}
      </div>)}
    </div>)}</div>)}
  </div></div>;
}

/** Everything on the way to and from one card. */
export function reachOf(lines: readonly LayerLine[], id: string): ReadonlySet<string> {
  const all = new Set([id]);
  for (const [near, far] of [['from', 'to'], ['to', 'from']] as const) {
    // Each way has a mark of its own: in a circle a card can stand on both.
    const seen = new Set([id]), todo = [id];
    for (let at = todo.pop(); at !== undefined; at = todo.pop()) for (const line of lines) if (line[near] === at && !seen.has(line[far])) { seen.add(line[far]); todo.push(line[far]); all.add(line[far]); }
  }
  return all;
}
