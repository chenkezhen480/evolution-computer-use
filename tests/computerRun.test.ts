// tests/computerRun.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseProcedure } from '../src/procedures/format.ts';
import { checkArgs, failureText, fallbackText, gateReason, isHandoff, isPaused, pausedText, resultText, runProcedure, runVersions, summaryLine, type Driver } from '../src/procedures/run.ts';
import type { RunEventName } from '../src/procedures/runlog.ts';
import type { DesktopInput } from '../src/desktop/desktop.ts';
import { STOPPED } from '../src/desktop/turns.ts';

function fakeDriver(overrides: Partial<Driver> = {}) {
  const calls: string[] = [];
  const driver: Driver = {
    open: async url => { calls.push(`open ${url}`); },
    click: async target => { calls.push(`click ${JSON.stringify(target)}`); },
    type: async (target, text) => { calls.push(`type ${JSON.stringify(target)} ${text}`); },
    press: async key => { calls.push(`press ${key}`); },
    // Like her page: waiting is asking `has` until it holds (here once, without the clock).
    wait: async (condition, ms) => { calls.push(`wait ${ms}`); if (!await driver.has(condition)) throw new Error('等了几秒没等到'); },
    has: async () => true,
    extract: async () => [{ who: '阿明', text: '你好' }],
    evaluate: async (_script, args) => { calls.push(`eval ${JSON.stringify(args)}`); return 3; },
    brief: async () => '当前页 · u\n[1] button 发送',
    ...overrides,
  };
  return { driver, calls };
}
const send = parseProcedure({
  name: 'bili_dm_send', description: '发私信', params: { uid: { type: 'string', required: true }, text: { type: 'string', required: true } },
  steps: [
    { open: 'https://message.bilibili.com/#/whisper/mid{{uid}}' },
    { wait: { anchor: { role: 'textbox' } } },
    { type: { into: { role: 'textbox' }, text: '{{text}}' } },
    { click: { role: 'button', name: '发送' }, outward: true },
    { check: { text: '{{text}}' } },
  ],
});

test('steps run in order with arguments filled in', async () => {
  const { driver, calls } = fakeDriver();
  const result = await runProcedure(send, { uid: '42', text: '在吗' }, driver);
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['open https://message.bilibili.com/#/whisper/mid42', 'wait 10000', 'type {"anchor":{"role":"textbox"}} 在吗', 'click {"anchor":{"role":"button","name":"发送"}}', 'wait 3000']);
});

test('a failure stops at its step, says whether anything outward already happened, and shows the page', async () => {
  const before = await runProcedure(send, { uid: '42', text: '在吗' }, fakeDriver({ type: async () => { throw new Error('页面上找不到 textbox'); } }).driver);
  assert.equal(before.ok, false);
  if (before.ok) return;
  assert.equal(before.step, 3); assert.equal(before.outwardDone, false);
  assert.match(failureText('bili_dm_send', before), /第 3 步.*找不到 textbox[\s\S]*还没有任何向外的动作。现在就修：先用 page_\* 或 desktop 把这件事做完，再把走通的步骤用原来的名字 procedure_save 成新版（不另起一个新的），存完跑一次确认。[\s\S]*\[1\] button 发送/);
  const after = await runProcedure(send, { uid: '42', text: '在吗' }, fakeDriver({ has: async condition => !condition.text }).driver);
  assert.equal(after.ok, false);
  if (after.ok) return;
  assert.equal(after.step, 5); assert.equal(after.outwardDone, true);
  assert.match(after.error, /等了 3 秒，页面上还是没有文字「在吗」/);
  assert.match(failureText('bili_dm_send', after), /可能已经发出.*不要直接重跑；确认之后再把它修好存成新版。/);
});

test('arguments are checked against what the tool declared', () => {
  assert.deepEqual(checkArgs(send, { uid: '42', text: 'hi' }), { uid: '42', text: 'hi' });
  assert.throws(() => checkArgs(send, { uid: '42' }), /缺少参数 text/);
  assert.throws(() => checkArgs(send, { uid: 42, text: 'x' }), /uid 应该是 string/);
  assert.throws(() => checkArgs(send, { uid: '1', text: 'x', extra: 1 }), /不认识的参数 extra/);
});

test('results and the alarm line stay short', async () => {
  const unread = parseProcedure({ name: 'bili_unread', description: '看谁找我', params: {}, onAlarm: true, summary: '私信 {{dm}}；回复我 {{count}}',
    steps: [{ extract: { list: { css: '.item' }, fields: { who: { css: '.who' }, text: { css: '.text' } } } }, { script: 'return 3', as: 'dm' }] });
  const result = await runProcedure(unread, {}, fakeDriver().driver);
  assert.equal(summaryLine(unread, result), '未分类/bili_unread：私信 3；回复我 1');
  assert.ok(result.ok);
  assert.equal(resultText(result), '{"rows":[{"who":"阿明","text":"你好"}],"values":{"dm":3}}');
  const broken = await runProcedure(unread, {}, fakeDriver({ extract: async () => { throw new Error('页面上找不到 选择器 .item'); } }).driver);
  assert.match(summaryLine(unread, broken), /^未分类\/bili_unread 没跑通（第 1 步：页面上找不到 选择器 \.item）$/);
});

test('cancellation is not reported as a page failure', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(runProcedure(send, { uid: '1', text: 'x' }, fakeDriver().driver, controller.signal));
});

test('an outward step that itself throws still counts as possibly sent', async () => {
  const result = await runProcedure(send, { uid: '1', text: 'x' }, fakeDriver({ click: async () => { throw new Error('连接断了'); } }).driver);
  assert.equal(result.ok, false);
  if (!result.ok) { assert.equal(result.step, 4); assert.equal(result.outwardDone, true); }
});

test('a long result is cut by characters, never in the middle of one', () => {
  const text = resultText({ ok: true, rows: [], values: { v: '😀'.repeat(3000) } });
  assert.ok(text.endsWith('…（截断）'));
  assert.equal([...text].length, 2000 + [...'…（截断）'].length);
  assert.doesNotMatch(text, /[\ud800-\udbff](?![\udc00-\udfff])/);
});

test('parameters in extract anchors are filled in before the driver sees them', async () => {
  const seen: unknown[] = [];
  const procedure = parseProcedure({ name: 'bili_user', description: '读某人', params: { uid: { type: 'string', required: true } },
    steps: [{ extract: { list: { css: '.u{{uid}}' }, fields: { text: { css: '.t{{uid}}' }, id: { attr: 'data-id' } }, limit: 5 } }] });
  await runProcedure(procedure, { uid: '42' }, fakeDriver({ extract: async spec => { seen.push(spec); return []; } }).driver);
  assert.deepEqual(seen, [{ list: { css: '.u42' }, fields: { text: { css: '.t42' }, id: { attr: 'data-id' } }, limit: 5 }]);
});

test('an open step whose parameter turns into a non-web address is refused when it runs', async () => {
  const goto = parseProcedure({ name: 'goto', description: 'g', params: { url: { type: 'string', required: true } }, steps: [{ open: '{{url}}' }] });
  const { driver, calls } = fakeDriver();
  const result = await runProcedure(goto, { url: 'file:///C:/secret' }, driver);
  assert.equal(result.ok, false);
  assert.match((result as { error: string }).error, /只能打开 http 或 https 地址/);
  assert.deepEqual(calls, []);
});

test('a wait step hands the run signal to the driver', async () => {
  const seen: unknown[] = [];
  const wait = parseProcedure({ name: 'wait_one', description: 'w', params: {}, steps: [{ wait: { text: 'x' } }] });
  const controller = new AbortController();
  await runProcedure(wait, {}, fakeDriver({ wait: async (_c, _t, signal) => { seen.push(signal); } }).driver, controller.signal);
  assert.deepEqual(seen, [controller.signal]);
});

const read = (extra: object = {}, fields: object = { who: { css: '.who' }, text: { css: '.text' } }) =>
  parseProcedure({ name: 'bili_read', description: '读', params: {}, steps: [{ open: 'https://example.com/' }, { extract: { list: { css: '.item' }, fields }, ...extra }] });

test('coming up empty is a failure at that step, unless the step allows it', async () => {
  const none = await runProcedure(read(), {}, fakeDriver({ extract: async () => [] }).driver);
  assert.equal(none.ok, false);
  assert.match((none as { error: string }).error, /一条都没有提取到.*allowEmpty: true/);
  assert.equal((none as { step: number }).step, 2);
  const blank = await runProcedure(read(), {}, fakeDriver({ extract: async () => [{ who: '阿明', text: '' }, { who: '小红', text: '' }] }).driver);
  assert.match((blank as { error: string }).error, /提取到 2 条，但字段 text 每一条都是空的/);
  const allowed = await runProcedure(read({ allowEmpty: true }), {}, fakeDriver({ extract: async () => [] }).driver);
  assert.deepEqual(allowed, { ok: true, rows: [], values: {} });
});

test('a kept script value that is empty is a failure; one without as is not checked', async () => {
  const script = (value: unknown, extra: object = { as: 'counts' }) => runProcedure(parseProcedure({ name: 'count', description: 'c', params: {}, steps: [{ script: 'return x', ...extra }] }), {}, fakeDriver({ evaluate: async () => value }).driver);
  for (const empty of [null, '', [], {}, { a: '', b: [] }]) assert.match(((await script(empty)) as { error: string }).error, /页面脚本的结果 counts 是空的/, JSON.stringify(empty));
  for (const kept of [0, false, 'x', { a: 1 }]) assert.equal((await script(kept)).ok, true, JSON.stringify(kept));
  assert.equal((await script(null, {})).ok, true);
  assert.equal((await script(null, { as: 'counts', allowEmpty: true })).ok, true);
  assert.throws(() => parseProcedure({ name: 'count', description: 'c', params: {}, steps: [{ script: 'return 1', allowEmpty: true }] }), /allowEmpty：只用在带 as 的脚本上/);
  assert.throws(() => parseProcedure({ name: 'count', description: 'c', params: {}, steps: [{ open: 'https://example.com/', allowEmpty: true }] }), /open 这一步不认识 allowEmpty/);
});

test('when the newest version fails before anything went out, her kept versions run newest first', async () => {
  const v1 = parseProcedure({ name: 'bili_read', description: '读', params: {}, steps: [{ open: 'https://example.com/v1' }] });
  const v2 = read({}, { who: { css: '.who' } });
  const { driver, calls } = fakeDriver({ extract: async () => [] });
  const outcome = await runVersions(read(), [{ procedure: v2, version: 2 }, { procedure: v1, version: 1 }], {}, driver);
  assert.equal(outcome.result.ok, true);
  assert.equal(outcome.ran, v1);
  assert.equal(outcome.fallback?.version, 1);
  assert.equal(outcome.fallback?.newest.step, 2);
  assert.deepEqual(calls, ['open https://example.com/', 'open https://example.com/', 'open https://example.com/v1']);
  assert.match(fallbackText(outcome.fallback!), /^最新版第 2 步（提取 选择器 \.item）没跑通：一条都没有提取到.*这次退回第 1 版跑通了。$/);
});

test('no kept version runs once something may have gone out, or when none fits the call', async () => {
  const older = { procedure: parseProcedure({ name: 'bili_dm_send', description: '旧', params: {}, steps: [{ open: 'https://example.com/old' }] }), version: 1 };
  const sent = await runVersions(send, [older], { uid: '42', text: '在吗' }, fakeDriver({ has: async condition => !condition.text }).driver);
  assert.equal(sent.result.ok, false);
  assert.equal(sent.fallback, undefined);
  const { driver, calls } = fakeDriver({ type: async () => { throw new Error('页面上找不到 textbox'); } });
  const unfit = await runVersions(send, [older], { uid: '42', text: '在吗' }, driver);
  assert.equal(unfit.ran, send);
  assert.equal((unfit.result as { step: number }).step, 3);
  assert.ok(!calls.includes('open https://example.com/old'));
});

test('when every version fails, the newest one is what she is told', async () => {
  const v1 = { procedure: read({}, { who: { css: '.old' } }), version: 1 };
  const outcome = await runVersions(read(), [v1], {}, fakeDriver({ extract: async () => [] }).driver);
  assert.equal(outcome.result.ok, false);
  assert.equal(outcome.fallback, undefined);
  assert.match(failureText('bili_read', outcome.result as never), /第 2 步（提取 选择器 \.item）一条都没有提取到/);
});

// ---- 执行语义：retry、onError、waitFor、confirm（人审门）、失败原因 ----
/** A clock that does not wait: sleeping only moves its hands. */
function fakeClock() {
  let time = 1_000_000;
  const slept: number[] = [];
  return { slept, clock: { now: () => time, sleep: async (ms: number) => { slept.push(ms); time += ms; } } };
}
/** A click that fails a number of times, then works; it counts its tries. */
function flaky(fails: number, message = '页面上找不到 button') {
  let left = fails;
  const tries: string[] = [];
  return { tries, click: async (target: object) => { tries.push(JSON.stringify(target)); if (left-- > 0) throw new Error(message); } };
}
const noted = (events: string[]) => (event: RunEventName, detail?: { attempt?: number }) => { events.push(detail?.attempt === undefined ? event : `${event} ${detail.attempt}`); };
const one = (step: object, patch: object = {}) => parseProcedure({ name: 'one', description: '一步', params: {}, steps: [step], ...patch });
const retryMe = parseProcedure({ name: 'retry_me', description: '再试几次', params: {}, steps: [{ open: 'https://e.com/' }, { click: { role: 'button', name: '确定' }, retry: { times: 2, waitMs: 50 } }, { press: 'Enter' }] });

test('a step with retry is tried again after its wait; when even that fails, the reason is named', async () => {
  const { clock, slept } = fakeClock(), click = flaky(2), events: string[] = [];
  const result = await runProcedure(retryMe, {}, fakeDriver({ click: click.click }).driver, undefined, { clock, log: noted(events) });
  assert.equal(result.ok, true);
  assert.equal(click.tries.length, 3);
  assert.deepEqual(slept, [50, 50]);
  assert.deepEqual(events, ['step', 'retry 2', 'retry 3', 'step 3', 'step']);
  const later = flaky(9), failing: string[] = [];
  const outcome = await runProcedure(retryMe, {}, fakeDriver({ click: later.click }).driver, undefined, { clock, log: noted(failing) });
  assert.equal(outcome.ok, false);
  if (outcome.ok || isPaused(outcome)) return;
  assert.equal(later.tries.length, 3, 'one try plus its two retries, no more');
  assert.equal(outcome.step, 2); assert.equal(outcome.reason, 'ELEMENT_NOT_FOUND');
  assert.deepEqual(failing, ['step', 'retry 2', 'retry 3', 'step_failed 3']);
  assert.match(failureText('retry_me', outcome), /\n原因：ELEMENT_NOT_FOUND$/);
});

test('an outward step is never retried, nor is one the user stopped', async () => {
  const outward = parseProcedure({ ...send, name: 'out_retry', steps: [...send.steps.slice(0, 3), { click: { role: 'button', name: '发送' }, outward: true, retry: { times: 5 } }] });
  const click = flaky(9, '没做成：点不下去');
  const result = await runProcedure(outward, { uid: '42', text: '在吗' }, fakeDriver({ click: click.click }).driver);
  assert.equal(result.ok, false);
  if (result.ok || isPaused(result)) return;
  assert.equal(click.tries.length, 1);
  assert.equal(result.outwardDone, true);
  assert.equal(result.reason, 'ERROR');
  const stopped = flaky(9, STOPPED);
  const taken = await runProcedure(retryMe, {}, fakeDriver({ click: stopped.click }).driver);
  assert.equal(taken.ok, false);
  if (taken.ok || isPaused(taken)) return;
  assert.equal(stopped.tries.length, 1, 'once the user has taken over, trying again is exactly what must not happen');
  assert.equal(taken.reason, 'USER_TOOK_OVER');
  const undelivered = flaky(9, '没做成：投递失败：UIA、后台消息、前台输入都没能把点击送到 #12');
  const fallen = await runProcedure(retryMe, {}, fakeDriver({ click: undelivered.click }).driver);
  assert.equal(fallen.ok, false);
  if (fallen.ok || isPaused(fallen)) return;
  assert.equal(fallen.reason, 'DELIVERY_FALLBACK');
});

test('a failure carries its reason: nothing extracted, nothing found, a stale ref, a wait that ran out, or something else', async () => {
  const reason = async (step: object, overrides: Partial<Driver>) => {
    const result = await runProcedure(one(step), {}, fakeDriver(overrides).driver);
    assert.equal(result.ok, false);
    return result.ok || isPaused(result) ? undefined : result.reason;
  };
  assert.equal(await reason({ extract: { list: { css: '.item' }, fields: { text: { css: '.text' } } } }, { extract: async () => [] }), 'EMPTY_RESULT');
  assert.equal(await reason({ script: 'return 1', as: 'n' }, { evaluate: async () => '' }), 'EMPTY_RESULT');
  assert.equal(await reason({ click: { role: 'button' } }, { click: async () => { throw new Error('编号 12 对应的元素已经不在页面上了，先 page_read 再用新编号'); } }), 'STALE_REF');
  assert.equal(await reason({ wait: { text: '来了' } }, { wait: async () => { throw new Error('等了 10 秒没等到 文字「来了」'); } }), 'TIMEOUT');
  assert.equal(await reason({ press: 'Enter' }, { press: async () => { throw new Error('页面脚本超过十秒没有结束'); } }), 'TIMEOUT');
  assert.equal(await reason({ press: 'Enter' }, { press: async () => { throw new Error('别的毛病'); } }), 'ERROR');
});

test('a step that hands itself off ends the run with what the agent needs to do it by hand, and no older version is tried', async () => {
  const procedure = parseProcedure({ name: 'hand_me', description: '留给 agent', params: { uid: { type: 'string', required: true } }, steps: [
    { open: 'https://e.com/u/{{uid}}' },
    { type: { into: { role: 'textbox' }, text: 'hi {{uid}}' }, onError: 'passInput', label: '写' },
    { press: 'Enter' },
  ] });
  const events: string[] = [];
  const driver = fakeDriver({ type: async () => { throw new Error('页面上找不到 textbox'); } }).driver;
  const result = await runProcedure(procedure, { uid: '7' }, driver, undefined, { log: noted(events) });
  assert.equal(isHandoff(result), true);
  if (!isHandoff(result)) return;
  assert.equal(result.step, 2); assert.equal(result.label, '写'); assert.equal(result.reason, 'ELEMENT_NOT_FOUND'); assert.equal(result.outwardDone, false);
  assert.deepEqual(result.input, { uid: '7' });
  assert.deepEqual(events, ['step', 'step_failed', 'handoff']);
  assert.match(failureText('hand_me', result), /第 2 步（在 textbox 输入）页面上找不到 textbox。这一步留给你做：在 textbox 输入，参数 \{"uid":"7"\}。[\s\S]*\n原因：ELEMENT_NOT_FOUND$/);
  const outcome = await runVersions(procedure, [{ procedure: one({ open: 'https://old.example.com/' }), version: 1 }], { uid: '7' }, driver);
  assert.equal(isHandoff(outcome.result), true);
  assert.equal(outcome.fallback, undefined);
  assert.equal(outcome.ran, procedure);
  assert.match(summaryLine(procedure, outcome.result), /^未分类\/hand_me 没跑通（第 2 步：页面上找不到 textbox）$/);
});

test('an errorBranch jumps to its label once a run; a second time it stops instead of going round', async () => {
  const procedure = parseProcedure({ name: 'branch_me', description: '跳到登录', params: {}, steps: [
    { open: 'https://e.com/' },
    { click: { role: 'button', name: '回复' }, onError: 'errorBranch', branch: '登录' },
    { extract: { list: { css: '.item' }, fields: { text: { css: '.text' } } } },
    { click: { role: 'button', name: '登录' }, label: '登录' },
  ] });
  const click = flaky(1, '页面上找不到 button 回复'), events: string[] = [];
  const result = await runProcedure(procedure, {}, fakeDriver({ click: click.click }).driver, undefined, { log: noted(events) });
  assert.equal(result.ok, true, 'the run goes on from the labelled step to the end');
  assert.deepEqual(click.tries, ['{"anchor":{"role":"button","name":"回复"}}', '{"anchor":{"role":"button","name":"登录"}}']);
  assert.deepEqual(events, ['step', 'step_failed', 'branch', 'step']);
  assert.deepEqual((result as { notes?: string[] }).notes, ['第 2 步（点 button 「回复」）没做成（页面上找不到 button 回复），走了分支「登录」。'], 'the agent is told the step failed and where the run went instead');
  const loop = one({ click: { role: 'button', name: '再试' }, onError: 'errorBranch', branch: 'again', label: 'again' });
  const round = flaky(9), gone: string[] = [];
  const outcome = await runProcedure(loop, {}, fakeDriver({ click: round.click }).driver, undefined, { log: noted(gone) });
  assert.equal(outcome.ok, false);
  if (outcome.ok || isPaused(outcome)) return;
  assert.equal(round.tries.length, 2, 'the branch is taken once, then the same failure stops the run');
  assert.match(outcome.error, /（分支「again」这次运行已经走过一次，不再跳，防止死循环）$/);
  assert.equal(outcome.reason, 'ELEMENT_NOT_FOUND');
  assert.deepEqual(gone, ['step_failed', 'branch', 'step_failed']);
});

test('waitFor holds a step until the page shows the text, a window has the title, or a while has passed', async () => {
  const procedure = parseProcedure({ name: 'wait_me', description: '等一等', params: {}, steps: [{ open: 'https://e.com/' }, { click: { role: 'button', name: '确定' }, waitFor: { text: '加载完', timeoutMs: 4000, pollMs: 100 } }] });
  const waits: [unknown, number][] = [];
  assert.equal((await runProcedure(procedure, {}, fakeDriver({ wait: async (condition, ms) => { waits.push([condition, ms]); } }).driver)).ok, true);
  assert.deepEqual(waits, [[{ text: '加载完' }, 4000]]);
  const clicks: string[] = [];
  const late = await runProcedure(procedure, {}, fakeDriver({ wait: async () => { throw new Error('等了 4 秒没等到'); }, click: async target => { clicks.push(JSON.stringify(target)); } }).driver);
  assert.equal(late.ok, false);
  if (late.ok || isPaused(late)) return;
  assert.equal(late.step, 2); assert.equal(late.reason, 'TIMEOUT'); assert.deepEqual(clicks, []);
  assert.match(late.error, /^等了 4 秒，页面上还是没有文字「加载完」$/);
  // A window title, asked of the hands (they list the windows when asked to open nothing), polled every pollMs.
  const windows = parseProcedure({ name: 'win_me', description: '等窗口', where: 'desktop', params: {}, steps: [{ open: '微信' }, { click: { x: 1, y: 2 }, waitFor: { title: '微信', timeoutMs: 2000, pollMs: 100 } }, { press: 'Enter', waitFor: { idleMs: 1500 } }] });
  const { clock, slept } = fakeClock(), acted: DesktopInput[] = [];
  const hands = { act: async (input: DesktopInput) => { acted.push(input); return { text: input.action === 'open' && input.app === undefined ? (acted.length >= 3 ? '开着的窗口：微信、记事本。' : '开着的窗口：记事本。') : '已按 Enter。' }; } };
  const seen = await runProcedure(windows, {}, hands, undefined, { clock });
  assert.equal(seen.ok, true);
  assert.deepEqual(acted.map(input => input.action), ['open', 'open', 'open', 'click', 'press']);
  assert.deepEqual(slept, [100, 1500]);
  const never = { act: async () => ({ text: '开着的窗口：记事本。' }) }, gone = fakeClock();
  const missing = await runProcedure(windows, {}, never, undefined, { clock: gone.clock });
  assert.equal(missing.ok, false);
  if (missing.ok || isPaused(missing)) return;
  assert.equal(missing.step, 2); assert.equal(missing.reason, 'TIMEOUT');
  assert.match(missing.error, /^等了 2 秒，没等到标题含「微信」的窗口（看了 21 次）$/);
  assert.deepEqual(gone.slept, Array(20).fill(100));
});

test('a step that needs a yes pauses the run before it, and goes on from there only with one', async () => {
  const procedure = parseProcedure({ name: 'gate_me', description: '人审门', params: {}, steps: [{ open: 'https://e.com/' }, { click: { role: 'button', name: '发送' }, confirm: '要发出去', outward: true }, { press: 'Enter' }] });
  const events: string[] = [];
  const paused = await runProcedure(procedure, {}, fakeDriver().driver, undefined, { gates: true, log: noted(events) });
  assert.equal(isPaused(paused), true);
  if (!isPaused(paused)) return;
  assert.equal(paused.step, 2); assert.equal(paused.index, 1); assert.equal(paused.error, '要发出去');
  assert.equal(paused.state.index, 1); assert.equal(paused.state.outwardDone, false);
  assert.match(pausedText(paused), /^停在第 2 步（点 button 「发送」）前面，没有做：要发出去。要人批准才做这一步，批准前不会再动。批准时 procedure_run 只传 approve，不传 args。$/);
  assert.deepEqual(events, ['step']);
  // Nobody to ask: the gates off, the step runs as it did before.
  assert.equal((await runProcedure(procedure, {}, fakeDriver().driver)).ok, true);
  assert.equal((await runProcedure(procedure, {}, fakeDriver().driver, undefined, { gates: true, sessionApproved: true })).ok, true);
  // A yes is for the step it was asked about: the run goes on from it, and the next gate would ask again.
  const calls: string[] = [];
  const resumed = await runProcedure(procedure, {}, fakeDriver({ click: async () => { calls.push('click'); } }).driver, undefined, { gates: true, resume: { ...paused.state, approved: true } });
  assert.equal(resumed.ok, true);
  assert.deepEqual(calls, ['click']);
  assert.equal(paused.state.approved, false, 'the paused run itself is not changed by going on');
});

test('an outward step through an app one asks about first is gated by default, wherever the app is named', () => {
  const wechat = parseProcedure({ name: 'post_wechat', description: '发朋友圈', where: 'desktop', params: {}, steps: [{ open: '微信' }, { type: { text: 'hi', x: 1, y: 2 } }, { click: { x: 3, y: 4 }, outward: true }] });
  assert.match(gateReason(wechat, wechat.steps[2]!, {})!, /^这一步会通过「微信」向外发出$/);
  assert.equal(gateReason(wechat, wechat.steps[1]!, {}), undefined, 'nothing goes out yet');
  const mail = parseProcedure({ name: 'mail_send', description: '发邮件', params: {}, steps: [{ open: 'https://mail.example.com/' }, { click: { role: 'button', name: 'Submit' }, outward: true }] });
  assert.match(gateReason(mail, mail.steps[1]!, {})!, /^这一步会通过「.*」向外发出$/);
  const plain = parseProcedure({ name: 'plain', description: '不问问', params: { text: { type: 'string' } }, steps: [{ open: 'https://e.com/' }, { type: { into: { role: 'textbox' }, text: '{{text}}' } }, { click: { role: 'button', name: '发送' }, outward: true }] });
  assert.equal(gateReason(plain, plain.steps[2]!, { text: '给微信支付转账' }), undefined, 'what is typed is not where it goes');
});
