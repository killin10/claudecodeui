# Repository guidance

## Local deployment

For deployment or redeployment, read `docs/local-deployment.md` and use `npm run deploy:local`. On macOS this submits an independent one-shot task, safe to initiate from CloudCLI itself. Submission is not completion: retain the returned task paths, query `npm run deploy:local -- --status`, inspect the log, and verify the active release and service health before reporting success. After an interrupted conversation, inspect the existing task before submitting another deployment. Do not use `launchctl submit`, ad hoc background shells, or direct `activate()` calls to resume deployment. Do not remove execution claims or locks without checking the owning task and processes.

## Backend code

For every task that creates, modifies, refactors, or reviews backend code under `server/`, load and follow `$backend-module-standards` from `.agents/skills/backend-module-standards/SKILL.md`. Apply it only to backend code; do not impose those architecture rules on the frontend.

## Frontend code

For every task that creates, modifies, refactors, or reviews frontend code under `src/`, load and follow `$frontend-module-standards` from `.agents/skills/frontend-module-standards/SKILL.md`. Apply it only to frontend code; do not impose those architecture rules on the backend.
