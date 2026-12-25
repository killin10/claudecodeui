import { providerRuntimeService } from '@/modules/providers/index.js';

import { createSubmissionDispatcher } from './session-submissions.service.js';

/** One dispatcher shared by the API router, Roz, and server startup. */
export const submissionDispatcher = createSubmissionDispatcher(providerRuntimeService);

// Server composition root mounts the API and starts the durable queue dispatcher.
export { createSessionControlRouter } from './session-control.routes.js';
// Roz submits work to the same durable queue as the CLI.
export { sessionControlService } from './session-control.service.js';
// Integration tests exercise the queue with an isolated provider runtime.
export { createSubmissionDispatcher } from './session-submissions.service.js';

// Server lifecycle snapshots owned sessions and enqueues restart continuations.
export { registerRozRestartResumer, resumeSessionsAfterRestart, stopSessionsForRestart } from './session-restart.service.js';
// Roz uses `createSubmissionResult` for interactive runs and `subscribeSubmissionTerminal` for event-driven worker wakeups.
export { createSubmissionResult, subscribeSubmissionTerminal } from './submission-result.js';
