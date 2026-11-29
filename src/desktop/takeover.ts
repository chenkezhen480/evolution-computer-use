/**
 * The watch for the user taking the computer back while the agent works.
 *
 * Before each input action the helper is asked whether the user touched mouse or keyboard since the agent's last step;
 * if so the step is not done and the agent is told, so it never fights the user for the machine. Nothing sticks: the next
 * step goes ahead unless the user is still at it. An agent that keeps trying, three steps in a row within ten seconds, is
 * stopped the way the user's own stop does. A step may insist, and then goes ahead with a mark on its result.
 *
 * The state logic is here, apart from the helper, so it can be tested without a desktop.
 */
import type { DesktopResult } from './turns.ts';

/** The reason on a refusal, for whoever wants to tell it apart without reading Chinese. */
export const USER_TOOK_OVER = 'USER_TOOK_OVER';

/** Every refusal starts with this, the way the stop does, so the procedure runner classes it as the user's stop. */
export const TOOK_OVER_PREFIX = 'STOPPED 用户接管了：';

/** Printed first on the result of a step that insisted and went ahead although the user had taken over. */
export const INSISTED = '⚠ 已忽略接管';

/** Refusals that come together, this many in a row, stop the computer use like the user's stop. */
const STRIKES = 3;

/** The thrown refusal; `reason` lets code tell it from any other failure. */
export class TakeoverRefused extends Error {
  readonly reason = USER_TOOK_OVER;
  constructor(message: string) {
    super(message);
    this.name = 'TakeoverRefused';
  }
}

export interface TakeoverInput {
  action: string;
  /** Go ahead although the user took over since the last step. */
  insist?: boolean;
}

export interface TakeoverWatch {
  /** Wraps an input action: refused when the user took over since the agent's last step, unless the input insists. */
  around(input: TakeoverInput, work: () => Promise<DesktopResult>): Promise<DesktopResult>;
  refused(error: unknown): error is TakeoverRefused;
  /** Forgets the arming and the refusals without talking to the helper, which may already be gone. */
  reset(): void;
}

export interface TakeoverDeps {
  call(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Stops the computer use the way the user's stop does; called when the agent keeps acting against the user. */
  halt(): void;
  /** Hides the sign once stopped. */
  sign?(show: boolean): Promise<void>;
  /** The span within which refusals count together; three stop the computer use. */
  strikeMs?: number;
  /** Disarms after this long without an action, so an idle agent does not hold the watch. */
  idleMs?: number;
  now?(): number;
}

/** The wall-clock time of a moment as hh:mm. */
export function clock(ms: number): string {
  const date = new Date(ms);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** How long ago, in words. */
export function ago(msAgo: number): string {
  if (msAgo < 1000) return '刚刚';
  if (msAgo < 60000) return `${Math.round(msAgo / 1000)} 秒前`;
  return `${Math.round(msAgo / 60000)} 分钟前`;
}

/** The refusal the agent reads: what was seen, when, and what happens next. */
export function refusal(since: number, status: Record<string, unknown>, strikes: number): string {
  const msAgo = typeof status.msAgo === 'number' ? status.msAgo : -1;
  const kind = status.lastKind === 'keyboard' ? '键盘' : status.lastKind === 'mouse' ? '鼠标' : '鼠标/键盘';
  const count = typeof status.userInputCount === 'number' && status.userInputCount > 1 ? `（${status.userInputCount} 次）` : '';
  const detail = msAgo < 0 ? '' : `，最后一次是${kind}，${ago(msAgo)}`;
  const next = strikes >= STRIKES
    ? `连着 ${strikes} 步被接管，已经像按下「停下」一样暂停，用户解除之前不能再操作电脑。`
    : strikes === 2
      ? '连着 2 步被接管，再有一次就会像按下「停下」一样暂停。确认后再操作。'
      : '确认后再操作。';
  return `${TOOK_OVER_PREFIX}检测到 ${clock(since)} 后有鼠标/键盘输入${count}${detail}，这一步没做。${next}`;
}

export function createTakeover(deps: TakeoverDeps): TakeoverWatch {
  const now = deps.now ?? (() => Date.now());
  const strikeMs = deps.strikeMs ?? 10_000;
  const idleMs = deps.idleMs ?? 60_000;
  let armed = false;
  let since = 0;
  let refusals: number[] = [];
  let idle: ReturnType<typeof setTimeout> | undefined;

  /** Arms afresh: the next step compares the user's input against now, whatever happened to this step. */
  async function arm(): Promise<void> {
    armed = true;
    since = now();
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      armed = false;
      void deps.call('takeover', { arm: false }).catch(() => {});
    }, idleMs);
    idle.unref?.();
    await deps.call('takeover', { arm: true }).catch(() => {});
  }

  return {
    async around(input, work) {
      // The first step of a run has nothing to compare against; a helper that cannot answer is not a reason to block.
      if (!armed) {
        await arm();
        return work();
      }
      const status = await deps.call('takeoverStatus').catch((): Record<string, unknown> => ({}));
      await arm();
      if (status.tookOver !== true) {
        refusals = [];
        return work();
      }
      if (input.insist === true) {
        refusals = [];
        const result = await work();
        return { ...result, text: `${INSISTED}\n${result.text}` };
      }
      const at = now();
      refusals.push(at);
      while (refusals.length > 0 && at - refusals[0]! > strikeMs) refusals.shift();
      const strikes = refusals.length;
      if (strikes >= STRIKES) {
        refusals = [];
        deps.halt();
        if (deps.sign) await deps.sign(false).catch(() => {});
      }
      throw new TakeoverRefused(refusal(since, status, strikes));
    },
    refused: (error): error is TakeoverRefused => error instanceof TakeoverRefused,
    reset() {
      armed = false;
      refusals = [];
      if (idle) clearTimeout(idle);
      idle = undefined;
    },
  };
}
