import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { computerTools, type ToolsDeps } from '../src/tools.ts';
import { createProcedureLibrary } from '../src/procedures/library.ts';
import { createRunControl } from '../src/procedures/gates.ts';
import { createRunLog, MAX_RUN_FILES } from '../src/procedures/runlog.ts';
import { Faults } from '../src/shared/faults.ts';
import type { MessageRecord } from '../src/procedures/messages.ts';
import type { ToolSpec } from '../src/tool.ts';
import type { Page } from '../src/browser/page.ts';

function setup(t: test.TestContext, options: { record?: () => Promise<never>; failRun?: Error; page?: object; extra?: Partial<ToolsDeps> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'computer-tools-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls: string[] = [];
  const page = {
    open: async (url: string) => { calls.push(`open ${url}`); }, read: async () => '页 · u\n[1] button 发送', brief: async () => '页 · u',
    click: async (target: unknown) => { calls.push(`click ${JSON.stringify(target)}`); }, type: async () => {}, press: async () => {}, scroll: async () => {},
    wait: async () => {}, has: async () => true, extract: async () => [{ uid: '42', id: 'm1', text: '你好' }], evaluate: async () => 2, shot: async () => Buffer.from('png'), bringToFront: async () => {},
    ...options.page,
  } as unknown as Page;
  let runs = 0;
  const browser = { run: <T>(work: (p: Page, signal: AbortSignal) => Promise<T>) => { runs++; return options.failRun ? Promise.reject(options.failRun) : work(page, new AbortController().signal); } };
  const library = createProcedureLibrary(dir);
  const recorded: MessageRecord[] = [];
  const messages = { record: async (records: MessageRecord[]) => { if (options.record) return options.record(); recorded.push(...records); return { written: records.length }; } };
  const tools = () => computerTools({ browser, library, messages, routines: async () => undefined, health: () => [], ...options.extra });
  const result = (list: ToolSpec[], name: string, args: object = {}) => list.find(tool => tool.name === name)!.execute(args as never, { signal: new AbortController().signal });
  const run = async (list: ToolSpec[], name: string, args: object = {}) => (await result(list, name, args)).text;
  return { calls, library, tools, run, result, recorded, runs: () => runs };
}

test('page tools act on its page and answer briefly; a page shot comes back as an image', async t => {
  const s = setup(t);
  const tools = s.tools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['computer_use', 'page_click', 'page_eval', 'page_open', 'page_press', 'page_read', 'page_scroll', 'page_shot', 'page_type', 'page_wait', 'procedure_note', 'procedure_routines', 'procedure_run', 'procedure_save']);
  assert.match(await s.run(tools, 'page_open', { url: 'https://www.bilibili.com/' }), /\[1\] button 发送/);
  assert.match(await s.run(tools, 'page_click', { ref: 1 }), /已点击 \[1\]/);
  assert.deepEqual(s.calls, ['open https://www.bilibili.com/', 'click {"ref":1}']);
  await assert.rejects(s.run(tools, 'page_scroll', { direction: 'left' }), /up 或 down/);
  const shot = await s.result(tools, 'page_shot');
  assert.deepEqual(shot.images?.map(image => [image.data.toString(), image.mediaType]), [['png', 'image/png']]);
});

test('every input schema says what is required and refuses what it does not know', async t => {
  const s = setup(t);
  const tools = s.tools();
  const open = tools.find(tool => tool.name === 'page_open')!;
  assert.deepEqual(open.inputSchema, { type: 'object', properties: { url: { type: 'string' } }, required: ['url'], additionalProperties: false });
  await assert.rejects(s.run(tools, 'page_open', {}), /page_open 缺少参数 url/);
  await assert.rejects(s.run(tools, 'page_open', { url: 'https://a.com/', urll: 'x' }), /page_open 不认识参数 urll/);
  await assert.rejects(s.run(tools, 'page_click', { ref: '1' }), /page_click 的参数 ref 应该是 integer/);
  assert.match(await s.run(tools, 'page_read', { page: null }), /发送/, 'null stands for absent');
  assert.equal(s.runs(), 1);
});

test('a refused save explains itself, and asking without json gives the format', async t => {
  const s = setup(t);
  await assert.rejects(s.run(s.tools(), 'procedure_save', { json: '{"name":"a/b"}' }), /没有保存：name：/);
  assert.match(await s.run(s.tools(), 'procedure_save', {}), /^操作文件的格式：\n格式不对时保存会被拒绝/);
});

test('a bad number is refused before the browser is touched', async t => {
  const s = setup(t);
  const tools = s.tools();
  await assert.rejects(s.run(tools, 'page_click', { ref: 0 }), /编号/);
  await assert.rejects(s.run(tools, 'page_read', { page: 0 }), /page/);
  await assert.rejects(s.run(tools, 'page_read', { ref: -1 }), /编号/);
  await assert.rejects(s.run(tools, 'page_wait', { text: '' }), /text/);
  await assert.rejects(s.run(tools, 'page_wait', { text: 'x', seconds: 61 }), /seconds/);
  assert.equal(s.runs(), 0);
});

test('page_open refuses anything but web addresses before the browser is touched', async t => {
  const s = setup(t);
  for (const url of ['file:///C:/', 'javascript:alert(1)', 'data:text/html,x', 'edge://settings']) await assert.rejects(s.run(s.tools(), 'page_open', { url }), /只能打开 http 或 https 地址/);
  assert.equal(s.runs(), 0);
  assert.deepEqual(s.calls, []);
});

test('page_type says the box content is replaced', t => {
  assert.match(setup(t).tools().find(tool => tool.name === 'page_type')!.description, /替换/);
});

const dm = (extra: object = {}) => JSON.stringify({
  name: '读私信', category: 'bilibili', description: '读阿明的私信', params: { uid: { type: 'string', required: true } },
  steps: [{ open: 'https://message.bilibili.com/#/whisper/mid{{uid}}' }, { extract: { list: { css: '.msg' }, fields: { id: { css: '.msg', attr: 'data-id' }, text: { css: '.text' } } } }],
  messages: { channel: 'bilibili', accountId: 'me', conversationType: 'private', conversationId: '{{uid}}', messageId: '{{id}}', speakerId: '{{uid}}', content: '{{text}}' }, ...extra,
});

test('a saved operation is found with computer_use and run with procedure_run, without the model', async t => {
  const s = setup(t);
  assert.match(await s.run(s.tools(), 'procedure_save', { json: dm() }), /^已保存 bilibili\/读私信（第 1 版）/);
  assert.match(await s.run(s.tools(), 'procedure_note', { category: 'bilibili', text: '网站：bilibili.com（B站）' }), /^已写好 bilibili 的说明（第 1 版）/);
  assert.equal(s.tools().length, 14, 'saving never adds a tool');
  assert.match(await s.run(s.tools(), 'computer_use', { target: 'B站' }), /^bilibili\n网站：bilibili\.com（B站）\n操作：读私信\n/);
  assert.match(await s.run(s.tools(), 'computer_use', {}), /^现在能用：page_\*（专用浏览器）、procedure_\*（学会的操作）。\n学会的操作：bilibili（1 个）/, 'asked without a target, the modules come first');
  const out = await s.run(s.tools(), 'procedure_run', { path: 'bilibili/读私信', args: { uid: '42' } });
  assert.match(out, /"rows":\[\{"uid":"42","id":"m1","text":"你好"\}\]/);
  assert.match(out, /新记进消息记录 1 条/);
  assert.deepEqual(s.recorded.map(({ procedure, channel, conversationId, messageId, speakerId, content, outgoing }) => ({ procedure, channel, conversationId, messageId, speakerId, content, outgoing })),
    [{ procedure: 'bilibili/读私信', channel: 'bilibili', conversationId: '42', messageId: 'm1', speakerId: '42', content: '你好', outgoing: false }]);
  await assert.rejects(s.run(s.tools(), 'procedure_run', { path: 'bilibili/读私信', args: {} }), /缺少参数 uid/);
  await assert.rejects(s.run(s.tools(), 'procedure_run', { path: 'bilibili/没有' }), /没有 bilibili\/没有 这个操作/);
});

test('a run\'s summary comes first, filled with its values, above the values themselves', async t => {
  const s = setup(t);
  await s.run(s.tools(), 'procedure_save', { json: dm({ name: '读私信2', summary: '读了 {{uid}} 的私信' }) });
  const out = await s.run(s.tools(), 'procedure_run', { path: 'bilibili/读私信2', args: { uid: '42' } });
  assert.match(out, /^读了 42 的私信\n/);
  assert.match(out, /"rows":\[\{"uid":"42","id":"m1","text":"你好"\}\]/, 'the values are still there for the agent to use');
});

test('computer_use without a target says what is broken', async t => {
  const s = setup(t, { extra: { health: () => ['专用浏览器没能打开：x'] } });
  assert.match(await s.run(s.tools(), 'computer_use', {}), /现在有问题的：\n- 专用浏览器没能打开：x$/);
});

test('a failing message write is told after the result, never in its place', async t => {
  const s = setup(t, { record: async () => { throw new Error('磁盘满了'); } });
  s.library.save(dm());
  const out = await s.run(s.tools(), 'procedure_run', { path: 'bilibili/读私信', args: { uid: '42' } });
  assert.match(out, /"rows":\[/);
  assert.match(out, /（没能记进消息记录：磁盘满了）/);
});

test('without a message sink the rows are only returned', async t => {
  const s = setup(t, { extra: { messages: undefined } as Partial<ToolsDeps> });
  s.library.save(dm());
  const out = await s.run(s.tools(), 'procedure_run', { path: 'bilibili/读私信', args: { uid: '42' } });
  assert.equal(out, '{"rows":[{"uid":"42","id":"m1","text":"你好"}]}');
});

test('a run that is cut off is noted as failed before the error goes on', async t => {
  const s = setup(t, { failRun: new Error('操作等得太久') });
  s.library.save(dm());
  await assert.rejects(s.run(s.tools(), 'procedure_run', { path: 'bilibili/读私信', args: { uid: '1' } }), /操作等得太久/);
  assert.match(s.library.lastRun('bilibili/读私信')?.detail ?? '', /操作等得太久/);
});

test('a broken newest version falls back to a kept one, and the agent is told its newest failed', async t => {
  const s = setup(t, { page: { extract: async (spec: { list: { css: string } }) => spec.list.css === '.new' ? [] : [{ uid: '42', id: 'm1', text: '你好' }] } });
  const version = (css: string) => JSON.stringify({ name: '读私信', category: 'bilibili', description: '读私信', params: {}, steps: [{ open: 'https://example.com/' }, { extract: { list: { css }, fields: { id: { css, attr: 'data-id' } } } }] });
  s.library.save(version('.msg'));
  s.library.save(version('.new'));
  const out = await s.run(s.tools(), 'procedure_run', { path: 'bilibili/读私信' });
  assert.match(out, /^\{"rows":\[\{"uid":"42","id":"m1","text":"你好"\}\]\}\n（最新版第 2 步（提取 选择器 \.new）没跑通：一条都没有提取到.*这次退回第 1 版跑通了。/);
});

test('procedure_routines runs the routine, or says there is none', async t => {
  assert.match(await setup(t).run(setup(t).tools(), 'procedure_routines'), /^没有例行操作/);
  const s = setup(t, { extra: { routines: async () => 'bilibili/看未读：私信 2' } });
  assert.equal(await s.run(s.tools(), 'procedure_routines'), 'bilibili/看未读：私信 2');
});

test('the desktop tool is there only when its switch is on; its screenshot comes back with a caption', async t => {
  const s = setup(t);
  assert.equal(s.tools().some(tool => tool.name === 'desktop'), false);
  const desktop = { act: async (input: { action: string }) => input.action === 'shot' ? { text: '微信 的截图附在结果里', image: { data: Buffer.from('png'), mediaType: 'image/png' as const } } : { text: '已按 tab。' } };
  const on = setup(t, { extra: { desktop } });
  const shot = await on.result(on.tools(), 'desktop', { action: 'shot' });
  assert.equal(shot.text, '微信 的截图附在结果里');
  assert.deepEqual(shot.images?.map(image => image.caption), ['这是用户电脑上当前窗口的截图。']);
  assert.deepEqual(await on.result(on.tools(), 'desktop', { action: 'press', key: 'tab' }), { text: '已按 tab。' });
  assert.match(on.tools().find(tool => tool.name === 'desktop')!.description, /后台模式/);
  const front = setup(t, { extra: { desktop, screen: desktop } });
  assert.match(front.tools().find(tool => tool.name === 'desktop')!.description, /前台模式/);
});

test('inbox_read is there only with the inbox, and empties it', async t => {
  assert.equal(setup(t).tools().some(tool => tool.name === 'inbox_read'), false);
  const words = ['外面有动静'];
  const s = setup(t, { extra: { inbox: () => words.splice(0).join('\n') || undefined } });
  assert.equal(await s.run(s.tools(), 'inbox_read'), '外面有动静');
  assert.equal(await s.run(s.tools(), 'inbox_read'), '信箱里没有新的动静。');
  assert.match(await s.run(s.tools(), 'computer_use'), /inbox_read（信箱）/);
});

// ---- 人审门与运行记录 ----

/** 写给邮件程序的向外一步：不写 confirm 也落在默认要批准的程序里。 */
const gated = (name = '发私信') => ({ name, category: 'mail', description: '发出去', params: { text: { type: 'string', required: true } },
  steps: [{ open: 'https://mail.example.com/' }, { type: { into: { role: 'textbox' }, text: '{{text}}' } }, { click: { role: 'button', name: '发送' }, outward: true }] });
const GATE_REASON = '这一步会通过「https://mail.example.com/」向外发出';
const SEND = 'click {"anchor":{"role":"button","name":"发送"}}';
/** 结果里第二行是机器读的那一行（JSON）。 */
const line = (text: string) => JSON.parse(text.split('\n')[1]!) as { runId: string; status: string };
const logLines = (dir: string, runId: string) => readFileSync(join(dir, `${runId}.jsonl`), 'utf8').trim().split('\n').map(row => JSON.parse(row) as Record<string, unknown>);

test('an outward step through a gated app stops the run until a person answers: once goes on, deny ends it, session opens this operation\'s gates', async t => {
  const control = createRunControl();
  const s = setup(t, { extra: { control } });
  s.library.save(JSON.stringify(gated()));
  const tools = s.tools();
  const first = await s.run(tools, 'procedure_run', { path: 'mail/发私信', args: { text: '在吗' } });
  assert.match(first, /^停在第 3 步（点 button 「发送」）前面，没有做：这一步会通过「https:\/\/mail\.example\.com\/」向外发出。要人批准才做这一步，批准前不会再动。批准时 procedure_run 只传 approve，不传 args。\n/);
  assert.deepEqual(JSON.parse(first.split('\n')[1]!), { status: 'awaiting_approval', runId: line(first).runId, step: 3, index: 2, reason: GATE_REASON, scope: 'once' });
  assert.match(line(first).runId, /^r-[0-9a-z]+-[0-9a-f]{6}$/);
  assert.match(first, new RegExp(`\\n把原因告诉用户，等回答：批准就再调 procedure_run，带同样的 path 和 approve \\{runId: "${line(first).runId}", decision: "once"\\}`));
  assert.deepEqual(s.calls, ['open https://mail.example.com/'], 'nothing of the gated step has run');
  assert.equal(s.library.lastRun('mail/发私信')?.detail, `第 3 步要人批准：${GATE_REASON}`);
  assert.equal(control.size(), 1);
  // once：还是同一次运行，从停下的那一步接着做
  assert.equal(await s.run(tools, 'procedure_run', { path: 'mail/发私信', approve: { runId: line(first).runId, decision: 'once', reason: '看过了' } }), '完成。');
  assert.deepEqual(s.calls, ['open https://mail.example.com/', SEND]);
  assert.equal(control.size(), 0);
  assert.equal((await s.run(tools, 'procedure_run', { path: 'mail/发私信', approve: { runId: line(first).runId, decision: 'once' } })).split('\n')[0], JSON.stringify({ status: 'missing', runId: line(first).runId, path: 'mail/发私信' }), 'an answer counts once');
  // 一次批准只管那一次：下一次运行又停下来
  const second = await s.run(tools, 'procedure_run', { path: 'mail/发私信', args: { text: '不发了' } });
  assert.equal(JSON.parse(second.split('\n')[1]!).status, 'awaiting_approval');
  const denied = await s.run(tools, 'procedure_run', { path: 'mail/发私信', approve: { runId: line(second).runId, decision: 'deny', reason: '不想发' } });
  assert.equal(denied, `${JSON.stringify({ status: 'denied', runId: line(second).runId, path: 'mail/发私信', step: 3 })}\n人没有批准这一步，这次运行到此为止，没有做这一步和后面的步骤。`);
  assert.equal(s.library.lastRun('mail/发私信')?.detail, '第 3 步人没有批准：不想发');
  assert.equal(s.calls.filter(call => call === SEND).length, 1);
  // session：这次会话里这个操作的批准都给了
  const third = await s.run(tools, 'procedure_run', { path: 'mail/发私信', args: { text: '再来' } });
  assert.equal(await s.run(tools, 'procedure_run', { path: 'mail/发私信', approve: { runId: line(third).runId, decision: 'session' } }), '完成。');
  assert.equal(control.isSessionApproved('mail/发私信'), true);
  assert.equal(await s.run(tools, 'procedure_run', { path: 'mail/发私信', args: { text: '第三次' } }), '完成。');
  assert.equal(control.isSessionApproved('mail/另一个'), false, 'only this operation');
  assert.equal(s.calls.filter(call => call === SEND).length, 3);
  // 写错的回答
  await assert.rejects(s.run(tools, 'procedure_run', { path: 'mail/发私信', approve: { runId: 'x', decision: 'maybe' } }), /approve 写 \{runId, decision: "once" \| "session" \| "deny", reason\? 可不写（最多 200 字）\}/);
  await assert.rejects(s.run(tools, 'procedure_run', { path: 'mail/发私信', approve: { runId: 'x', decision: 'once' }, args: { text: 'a' } }), /带 approve 时不带 args/);
  assert.match(await s.run(tools, 'procedure_run', { path: 'mail/没有', approve: { runId: 'x', decision: 'once' } }), /^\{"status":"missing","runId":"x","path":"mail\/没有"\}\n没有这个停在批准前的运行/);
});

test('an answer that comes too late finds the run expired, nothing done; an answer for another operation leaves it waiting', async t => {
  let time = 0;
  const control = createRunControl({ ttlMs: 1000, now: () => time });
  const s = setup(t, { extra: { control } });
  s.library.save(JSON.stringify(gated())); s.library.save(JSON.stringify(gated('另一个')));
  const tools = s.tools();
  const paused = line(await s.run(tools, 'procedure_run', { path: 'mail/发私信', args: { text: '在吗' } }));
  await assert.rejects(s.run(tools, 'procedure_run', { path: 'mail/另一个', approve: { runId: paused.runId, decision: 'once' } }), /runId 是 mail\/发私信 那次运行的，不是 mail\/另一个 的$/);
  assert.equal(control.size(), 1, 'still waiting');
  time = 10 * 60 * 1000 + 1;
  const late = await s.run(tools, 'procedure_run', { path: 'mail/发私信', approve: { runId: paused.runId, decision: 'once' } });
  assert.equal(late, `${JSON.stringify({ status: 'expired', runId: paused.runId, path: 'mail/发私信' })}\n等回答等了十分钟，这次运行过期了，没有做任何事。要做得重新 procedure_run。`);
  assert.equal(control.size(), 0);
  assert.deepEqual(s.calls, ['open https://mail.example.com/']);
});

test('each run is written down as it goes, one file a run; a run answered after a pause keeps its file', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'computer-runs-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s = setup(t, { extra: { control: createRunControl(), runs: createRunLog(dir, { now: () => Date.UTC(2026, 10, 13, 9) }) } });
  s.library.save(JSON.stringify(gated()));
  const tools = s.tools();
  const { runId } = line(await s.run(tools, 'procedure_run', { path: 'mail/发私信', args: { text: '在吗' } }));
  const base = { runId, procedure: 'mail/发私信', version: 1 };
  let lines = logLines(dir, runId);
  assert.deepEqual(lines.map(row => row.event), ['start', 'step', 'step', 'awaiting_approval'], 'a paused run has not ended');
  assert.deepEqual({ ...lines[0], t: 0 }, { ...base, event: 'start', t: 0 });
  assert.equal(lines[0]!.t, '2026-11-13T09:00:00.000Z');
  assert.deepEqual({ ...lines[2], t: 0 }, { ...base, event: 'step', step: '在 textbox 输入', index: 1, t: 0 });
  assert.deepEqual({ ...lines[3], t: 0 }, { ...base, event: 'awaiting_approval', step: '点 button 「发送」', index: 2, reason: GATE_REASON, t: 0 });
  assert.deepEqual(readdirSync(dir), [`${runId}.jsonl`]);
  assert.equal(await s.run(tools, 'procedure_run', { path: 'mail/发私信', approve: { runId, decision: 'deny', reason: '不想发' } }).then(text => text.split('\n')[0]), JSON.stringify({ status: 'denied', runId, path: 'mail/发私信', step: 3 }));
  lines = logLines(dir, runId);
  assert.deepEqual(lines.map(row => row.event), ['start', 'step', 'step', 'awaiting_approval', 'denied', 'end']);
  assert.deepEqual({ ...lines[4], t: 0 }, { ...base, event: 'denied', step: '点 button 「发送」', index: 2, reason: '不想发', t: 0 });
  assert.deepEqual({ ...lines[5], t: 0 }, { ...base, event: 'end', reason: 'denied', t: 0 });
  assert.deepEqual(readdirSync(dir), [`${runId}.jsonl`], 'the answer goes into the same run\'s file');
  // 批准以后接着做：也是同一个文件
  const next = line(await s.run(tools, 'procedure_run', { path: 'mail/发私信', args: { text: '再来' } }));
  assert.equal(await s.run(tools, 'procedure_run', { path: 'mail/发私信', approve: { runId: next.runId, decision: 'once' } }), '完成。');
  assert.deepEqual(logLines(dir, next.runId).map(row => row.event), ['start', 'step', 'step', 'awaiting_approval', 'approved', 'step', 'end']);
  assert.equal(logLines(dir, next.runId).at(-1)!.reason, 'ok');
  assert.deepEqual(readdirSync(dir).length, 2);
});

test('a failing run writes down each retry, the reason and the end; a log that cannot be written is a fault, never a failed run', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'computer-runs-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const faults = new Faults();
  const s = setup(t, { page: { click: async () => { throw new Error('页面上找不到 button 确定'); } }, extra: { runs: createRunLog(dir, { faults }) } });
  s.library.save(JSON.stringify({ name: '再试', category: 'other', description: 'd', params: {}, steps: [{ open: 'https://e.com/' }, { click: { role: 'button', name: '确定' }, retry: { times: 2, waitMs: 0 } }] }));
  assert.match(await s.run(s.tools(), 'procedure_run', { path: 'other/再试' }), /\n原因：ELEMENT_NOT_FOUND$/);
  const [file] = readdirSync(dir);
  assert.match(file!, /^r-[0-9a-z]+-[0-9a-f]{6}\.jsonl$/);
  const lines = logLines(dir, file!.slice(0, -'.jsonl'.length));
  assert.deepEqual(lines.map(row => [row.event, row.attempt ?? null, row.reason ?? null]), [['start', null, null], ['step', null, null], ['retry', 2, 'ELEMENT_NOT_FOUND'], ['retry', 3, 'ELEMENT_NOT_FOUND'], ['step_failed', 3, 'ELEMENT_NOT_FOUND'], ['end', null, 'failed']]);
  assert.deepEqual([lines[2]!.step, lines[2]!.index, lines[2]!.procedure], ['点 button 「确定」', 1, 'other/再试']);
  // 记录写不进去：算故障，不算没跑通
  const blocked = join(dir, 'blocked'); writeFileSync(blocked, '');
  const stuck = setup(t, { extra: { runs: createRunLog(join(blocked, 'runs'), { faults }) } });
  stuck.library.save(JSON.stringify({ name: '看看', category: 'web', description: 'd', params: {}, steps: [{ open: 'https://e.com/' }] }));
  assert.equal(await stuck.run(stuck.tools(), 'procedure_run', { path: 'web/看看' }), '完成。');
  assert.equal(faults.list().length, 1);
  assert.match(faults.list()[0]!, /^运行记录 r-[0-9a-z]+-[0-9a-f]{6}\.jsonl 没能写：/);
});

test('run logs are pruned to the newest 200', t => {
  const dir = mkdtempSync(join(tmpdir(), 'computer-runs-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = createRunLog(dir);
  assert.equal(MAX_RUN_FILES, 200);
  assert.equal(log.prune(), 0, 'nothing yet');
  for (let i = 0; i < 205; i++) log.bind(`r-old${String(i).padStart(3, '0')}`, 'a/b').emit('start');
  assert.equal(readdirSync(dir).length, 200);
  log.bind('r-zzz', 'a/b').emit('start');
  const names = readdirSync(dir);
  assert.equal(names.length, 200);
  assert.ok(names.includes('r-old006.jsonl') && !names.includes('r-old005.jsonl'), 'oldest go first');
  assert.ok(names.includes('r-zzz.jsonl'));
  assert.equal(log.prune(50), 150);
  assert.equal(readdirSync(dir).length, 50);
});
