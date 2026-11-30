import { errorText } from '../shared/faults.ts';
import { describeAnchor, type Row } from '../browser/page.ts';
import { STOPPED } from '../desktop/turns.ts';
import { anchorText, type UiaAnchor } from '../desktop/ref.ts';
import type { ProcedureLibrary } from './library.ts';
import type { DesktopInput, DesktopResult } from '../desktop/desktop.ts';
import type { RunEventDetail, RunEventName } from './runlog.ts';
import { GATED_APPS, isOpenTooSoon, isWebAddress, labelIndex, procedurePath, substitute, WEB_ONLY, type Anchor, type Condition, type DesktopStep, type ElementRef, type ExtractSpec, type Procedure, type Step, type Target, type WaitFor } from './format.ts';

/** What replaying needs from a page; the browser's `Page` is one. */
export interface Driver {
  open(url: string): Promise<void>;
  click(target: Target): Promise<void>;
  type(target: Target, text: string): Promise<void>;
  press(key: string): Promise<void>;
  wait(condition: Condition, timeoutMs: number, signal?: AbortSignal): Promise<void>;
  has(condition: Condition): Promise<boolean>;
  extract(spec: ExtractSpec): Promise<Row[]>;
  evaluate(script: string, args: Record<string, unknown>): Promise<unknown>;
  brief(): Promise<string>;
}
/** What replaying a desktop operation needs: the agent's `desktop` hands, each action answered with a fresh picture. */
export interface Hands { act(input: DesktopInput): Promise<DesktopResult> }
export type Args = Record<string, string | number | boolean>;
/** Why a step failed, in one word: `STALE_REF` and `USER_TOOK_OVER` come from other parts (a stale `ref`, the user's stop), the rest from here. */
export type Reason = 'STALE_REF' | 'ELEMENT_NOT_FOUND' | 'TIMEOUT' | 'DELIVERY_FALLBACK' | 'USER_TOOK_OVER' | 'EMPTY_RESULT' | 'ERROR';
export const REASONS: readonly Reason[] = ['STALE_REF', 'ELEMENT_NOT_FOUND', 'TIMEOUT', 'DELIVERY_FALLBACK', 'USER_TOOK_OVER', 'EMPTY_RESULT', 'ERROR'];
export type Failure = { ok: false; step: number; action: string; error: string; reason: Reason; outwardDone: boolean; page: string };
/** The run stopped at a step marked `onError: "passInput"`: the agent finishes this step by hand with `input`, then mends the operation. */
export type Handoff = Failure & { handoff: true; label?: string; input: Args };
/**
 * The run stopped before a gated step and waits for a person's answer; nothing of that step has run. `error` says what the step
 * asks (its `confirm`, or the app it sends through), `outwardDone` what already went out, and `state` is where to go on from.
 */
export type Paused = { ok: false; paused: true; step: number; index: number; label?: string; action: string; error: string; outwardDone: boolean; page: string; state: RunState };
export type RunResult = { ok: true; rows: Row[]; values: Record<string, unknown>; notes?: string[] } | Failure | Handoff | Paused;
export const isPaused = (result: RunResult): result is Paused => !result.ok && 'paused' in result;
export const isHandoff = (result: RunResult): result is Handoff => !result.ok && 'handoff' in result;
/** Where a run is, so a paused one goes on from exactly there: the step it stopped at, what it read, and what it already did. */
export interface RunState {
  index: number; rows: Row[]; values: Record<string, unknown>; outwardDone: boolean;
  /** The steps whose `errorBranch` already fired: each may jump once a run, so branches can never loop. */
  branched: number[];
  /** One line per step that failed and went to its branch, said at the end so "done" never hides it. */
  branchNotes: string[];
  /** Set when the run goes on with a person's yes: it is for the step it stopped at, nothing later. */
  approved: boolean;
}
/** Time as the executor spends it: the real one waits, a test's does not. */
export interface Clock { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> }
export interface RunOptions {
  /** Go on from where this run paused. */
  resume?: RunState;
  /** This operation's gates were approved for the whole session. */
  sessionApproved?: boolean;
  /**
   * Whether a step that needs a person's yes may pause the run. Only a caller that holds the paused run until its answer
   * comes (`RunControl`) turns it on; without one there is nobody to ask, and the steps run as they did before gates.
   */
  gates?: boolean;
  clock?: Clock;
  /** Told of everything that happens, one event at a time. */
  log?(event: RunEventName, detail?: RunEventDetail): void;
}
/** One of the versions the agent replaced, kept as `<name>.v<n>.json`. */
export interface KeptVersion { procedure: Procedure; version: number }
/** Which version a run ended on: the newest unless it failed before anything went out and a kept one worked. */
export interface VersionedRun { result: RunResult; ran: Procedure; fallback?: { version: number; newest: Failure } }

/** How long a `check` waits for the page a step led to, so a check right after sending sees the page it opened. */
const CHECK_MS = 3000;
/** Kept versions tried after the newest fails, so a long repair history cannot make one call run for minutes. */
export const MAX_FALLBACK = 2;

export function checkArgs(procedure: Procedure, input: Record<string, unknown>): Args {
  const out: Args = {};
  for (const key of Object.keys(input)) if (!(key in procedure.params)) throw new Error(`不认识的参数 ${key}`);
  for (const [name, param] of Object.entries(procedure.params)) {
    const value = input[name];
    if (value === undefined) { if (param.required) throw new Error(`缺少参数 ${name}`); continue; }
    if (typeof value !== param.type) throw new Error(`参数 ${name} 应该是 ${param.type}`);
    out[name] = value as string | number | boolean;
  }
  return out;
}

const fill = (anchor: Anchor, args: Args): Anchor => Object.fromEntries(Object.entries(anchor).map(([key, value]) => [key, typeof value === 'string' ? substitute(value, args) : value])) as Anchor;
const fillExtract = (spec: ExtractSpec, args: Args): ExtractSpec => ({
  ...spec, list: fill(spec.list, args),
  fields: Object.fromEntries(Object.entries(spec.fields).map(([name, field]) => [name, fill(field, args) as ExtractSpec['fields'][string]])),
});
const fillCondition = (condition: Condition, args: Args): Condition => ({
  ...(condition.text === undefined ? {} : { text: substitute(condition.text, args) }),
  ...(condition.url === undefined ? {} : { url: substitute(condition.url, args) }),
  ...(condition.anchor === undefined ? {} : { anchor: fill(condition.anchor, args) }),
});
const describeCondition = (condition: Condition) => [condition.text && `文字「${condition.text}」`, condition.url && `地址含 ${condition.url}`, condition.anchor && describeAnchor(condition.anchor)].filter(Boolean).join('、');
const isEmpty = (value: unknown): boolean => value === null || value === undefined || value === ''
  || (Array.isArray(value) ? value.every(isEmpty) : typeof value === 'object' ? Object.values(value).every(isEmpty) : false);
const EMPTY_HINT = '（页面可能改了；本来就可能为空的，在这一步加 allowEmpty: true）';
/** An extract that finds nothing, or a field blank in every row, is far likelier a changed page than an empty one. */
function emptyRows(spec: ExtractSpec, rows: Row[]): string | undefined {
  if (!rows.length) return `一条都没有提取到${EMPTY_HINT}`;
  const blank = Object.keys(spec.fields).find(name => rows.every(row => isEmpty(row[name])));
  return blank === undefined ? undefined : `提取到 ${rows.length} 条，但字段 ${blank} 每一条都是空的${EMPTY_HINT}`;
}

const at = (point: { x?: number; y?: number }) => point.x === undefined ? '' : `（${point.x}, ${point.y}）`;
type RefLike = { ref?: string; snapshot?: string; anchor?: UiaAnchor };
const asRef = (body: object): RefLike => body as RefLike;
/** A desktop element by ref or anchor, as the run's lines and failures name it. */
export function describeRef(body: object): string {
  const ref = asRef(body);
  if (ref.anchor !== undefined) return anchorText(ref.anchor);
  return `ref ${ref.ref}${ref.snapshot ? `（快照 ${ref.snapshot}）` : '（最新快照）'}`;
}
const byRef = (body: object) => { const ref = asRef(body); return ref.ref !== undefined || ref.anchor !== undefined; };
export function describeStep(step: Step | DesktopStep): string {
  if ('open' in step) return `打开 ${step.open}`;
  if ('click' in step) {
    if ('x' in step.click) return `点${at(step.click)}`;
    return `点 ${byRef(step.click) ? describeRef(step.click) : describeAnchor(step.click as Anchor)}`;
  }
  if ('type' in step) return 'into' in step.type ? `在 ${describeAnchor(step.type.into)} 输入` : byRef(step.type) ? `在 ${describeRef(step.type)} 输入` : `输入${at(step.type)}`;
  if ('drag' in step) return byRef(step.drag) ? `从 ${describeRef(step.drag)} 拖到${at({ x: step.drag.x2, y: step.drag.y2 })}` : `从${at(step.drag)}拖到${at({ x: step.drag.x2, y: step.drag.y2 })}`;
  if ('press' in step) return `按 ${step.press}${byRef(step) ? `（在 ${describeRef(step)} 上）` : ''}`;
  if ('scroll' in step) return `往 ${step.scroll.direction} 滚${byRef(step.scroll) ? `（在 ${describeRef(step.scroll)} 上）` : at(step.scroll)}`;
  if ('snapshot' in step) return `列出界面元素${step.snapshot.target?.title ? `（窗口「${step.snapshot.target.title}」）` : ''}`;
  if ('wait' in step) return 'seconds' in step.wait && !('text' in step.wait || 'url' in step.wait || 'anchor' in step.wait) ? `等 ${step.wait.seconds} 秒` : `等 ${describeCondition(step.wait as Condition)}`;
  if ('check' in step) return `确认 ${describeCondition(step.check)}`;
  if ('extract' in step) return `提取 ${describeAnchor(step.extract.list)}`;
  return '页面脚本';
}

/** A step's own failure, with its reason known: thrown where the executor judges the result itself, or by a layer that knows better than its words (the hands, for `DELIVERY_FALLBACK`). */
export class StepError extends Error {
  reason: Reason;
  constructor(message: string, reason: Reason) { super(message); this.reason = reason; }
}
/** Why a step failed, from what was thrown: the executor's own words first, then the browser's, then the user's stop; anything else is `ERROR`. */
function failureOf(error: unknown): { error: string; reason: Reason } {
  if (error instanceof StepError) return { error: error.message, reason: error.reason };
  const text = errorText(error);
  const reason: Reason = text.startsWith(STOPPED) ? 'USER_TOOK_OVER'
    : text.includes('投递失败：') ? 'DELIVERY_FALLBACK'
    : /^页面上找不到 /.test(text) || /^找不到匹配的元素：/.test(text) ? 'ELEMENT_NOT_FOUND'
    : text.includes('对应的元素已经不在页面上了') ? 'STALE_REF'
    : /^等了 /.test(text) || text.includes('超过十秒没有结束') ? 'TIMEOUT'
    : 'ERROR';
  return { error: text, reason };
}

/**
 * Whether a step needs a person's yes before it runs, and why: it says so with `confirm`, or it sends something out through an
 * app one asks about first (an app or address the operation opens, or the control it clicks).
 */
export function gateReason(procedure: Procedure, step: Step | DesktopStep, args: Args): string | undefined {
  if (step.confirm !== undefined) return step.confirm;
  if (!('outward' in step) || step.outward !== true) return undefined;
  const targets = [
    ...procedure.steps.flatMap(item => 'open' in item ? [item.open] : []),
    ...('click' in step && !('x' in step.click) ? ['anchor' in step.click ? [asRef(step.click).anchor?.name] : [(step.click as Anchor).name, (step.click as Anchor).text]] : []),
    ...('type' in step && 'into' in step.type ? [step.type.into.name, step.type.into.text] : []),
  ].filter((item): item is string => typeof item === 'string');
  const hit = targets.find(target => { const text = substitute(target, args).toLowerCase(); return GATED_APPS.some(word => text.includes(word)); });
  return hit === undefined ? undefined : `这一步会通过「${substitute(hit, args)}」向外发出`;
}

/** What one page step does; what it reads goes into the run's state. */
async function pageAct(step: Step, args: Args, driver: Driver, state: RunState, signal?: AbortSignal): Promise<void> {
  if ('open' in step) { const url = substitute(step.open, args); if (!isWebAddress(url)) throw new Error(WEB_ONLY); await driver.open(url); }
  else if ('click' in step) await driver.click({ anchor: fill(step.click, args) });
  else if ('type' in step) await driver.type({ anchor: fill(step.type.into, args) }, substitute(step.type.text, args));
  else if ('press' in step) await driver.press(step.press);
  else if ('wait' in step) await driver.wait(fillCondition(step.wait, args), (step.wait.seconds ?? 10) * 1000, signal);
  else if ('check' in step) {
    const condition = fillCondition(step.check, args);
    try { await driver.wait(condition, CHECK_MS, signal); }
    catch (error) { if (signal?.aborted) throw error; throw new Error(`等了 ${CHECK_MS / 1000} 秒，页面上还是没有${describeCondition(condition)}`); }
  }
  else if ('extract' in step) {
    state.rows = await driver.extract(fillExtract(step.extract, args));
    const empty = step.allowEmpty ? undefined : emptyRows(step.extract, state.rows);
    if (empty) throw new StepError(empty, 'EMPTY_RESULT');
  }
  else {
    const value = await driver.evaluate(step.script, args);
    if (step.as) { if (!step.allowEmpty && isEmpty(value)) throw new StepError(`页面脚本的结果 ${step.as} 是空的${EMPTY_HINT}`, 'EMPTY_RESULT'); state.values[step.as] = value; }
  }
}
/** What one desktop step does, through the agent's hands; returns how the input went in when the hands say. */
async function desktopAct(step: DesktopStep, args: Args, hands: Hands, clock: Clock, signal?: AbortSignal): Promise<string | undefined> {
  if ('wait' in step) { await clock.sleep(step.wait.seconds * 1000, signal); return undefined; }
  return (await hands.act(desktopInput(step, args))).delivery;
}
/** What a step waits for before it runs; a wait that runs out fails the step like an action that finds nothing. */
async function waitFor(spec: WaitFor, args: Args, driver: Driver | Hands, clock: Clock, signal?: AbortSignal): Promise<void> {
  if (spec.idleMs !== undefined) { await clock.sleep(spec.idleMs, signal); return; }
  if (spec.text !== undefined) {
    const text = substitute(spec.text, args);
    try { await (driver as Driver).wait({ text }, spec.timeoutMs, signal); }
    catch (error) { if (signal?.aborted) throw error; throw new StepError(`等了 ${spec.timeoutMs / 1000} 秒，页面上还是没有文字「${text}」`, 'TIMEOUT'); }
    return;
  }
  // A window's title: the hands list the open windows when asked to open nothing.
  const title = substitute(spec.title ?? '', args), deadline = clock.now() + spec.timeoutMs;
  for (let polls = 1; ; polls++) {
    signal?.throwIfAborted();
    if ((await (driver as Hands).act({ action: 'open' })).text.includes(title)) return;
    if (clock.now() >= deadline) throw new StepError(`等了 ${spec.timeoutMs / 1000} 秒，没等到标题含「${title}」的窗口（看了 ${polls} 次）`, 'TIMEOUT');
    await clock.sleep(spec.pollMs, signal);
  }
}

function desktopInput(step: Exclude<DesktopStep, { wait: unknown }>, args: Args): DesktopInput {
  if ('open' in step) return { action: 'open', app: substitute(step.open, args) };
  if ('click' in step) return { action: 'click', ...step.click };
  if ('drag' in step) return { action: 'drag', ...step.drag };
  if ('type' in step) return { action: 'type', ...step.type, text: substitute(step.type.text, args) };
  if ('press' in step) return { action: 'press', key: substitute(step.press, args), ...(step.hold === undefined ? {} : { hold: step.hold }), ...(step.ref === undefined ? {} : { ref: step.ref }), ...(step.snapshot === undefined ? {} : { snapshot: step.snapshot }), ...(step.anchor === undefined ? {} : { anchor: step.anchor }) };
  if ('scroll' in step) return { action: 'scroll', ...step.scroll };
  return { action: 'snapshot', ...step.snapshot };
}
const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
});
/** The clock of the real world: time passes, and waiting takes time. */
const REAL_CLOCK: Clock = { now: () => Date.now(), sleep };

/**
 * Replays the agent's steps without the model: the first one that fails stops the run and says where, never retried unless
 * the step says `retry` (never an outward one). Coming up empty is failing too, unless the step allows it, so a broken tool is
 * never read as "nothing new". A step may wait for something first (`waitFor`), hand itself to the agent or go elsewhere on
 * failure (`onError`), or need a person's yes (`confirm`, or an outward step through a gated app): then the run pauses,
 * and goes on from `options.resume` with nothing of the gated step having run.
 */
export async function runProcedure(procedure: Procedure, args: Args, driver: Driver | Hands, signal?: AbortSignal, options: RunOptions = {}): Promise<RunResult> {
  if (procedure.where !== undefined) {
    if (!('act' in driver)) throw new Error(`${procedurePath(procedure)} 是用户电脑上的操作，要在桌面控制里跑`);
    return execute(procedure, args, driver, signal, options);
  }
  if (!('open' in driver)) throw new Error(`${procedurePath(procedure)} 是网页上的操作，要在专用浏览器里跑`);
  return execute(procedure, args, driver, signal, options);
}

async function execute(procedure: Procedure, args: Args, driver: Driver | Hands, signal: AbortSignal | undefined, options: RunOptions): Promise<RunResult> {
  const hands = 'act' in driver ? driver : undefined;
  const clock = options.clock ?? REAL_CLOCK, log = options.log ?? (() => {});
  const state: RunState = { index: 0, rows: [], values: {}, outwardDone: false, branched: [], approved: false, ...(options.resume ?? {}), branchNotes: options.resume?.branchNotes ?? [] };
  const steps = procedure.steps as (Step | DesktopStep)[];
  // On the whole screen the agent's positions are pixels of a picture of it: one is taken first, so they are measured on this screen.
  if (procedure.where === 'screen') await hands!.act({ action: 'shot' });
  while (state.index < steps.length) {
    signal?.throwIfAborted();
    const index = state.index, step = steps[index]!, number = index + 1;
    const outward = 'outward' in step && step.outward === true, action = describeStep(step);
    const label = step.label, named = label === undefined ? {} : { label };
    const gate = gateReason(procedure, step, args);
    if (gate !== undefined && options.gates && !state.approved && !options.sessionApproved) return { ok: false, paused: true, step: number, index, action, ...named, error: gate, outwardDone: state.outwardDone, page: hands ? '（最后一张截图附在结果里）' : '', state };
    state.approved = false; // a yes is for the step it was asked about
    // An outward step is tried once whatever `retry` says; nothing else retries past its own `times`.
    const attempts = outward ? 1 : 1 + (step.retry?.times ?? 0);
    let failed: { error: string; reason: Reason } | undefined;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      if (attempt > 1) { log('retry', { step: action, index, attempt, ...(failed ? { reason: failed.reason } : {}) }); await clock.sleep(step.retry?.waitMs ?? 0, signal); }
      try {
        if (step.waitFor !== undefined) await waitFor(step.waitFor, args, driver, clock, signal);
        const delivery = hands ? await desktopAct(step as DesktopStep, args, hands, clock, signal) : await pageAct(step as Step, args, driver as Driver, state, signal).then(() => undefined);
        if (outward) state.outwardDone = true;
        log('step', { step: action, index, delivery, ...(attempts > 1 ? { attempt } : {}) });
        failed = undefined;
        break;
      } catch (error) {
        if (signal?.aborted) throw error;
        failed = failureOf(error);
        // Once the user has stopped the agent, trying again is exactly what must not happen.
        if (failed.reason === 'USER_TOOK_OVER') break;
      }
    }
    if (!failed) { state.index++; continue; }
    if (outward) state.outwardDone = true; // A failed outward step may still have gone out: it counts as done.
    const page = hands ? '（最后一张截图附在结果里）' : await (driver as Driver).brief().catch(() => '（读不到当前页面）');
    const early = hands && isOpenTooSoon(procedure.steps as DesktopStep[], index) ? '（回放时步与步之间不停，可能是窗口还没出来；在这一步前面加 wait）' : '';
    const error = failed.error + early;
    log('step_failed', { step: action, index, reason: failed.reason, ...(attempts > 1 ? { attempt: attempts } : {}) });
    if (step.onError === 'errorBranch') {
      const branch = step.branch ?? '', target = labelIndex(steps, branch);
      // Each branch once a run, or two steps jumping to each other would never stop.
      const again = state.branched.includes(index);
      if (target < 0 || again) return { ok: false, step: number, action, error: `${error}（分支「${branch}」${target < 0 ? '没有可去的步骤' : '这次运行已经走过一次，不再跳，防止死循环'}）`, reason: failed.reason, outwardDone: state.outwardDone, page };
      state.branched.push(index);
      log('branch', { step: action, index, reason: failed.reason });
      state.branchNotes.push(`第 ${number} 步（${action}）没做成（${cut(failed.error, 80)}），走了分支「${branch}」。`);
      state.index = target;
      continue;
    }
    if (step.onError === 'passInput') {
      log('handoff', { step: action, index, reason: failed.reason });
      return { ok: false, handoff: true, step: number, action, error, reason: failed.reason, outwardDone: state.outwardDone, page, ...named, input: args };
    }
    return { ok: false, step: number, action, error, reason: failed.reason, outwardDone: state.outwardDone, page };
  }
  return { ok: true, rows: state.rows, values: state.values, ...(state.branchNotes.length ? { notes: state.branchNotes } : {}) };
}

/**
 * Runs the agent's newest version; when it fails before anything went out, the agent's kept versions newest first, since a site may
 * serve its old and new page side by side and a repair for one must not lose the other. The newest's failure is the
 * one reported when none works. A kept version whose parameters no longer fit the call is skipped. A run that paused at
 * a gate or handed a step off is the agent's to finish: no other version gets a turn.
 */
export async function runVersions(newest: Procedure, kept: KeptVersion[], input: Record<string, unknown>, driver: Driver | Hands, signal?: AbortSignal, options: RunOptions = {}): Promise<VersionedRun> {
  if (options.resume) return { result: await runProcedure(newest, checkArgs(newest, input), driver, signal, options), ran: newest };
  const result = await runProcedure(newest, checkArgs(newest, input), driver, signal, options);
  if (result.ok || isPaused(result) || isHandoff(result) || result.outwardDone) return { result, ran: newest };
  for (const { procedure, version } of kept.slice(0, MAX_FALLBACK)) {
    let args: Args;
    try { args = checkArgs(procedure, input); } catch { continue; }
    options.log?.('fallback', { index: result.step, reason: result.reason, attempt: version });
    const older = await runProcedure(procedure, args, driver, signal, options);
    if (older.ok) return { result: older, ran: procedure, fallback: { version, newest: result } };
    if (isPaused(older) || isHandoff(older)) return { result: older, ran: procedure };
    if (older.outwardDone) break; // something may have gone out: no other version gets a turn
  }
  return { result, ran: newest };
}

/** Told after a result that came from a kept version, so the agent knows its newest one is broken. */
export const fallbackText = ({ version, newest }: NonNullable<VersionedRun['fallback']>) =>
  `最新版第 ${newest.step} 步（${newest.action}）没跑通：${cut(newest.error, 80)}；这次退回第 ${version} 版跑通了。`;

/** Said at the moment it breaks, when the task is still in front of the agent: doing it by hand is how the new version gets made. */
export const REPAIR_NOW = '现在就修：先用 page_* 或 desktop 把这件事做完，再把走通的步骤用原来的名字 procedure_save 成新版（不另起一个新的），存完跑一次确认。';

/** Why a failure, in a word, on its own line: the agent and the other parts branch on it. */
const reasonLine = (reason: Reason) => `\n原因：${reason}`;

export function failureText(path: string, result: Failure | Handoff | Paused): string {
  if (isPaused(result)) return pausedText(result);
  const where = `${path} 没跑通：第 ${result.step} 步（${result.action}）${result.error}。`;
  const body = isHandoff(result)
    ? `这一步留给你做：${result.action}，参数 ${JSON.stringify(result.input)}。用 page_* 或 desktop 手动把它做完，做完再决定要不要把这一步改好、用原来的名字 procedure_save 成新版。` + (result.outwardDone ? '这一步或之前有向外的动作，可能已经发出，先看页面确认，不要直接重跑。' : '')
    : (result.outwardDone ? `这一步或之前有向外的动作，可能已经发出，先看页面确认，不要直接重跑；确认之后再把它修好存成新版。` : `还没有任何向外的动作。${REPAIR_NOW}`);
  return where + body + `\n当前页面：\n${result.page}` + reasonLine(result.reason);
}
/** What the agent is told at a gate: the run stopped before the step, nothing of it ran, and why it asks. */
export const pausedText = (result: Paused) =>
  `停在第 ${result.step} 步（${result.action}）前面，没有做：${result.error}。要人批准才做这一步，批准前不会再动。批准时 procedure_run 只传 approve，不传 args。`;

/** Cuts by characters, not UTF-16 units, so an emoji is never split. */
export const cut = (text: string, max: number) => { const chars = [...text]; return chars.length > max ? chars.slice(0, max).join('') + '…（截断）' : text; };

/** What the agent's tool hands back: the rows of its last extract and the values its scripts kept, cut to 2000 characters. */
export function resultText(result: Extract<RunResult, { ok: true }>): string {
  const out = { ...(result.rows.length ? { rows: result.rows } : {}), ...(Object.keys(result.values).length ? { values: result.values } : {}) };
  const text = Object.keys(out).length ? JSON.stringify(out) : '完成。';
  const notes = (result.notes ?? []).map(note => `\n${note}`).join('');
  return cut(text + notes, 2000);
}

/** What a finished run says to the agent: the procedure's own summary of itself above its values, so a `summary` is not only for routines. */
export function finishedText(procedure: Pick<Procedure, 'summary'>, result: Extract<RunResult, { ok: true }>, args: Args = {}): string {
  const plain = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value);
  const values = Object.fromEntries(Object.entries({ ...args, ...result.values }).map(([key, value]) => [key, plain(value)]));
  const body = resultText(result);
  return procedure.summary ? `${cut(substitute(procedure.summary, values), 500)}\n${body}` : body;
}

/** One line of the routine: the procedure's own summary, or its result; a failure is said as a failure, never as nothing. */
export function summaryLine(procedure: Procedure, result: RunResult): string {
  if (isPaused(result)) return `${procedurePath(procedure)} 停在第 ${result.step} 步前面（${cut(result.error, 60)}）：要人批准，例行里跑不了`;
  if (!result.ok) return `${procedurePath(procedure)} 没跑通（第 ${result.step} 步：${cut(result.error, 60)}）`;
  const values = { ...Object.fromEntries(Object.entries(result.values).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])), count: String(result.rows.length) };
  const body = procedure.summary ? substitute(procedure.summary, values) : resultText(result);
  return `${procedurePath(procedure)}：${cut(body, 200)}`;
}

/** The one place a run, or the error that cut it off, becomes the note the catalog and the console show. */
export function noteRun(library: Pick<ProcedureLibrary, 'note'>, path: string, outcome: VersionedRun | { thrown: unknown }): void {
  if ('thrown' in outcome) return library.note(path, false, cut(errorText(outcome.thrown), 200));
  const { result, fallback } = outcome;
  if (isPaused(result)) return library.note(path, false, cut(`第 ${result.step} 步要人批准：${result.error}`, 200));
  if (result.ok) return library.note(path, true, fallback && cut(fallbackText(fallback), 200));
  library.note(path, false, cut(`第 ${result.step} 步：${result.error}`, 200) + (isHandoff(result) ? '（这一步留给你手动做）' : ''));
}
