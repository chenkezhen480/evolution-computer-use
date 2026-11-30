import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { errorText, type Faults } from '../shared/faults.ts';

/** What happened in a run, one word per event; `end` closes the file, its `reason` saying how the run ended. */
export type RunEventName = 'start' | 'step' | 'retry' | 'step_failed' | 'branch' | 'handoff' | 'awaiting_approval' | 'approved' | 'denied' | 'expired' | 'fallback' | 'end';
/** One line of a run's log: when, which run of which operation (and version), what happened, and where in it. Fields that do not apply are left out. */
export interface RunEvent {
  t: string; runId: string; procedure: string; version?: number; event: RunEventName;
  /** The step as a person reads it (`点 发送`); `index` is its number from zero. */
  step?: string; index?: number;
  /** Why a step failed (the reason word), or how the run ended. */
  reason?: string;
  /** How the input went in, when the hands say (background / foreground). */
  delivery?: string;
  /** Which try of a step, or which kept version a fallback tried. */
  attempt?: number;
}
export type RunEventDetail = Omit<RunEvent, 't' | 'runId' | 'procedure' | 'version' | 'event'>;
export type RunLog = ReturnType<typeof createRunLog>;

/** Run logs older than this many are deleted when the next one starts, so the folder stays small. */
export const MAX_RUN_FILES = 200;
/** Run ids sort by time (the moment in base 36 first), so the newest files are simply the last names. */
export const newRunId = (now = Date.now()) => `r-${now.toString(36)}-${randomBytes(3).toString('hex')}`;

/**
 * One file per run, `<data>/runs/<runId>.jsonl`, one event a line, written as the run goes: a person (or the agent) can read
 * afterwards what a run did and where it stopped. A log that cannot be written is a fault on the status list, never a failed run.
 */
export function createRunLog(dir: string, deps: { faults?: Faults; now?: () => number } = {}) {
  const now = () => new Date((deps.now ?? Date.now)()).toISOString();
  /** Deletes every log but the newest `keep`, oldest first; returns how many went. */
  function prune(keep = MAX_RUN_FILES): number {
    let names: string[];
    try { names = readdirSync(dir).filter(name => name.endsWith('.jsonl')).sort(); } catch { return 0; } // no folder yet: nothing to prune
    let removed = 0;
    for (const name of names.slice(0, Math.max(0, names.length - keep))) {
      try { rmSync(join(dir, name)); removed++; }
      catch (error) { deps.faults?.set(`run-log:${name}`, `旧的运行记录 ${name} 没能删掉：${errorText(error)}`); }
    }
    return removed;
  }
  return {
    dir,
    prune,
    /** The log of one run; older logs are pruned now, so the folder is tidy by the time this one is written. */
    bind(runId: string, procedure: string, version?: number) {
      const file = join(dir, `${runId}.jsonl`);
      prune(MAX_RUN_FILES - (existsSync(file) ? 0 : 1)); // room for this run's file, unless it is already there (a run continued after a pause)
      const base = { runId, procedure, ...(version === undefined ? {} : { version }) };
      return {
        file,
        /** Writes one event; a field that is undefined is left out, so a line reads as exactly what happened. */
        emit(event: RunEventName, detail: RunEventDetail = {}): void {
          const kept = Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== undefined));
          try { mkdirSync(dir, { recursive: true }); appendFileSync(file, `${JSON.stringify({ t: now(), ...base, event, ...kept })}\n`, 'utf8'); }
          catch (error) { deps.faults?.set(`run-log:${runId}`, `运行记录 ${runId}.jsonl 没能写：${errorText(error)}`); }
        },
      };
    },
  };
}
