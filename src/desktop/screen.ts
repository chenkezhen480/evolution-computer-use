import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopKey, dragged, holdMs, IMAGE_EDGE, largest, NOTCHES, pressed, VK, windowsNamed, ZOOM_GROW, type DesktopInput, type Listed } from './desktop.ts';
import type { DesktopDriver } from './driver.ts';
import { createRecording } from './recording.ts';
import { center, coarse, deliveryFallback, guard, INVOKE_MS, readInvoke, refTag, refText, resolveElement, type Click, type Element, type Level } from './ref.ts';
import { shotCaption, shotNotes, shotOptions, type OcrLine, type ShotOptions } from './polish.ts';
import { findSnapshotWindow, formatSnapshot, parseSnapshot, snapshotArgs } from './snapshot.ts';
import { createTakeover } from './takeover.ts';
import { createTurns, type DesktopResult } from './turns.ts';
import { watching } from './watching.ts';

export type Screen = ReturnType<typeof createScreen>;
const SETTLE_MS = 400, APPEAR_MS = 10_000, WINDOWS_SHOWN = 30;
/** The last picture of the screen: how many screen pixels one picture pixel is, its size, and where the screen starts. */
interface View { scale: number; width: number; height: number; left: number; top: number }
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Here the agent has the whole computer: the sign stays up between the agent's steps, which take the agent a while to think out. */
const SCREEN_LINGER_MS = 30_000;

/**
 * Foreground mode: the user hands the agent the computer. The agent sees the whole screen and acts with the real mouse and
 * keyboard, so every program answers it, games and administrators' windows too. `hands` is the helper the user
 * approved as administrator: pictures, input and the sign go through it, so its stop key works over any window.
 * `eyes` is the ordinary helper: listing windows and starting programs stay out of the administrator's reach, so
 * nothing the agent opens runs as administrator. One action at a time; the user's stop works as in background mode.
 */
export function createScreen(deps: {
  hands: Pick<DesktopDriver, 'call'>; eyes: Pick<DesktopDriver, 'call'>;
  companion?(): string; signFault?(text: string | undefined): void;
  /** Stops the whole computer use the way the user's stop does when the agent keeps acting after the user took over; without it the screen alone stops. */
  stopped?(): void;
  settleMs?: number; appearMs?: number; secondMs?: number; lingerMs?: number;
}) {
  const settleMs = deps.settleMs ?? SETTLE_MS, appearMs = deps.appearMs ?? APPEAR_MS;
  let view: View | undefined, shots = 0, front: string | undefined;
  const wrap = (driver: Pick<DesktopDriver, 'call'>) => (op: string, args: Record<string, unknown> = {}) => driver.call(op, args).catch((error: unknown) => {
    throw new Error(`没做成：${error instanceof Error ? error.message : String(error)}`);
  });
  const hands = wrap(deps.hands), eyes = wrap(deps.eyes);
  const recording = createRecording({ call: hands, ...(deps.secondMs === undefined ? {} : { secondMs: deps.secondMs }) });
  const windows = async () => ((await eyes('windows')).windows as Listed[] | undefined) ?? [];

  /** A picture pixel to a screen pixel; outside the picture is refused. */
  function onScreen(x: unknown, y: unknown): { x: number; y: number; local: { x: number; y: number } } {
    if (!view) throw new Error('还没看过屏幕：先 desktop shot');
    if (typeof x !== 'number' || typeof y !== 'number') throw new Error('要给 x、y（截图上的像素）');
    if (x < 0 || y < 0 || x > view.width || y > view.height) throw new Error(`x、y 要在截图里面（${view.width}×${view.height}）`);
    const local = { x: Math.round(x * view.scale), y: Math.round(y * view.scale) };
    return { x: local.x + view.left, y: local.y + view.top, local };
  }
  async function picture(region?: { x: number; y: number; w: number; h: number }, mark?: { x: number; y: number }, options?: ShotOptions) {
    const file = join(tmpdir(), `evolution-cu-screen-${process.pid}-${++shots}.png`);
    try {
      // A zoomed part is taken from the screen's own pixels, so it stays sharp: no cap there.
      const shot = await hands('screen', { file, edge: IMAGE_EDGE, grow: region ? ZOOM_GROW : 1, ...(region ?? { x: 0, y: 0, w: 0, h: 0, ...shotOptions(options ?? {}) }), markX: mark?.x ?? -1, markY: mark?.y ?? -1 });
      const width = Number(shot.width), height = Number(shot.height), clientWidth = Number(shot.clientWidth);
      const lines = Array.isArray(shot.ocr) ? (shot.ocr as OcrLine[]).map(line => ({ text: String(line.text ?? ''), cx: Number(line.cx), cy: Number(line.cy) })) : undefined;
      return {
        data: readFileSync(file), width, height, clientWidth, left: Number(shot.left ?? 0), top: Number(shot.top ?? 0),
        taken: { width, height, fullWidth: clientWidth, fullHeight: Number(shot.clientHeight), unstable: shot.unstable === true },
        ocrLines: shot.ocrError ? [] : lines, ocrError: typeof shot.ocrError === 'string' ? shot.ocrError : undefined,
      };
    } finally { rmSync(file, { force: true }); }
  }
  async function shot(said = '', mark?: { x: number; y: number }, options?: ShotOptions): Promise<DesktopResult> {
    const taken = await picture(undefined, mark, options);
    if (mark) said += '图上的红圈是刚才点到的地方，没点中就看偏了多少，改了再点。';
    view = { scale: taken.clientWidth / taken.width, width: taken.width, height: taken.height, left: taken.left, top: taken.top };
    const asked = options?.ocr === true;
    const ocr = asked ? { lines: taken.ocrLines ?? [], ...(taken.ocrError ? { error: taken.ocrError } : {}) } : undefined;
    return { text: `${said}整个屏幕的截图附在结果里（${shotCaption(taken.width, taken.height, taken.taken.fullWidth, taken.taken.fullHeight)}）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。${shotNotes(taken.taken, ocr)}`, image: { data: taken.data, mediaType: 'image/png' } };
  }
  async function after(done: string, clicked?: { x: number; y: number }): Promise<DesktopResult> {
    await pause(settleMs);
    return shot(done, clicked);
  }

  /** A program's window in front: an open one, then its tray icon, then the Start menu. */
  async function open(app?: string): Promise<DesktopResult> {
    const listed = await windows();
    if (!app?.trim()) {
      const titles = [...new Set(listed.map(entry => entry.title))].slice(0, WINDOWS_SHOWN);
      return { text: `开着的窗口：${titles.join('、') || '（没有）'}。收在托盘里的、没开的，写它的名字也能打开。` };
    }
    const name = app.trim(), before = new Set(listed.map(entry => entry.hwnd));
    let mine = windowsNamed(listed, name), told = '';
    if (!mine.length && (await eyes('tray', { name })).result === 'opened') { mine = await appear(name, before); told = '它收在托盘里，已经从托盘图标点开。\n'; }
    if (!mine.length) {
      const apps = ((await eyes('apps')).apps as { name: string; appId: string }[] | undefined) ?? [];
      const wanted = name.toLowerCase();
      const found = apps.find(entry => entry.name.toLowerCase() === wanted) ?? apps.find(entry => entry.name.toLowerCase().includes(wanted));
      if (!found) throw new Error(`找不到叫「${name}」的程序：开着的窗口、托盘图标和开始菜单里都没有。不带 app 调 desktop open 看看开着哪些`);
      await eyes('launch', { appId: found.appId });
      mine = await appear(found.name, before);
      if (!mine.length) throw new Error(`${found.name} 启动了，但 ${appearMs / 1000} 秒内没有出现窗口；过一会儿 desktop shot 看看`);
      told = `${found.name} 没开，已经启动。\n`;
    }
    const chosen = mine.find(entry => entry.title.toLowerCase() === name.toLowerCase()) ?? largest(mine.filter(entry => !entry.owner)) ?? largest(mine)!;
    if (chosen.minimized) await hands('restore', { hwnd: chosen.hwnd });
    if ((await hands('refocus', { hwnd: chosen.hwnd })).refocused !== true) told += '没能把它放到最前面，看截图确认。\n';
    front = name;
    return after(told);
  }
  async function appear(name: string, before: Set<number>): Promise<Listed[]> {
    for (const deadline = Date.now() + appearMs; ;) {
      const listed = await windows();
      const mine = windowsNamed(listed, name);
      if (mine.length) return mine;
      if (Date.now() >= deadline) { const fresh = listed.filter(entry => !before.has(entry.hwnd)); return fresh.length === 1 ? fresh : []; }
      await pause(Math.min(500, appearMs));
    }
  }

  // The sign covers the whole screen here, and lives in the administrator helper so its stop key is heard over any window.
  async function sign(show: boolean): Promise<void> {
    if (!deps.companion) return;
    try {
      await hands('sign', show ? { show: true, hwnd: 0, text: `${deps.companion()}正在操作`, hint: '连按两下 Esc 停下', stop: '停下', stopped: '已停下' } : { show: false });
      deps.signFault?.(undefined);
    } catch (error) { deps.signFault?.(`操作提示没能显示：${error instanceof Error ? error.message : String(error)}`); }
  }
  const watch = watching({
    recording, what: () => '整个屏幕', keep: '',
    target: async () => ({
      key: 'screen', app: '屏幕',
      capture: async (file, edge) => String((await hands('screen', { file, edge, grow: 1, x: 0, y: 0, w: 0, h: 0, markX: -1, markY: -1 })).print ?? ''),
      space: () => hands('rkey', { vk: VK.space, modifiers: [] }),
    }),
  });

  /**
   * A click on a snapshot element by its present place: through UI Automation itself where the element offers a pattern and
   * the click is a plain one (no input at all), else the real mouse at the element's center on the screen. A posted message is
   * skipped here on purpose: it can miss without a sign, and the real mouse is what foreground mode is for.
   */
  async function deliver(target: Element, click: Click): Promise<{ level: Level; note: string }> {
    const plain = !click.right && click.count === 1 && click.hold === 0;
    let note = '';
    if (plain) {
      const act = readInvoke(await hands('invoke', { snapshot: target.snapshot, n: target.n, timeoutMs: INVOKE_MS }), target);
      if (act.done) return { level: 'uia', note: act.busy ? '程序还在忙，动作已经送达。' : '' };
      if (act.error) note = `UIA Pattern 没做成（${act.error.length > 120 ? `${act.error.slice(0, 120)}…` : act.error}），改为点它。`;
    }
    try {
      await hands('rclick', { x: target.origin.x + center(target.rect).x, y: target.origin.y + center(target.rect).y, ...click });
      return { level: 'sendinput', note };
    } catch (error) {
      throw deliveryFallback(target, ['UIA Pattern', 'SendInput'], error instanceof Error ? error.message : String(error), true);
    }
  }
  /** The first half of every ref action: which window, which snapshot, which element now, and nothing done on one that cannot be acted on. The registry lives in `hands`, where snapshots were taken. */
  function element(input: DesktopInput) {
    return resolveElement({
      call: hands,
      windows: async () => { const listed = await eyes('windows'); return { windows: (listed.windows as Listed[] | undefined) ?? [], foreground: Number(listed.foreground ?? 0) }; },
    }, input).then(found => guard(found.element));
  }
  /** The picture mark of a click on an element: its center in screen pixels, back in the last picture's pixels when there is one. */
  function mark(target: Element): { x: number; y: number } | undefined {
    const at = center(target.rect);
    return view ? { x: Math.round((target.origin.x + at.x - view.left) / view.scale), y: Math.round((target.origin.y + at.y - view.top) / view.scale) } : undefined;
  }
  /** Typing or pressing "wherever the focus is" must not land in the harness's own chat box: the foreground window's title says whose it is. `insist` goes past it. */
  async function notOwnWindow(input: DesktopInput): Promise<void> {
    if (input.insist) return;
    const listed = await eyes('windows');
    const front = ((listed.windows as Listed[] | undefined) ?? []).find(window => window.hwnd === Number(listed.foreground ?? 0));
    const title = String(front?.title ?? '');
    if (/DeepSeek Harness|DSH 引擎/i.test(title)) throw new Error(`前台窗口是 DeepSeek Harness 自己的窗口（${title}），不往这里打字：要输入，先 desktop open 或用 x、y / ref 点到目标窗口；确认就是要在这里输，给 insist:true。`);
  }

  const run: Record<string, (input: DesktopInput) => Promise<DesktopResult>> = {
    record: input => watch.record(input),
    stop: () => watch.stop(),
    review: input => watch.review(input),
    open: input => open(input.app),
    shot: input => shot('', undefined, input),
    click: async input => {
      if (input.ref !== undefined) {
        const target = await element(input);
        const { level, note } = await deliver(target, { right: input.right === true, count: input.double ? 2 : 1, hold: holdMs(input.hold) });
        return { ...await after(`${pressed('点击', input.hold)}${note}\n${refText(target, level, input)}。`, level === 'uia' ? undefined : mark(target)), delivery: coarse(level), ref: refTag(target) };
      }
      const at = onScreen(input.x, input.y);
      await hands('rclick', { x: at.x, y: at.y, right: input.right === true, count: input.double ? 2 : 1, hold: holdMs(input.hold) });
      return after(pressed('点击', input.hold), at.local);
    },
    drag: async input => {
      if (input.ref !== undefined) {
        const target = await element(input);
        const to = onScreen(input.x2, input.y2), from = { x: target.origin.x + center(target.rect).x, y: target.origin.y + center(target.rect).y };
        await hands('rdrag', { x: from.x, y: from.y, x2: to.x, y2: to.y, right: input.right === true, hold: holdMs(input.hold) });
        return { ...await after(`${dragged(input.hold)}\n${refText(target, 'sendinput', input)}。`, mark(target)), delivery: 'foreground', ref: refTag(target) };
      }
      const from = onScreen(input.x, input.y), to = onScreen(input.x2, input.y2);
      await hands('rdrag', { x: from.x, y: from.y, x2: to.x, y2: to.y, right: input.right === true, hold: holdMs(input.hold) });
      return after(dragged(input.hold), to.local);
    },
    type: async input => {
      if (typeof input.text !== 'string' || !input.text) throw new Error('text 不能是空的');
      if (input.ref !== undefined) {
        const target = await element(input);
        const { level, note } = await deliver(target, { right: false, count: 1, hold: 0 });
        await hands('rtype', { text: input.text });
        if (input.submit) await hands('rkey', { vk: VK.return, modifiers: [] });
        return { ...await after(`${input.submit ? '已输入并回车。' : '已输入。'}${note}\n${refText(target, level, input)}。`, level === 'uia' ? undefined : mark(target)), delivery: coarse(level), ref: refTag(target) };
      }
      const at = input.x !== undefined || input.y !== undefined ? onScreen(input.x, input.y) : undefined;
      if (at) await hands('rclick', { x: at.x, y: at.y, right: false, count: 1 });
      else await notOwnWindow(input);
      await hands('rtype', { text: input.text });
      if (input.submit) await hands('rkey', { vk: VK.return, modifiers: [] });
      return after(input.submit ? '已输入并回车。' : '已输入。', at?.local);
    },
    press: async input => {
      if (input.ref !== undefined) {
        const target = await element(input);
        const { level, note } = await deliver(target, { right: false, count: 1, hold: 0 });
        await hands('rkey', { ...desktopKey(String(input.key ?? '')), hold: holdMs(input.hold) });
        return { ...await after(`${pressed(`按 ${input.key}`, input.hold)}${note}\n${refText(target, level, input)}。`, level === 'uia' ? undefined : mark(target)), delivery: coarse(level), ref: refTag(target) };
      }
      await notOwnWindow(input);
      await hands('rkey', { ...desktopKey(String(input.key ?? '')), hold: holdMs(input.hold) });
      return after(pressed(`按 ${input.key}`, input.hold));
    },
    scroll: async input => {
      const step = { up: [NOTCHES, 0], down: [-NOTCHES, 0], left: [0, -NOTCHES], right: [0, NOTCHES] }[String(input.direction)];
      if (!step) throw new Error('direction 只能是 up、down、left 或 right');
      if (input.ref !== undefined) {
        const target = await element(input);
        await hands('rscroll', { x: target.origin.x + center(target.rect).x, y: target.origin.y + center(target.rect).y, up: step[0], right: step[1] });
        return { ...await after(`已滚动。\n${refText(target, 'sendinput', input)}。`, mark(target)), delivery: 'foreground', ref: refTag(target) };
      }
      if (!view) throw new Error('还没看过屏幕：先 desktop shot');
      const at = input.x === undefined && input.y === undefined ? onScreen(view.width / 2, view.height / 2) : onScreen(input.x, input.y);
      await hands('rscroll', { x: at.x, y: at.y, up: step[0], right: step[1] });
      return after('已滚动。');
    },
    zoom: async input => {
      const from = onScreen(input.x, input.y).local, to = onScreen(input.x2, input.y2).local;
      if (!(to.x > from.x && to.y > from.y)) throw new Error('zoom 要给左上角 x、y 和右下角 x2、y2（截图上的像素）');
      const part = await picture({ x: from.x, y: from.y, w: to.x - from.x, h: to.y - from.y });
      return { text: '放大的局部附在结果里；在它上面量的坐标不能直接点，回到整张截图上点。', image: { data: part.data, mediaType: 'image/png' } };
    },
    snapshot: async input => {
      // Read only, through the administrator's helper so an administrator's window can be read too; positions in screen-shot pixels.
      const listed = await eyes('windows');
      const chosen = findSnapshotWindow(((listed.windows as Listed[] | undefined) ?? []), Number(listed.foreground ?? 0), input.target);
      // Positions in the last screen shot's pixels (the ones a click takes): view.scale is original pixels per shot pixel, so divided, not multiplied.
      const data = parseSnapshot(await hands('snapshot', { hwnd: chosen.hwnd, ...snapshotArgs(input) }));
      const text = formatSnapshot(data, view ? { origin: { x: view.left, y: view.top, w: 0, h: 0 }, scale: 1 / view.scale } : { origin: { x: 0, y: 0, w: 0, h: 0 }, scale: 1 });
      return { text: view ? text : `${text}\n（还没截过屏，位置按屏幕像素写；先 desktop shot，再按截图比例换算。）` };
    },
  };
  const takeover = createTakeover({ call: hands, halt: deps.stopped ?? (() => { turns.halt(); }), sign: show => sign(show) });
  const turns = createTurns<DesktopInput>({ run, sign, recording, app: () => front, lingerMs: deps.lingerMs ?? SCREEN_LINGER_MS, takeover });
  return {
    actions: turns.actions, act: turns.act, recent: turns.recent, halt: turns.halt, release: turns.release, halted: turns.halted,
    /** When foreground mode is turned off: what the agent saw and recorded goes with it. */
    reset(): void { view = undefined; front = undefined; recording.clear(); turns.reset(); },
  };
}
