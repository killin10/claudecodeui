import { randomUUID } from 'node:crypto';

import { getConnection } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

/** The API grants immutable text to the assistant. Task turns freeze the selected versions across cloud models. */
export const agentResources = {
  add(owner: number, name: string, body: string) {
    const id = randomUUID();
    getConnection().prepare('INSERT INTO agent_resources VALUES (?,?,?,?)').run(id, owner, name, body);
    return { id, name };
  },
  list(owner: number) {
    return getConnection()
      .prepare('SELECT id,name FROM agent_resources WHERE owner=? ORDER BY rowid DESC')
      .all(owner);
  },
  snapshot(owner: number, task: string, selected: unknown) {
    if (!Array.isArray(selected) || selected.length > 8 || !selected.every((id) => typeof id === 'string')) {
      throw new AppError('Select up to eight text resources.', { statusCode: 400 });
    }
    const db = getConnection();
    const linked = task
      ? (db.prepare('SELECT resource FROM agent_task_resources WHERE task=?').all(task) as {
          resource: string;
        }[])
      : [];
    const ids = new Set<string>([...linked.map((row) => row.resource), ...selected]);
    if (ids.size > 8) throw new AppError('A task supports eight text resources.', { statusCode: 400 });
    return [...ids].map((id) => {
      const row = db
        .prepare('SELECT id,name,body FROM agent_resources WHERE id=? AND owner=?')
        .get(id, owner) as { id: string; name: string; body: string } | undefined;
      if (!row) throw new AppError('Resource not found.', { statusCode: 404 });
      if (task) db.prepare('INSERT OR IGNORE INTO agent_task_resources VALUES (?,?)').run(task, id);
      return row;
    });
  },
};
