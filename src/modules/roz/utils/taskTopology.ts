import type { RozTaskListItem } from '@shared/roz';

const GAP = 56;
const HEIGHT = 116;
const ROW = HEIGHT + 16;
const INSET = 18;

/** Longest prerequisite path determines each column. Only visible active rows participate. */
export function taskTopology<T extends { task: RozTaskListItem }>(rows: T[], available: number) {
  const byId = new Map(rows.map(row => [row.task.id, row]));
  const children = new Map<string, string[]>();
  const incoming = new Map<string, number>();
  for (const { task } of rows) {
    for (const id of task.dependsOn ?? []) {
      if (!byId.has(id)) continue;
      const targets = children.get(id) ?? [];
      targets.push(task.id);
      children.set(id, targets);
      incoming.set(task.id, (incoming.get(task.id) ?? 0) + 1);
    }
  }
  if (!incoming.size) return null;

  const rest = rows.filter(({ task }) => !incoming.has(task.id) && !children.has(task.id));
  let ready = rows.filter(({ task }) => !incoming.has(task.id) && children.has(task.id));
  const layers: T[][] = [];
  let tallest = 0;
  while (ready.length) {
    layers.push(ready);
    tallest = Math.max(tallest, ready.length);
    const next: T[] = [];
    for (const { task } of ready) {
      for (const id of children.get(task.id) ?? []) {
        const count = incoming.get(id)! - 1;
        if (count) incoming.set(id, count);
        else {
          incoming.delete(id);
          next.push(byId.get(id)!);
        }
      }
    }
    ready = next;
  }
  // A cycle (including a self-reference) must never hide tasks or imply a false order.
  if (incoming.size) return null;

  const card = Math.max(208, Math.min(320, Math.floor((available - 2 * INSET + GAP) / layers.length) - GAP));
  const width = 2 * INSET + layers.length * (card + GAP) - GAP;
  const height = 2 * INSET + (tallest - 1) * ROW + HEIGHT;
  const tops = new Map<string, number>();
  const nodes = layers.flatMap((layer, column) => layer.map((row, index) => {
    const parents = row.task.dependsOn ?? [];
    // Keep a lone intermediate step in its parent's lane so a parallel branch can pass it.
    const aligned = layer.length === 1 && column < layers.length - 1 && parents.length === 1
      ? tops.get(parents[0]) : undefined;
    const top = aligned ?? INSET + ((tallest - layer.length) / 2 + index) * ROW;
    tops.set(row.task.id, top);
    return { ...row, column, left: INSET + column * (card + GAP), top };
  }));
  const positions = new Map(nodes.map(node => [node.task.id, node]));
  const edges = nodes.flatMap(source => (children.get(source.task.id) ?? []).map(id => {
    const target = positions.get(id)!;
    const x = source.left + card + 2;
    const y = source.top + HEIGHT / 2;
    const end = target.left - 5;
    const endY = target.top + HEIGHT / 2;
    const bend = end - 24;
    let path = `M${x} ${y}`;
    if (target.column > source.column + 1) {
      // Use an open horizontal lane, or detour around occupied columns in the nearer gutter.
      const blocked = layers.slice(source.column + 1, target.column).some(layer =>
        layer.some(({ task }) => Math.abs(tops.get(task.id)! - source.top) < HEIGHT / 2 + 4));
      if (blocked) {
        const gutter = y < height / 2 ? 8 : height - 8;
        path += ` C${x + 42} ${y} ${x + 8} ${gutter} ${x + 46} ${gutter} H${end - 46}`;
        path += ` C${end - 8} ${gutter} ${end - 42} ${endY} ${end} ${endY}`;
      } else {
        path += ` H${end - 50} C${bend} ${y} ${bend} ${endY} ${end} ${endY}`;
      }
    } else {
      path += ` C${bend} ${y} ${bend} ${endY} ${end} ${endY}`;
    }
    return { from: source.task.id, to: id, x, y, path, arrow: `M${end - 5} ${endY - 4} l5 4 -5 4` };
  }));
  return { width, height, card, nodes, edges, rest };
}
