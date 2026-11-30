// tests/desktopRef.test.ts
// ref：按 snapshot 列出的 [#编号] 操作，不按截图像素。解析、判定、投递顺序、文字都是纯函数或假助手走一遍；最后一条只在真的桌面上跑（ECU_DESKTOP_TEST）。
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import test from 'node:test';
import { createDesktop } from '../src/desktop/desktop.ts';
import { createScreen } from '../src/desktop/screen.ts';
import {
  anchorText, center, chooseSnapshot, coarse, DELIVERY_LINES, deliveryFallback, findAnchored, guard, helperDetail, MOVED_LINE, parseAnchor, parseRef, parseSnapshotId, readInvoke, readResolve,
  refTag, refText, RefError, resolveElement, staleRefText, staleSnapshot, type Element, type Kept,
} from '../src/desktop/ref.ts';
import { parseSnapshot, type SnapshotWindow } from '../src/desktop/snapshot.ts';

type Args = Record<string, unknown>;
const WECHAT: SnapshotWindow = { hwnd: 67996, pid: 14568, exe: 'Weixin', title: '微信', minimized: false, width: 1750, height: 1400 };
const TERMINAL: SnapshotWindow = { hwnd: 500, pid: 9, exe: 'WindowsTerminal', title: 'Windows PowerShell', minimized: false, width: 2000, height: 1100 };
const REGISTRY: Kept[] = [{ id: 's2', hwnd: TERMINAL.hwnd, elements: 12 }, { id: 's3', hwnd: WECHAT.hwnd, elements: 37 }, { id: 's4', hwnd: WECHAT.hwnd, elements: 40 }];
const SAVE: Args = { found: true, snapshot: 's4', n: 7, hwnd: WECHAT.hwnd, role: 'Button', name: '保存', rect: { x: 400, y: 48, w: 80, h: 24 }, origin: { x: 100, y: 50, w: 1750, h: 1400 }, offscreen: false, enabled: true, password: false, actions: 'Invoke', moved: false };

test('a ref is "#编号" (the number alone will do), a snapshot "s编号" (the number alone will do); anything else is refused', () => {
  assert.equal(parseRef('#12'), 12);
  assert.equal(parseRef(' 7 '), 7);
  for (const bad of ['', '#', '#0', 'a', '#-1', '#1.5', '#１２']) assert.throws(() => parseRef(bad), /ref 要写成 "#编号"，比如 #3/);
  assert.equal(parseSnapshotId('s3'), 's3');
  assert.equal(parseSnapshotId('S3'), 's3');
  assert.equal(parseSnapshotId(' 9 '), 's9');
  for (const bad of ['', 'x3', '#3', 's', 's-1']) assert.throws(() => parseSnapshotId(bad), /snapshot 要写成 "s编号"，比如 s3/);
});

test('which snapshot a ref means: the one given, else the newest of that window, else nothing to look the number up in at all', () => {
  assert.equal(chooseSnapshot('s2', REGISTRY, WECHAT.hwnd, WECHAT.title), 's2');
  assert.equal(chooseSnapshot(undefined, REGISTRY, WECHAT.hwnd, WECHAT.title), 's4', 'the registry lists oldest first; the last of that window is the newest');
  assert.equal(chooseSnapshot(undefined, REGISTRY, TERMINAL.hwnd, TERMINAL.title), 's2');
  assert.throws(() => chooseSnapshot(undefined, REGISTRY, 1234, '记事本'), (error: unknown) => error instanceof RefError && error.reason === 'STALE_SNAPSHOT' && /^STALE_SNAPSHOT：「记事本」还没有 snapshot 过，或快照已经被挤掉（只留最近 8 张）：先 desktop snapshot，再按 \[#编号\] 用 ref。$/.test(error.message));
  assert.throws(() => chooseSnapshot('nope', REGISTRY, WECHAT.hwnd, WECHAT.title), /snapshot 要写成/);
});

test('what the helper says about the element now: gone fails closed as STALE_REF (the text a replay matches), moved is kept and said of', () => {
  assert.equal(staleRefText(12, 's3', false), 'STALE_REF：#12 对应的元素已经不在页面上了，重新 snapshot');
  assert.throws(() => readResolve({ found: false, why: 'gone', snapshot: 's3', n: 12, hwnd: 5 }), (error: unknown) => error instanceof RefError && error.reason === 'STALE_REF' && error.message === 'STALE_REF：#12 对应的元素已经不在页面上了，重新 snapshot');
  assert.throws(() => readResolve({ found: false, why: 'missing', snapshot: 's3', n: 12, hwnd: 5 }), (error: unknown) => error instanceof RefError && error.reason === 'STALE_REF' && error.message === 'STALE_REF：#12 对应的元素已经不在页面上了：快照 s3 里没有这个编号，重新 snapshot 看看编号。');
  const element = readResolve(SAVE);
  assert.deepEqual(element, { snapshot: 's4', n: 7, hwnd: WECHAT.hwnd, role: 'Button', name: '保存', rect: { x: 400, y: 48, w: 80, h: 24 }, origin: { x: 100, y: 50, w: 1750, h: 1400 }, offscreen: false, enabled: true, password: false, actions: 'Invoke', moved: false });
  assert.equal(readResolve({ ...SAVE, moved: true, rect: { x: 10, y: 10, w: 1, h: 1 } }).moved, true);
  assert.deepEqual(readResolve({ found: true, n: 1, snapshot: 's1', hwnd: 2 }).rect, { x: 0, y: 0, w: 0, h: 0 }, 'missing fields read as empty, nothing breaks');
  assert.deepEqual(center(element.rect), { x: 440, y: 60 });
});

test('an element that cannot be acted on is refused before anything is done to it, each with its own reason', () => {
  const element = readResolve(SAVE);
  assert.equal(guard(element), element);
  const refuse = (patch: Args, reason: string, text: RegExp) => {
    const bad = readResolve({ ...SAVE, ...patch });
    assert.throws(() => guard(bad), (error: unknown) => error instanceof RefError && error.reason === reason && text.test(error.message), text.source);
  };
  refuse({ password: true }, 'PASSWORD', /^#7（Button "保存"）是密码框，不通过 ref 点它、不往里输东西。$/);
  refuse({ enabled: false }, 'DISABLED', /^#7（Button "保存"）现在是灰的（禁用），点了也没用；重新 snapshot 看看。$/);
  refuse({ offscreen: true }, 'OFFSCREEN', /^#7（Button "保存"）现在不在可见范围里（可能滚走了），重新 snapshot，或先滚动到它。$/);
});

test('what the helper\'s invoke says: done through a pattern (maybe still busy), or to go on and click; gone meanwhile is a stale ref', () => {
  const element = readResolve(SAVE);
  assert.deepEqual(readInvoke({ delivery: 'uia', pattern: 'Invoke', found: true }, element), { done: true, busy: false, pattern: 'Invoke' });
  assert.deepEqual(readInvoke({ delivery: 'uia', pending: true, found: true }, element), { done: true, busy: true, pattern: undefined });
  assert.deepEqual(readInvoke({ delivery: null, found: true }, element), { done: false, busy: false, error: undefined });
  assert.deepEqual(readInvoke({ found: true, error: 'ElementNotEnabledException: nope' }, element), { done: false, busy: false, error: 'ElementNotEnabledException: nope' });
  assert.throws(() => readInvoke({ found: false, why: 'gone' }, element), (error: unknown) => error instanceof RefError && error.reason === 'STALE_REF');
});

test('the lines a ref adds: the element, how it reached the application, what was overridden, and whether it moved; the coarse delivery for the result object', () => {
  const element = readResolve(SAVE);
  assert.equal(refText(element, 'uia', {}), `ref #7（Button "保存"，快照 s4）\n${DELIVERY_LINES.uia}`);
  assert.equal(refText(element, 'postmessage', { x: 10 }), `ref #7（Button "保存"，快照 s4）\n${DELIVERY_LINES.postmessage}\n给了 x、y 也以 ref 为准。`);
  assert.equal(refText({ ...element, moved: true }, 'sendinput', {}), `ref #7（Button "保存"，快照 s4）\n${DELIVERY_LINES.sendinput}\n${MOVED_LINE}`);
  assert.equal(refTag(element), '#7@s4');
  assert.deepEqual(coarse('uia'), 'background');
  assert.deepEqual(coarse('postmessage'), 'background');
  assert.deepEqual(coarse('sendinput'), 'foreground');
  assert.deepEqual(DELIVERY_LINES, { uia: '投递：UIA Pattern（后台，无输入）', postmessage: '投递：PostMessage（后台）', sendinput: '投递：SendInput（前台，真的鼠标）' });
});

test('when nothing could deliver: the message leads with 投递失败：, names what was tried, and the reason on the error is DELIVERY_FALLBACK', () => {
  const element = readResolve(SAVE);
  const back = deliveryFallback(element, ['UIA Pattern', 'PostMessage'], '没做成：window is gone', false);
  assert.ok(back instanceof RefError && back.reason === 'DELIVERY_FALLBACK');
  assert.equal(back.message, '投递失败：#7（Button "保存"）UIA Pattern、PostMessage都没能送达（没做成：window is gone）。后台模式只能到这里；要真的点它，请用户切到前台模式。');
  assert.match(deliveryFallback(element, ['UIA Pattern', 'SendInput'], 'x', true).message, /^投递失败：.*都没能送达（x）。重新 snapshot 看看它还在不在，或换一个元素。$/);
});

function fake(windows: SnapshotWindow[], overrides: Record<string, (args: Args) => Args | Promise<Args>> = {}) {
  const calls: [string, Args][] = [];
  const answers: Record<string, (args: Args) => Args | Promise<Args>> = {
    windows: () => ({ windows, foreground: TERMINAL.hwnd }),
    shot: args => { writeFileSync(String(args.file), 'png'); return { width: 1280, height: 1024, clientWidth: 1750, clientHeight: 1400 }; },
    screen: args => { writeFileSync(String(args.file), 'png'); return { width: 1280, height: 800, clientWidth: 2560, clientHeight: 1600, left: -2560, top: 0 }; },
    snapshotRegistry: () => ({ snapshots: REGISTRY, kept: 8 }),
    resolve: args => ({ ...SAVE, snapshot: args.snapshot, n: args.n }),
    invoke: () => ({ delivery: 'uia', pattern: 'Invoke', found: true }),
    ...overrides,
  };
  const driver = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); return (answers[op] ?? (() => ({})))(args); } };
  // Stage 3 looks at the user's input before every input step (`takeover`, answered here with {} = nothing happened); it is not part of what these tests are about, so it is left out of the expected sequences.
  const mine = (op: string) => op !== 'takeover';
  return { calls, driver, ops: () => calls.map(([op]) => op).filter(mine), of: (op: string) => calls.filter(([which]) => which === op) };
}
const resolveArgs = (snapshot = 's4') => ['resolve', { snapshot, n: 7, timeoutMs: 1000 }];
const invokeArgs = (snapshot = 's4') => ['invoke', { snapshot, n: 7, timeoutMs: 2000 }];
const clickArgs = (patch: Args = {}) => ['click', { hwnd: WECHAT.hwnd, x: 440, y: 60, right: false, count: 1, hold: 0, ...patch }];
const refused = (reason: string, text: string | RegExp) => (error: unknown) => error instanceof RefError && error.reason === reason && (typeof text === 'string' ? error.message === text : text.test(error.message));
const desk = (driver: ReturnType<typeof fake>['driver']) => createDesktop({ driver, running: async () => false, settleMs: 0, appearMs: 50 });

test('desktop click by ref: the newest snapshot of the target window, the element through UIA first (no input at all), the window adopted for the picture', async () => {
  const s = fake([TERMINAL, WECHAT]);
  const desktop = desk(s.driver);
  const result = await desktop.act({ action: 'click', ref: '#7', target: { title: '微信' } });
  assert.deepEqual(s.of('resolve'), [resolveArgs()]);
  assert.deepEqual(s.of('invoke'), [invokeArgs()]);
  assert.deepEqual(s.of('click'), [], 'a pattern did it: nothing was posted');
  assert.equal(s.of('shot')[0]![1].hwnd, WECHAT.hwnd, 'the picture after is of the element\'s window, never opened by name');
  assert.equal(result.delivery, 'background');
  assert.equal(result.ref, '#7@s4');
  assert.equal(result.text, '已点击。\nref #7（Button "保存"，快照 s4）\n投递：UIA Pattern（后台，无输入）。微信 的截图附在结果里（截图 1280×1024，原图 1750×1400）。按图上的像素用 desktop click 带 x、y；字太小就 desktop zoom。', 'ref lines end with a full stop, then the picture\'s line');
  assert.ok(result.image, 'a picture follows the action');
  assert.ok(!s.ops().includes('open') && !s.ops().includes('type'), 'no other input');
});

test('desktop click by ref: with no pattern, posted to the window at the element\'s present center; x、y given too are ignored, and said so', async () => {
  const s = fake([WECHAT], { invoke: () => ({ delivery: null, found: true }) });
  const desktop = desk(s.driver);
  const result = await desktop.act({ action: 'click', ref: '7', snapshot: 's3', x: 999, y: 999, double: true });
  assert.deepEqual(s.of('snapshotRegistry'), [], 'a snapshot given needs no registry');
  assert.deepEqual(s.of('resolve'), [resolveArgs('s3')]);
  assert.deepEqual(s.of('click'), [clickArgs({ count: 2 })], 'a double click is not a plain one: no pattern is tried, the count is kept');
  assert.deepEqual(s.of('invoke'), []);
  assert.equal(result.delivery, 'background');
  assert.equal(result.ref, '#7@s3');
  assert.match(result.text, /^已点击。\nref #7（Button "保存"，快照 s3）\n投递：PostMessage（后台）\n给了 x、y 也以 ref 为准。/);
  // A plain click with no pattern: posted once, at the center.
  const plain = fake([WECHAT], { invoke: () => ({ found: true }) });
  await desk(plain.driver).act({ action: 'click', ref: '#7', snapshot: 's3', target: { hwnd: WECHAT.hwnd } });
  assert.deepEqual(plain.of('invoke'), [invokeArgs('s3')]);
  assert.deepEqual(plain.of('click'), [clickArgs()]);
});

test('desktop click by ref: an element that moved is clicked where it is now, and told of; one that is gone fails closed with nothing done', async () => {
  const moved = fake([WECHAT], { resolve: () => ({ ...SAVE, moved: true, rect: { x: 500, y: 70, w: 80, h: 24 } }), invoke: () => ({ delivery: null }) });
  const result = await desk(moved.driver).act({ action: 'click', ref: '#7', snapshot: 's4' });
  assert.deepEqual(moved.of('click'), [clickArgs({ x: 540, y: 82 })]);
  assert.match(result.text, /\n投递：PostMessage（后台）\n（元素位置变了，已按新位置）。/);
  const gone = fake([WECHAT], { resolve: () => ({ found: false, why: 'gone', snapshot: 's4', n: 7, hwnd: WECHAT.hwnd }) });
  await assert.rejects(desk(gone.driver).act({ action: 'click', ref: '#7', snapshot: 's4' }), refused('STALE_REF', 'STALE_REF：#7 对应的元素已经不在页面上了，重新 snapshot'));
  assert.deepEqual(gone.ops(), ['windows', 'resolve'], 'nothing else was asked: no pattern, no click, no picture');
  const busy = fake([WECHAT], { invoke: () => ({ delivery: 'uia', pending: true, found: true }) });
  assert.match((await desk(busy.driver).act({ action: 'click', ref: '#7', snapshot: 's4' })).text, /^已点击。程序还在忙，动作已经送达。\nref/);
  const failed = fake([WECHAT], { invoke: () => ({ found: true, error: 'ElementNotEnabledException: nope' }) });
  assert.match((await desk(failed.driver).act({ action: 'click', ref: '#7', snapshot: 's4' })).text, /^已点击。UIA Pattern 没做成（ElementNotEnabledException: nope），改为点它。\nref #7/);
});

test('desktop click by ref: no snapshot of that window is STALE_SNAPSHOT (先 snapshot); one the helper no longer keeps, the same', async () => {
  const NOTEPAD: SnapshotWindow = { ...WECHAT, hwnd: 1234, pid: 5678, exe: 'notepad', title: '无标题 - 记事本' };
  const s = fake([NOTEPAD]);
  await assert.rejects(desk(s.driver).act({ action: 'click', ref: '#7', target: { title: '记事本' } }), refused('STALE_SNAPSHOT', 'STALE_SNAPSHOT：「无标题 - 记事本」还没有 snapshot 过，或快照已经被挤掉（只留最近 8 张）：先 desktop snapshot，再按 [#编号] 用 ref。'));
  assert.deepEqual(s.ops(), ['windows', 'snapshotRegistry'], 'nothing to resolve, nothing done');
  const stale = fake([WECHAT], { resolve: () => { throw new Error('Exception calling "Resolve" with "3" argument(s): "STALE_SNAPSHOT: s1 is not kept (only the last 8 snapshots are); snapshot again"'); } });
  await assert.rejects(desk(stale.driver).act({ action: 'click', ref: '#7', snapshot: 's1' }), refused('STALE_SNAPSHOT', /^STALE_SNAPSHOT：快照 s1 已经被挤掉了（只留最近 8 张），重新 snapshot 再用 ref。$/));
  assert.deepEqual(stale.ops(), ['windows', 'resolve']);
  await assert.rejects(desk(fake([WECHAT]).driver).act({ action: 'click', ref: '#7', target: { title: '没有' } }), /找不到窗口：title="没有"/);
  await assert.rejects(desk(fake([WECHAT]).driver).act({ action: 'click', ref: 'seven' }), /ref 要写成 "#编号"/);
});

test('desktop click by ref: once a window is open, that is the one a bare ref means; a target overrides it', async () => {
  const s = fake([TERMINAL, WECHAT]);
  const desktop = desk(s.driver);
  await desktop.act({ action: 'open', app: 'WindowsTerminal' });
  s.calls.length = 0;
  await desktop.act({ action: 'click', ref: '#2' });
  assert.deepEqual(s.of('snapshotRegistry').length, 1);
  assert.deepEqual(s.of('resolve'), [['resolve', { snapshot: 's2', n: 2, timeoutMs: 1000 }]], 'the newest snapshot of the open window, not of the window in front');
  await desktop.act({ action: 'click', ref: '#7', target: { hwnd: WECHAT.hwnd } });
  assert.deepEqual(s.of('resolve').at(-1), ['resolve', { snapshot: 's4', n: 7, timeoutMs: 1000 }]);
  await assert.rejects(desk(fake([WECHAT]).driver).act({ action: 'click', ref: '#7' }), /不知道要截哪个窗口/, 'no open window and no target: the one in front must be in the list, as for snapshot');
});

test('desktop click by ref: when the pattern is missing and the post fails too, the agent hears 投递失败 with both named, and nothing is pictured', async () => {
  const s = fake([WECHAT], { invoke: () => ({ delivery: null }), click: () => { throw new Error('window 67996 is gone'); } });
  await assert.rejects(desk(s.driver).act({ action: 'click', ref: '#7', snapshot: 's4' }), (error: unknown) => error instanceof RefError && error.reason === 'DELIVERY_FALLBACK' && error.message === '投递失败：#7（Button "保存"）UIA Pattern、PostMessage都没能送达（没做成：window 67996 is gone）。后台模式只能到这里；要真的点它，请用户切到前台模式。');
  assert.deepEqual(s.ops(), ['windows', 'resolve', 'invoke', 'click'], 'no picture of a failed action');
});

test('desktop type and press by ref: the element is clicked first through the same routing, then the text or key goes to its window', async () => {
  const s = fake([WECHAT]);
  const desktop = desk(s.driver);
  const typed = await desktop.act({ action: 'type', ref: '#7', snapshot: 's4', text: '你好', submit: true });
  assert.deepEqual(s.of('invoke'), [invokeArgs()]);
  assert.deepEqual(s.of('type'), [['type', { hwnd: WECHAT.hwnd, text: '你好' }]]);
  assert.deepEqual(s.of('key'), [['key', { hwnd: WECHAT.hwnd, vk: 0x0d, modifiers: [] }]]);
  assert.deepEqual([typed.delivery, typed.ref], ['background', '#7@s4']);
  assert.match(typed.text, /^已输入并回车。\nref #7（Button "保存"，快照 s4）\n投递：UIA Pattern（后台，无输入）。/);
  s.calls.length = 0;
  const pressed = await desktop.act({ action: 'press', ref: '#7', snapshot: 's4', key: 'ctrl+s' });
  assert.deepEqual(s.of('invoke'), [invokeArgs()]);
  assert.deepEqual(s.of('key'), [['key', { hwnd: WECHAT.hwnd, vk: 0x53, modifiers: [0x11], hold: 0 }]]);
  assert.deepEqual([pressed.delivery, pressed.ref], ['background', '#7@s4']);
  assert.match(pressed.text, /^已按 ctrl\+s。\nref #7/);
  // With no pattern, a plain click is posted before the text.
  const posted = fake([WECHAT], { invoke: () => ({ found: true }) });
  await desk(posted.driver).act({ action: 'type', ref: '#7', snapshot: 's4', text: 'x' });
  assert.deepEqual(posted.ops().filter(op => op !== 'windows'), ['resolve', 'invoke', 'click', 'type', 'shot'], 'the click before the text, both posted');
  await assert.rejects(desk(fake([WECHAT]).driver).act({ action: 'type', ref: '#7', text: '' }), /text 不能是空的/);
  // An element that cannot be acted on is refused before anything is done.
  const secret = fake([WECHAT], { resolve: () => ({ ...SAVE, password: true }) });
  await assert.rejects(desk(secret.driver).act({ action: 'type', ref: '#7', snapshot: 's4', text: 'hunter2' }), /是密码框/);
  assert.deepEqual(secret.ops(), ['windows', 'resolve']);
});

test('desktop scroll and drag by ref: at the element\'s present place, with no picture needed for the scroll', async () => {
  const s = fake([WECHAT]);
  const desktop = desk(s.driver);
  const scrolled = await desktop.act({ action: 'scroll', ref: '#7', snapshot: 's4', direction: 'down' });
  assert.deepEqual(s.of('scroll'), [['scroll', { hwnd: WECHAT.hwnd, x: 440, y: 60, up: -3, right: 0 }]]);
  assert.deepEqual(s.of('invoke'), [], 'a scroll has no pattern: nothing to try');
  assert.deepEqual([scrolled.delivery, scrolled.ref], ['background', '#7@s4']);
  assert.match(scrolled.text, /^已滚动。\nref #7（Button "保存"，快照 s4）\n投递：PostMessage（后台）。/);
  await assert.rejects(desk(fake([WECHAT]).driver).act({ action: 'scroll', ref: '#7', snapshot: 's4', direction: 'sideways' }), /direction 只能是/);
  // A drag from the element: where to is still a picture pixel, so a picture is needed first (the window was adopted by the scroll, but no picture taken yet).
  await desktop.act({ action: 'shot' });
  await desktop.act({ action: 'drag', ref: '#7', snapshot: 's4', x2: 100, y2: 200 });
  assert.deepEqual(s.of('drag'), [['drag', { hwnd: WECHAT.hwnd, x: 440, y: 60, x2: Math.round(100 * 1750 / 1280), y2: Math.round(200 * 1400 / 1024), right: false, hold: 0 }]]);
  await assert.rejects(desk(fake([WECHAT]).driver).act({ action: 'drag', ref: '#7', snapshot: 's4', x2: 1, y2: 1 }), /还没看过这个窗口：先 desktop shot/);
});

const ANCHORED = [
  { n: 3, role: 'Button', name: '取消', rect: { x: 10, y: 10, w: 60, h: 20 }, actions: 'Invoke' },
  { n: 5, role: 'Button', name: '保存', rect: { x: 400, y: 48, w: 80, h: 24 }, actions: 'Invoke' },
  { n: 6, role: 'button', name: ' 保存 ', rect: { x: 1, y: 1, w: 1, h: 1 }, actions: 'Invoke', automationId: 'SaveButton' },
];
const FRESH = { snapshot: 's9', hwnd: WECHAT.hwnd, pid: WECHAT.pid, title: '微信', rect: { x: 100, y: 50, w: 1750, h: 1400 }, scanned: 12, truncated: false, elements: ANCHORED };

test('an anchor is checked before anything is looked up: trimmed, at least one of role/name/automationId, nth a whole 0-based number; as text it reads like a snapshot line', () => {
  assert.deepEqual(parseAnchor({ role: ' Button ', name: ' ', nth: 2 }), { nth: 2, role: 'Button' });
  assert.deepEqual(parseAnchor({ automationId: 'Save' }), { nth: 0, automationId: 'Save' });
  assert.equal(anchorText({ role: 'Button', name: '保存', nth: 1 }), 'role "Button" name "保存" 第 2 个');
  for (const bad of [{}, { name: '  ' }, { name: 5 }, { name: 'a', nth: -1 }, { name: 'a', nth: 1.5 }]) assert.throws(() => parseAnchor(bad as never));
  assert.equal(findAnchored(parseSnapshot(FRESH), { name: '保存' }), 5, 'the first exact match, surrounding space forgiven');
  assert.equal(findAnchored(parseSnapshot(FRESH), { role: 'BUTTON', name: '保存', nth: 1 }), 6, 'role is not case-sensitive; nth picks among the matches');
  assert.equal(findAnchored(parseSnapshot(FRESH), { automationId: 'SaveButton' }), 6);
  assert.throws(() => findAnchored(parseSnapshot(FRESH), { name: '不存在' }), refused('NO_MATCH', /^找不到匹配的元素：name "不存在"（在「微信」的快照 s9 里找的，共 3 个元素）$/));
  assert.throws(() => findAnchored(parseSnapshot(FRESH), { name: '保存', nth: 2 }), refused('NO_MATCH', /^找不到匹配的元素：name "保存" 第 3 个（在「微信」的快照 s9 里找的，共 3 个元素，匹配 2 个，没有第 3 个）$/));
});

test('desktop click by anchor (the tool\'s anchor param, turned into ref): a snapshot is taken now of the window, the element found by its fields and then used like a ref; nothing matching is NO_MATCH with nothing done', async () => {
  const s = fake([TERMINAL, WECHAT], { snapshot: () => FRESH });
  const desktop = desk(s.driver);
  const result = await desktop.act({ action: 'click', anchor: { role: 'button', name: '保存' }, target: { title: '微信' } });
  assert.deepEqual(s.of('snapshot').map(([, args]) => args), [{ hwnd: WECHAT.hwnd, budget: 500, maxNodes: 10000, timeoutMs: 1000 }], 'a fresh snapshot of the chosen window, default limits');
  assert.deepEqual(s.of('resolve'), [['resolve', { snapshot: 's9', n: 5, timeoutMs: 1000 }]]);
  assert.deepEqual(s.of('snapshotRegistry'), [], 'nothing is looked up in the registry');
  assert.equal(result.ref, '#5@s9');
  assert.match(result.text, /ref #5（Button "保存"，快照 s9）/);
  await desktop.act({ action: 'click', anchor: { automationId: 'SaveButton' }, target: { title: '微信' } });
  assert.deepEqual(s.of('resolve')[1], ['resolve', { snapshot: 's9', n: 6, timeoutMs: 1000 }]);
  const before = s.ops().length;
  await assert.rejects(desktop.act({ action: 'click', anchor: { name: '不存在' }, target: { title: '微信' } }), refused('NO_MATCH', /^找不到匹配的元素：name "不存在"/));
  assert.deepEqual(s.ops().slice(before).filter(op => op !== 'shot' && op !== 'takeoverStatus'), ['windows', 'snapshot'], 'the lookup failed closed: no resolve, no invoke, no click');
});

test('resolveElement: the shared first half, told apart by who keeps the registry and who lists windows', async () => {
  const ops = [ 'windows', 'snapshotRegistry', 'resolve' ];
  const seen: string[] = [];
  const found = await resolveElement({
    call: async (op, args) => {
      seen.push(op);
      if (op === 'resolve') { assert.deepEqual(args, resolveArgs()[1]); return { ...SAVE, snapshot: args.snapshot, n: args.n }; }
      return { snapshots: REGISTRY, kept: 8 };
    },
    windows: async () => { seen.push('windows'); return { windows: [WECHAT], foreground: 0 }; },
  }, { ref: '#7' }, { hwnd: WECHAT.hwnd });
  assert.deepEqual(seen, ops);
  assert.deepEqual(found.window, WECHAT);
  assert.equal(found.element.n, 7);
  const explicit: string[] = [];
  const other = await resolveElement({
    call: async op => { explicit.push(op); return { found: true, n: 7, snapshot: 's9', hwnd: 4242 }; },
    windows: async () => { explicit.push('windows'); return { windows: [], foreground: 0 }; },
  }, { ref: '#7', snapshot: 's9' });
  assert.deepEqual(explicit, ['windows', 'resolve'], 'a snapshot given skips the registry, and a window not listed is still resolved');
  assert.equal(other.window, undefined);
});

test('foreground click by ref: resolved and invoked through hands (the registry lives there), the window list from eyes; with no pattern the real mouse at the element on the screen', async () => {
  const eyes = fake([WECHAT]), hands = fake([], {
    resolve: () => SAVE,
  });
  const screen = createScreen({ hands: hands.driver, eyes: eyes.driver, settleMs: 0, appearMs: 50 });
  const viaPattern = await screen.act({ action: 'click', ref: '#7', snapshot: 's4' });
  assert.deepEqual(eyes.ops(), ['windows']);
  assert.deepEqual(hands.ops(), ['resolve', 'invoke', 'screen'], 'a pattern did it: the real mouse never moved');
  assert.deepEqual([viaPattern.delivery, viaPattern.ref], ['background', '#7@s4']);
  assert.match(viaPattern.text, /^已点击。\nref #7（Button "保存"，快照 s4）\n投递：UIA Pattern（后台，无输入）。整个屏幕的截图附在结果里/);
  // No pattern: the real mouse, at the client origin plus the element's center, marked on the picture in its own pixels.
  const bare = fake([], { resolve: () => SAVE, invoke: () => ({ delivery: null }) });
  const viaMouse = createScreen({ hands: bare.driver, eyes: eyes.driver, settleMs: 0, appearMs: 50 });
  const result = await viaMouse.act({ action: 'click', ref: '#7', snapshot: 's4', right: true });
  assert.deepEqual(bare.of('rclick'), [['rclick', { x: 540, y: 110, right: true, count: 1, hold: 0 }]], 'no pattern for a right click: the mouse straight away');
  assert.equal(bare.of('screen')[0]![1].markX, -1, 'no picture seen yet: no mark');
  assert.equal(result.delivery, 'foreground');
  assert.match(result.text, /\n投递：SendInput（前台，真的鼠标）。/);
  // A second one, after that picture: the mark is in picture pixels (screen minus the screen's left edge, over the scale).
  await viaMouse.act({ action: 'click', ref: '#7', snapshot: 's4' });
  assert.deepEqual(bare.of('rclick').at(-1), ['rclick', { x: 540, y: 110, right: false, count: 1, hold: 0 }]);
  const taken = bare.of('screen').at(-1)![1];
  assert.deepEqual([taken.markX, taken.markY], [Math.round((540 + 2560) / 2), 55]);
});

test('foreground type, press, scroll and drag by ref: the element first, then real input; nothing left when every way fails', async () => {
  const eyes = fake([WECHAT]);
  const hands = fake([], { resolve: () => ({ ...SAVE, origin: { x: 100, y: 50, w: 800, h: 600 } }), invoke: () => ({ delivery: null }) });
  const screen = createScreen({ hands: hands.driver, eyes: eyes.driver, settleMs: 0, appearMs: 50 });
  await screen.act({ action: 'type', ref: '#7', snapshot: 's4', text: '嗨', submit: true });
  assert.deepEqual(hands.of('rclick'), [['rclick', { x: 540, y: 110, right: false, count: 1, hold: 0 }]]);
  assert.deepEqual(hands.of('rtype'), [['rtype', { text: '嗨' }]]);
  assert.deepEqual(hands.of('rkey'), [['rkey', { vk: 0x0d, modifiers: [] }]]);
  await screen.act({ action: 'press', ref: '#7', snapshot: 's4', key: 'f4' });
  assert.deepEqual(hands.of('rkey').at(-1), ['rkey', { vk: 0x73, modifiers: [], hold: 0 }]);
  await screen.act({ action: 'scroll', ref: '#7', snapshot: 's4', direction: 'up' });
  assert.deepEqual(hands.of('rscroll'), [['rscroll', { x: 540, y: 110, up: 3, right: 0 }]]);
  await screen.act({ action: 'drag', ref: '#7', snapshot: 's4', x2: 300, y2: 400 });
  // 300 picture pixels are 600 screen pixels (the picture is half size), and the screen starts 2560 px to the left of the picture's left edge.
  assert.deepEqual(hands.of('rdrag'), [['rdrag', { x: 540, y: 110, x2: 600 - 2560, y2: 800, right: false, hold: 0 }]]);
  assert.equal(hands.of('invoke').length, 2, 'a pattern is tried for each plain click (type, press), never for a drag or scroll');
  const dead = fake([], { resolve: () => SAVE, invoke: () => ({ delivery: null }), rclick: () => { throw new Error('用户按了 Esc'); } });
  await assert.rejects(createScreen({ hands: dead.driver, eyes: eyes.driver, settleMs: 0 }).act({ action: 'click', ref: '#7', snapshot: 's4' }), (error: unknown) => error instanceof RefError && error.reason === 'DELIVERY_FALLBACK' && error.message === '投递失败：#7（Button "保存"）UIA Pattern、SendInput都没能送达（没做成：用户按了 Esc）。重新 snapshot 看看它还在不在，或换一个元素。');
  assert.deepEqual(dead.ops(), ['resolve', 'invoke', 'rclick']);
  const gone = fake([], { resolve: () => ({ found: false, why: 'gone', snapshot: 's4', n: 7, hwnd: WECHAT.hwnd }) });
  await assert.rejects(createScreen({ hands: gone.driver, eyes: eyes.driver, settleMs: 0 }).act({ action: 'click', ref: '#7', snapshot: 's4' }), refused('STALE_REF', 'STALE_REF：#7 对应的元素已经不在页面上了，重新 snapshot'));
});

// On the real desktop, set ECU_DESKTOP_TEST=1: a Notepad of the test's own is opened, read and clicked by ref in the background
// (a pattern or a posted message; the real mouse never moves), and closed by a message to its own window only.
const live = { skip: !process.env.ECU_DESKTOP_TEST || process.platform !== 'win32' };
const MENU = ['新建标签页', '新建窗口', '打开', '保存', '另存为', '页面设置', '打印', '关闭选项卡', '关闭窗口', '退出'];

test('live: Notepad opened by the test: its 文件 menu is clicked by ref (UIA pattern or PostMessage) and the menu appears', live, async t => {
  const { Faults } = await import('../src/shared/faults.ts');
  const { createDesktopDriver } = await import('../src/desktop/driver.ts');
  const driver = createDesktopDriver({ faults: new Faults() });
  t.after(() => driver.stop());
  const before = new Set(((await driver.call('windows')).windows as { hwnd: number }[]).map(entry => entry.hwnd));
  const notepad = spawn('notepad.exe', [], { detached: true, stdio: 'ignore' });
  notepad.unref();
  let mine: { hwnd: number; title: string } | undefined;
  for (const deadline = Date.now() + 10_000; !mine && Date.now() < deadline;) {
    await new Promise(resolve => setTimeout(resolve, 300));
    mine = ((await driver.call('windows')).windows as { hwnd: number; exe: string; title: string }[]).find(entry => !before.has(entry.hwnd) && /^notepad$/i.test(entry.exe));
  }
  if (!mine) { t.skip('记事本没有开出新窗口（在已有窗口里开了标签页），不碰用户的窗口'); return; }
  const own = mine;
  // Closed by a message to that window alone: the Notepad of Windows 11 shares one process among its windows, so killing by pid would take the user's.
  const close = `Add-Type -Name EcuClose -Namespace Ecu -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, int m, IntPtr w, IntPtr l);'; [Ecu.EcuClose]::PostMessage([IntPtr]${own.hwnd}, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null`;
  t.after(() => { spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', close]); });
  const desktop = createDesktop({ driver, settleMs: 100, appearMs: 50 });
  const first = await desktop.act({ action: 'snapshot', target: { hwnd: own.hwnd }, budget: 400 });
  const listed = (text: string) => [...text.matchAll(/^\[#(\d+)\] (\w+) "([^"]*)"/gm)].map(([, n, role, name]) => ({ n: Number(n), role, name }));
  const beforeElements = listed(first.text);
  const file = beforeElements.find(entry => entry.name === '文件') ?? beforeElements.find(entry => entry.role === 'MenuItem');
  assert.ok(file, `snapshot of Notepad lists a 文件 menu item:\n${first.text}`);
  const snapshot = /snapshot (s\d+)/.exec(first.text)![1];
  const started = Date.now();
  const clicked = await desktop.act({ action: 'click', ref: `#${file.n}`, snapshot, target: { hwnd: own.hwnd } });
  const ms = Date.now() - started;
  assert.ok(clicked.delivery === 'background', `background only: the real mouse stays the user's (${clicked.text.split('\n').slice(0, 3).join(' / ')})`);
  assert.equal(clicked.ref, `#${file.n}@${snapshot}`);
  assert.match(clicked.text, /\n投递：(UIA Pattern（后台，无输入）|PostMessage（后台）)/);
  const second = listed((await desktop.act({ action: 'snapshot', target: { hwnd: own.hwnd }, budget: 600 })).text);
  const fresh = second.filter(entry => !beforeElements.some(old => old.n === entry.n && old.name === entry.name) && MENU.includes(entry.name));
  t.diagnostic(`Notepad 文件 → ref #${file.n} @${snapshot} → ${clicked.text.match(/投递：[^\n。]+/)?.[0]} in ${ms} ms; menu items now: ${[...new Set(fresh.map(entry => entry.name))].join('、') || '（none new）'}`);
  assert.ok(fresh.length > 0, `the menu opened: a menu item that was not there before is now listed (${fresh.length})`);
});

test('the helper\'s stale-snapshot error is told once, without PowerShell\'s wrapper around it', () => {
  const english = '没做成：Exception calling "Resolve" with "3" argument(s): "STALE_SNAPSHOT: s1 is not kept (only the last 8 snapshots are); snapshot again"';
  const chinese = '使用“3”个参数调用“Resolve”时发生异常:“STALE_SNAPSHOT: s1 is not kept (only the last 8 snapshots are); snapshot again”';
  assert.equal(staleSnapshot(new Error(english), 's1').message, 'STALE_SNAPSHOT：快照 s1 已经被挤掉了（只留最近 8 张），重新 snapshot 再用 ref。');
  assert.equal(staleSnapshot(new Error(chinese), 's1').message, staleSnapshot(new Error(english), 's1').message, 'either PowerShell language');
  assert.equal(helperDetail('没做成：Exception calling "Snapshot" with "4" argument(s): "window 1 is gone"'), 'window 1 is gone');
  assert.equal(helperDetail('没做成：window 1 is gone'), 'window 1 is gone');
  assert.equal(staleSnapshot(new Error('没做成：window 1 is gone'), 's2').message, 'STALE_SNAPSHOT：快照 s2 已经被挤掉了（只留最近 8 张），重新 snapshot 再用 ref。（window 1 is gone）', 'another reason is kept as the detail');
  assert.equal((staleSnapshot(new Error(english), 's1') as RefError).reason, 'STALE_SNAPSHOT');
});
