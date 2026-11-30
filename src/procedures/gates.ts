import type { Procedure } from './format.ts';
import type { RunState } from './run.ts';

/** How long a paused run waits for an answer before it is forgotten; nothing of its step has run in the meantime. */
export const PAUSE_TTL_MS = 10 * 60 * 1000;

/** A run stopped at a gate (人审门), kept whole so it goes on from exactly where it stopped. */
export interface PausedRun {
  runId: string; path: string; procedure: Procedure;
  /** The version of the operation that was running when it stopped. */
  version: number;
  input: Record<string, unknown>; state: RunState;
  /** The gated step: its number from one, its index, how it reads, its label, and why it asks. */
  gate: { step: number; index: number; action: string; label?: string; reason: string };
  expiresAt: number;
}
export type TakeResult = { found: true; run: PausedRun } | { found: false; why: 'expired'; run: PausedRun } | { found: false; why: 'missing' };
export type RunControl = ReturnType<typeof createRunControl>;

/**
 * The runs paused at a gate, in memory: each goes on only when the agent brings back a person's answer, and is forgotten
 * after ten minutes so nothing stale is ever resumed. A "session" yes holds for that operation until the process restarts.
 */
export function createRunControl(deps: { ttlMs?: number; now?: () => number } = {}) {
  const ttlMs = deps.ttlMs ?? PAUSE_TTL_MS, now = deps.now ?? Date.now;
  const paused = new Map<string, PausedRun>();
  const sessions = new Set<string>();
  return {
    /** Holds a run until its answer comes or it expires. */
    pause(run: PausedRun): void { paused.set(run.runId, { ...run, expiresAt: now() + ttlMs }); },
    /** Takes the run out, so one answer resumes it once; one that waited too long is dropped here, not by a timer, and handed back so its log can say so. */
    take(runId: string): TakeResult {
      const run = paused.get(runId);
      if (!run) return { found: false, why: 'missing' };
      paused.delete(runId);
      return run.expiresAt <= now() ? { found: false, why: 'expired', run } : { found: true, run };
    },
    /** A run still waiting; nothing once it has expired (it stays held until taken). */
    peek(runId: string): PausedRun | undefined { const run = paused.get(runId); return run && run.expiresAt > now() ? run : undefined; },
    forget(runId: string): void { paused.delete(runId); },
    isSessionApproved: (path: string) => sessions.has(path),
    approveSession: (path: string) => sessions.add(path),
    size: () => paused.size,
  };
}
