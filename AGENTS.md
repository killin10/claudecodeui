# Repository guidance

## Sync upstream updates

Start on a clean `develop` (`git status -sb`). Run each step in order and stop on error. Never force-push or push `develop`.

1. Run `git remote -v`. Confirm `origin` is the fork and `upstream` fetches from `git@github.com:siteboon/claudecodeui.git`. If `upstream` is missing, run `git remote add -t main upstream git@github.com:siteboon/claudecodeui.git`. Stop if it points to another repository. Keep it fetch-only with `git remote set-url --push upstream /dev/null`, then run `git fetch upstream main`.
2. Run `git switch main` and `git merge --ff-only upstream/main`. Verify `git rev-parse main upstream/main` prints the same commit twice; do not publish local-only commits.
3. You may fast-forward the fork with `git push origin main`. Only `main` is authorized. If the push is rejected, stop and inspect the divergence.
4. Run `git switch develop` and `git merge main`. Resolve any conflicts and complete the merge, respecting any required pre-commit review. Verify `git merge-base --is-ancestor main develop` exits with code 0.

## Local deployment

For deployment or redeployment, read `docs/local-deployment.md` and use `npm run deploy:local`. On macOS this submits an independent one-shot task, safe to initiate from CloudCLI itself. Submission is not completion: retain the returned task paths, query `npm run deploy:local -- --status`, inspect the log, and verify the active release and service health before reporting success. After an interrupted conversation, inspect the existing task before submitting another deployment. Do not use `launchctl submit`, ad hoc background shells, or direct `activate()` calls to resume deployment. Do not remove execution claims or locks without checking the owning task and processes.

## Backend code

For every task that creates, modifies, refactors, or reviews backend code under `server/`, load and follow `$backend-module-standards` from `.agents/skills/backend-module-standards/SKILL.md`. Apply it only to backend code; do not impose those architecture rules on the frontend.

## Frontend code

For every task that creates, modifies, refactors, or reviews frontend code under `src/`, load and follow `$frontend-module-standards` from `.agents/skills/frontend-module-standards/SKILL.md`. Apply it only to frontend code; do not impose those architecture rules on the backend.
