/**
 * Acting on a snapshot element by its `#编号` instead of by picture pixels: which window and snapshot the ref means,
 * what the helper says about the element now, and how the action reached the application. Pure logic here; the
 * delivery itself (UIA pattern, posted message, real mouse) lives in desktop.ts and screen.ts.
 */
import { findSnapshotWindow, parseSnapshot, snapshotArgs, type SnapshotData, type SnapshotTarget, type SnapshotWindow } from './snapshot.ts';

/** Why a ref was refused. The reason's name leads the message, so the text alone tells a reader (the agent, a replay) which it was. */
export type RefReason = 'STALE_SNAPSHOT' | 'STALE_REF' | 'NO_MATCH' | 'DELIVERY_FALLBACK' | 'PASSWORD' | 'DISABLED' | 'OFFSCREEN';
/** What the result of a ref action says about delivery, for whoever reads results after the agent: a pattern or a posted message (the user's input untouched), or the real mouse. */
export type Delivery = 'background' | 'foreground';
/** The finer level, which the result's text names: a UI Automation pattern, a posted message, or real input. */
export type Level = 'uia' | 'postmessage' | 'sendinput';

export interface Rect { x: number; y: number; w: number; h: number }
export interface Kept { id: string; hwnd: number; pid?: number; title?: string; elements?: number; createdAt?: string }
/**
 * A semantic anchor: the element as the interface describes it (role, name, automationId, all exact after trimming, role without
 * case; `nth` picks among several matches, from 0). Found again in a fresh snapshot when the action runs, so a stored procedure
 * survives a window that moved or a list that grew; nothing that matches fails closed with `NO_MATCH`.
 */
export interface UiaAnchor { role?: string; name?: string; automationId?: string; nth?: number }
/** The ref part of a desktop input: `ref` alone (a `#编号`, or an anchor), or with the snapshot it was listed in, and the window it belongs to. */
export interface RefInput { ref?: string | UiaAnchor; snapshot?: string; target?: SnapshotTarget }
/** A snapshot element as it is now. `rect` is in the window's client area (the snapshot's and the background screenshot's pixels); `origin` places that area on the screen. */
export interface Element {
  snapshot: string;
  n: number;
  hwnd: number;
  role: string;
  name: string;
  rect: Rect;
  origin: Rect;
  offscreen: boolean;
  enabled: boolean;
  password: boolean;
  actions: string;
  /** The element's corner moved 4 px or more since the snapshot. */
  moved: boolean;
}
/** A mouse action as the helpers take it. */
export interface Click { right: boolean; count: number; hold: number }
export interface InvokeOutcome { done: boolean; busy: boolean; pattern?: string; error?: string }

/** A ref failure with a machine-readable reason, which surfaces in the error message as the reason's own name. */
export class RefError extends Error {
  reason: RefReason;
  constructor(reason: RefReason, text: string) {
    super(text);
    this.name = 'RefError';
    this.reason = reason;
  }
}

export const RESOLVE_MS = 1000;
export const INVOKE_MS = 2000;
/** The helper keeps this many snapshots; one older than that is gone however right its id looks. */
export const KEPT = 8;
export const MOVED_LINE = '（元素位置变了，已按新位置）';
export const REF_WINS_LINE = '给了 x、y 也以 ref 为准。';

export function parseRef(ref: string): number {
  const text = ref.trim().replace(/^#/, '');
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isInteger(n) || n < 1) throw new Error('ref 要写成 "#编号"，比如 #3（snapshot 列出来的 [#3]）');
  return n;
}

export function parseSnapshotId(snapshot: string): string {
  const text = snapshot.trim();
  return /^s\d+$/i.test(text) ? text.toLowerCase() : /^\d+$/.test(text) ? `s${text}` : fail();
  function fail(): never {
    throw new Error('snapshot 要写成 "s编号"，比如 s3（snapshot 结果第一行写着 snapshot s3）');
  }
}

/** The newest kept snapshot of that window; the registry lists oldest first. */
export function newestSnapshot(kept: Kept[], hwnd: number): Kept | undefined {
  return kept.filter(entry => entry.hwnd === hwnd).at(-1);
}

export function isAnchor(ref: unknown): ref is UiaAnchor {
  return typeof ref === 'object' && ref !== null && !Array.isArray(ref);
}

/** An anchor as the helpers and the tests see it: every field trimmed, nothing but strings and a whole `nth`, and at least one thing to look for. */
export function parseAnchor(ref: UiaAnchor): Required<Pick<UiaAnchor, 'nth'>> & UiaAnchor {
  const out: UiaAnchor & { nth: number } = { nth: 0 };
  for (const key of ['role', 'name', 'automationId'] as const) {
    const value = ref[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new Error(`锚点的 ${key} 要写成文字`);
    if (value.trim()) out[key] = value.trim();
  }
  if (!out.role && !out.name && !out.automationId) throw new Error('锚点至少写一项：role（角色，比如 Button）、name（名字，和 snapshot 里引号里的一字不差）、automationId');
  if (ref.nth !== undefined && (!Number.isSafeInteger(ref.nth) || ref.nth < 0)) throw new Error('锚点的 nth 要是 0 起的整数');
  if (ref.nth !== undefined) out.nth = ref.nth;
  return out;
}

export const anchorText = (anchor: UiaAnchor): string => [
  anchor.role === undefined ? undefined : `role "${anchor.role}"`,
  anchor.name === undefined ? undefined : `name "${anchor.name}"`,
  anchor.automationId === undefined ? undefined : `automationId "${anchor.automationId}"`,
].filter(Boolean).join(' ') + (anchor.nth ? ` 第 ${anchor.nth + 1} 个` : '');

/** The `#编号` of the anchor's element in a snapshot just taken: every field given must match; nothing does fails closed. */
export function findAnchored(data: SnapshotData, anchor: UiaAnchor): number {
  const want = parseAnchor(anchor);
  const same = (element: { role: string; name: string; automationId?: string | null }) =>
    (want.role === undefined || element.role.toLowerCase() === want.role.toLowerCase())
    && (want.name === undefined || element.name.trim() === want.name)
    && (want.automationId === undefined || (element.automationId ?? '').trim() === want.automationId);
  const hits = data.elements.filter(same);
  const hit = hits[want.nth];
  if (!hit) throw new RefError('NO_MATCH', `找不到匹配的元素：${anchorText(want)}（在「${data.title}」的快照 ${data.snapshot} 里找的，共 ${data.elements.length} 个元素${hits.length ? `，匹配 ${hits.length} 个，没有第 ${want.nth + 1} 个` : ''}）`);
  return hit.n;
}

/** Which snapshot a ref means: the one given, else the newest of that window, else nothing to look the number up in at all. */
export function chooseSnapshot(snapshot: string | undefined, kept: Kept[], hwnd: number, title: string): string {
  if (snapshot !== undefined) return parseSnapshotId(snapshot);
  const newest = newestSnapshot(kept, hwnd);
  if (!newest) throw new RefError('STALE_SNAPSHOT', `STALE_SNAPSHOT：「${title}」还没有 snapshot 过，或快照已经被挤掉（只留最近 ${KEPT} 张）：先 desktop snapshot，再按 [#编号] 用 ref。`);
  return newest.id;
}

/** `gone`: the snapshot had it, the interface no longer does; `missing`: that number was never in that snapshot. The remedy is the same. */
export function staleRefText(n: number, snapshot: string, missing: boolean): string {
  return missing
    ? `STALE_REF：#${n} 对应的元素已经不在页面上了：快照 ${snapshot} 里没有这个编号，重新 snapshot 看看编号。`
    : `STALE_REF：#${n} 对应的元素已经不在页面上了，重新 snapshot`;
}

function rectOf(value: unknown): Rect {
  const r = (value ?? {}) as Record<string, unknown>;
  return { x: Number(r.x ?? 0), y: Number(r.y ?? 0), w: Number(r.w ?? 0), h: Number(r.h ?? 0) };
}

/** Reads the helper's `resolve` reply: an element that is gone fails closed; one that moved is still used, and said of. */
export function readResolve(reply: Record<string, unknown>): Element {
  const n = Number(reply.n), snapshot = String(reply.snapshot ?? '');
  if (reply.found !== true) throw new RefError('STALE_REF', staleRefText(n, snapshot, reply.why === 'missing'));
  return {
    snapshot, n, hwnd: Number(reply.hwnd), role: String(reply.role ?? ''), name: String(reply.name ?? ''),
    rect: rectOf(reply.rect), origin: rectOf(reply.origin),
    offscreen: reply.offscreen === true, enabled: reply.enabled !== false, password: reply.password === true,
    actions: String(reply.actions ?? ''), moved: reply.moved === true,
  };
}

/** What cannot be acted on through a ref, however it would be delivered: nothing is done, and the agent hears why. */
export function guard(element: Element): Element {
  const who = `#${element.n}（${element.role} "${element.name}"）`;
  if (element.password) throw new RefError('PASSWORD', `${who}是密码框，不通过 ref 点它、不往里输东西。`);
  if (!element.enabled) throw new RefError('DISABLED', `${who}现在是灰的（禁用），点了也没用；重新 snapshot 看看。`);
  if (element.offscreen) throw new RefError('OFFSCREEN', `${who}现在不在可见范围里（可能滚走了），重新 snapshot，或先滚动到它。`);
  return element;
}

/** Reads the helper's `invoke` reply: done through UIA (maybe still busy), or to go on and click; gone meanwhile is a stale ref. */
export function readInvoke(reply: Record<string, unknown>, element: Element): InvokeOutcome {
  if (reply.found === false) throw new RefError('STALE_REF', staleRefText(element.n, element.snapshot, reply.why === 'missing'));
  if (reply.delivery === 'uia') return { done: true, busy: reply.pending === true, pattern: typeof reply.pattern === 'string' ? reply.pattern : undefined };
  return { done: false, busy: false, error: typeof reply.error === 'string' ? reply.error : undefined };
}

export const center = (rect: Rect) => ({ x: Math.round(rect.x + rect.w / 2), y: Math.round(rect.y + rect.h / 2) });

export const DELIVERY_LINES: Record<Level, string> = {
  uia: '投递：UIA Pattern（后台，无输入）',
  postmessage: '投递：PostMessage（后台）',
  sendinput: '投递：SendInput（前台，真的鼠标）',
};
/** What the result object says: the user's input untouched, or the real mouse. */
export const coarse = (level: Level): Delivery => level === 'sendinput' ? 'foreground' : 'background';
export const refLine = (element: Element) => `ref #${element.n}（${element.role} "${element.name}"，快照 ${element.snapshot}）`;
export const refTag = (element: Element) => `#${element.n}@${element.snapshot}`;

/** The lines a ref adds to a result: the element, how it reached the application, and what was overridden or moved. */
export function refText(element: Element, level: Level, input: { x?: unknown; y?: unknown }): string {
  return [refLine(element), DELIVERY_LINES[level], input.x !== undefined || input.y !== undefined ? REF_WINS_LINE : '', element.moved ? MOVED_LINE : ''].filter(Boolean).join('\n');
}

/**
 * The error when no way could deliver the action. It leads with `投递失败：`, which is how a replay tells it from other failures;
 * the reason on the error is DELIVERY_FALLBACK.
 */
export function deliveryFallback(element: Element, tried: string[], why: string, foreground: boolean): RefError {
  const how = foreground ? '重新 snapshot 看看它还在不在，或换一个元素。' : '后台模式只能到这里；要真的点它，请用户切到前台模式。';
  return new RefError('DELIVERY_FALLBACK', `投递失败：#${element.n}（${element.role} "${element.name}"）${tried.join('、')}都没能送达（${why}）。${how}`);
}

/** The helper's own error, which PowerShell wraps in its own words (`Exception calling "Resolve" with "3" argument(s): "…"`, or 使用“3”个参数调用…时发生异常:“…” inside 没做成：…): told the same way as ours, without the wrapper. */
export function staleSnapshot(why: unknown, snapshot: string): RefError {
  const detail = helperDetail(why);
  return new RefError('STALE_SNAPSHOT', `STALE_SNAPSHOT：快照 ${snapshot} 已经被挤掉了（只留最近 ${KEPT} 张），重新 snapshot 再用 ref。${detail && !/^STALE_SNAPSHOT\b/.test(detail) ? `（${detail}）` : ''}`);
}

/** The helper's sentence alone: our own 没做成： prefix and PowerShell's exception wrapper dropped, whichever language it speaks. */
export function helperDetail(why: unknown): string {
  let text = (why instanceof Error ? why.message : String(why)).replace(/^没做成：/, '').trim();
  const quoted = /[“"]([^“”"]*)[”"]\s*$/.exec(text);
  if (quoted && /Exception calling|时发生异常/.test(text)) text = quoted[1];
  return text.trim();
}

export interface RefOps {
  /** The helper that keeps the snapshot registry and resolves elements: the background one, or `hands` in foreground mode. */
  call(op: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** The window list, for a `target` and to make the element's window the current one. */
  windows(): Promise<{ windows: SnapshotWindow[]; foreground: number }>;
}

/**
 * Which window, which snapshot, which element, as it is now: the shared first half of every ref action in both modes.
 * `current` is the window being worked on (background mode); with neither it nor a target, the foreground window is used.
 * A snapshot given explicitly needs no window: the helper knows which one it belongs to.
 */
export async function resolveElement(ops: RefOps, input: RefInput, current?: { hwnd: number }): Promise<{ element: Element; window: SnapshotWindow | undefined }> {
  const listed = await ops.windows();
  const pick = () => {
    const target = input.target ?? (current && listed.windows.some(entry => entry.hwnd === current.hwnd) ? { hwnd: current.hwnd } : undefined);
    return findSnapshotWindow(listed.windows, listed.foreground, target);
  };
  let snapshot: string, n: number;
  if (isAnchor(input.ref)) {
    // An anchor names the element the way the interface does: a snapshot is taken now and the number read off it.
    const anchor = parseAnchor(input.ref);
    const chosen = pick();
    const data = parseSnapshot(await ops.call('snapshot', { hwnd: chosen.hwnd, ...snapshotArgs({}) }));
    n = findAnchored(data, anchor);
    snapshot = data.snapshot;
  } else {
    n = parseRef(input.ref ?? '');
    if (input.snapshot !== undefined) snapshot = parseSnapshotId(input.snapshot);
    else {
      const chosen = pick();
      const registry = await ops.call('snapshotRegistry');
      snapshot = chooseSnapshot(undefined, (registry.snapshots as Kept[] | undefined) ?? [], chosen.hwnd, chosen.title);
    }
  }
  const hit = await ops.call('resolve', { snapshot, n, timeoutMs: RESOLVE_MS }).catch((error: unknown) => {
    if (/STALE_SNAPSHOT/.test(error instanceof Error ? error.message : String(error))) throw staleSnapshot(error, snapshot);
    throw error;
  });
  const element = readResolve(hit);
  return { element, window: listed.windows.find(entry => entry.hwnd === element.hwnd) };
}
