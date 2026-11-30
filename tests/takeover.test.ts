// tests/takeover.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { createDesktop } from '../src/desktop/desktop.ts';
import { createTakeover, INSISTED, refusal, TakeoverRefused, USER_TOOK_OVER } from '../src/desktop/takeover.ts';
import type { DesktopResult } from '../src/desktop/turns.ts';

type Args = Record<string, unknown>;
const BASE = new Date(2026, 0, 2, 1, 23).getTime();

/** A helper whose answer to takeoverStatus is whatever the test says at the time, with a clock the test turns. */
function fake(status: Args = {}) {
  const calls: [string, Args][] = [];
  let now = BASE, halted = 0;
  const signed: boolean[] = [];
  const call = async (op: string, args: Args = {}) => {
    calls.push([op, args]);
    if (op === 'takeoverStatus') return status;
    return { armed: args.arm, since: now };
  };
  const watch = createTakeover({ call, halt: () => { halted++; }, sign: async show => { signed.push(show); }, now: () => now });
  return { watch, calls, ops: () => calls.map(([op]) => op), halt: () => halted, signed: () => signed, tick: (ms: number) => { now += ms; }, answer: (next: Args) => { status = next; } };
}
const step = (text: string, ran: string[] = []): (() => Promise<DesktopResult>) => async () => { ran.push(text); return { text }; };
const took = (msAgo = 500, lastKind = 'mouse', userInputCount = 3): Args => ({ tookOver: true, userInputCount, lastKind, msAgo });

test('the first step of a run arms the watch and goes ahead; every later input asks the helper first', async () => {
  const s = fake({ tookOver: false, msAgo: -1 });
  const ran: string[] = [];
  await s.watch.around({ action: 'click' }, step('one', ran));
  await s.watch.around({ action: 'type' }, step('two', ran));
  assert.deepEqual(ran, ['one', 'two']);
  assert.deepEqual(s.calls, [['takeover', { arm: true }], ['takeoverStatus', {}], ['takeover', { arm: true }]], 'nothing is asked before the first step; the watch is armed afresh after each');
});

test('a user who touched mouse or keyboard since the last step refuses the step: the words, the reason, and no input', async () => {
  const s = fake(took(500, 'mouse'));
  const ran: string[] = [];
  await s.watch.around({ action: 'click' }, step('one', ran));
  await assert.rejects(s.watch.around({ action: 'click' }, step('two', ran)), (error: unknown) => {
    assert.ok(error instanceof TakeoverRefused);
    assert.equal(error.reason, USER_TOOK_OVER);
    assert.equal(error.message, 'STOPPED 用户接管了：检测到 01:23 后有鼠标/键盘输入（3 次），最后一次是鼠标，刚刚，这一步没做。确认后再操作。');
    assert.ok(s.watch.refused(error));
    return true;
  });
  assert.deepEqual(ran, ['one'], 'the refused step never ran');
  assert.equal(s.halt(), 0, 'one refusal stops nothing');
  assert.deepEqual(s.ops().slice(-2), ['takeoverStatus', 'takeover'], 'the watch is armed afresh all the same');
});

test('nothing sticks: once the user leaves the computer alone the next step goes ahead', async () => {
  const s = fake({ tookOver: true, userInputCount: 2, lastKind: 'keyboard', msAgo: 2000 });
  const ran: string[] = [];
  await s.watch.around({ action: 'click' }, step('one', ran));
  await assert.rejects(s.watch.around({ action: 'type' }, step('two', ran)), /最后一次是键盘，2 秒前，这一步没做/);
  await assert.rejects(s.watch.around({ action: 'type' }, step('three', ran)), /连着 2 步被接管，再有一次就会像按下「停下」一样暂停。确认后再操作。/);
  // The helper now says the user has not touched anything since the step before.
  s.answer({ tookOver: false, msAgo: -1 });
  assert.equal((await s.watch.around({ action: 'click' }, step('four', ran))).text, 'four');
  assert.deepEqual(ran, ['one', 'four']);
  assert.equal(s.halt(), 0);
  // The count started over too: the next refusal is a first one again.
  s.answer({ tookOver: true, userInputCount: 1, lastKind: 'mouse', msAgo: 100 });
  await assert.rejects(s.watch.around({ action: 'click' }, step('five', ran)), (error: unknown) => error instanceof TakeoverRefused && error.message.endsWith('这一步没做。确认后再操作。'));
});

test('three refusals in a row within ten seconds stop the computer use the way the stop does, and the last refusal says so', async () => {
  const s = fake(took(500, 'keyboard', 1));
  const ran: string[] = [];
  await s.watch.around({ action: 'click' }, step('first', ran));
  for (let i = 0; i < 2; i++) { s.tick(1000); await assert.rejects(s.watch.around({ action: 'click' }, step('x', ran)), TakeoverRefused); }
  assert.equal(s.halt(), 0);
  s.tick(1000);
  await assert.rejects(s.watch.around({ action: 'click' }, step('x', ran)), (error: unknown) => {
    assert.ok(error instanceof TakeoverRefused);
    assert.equal(error.message, 'STOPPED 用户接管了：检测到 01:23 后有鼠标/键盘输入，最后一次是键盘，刚刚，这一步没做。连着 3 步被接管，已经像按下「停下」一样暂停，用户解除之前不能再操作电脑。');
    return true;
  });
  assert.equal(s.halt(), 1, 'the stop came with the third refusal');
  assert.deepEqual(s.signed(), [false], 'the sign went down with it');
  assert.deepEqual(ran, ['first']);
});

test('refusals more than ten seconds apart do not add up to a stop', async () => {
  const s = fake(took(500));
  const ran: string[] = [];
  await s.watch.around({ action: 'click' }, step('first', ran));
  for (let i = 0; i < 4; i++) { s.tick(6000); await assert.rejects(s.watch.around({ action: 'click' }, step('x', ran)), /确认后再操作。$/); }
  assert.equal(s.halt(), 0);
});

test('a step that insists goes ahead although the user took over, and its result says so', async () => {
  const s = fake(took(500));
  const ran: string[] = [];
  await s.watch.around({ action: 'click' }, step('one', ran));
  const result = await s.watch.around({ action: 'click', insist: true }, async () => ({ text: '点了', image: { data: Buffer.from('png'), mediaType: 'image/png' } }));
  assert.equal(result.text, `${INSISTED}\n点了`);
  assert.ok(result.image, 'the picture came along');
  assert.deepEqual(ran, ['one']);
  // Insisting is a fresh start for the count: two refusals, an insisted step, then two refusals stop nothing.
  for (let i = 0; i < 2; i++) await assert.rejects(s.watch.around({ action: 'click' }, step('x', ran)), TakeoverRefused);
  await s.watch.around({ action: 'click', insist: true }, step('insisted', ran));
  await assert.rejects(s.watch.around({ action: 'click' }, step('x', ran)), /确认后再操作。$/);
  assert.equal(s.halt(), 0);
  assert.deepEqual(ran, ['one', 'insisted']);
});

test('reset forgets the arming and the refusals without talking to the helper; the next step arms afresh', async () => {
  const s = fake(took(500));
  const ran: string[] = [];
  await s.watch.around({ action: 'click' }, step('one', ran));
  await assert.rejects(s.watch.around({ action: 'click' }, step('x', ran)), TakeoverRefused);
  await assert.rejects(s.watch.around({ action: 'click' }, step('x', ran)), /连着 2 步/);
  const before = s.calls.length;
  s.watch.reset();
  assert.equal(s.calls.length, before, 'reset asks nothing');
  await s.watch.around({ action: 'click' }, step('two', ran));
  assert.deepEqual(s.ops().slice(before), ['takeover'], 'armed as a first step, not asked');
  await assert.rejects(s.watch.around({ action: 'click' }, step('x', ran)), (error: unknown) => error instanceof TakeoverRefused && !error.message.includes('连着'));
  assert.equal(s.halt(), 0);
});

test('the watch disarms itself when the agent goes idle', async () => {
  const calls: [string, Args][] = [];
  const watch = createTakeover({ call: async (op: string, args: Args = {}) => { calls.push([op, args]); return {}; }, halt: () => {}, idleMs: 20 });
  await watch.around({ action: 'click' }, step('one'));
  await sleep(60);
  assert.deepEqual(calls, [['takeover', { arm: true }], ['takeover', { arm: false }]]);
  await watch.around({ action: 'click' }, step('two'));
  assert.deepEqual(calls.slice(2), [['takeover', { arm: true }]], 'idle, the next step is a first step again');
});

test('a helper that cannot answer is not a reason to block a step', async () => {
  const watch = createTakeover({ call: async () => { throw new Error('helper gone'); }, halt: () => {} });
  const ran: string[] = [];
  assert.equal((await watch.around({ action: 'click' }, step('one', ran))).text, 'one');
  assert.equal((await watch.around({ action: 'click' }, step('two', ran))).text, 'two');
  assert.deepEqual(ran, ['one', 'two']);
});

test('the refusal spells out what was seen', () => {
  assert.equal(refusal(BASE, { tookOver: true, userInputCount: 4, lastKind: 'keyboard', msAgo: 83_000 }, 1),
    'STOPPED 用户接管了：检测到 01:23 后有鼠标/键盘输入（4 次），最后一次是键盘，1 分钟前，这一步没做。确认后再操作。');
  assert.equal(refusal(BASE, { tookOver: true }, 1), 'STOPPED 用户接管了：检测到 01:23 后有鼠标/键盘输入，这一步没做。确认后再操作。', 'nothing known of the input is nothing said');
});

test('through the desktop: an input step after the user took over is refused before anything is sent; looking is not refused; insisting sends', async () => {
  const calls: [string, Args][] = [];
  let taken = false;
  const driver = { call: async (op: string, args: Args = {}) => {
    calls.push([op, args]);
    if (op === 'takeoverStatus') return taken ? { tookOver: true, userInputCount: 1, lastKind: 'mouse', msAgo: 300 } : { tookOver: false, msAgo: -1 };
    if (op === 'shot') { writeFileSync(String(args.file), 'png'); return { width: 800, height: 600, clientWidth: 800, clientHeight: 600 }; }
    return { windows: [{ hwnd: 7, pid: 1, exe: 'Notepad', title: '记事本', minimized: false, width: 800, height: 600 }], foreground: 7, cursor: [1, 2] };
  } };
  const desktop = createDesktop({ driver, settleMs: 0, appearMs: 0 });
  await desktop.act({ action: 'open', app: '记事本' });
  await desktop.act({ action: 'click', x: 1, y: 1 });
  calls.length = 0;
  await desktop.act({ action: 'shot' });
  assert.ok(!calls.some(([op]) => op.startsWith('takeover')), 'looking does not ask the watch');
  taken = true;
  calls.length = 0;
  await assert.rejects(desktop.act({ action: 'click', x: 10, y: 20 }), (error: unknown) => error instanceof Error && error.message.startsWith('STOPPED 用户接管了：检测到') && error.message.endsWith('这一步没做。确认后再操作。'));
  assert.ok(!calls.some(([op]) => op === 'click'), 'nothing was clicked');
  assert.deepEqual(calls.filter(([op]) => op.startsWith('takeover')).map(([op]) => op), ['takeoverStatus', 'takeover']);
  assert.equal(desktop.recent()[0]?.ok, false, 'the refusal is on record as a step that did not go');
  calls.length = 0;
  const insisted = await desktop.act({ action: 'click', x: 10, y: 20, insist: true });
  assert.ok(calls.some(([op]) => op === 'click'), 'insisting clicks');
  assert.ok(insisted.text.startsWith(`${INSISTED}\n`), insisted.text);
});
