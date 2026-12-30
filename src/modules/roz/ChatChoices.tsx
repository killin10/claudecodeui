import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { ChoiceForm } from '@/modules/roz/ChoiceForm';
import type { ChatAssistantReply, RozChoiceDraft } from '@/shared/types';
import { rozChoiceAnswer, type RozChoices, type RozMessageReply } from '@shared/roz';

/** The Roz page fills this inline assistant slot for its active conversation only. */
export function ChatChoices({ reply, target, choices, saved, save }: {
  reply: ChatAssistantReply; target: RozMessageReply; choices: RozChoices;
  saved?: RozChoiceDraft; save: (draft: RozChoiceDraft) => void;
}) {
  const { t } = useTranslation('roz');
  // This question's edits survive virtualization and conversation changes in the page-owned cache.
  const [draft, setDraft] = useState<RozChoiceDraft>(saved ?? { selected: [], text: '' });
  const change = (next: RozChoiceDraft) => { save(next); setDraft(next); };
  // The socket write is not acceptance. The host removes this form only on authoritative history or receipt.
  const [sending, setSending] = useState(false);
  // Show a rejected dispatch without discarding the answer.
  const [error, setError] = useState('');
  const send = async (ids: string[]) => {
    if (sending || reply.busy) return;
    setSending(true);
    setError('');
    try {
      const result = await reply.sendText(rozChoiceAnswer(choices, ids, draft.text), { rozMessageReply: target });
      if (result !== 'sent') setError(t(result === 'draft' ? 'choiceDraft' : 'choiceFailed'));
    } catch {
      setError(t('choiceFailed'));
    } finally {
      setSending(false);
    }
  };
  return <ChoiceForm variant="chat" choices={choices} text={draft.text} selected={draft.selected} busy={sending || reply.busy}
    onText={text => change({ ...draft, text })} onSelect={selected => change({ ...draft, selected })}
    onSend={ids => void send(ids)} error={error} />;
}
