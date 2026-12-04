import { getConnection } from '@/modules/database/index.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

import { agentService } from './agent.service.js';
import { collectAssistantText } from './agent-results.js';

/** The conversation route adds a transient preview to the owner's durable timeline. */
export function getAgentConversation(owner: number) {
  const work = getConnection()
    .prepare(`SELECT s.session_id AS session FROM agent_runs r
      LEFT JOIN session_submissions s ON s.id=r.submission AND s.session_id=r.session
        AND s.user_id=r.owner AND s.state='running' AND r.state='active'
      WHERE r.owner=? AND r.task='' AND r.state IN ('queued','active')
      ORDER BY s.session_id IS NULL LIMIT 1`)
    .get(owner) as { session: string | null } | undefined;
  const live = work?.session ? chatRunRegistry.getRun(work.session) : undefined;
  return {
    messages: agentService.messages(owner),
    pending: Boolean(work),
    reply: live?.status === 'running' ? collectAssistantText(live.events) : '',
  };
}
