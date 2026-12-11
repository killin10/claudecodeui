type WakeListener = () => void;

let listener: WakeListener | null = null;

/** Registers the active worker loop's wakeup callback (called by `roz-worker.ts`). */
export function registerRozWorkerWaker(callback: WakeListener | null): void {
  listener = callback;
}

/** Wakes the idle roz worker immediately after a task, reply, command, or workspace change. */
export function wakeRozWorker(): void {
  listener?.();
}
