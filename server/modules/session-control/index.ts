import { providerRuntimeService } from '@/modules/providers/index.js';

import { createSubmissionDispatcher } from './session-submissions.service.js';

/** One dispatcher shared by the API router, schedules cancellation, and server startup. */
export const submissionDispatcher = createSubmissionDispatcher(providerRuntimeService);

// Server composition root mounts the API and starts the durable queue dispatcher.
export { createSessionControlRouter } from './session-control.routes.js';
// Schedules reuses session configuration, durable enqueue, idempotency receipts, and result lookup.
export { sessionControlService } from './session-control.service.js';
export { peekReceipt, runWithReceipt } from './idempotency.js';
// Schedules integration tests exercise the same queue with an isolated provider runtime.
export { createSubmissionDispatcher } from './session-submissions.service.js';

// Server lifecycle snapshots owned sessions and enqueues restart continuations.
export { registerAssistantRestartResumer, resumeSessionsAfterRestart, stopSessionsForRestart } from './session-restart.service.js';
// Personal Agent uses `createSubmissionResult` for interactive runs and `subscribeSubmissionTerminal` for event-driven worker wakeups.
export { createSubmissionResult, subscribeSubmissionTerminal } from './submission-result.js';
