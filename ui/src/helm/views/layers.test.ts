import { describe, expect, it } from 'vitest';

import { reachOf, routeOf, type Box } from './layers';

it('reaches both ways from a card in a circle', () => {
  const lines = [['a', 'b'], ['b', 'c'], ['c', 'a'], ['d', 'c'], ['x', 'y']].map(([from, to]) => ({ id: `${from}>${to}`, from: from!, to: to! }));
  expect([...reachOf(lines, 'a')].sort()).toEqual(['a', 'b', 'c', 'd']);
});

it('goes back to an earlier lane between the lanes, where no card stands', () => {
  const workload = (top: number): Box => ({ left: 420, right: 590, top, bottom: top + 80, lane: 2 }), service: Box = { left: 210, right: 380, top: 500, bottom: 550, lane: 1 };
  for (const from of [workload(0), workload(490), workload(900)]) {
    const { path, turn, end } = routeOf(from, service, 1, false, [from, service]), xs = [...path.matchAll(/(-?[\d.]+) -?[\d.]+/g)].map(([, x]) => Number(x));
    expect(xs[0]).toBe(from.left);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(service.right);
    expect(Math.max(...xs)).toBeLessThanOrEqual(from.left);
    expect([end[0], turn]).toEqual([service.right + 2, 180]);
  }
});

describe('no line crosses a card that is not its own', () => {
  const LEFT = [16, 226, 436, 646], WIDTH = 170;
  /** Cards of any height, as wrapped names and the lid of another release make them, in rows that are centred. */
  const rows = [[[90, 60], [50], [104], [66, 52, 90]], [[70], [], [44], [60]], [[], [88], [], []], [[52], [76, 50], [120, 60], [44]], [[], [40], [98], []]];
  const boxes: Box[] = [];
  let top = 30;
  for (const row of rows) {
    const high = Math.max(...row.map(cell => cell.reduce((sum, height) => sum + height + 8, 0)));
    row.forEach((cell, lane) => { let at = top + (high - cell.reduce((sum, height) => sum + height + 8, 0)) / 2; for (const height of cell) { boxes.push({ left: LEFT[lane]!, right: LEFT[lane]! + WIDTH, top: at, bottom: at + height, lane }); at += height + 8; } });
    top += high + 16;
  }
  const crossed = (path: string, own: readonly Box[]) => {
    const points = [...path.matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map(([, x, y]) => [Number(x), Number(y)] as const);
    return points.slice(1).some(([x2, y2], i) => { const [x1, y1] = points[i]!; return boxes.some(box => !own.includes(box) && Math.max(x1, x2) > box.left && Math.min(x1, x2) < box.right && Math.max(y1, y2) > box.top && Math.min(y1, y2) < box.bottom); });
  };
  it.each([0, 1, 2])('from any card to any card of another lane, on track %s', track => {
    const bad = boxes.flatMap(from => boxes.flatMap(to => from.lane !== to.lane && crossed(routeOf(from, to, track, false, boxes).path, [from, to]) ? [`${from.lane}/${from.top} > ${to.lane}/${to.top}`] : []));
    expect(bad).toEqual([]);
  });
});
