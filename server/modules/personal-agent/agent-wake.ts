type WakeListener = () => void;

let listener: WakeListener | null = null;

/** Registers the active worker loop's wakeup callback (called by `agent-worker.ts`). */
export function registerAgentWorkerWaker(callback: WakeListener | null): void {
  listener = callback;
}

/** Wakes the idle personal-agent worker immediately after a task, reply, command, or workspace change. */
export function wakeAgentWorker(): void {
  listener?.();
}
