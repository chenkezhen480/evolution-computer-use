// tests/computerFormat.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { GATED_APPS, labelIndex, parseProcedure, procedurePath, ProcedureError, retryAdvice, substitute, WAIT_DEFAULT } from '../src/procedures/format.ts';

const unread = {
  name: 'bili_unread', description: '看谁找我', params: {}, onAlarm: true, summary: '私信 {{dm}}；回复我 {{count}}',
  steps: [
    { open: 'https://message.bilibili.com/' },
    { wait: { text: '我的消息', seconds: 8 } },
    { click: { role: 'link', name: '回复我的' } },
    { check: { text: '回复我的' } },
    { extract: { list: { css: '.reply-item' }, fields: { uid: { css: 'a.name', attr: 'data-uid' }, who: { css: 'a.name' }, text: { css: '.text' }, id: { css: '.item', attr: 'data-id' } } } },
    { script: 'return document.querySelectorAll(".unread").length', as: 'dm' },
  ],
  messages: { channel: 'bilibili', accountId: 'me', conversationType: 'group', conversationId: '{{id}}', messageId: '{{id}}', speakerId: '{{uid}}', speakerName: '{{who}}', content: '{{text}}' },
};

test('a whole tool parses and keeps what it declared', () => {
  const procedure = parseProcedure(unread);
  assert.equal(procedure.name, 'bili_unread');
  assert.equal(procedure.steps.length, 6);
  assert.equal(procedure.onAlarm, true);
  assert.equal(procedure.messages?.channel, 'bilibili');
});

test('mistakes are refused with where they are', () => {
  const bad = (patch: object, pattern: RegExp) => assert.throws(() => parseProcedure({ ...unread, ...patch }), (error: Error) => error instanceof ProcedureError && pattern.test(error.message));
  bad({ name: 'bili/unread' }, /^name：/);
  bad({ steps: [] }, /^steps：/);
  bad({ steps: [{ click: {} }] }, /^steps\[0\]\.click：/);
  bad({ steps: [{ click: { role: 'link' }, open: 'x' }] }, /^steps\[0\]：/);
  bad({ steps: [{ type: { into: { name: '输入' }, text: '{{who}}' } }] }, /steps\[0\]\.type\.text：.*who/);
  bad({ params: { who: { type: 'string', required: true } } }, /^onAlarm：/);
  bad({ steps: [{ script: 'x'.repeat(4001) }] }, /^steps\[0\]\.script：/);
  bad({ messages: { ...unread.messages, content: '{{body}}' } }, /^messages\.content：.*body/);
  bad({ messages: { ...unread.messages, channel: 'B站' } }, /^messages\.channel：/);
  bad({ summary: '{{nothing}}' }, /^summary：.*nothing/);
});

test('templates take parameters and row fields, unknown ones become empty', () => {
  assert.equal(substitute('给 {{who}} 发 {{n}}', { who: '阿明', n: 2 }), '给 阿明 发 2');
  assert.equal(substitute('{{missing}}!', {}), '!');
});

test('unknown keys are refused wherever they appear, so a typo cannot widen an anchor', () => {
  const bad = (patch: object, pattern: RegExp) => assert.throws(() => parseProcedure({ ...unread, ...patch }), (error: Error) => error instanceof ProcedureError && pattern.test(error.message));
  bad({ steps: [{ click: { role: 'link', nmae: '回复我的' } }] }, /^steps\[0\]\.click：.*nmae/);
  bad({ stpes: [] }, /^工具：.*stpes/);
  bad({ messages: { ...unread.messages, contnet: 'x' } }, /^messages：.*contnet/);
  bad({ steps: [{ wait: { text: 'a', secnods: 3 } }] }, /^steps\[0\]\.wait：.*secnods/);
  bad({ steps: [{ type: { into: { name: 'a' }, txt: 'b' } }] }, /^steps\[0\]\.type：.*txt/);
  bad({ params: { a: { type: 'string', requried: true } } }, /^params\.a：.*requried/);
});

test('names that would reach the prototype are refused', () => {
  const bad = (patch: object) => assert.throws(() => parseProcedure({ ...unread, ...patch }), ProcedureError);
  bad({ params: JSON.parse('{"__proto__":{"type":"string"}}') });
  bad({ steps: [{ script: 'return 1', as: 'constructor' }] });
});

test('press must be a key she can send; a script result name cannot collide', () => {
  const bad = (patch: object, pattern: RegExp) => assert.throws(() => parseProcedure({ ...unread, ...patch }), (error: Error) => error instanceof ProcedureError && pattern.test(error.message));
  bad({ steps: [{ press: 'Enterr' }] }, /^steps\[0\]\.press：/);
  bad({ steps: [{ script: 'return 1', as: 'count' }] }, /^steps\[0\]\.as：/);
  bad({ params: { n: { type: 'string' } }, steps: [{ script: 'return 1', as: 'n' }] }, /^steps\[0\]\.as：/);
  bad({ steps: [{ script: 'return 1', as: 'a' }, { script: 'return 2', as: 'a' }] }, /^steps\[1\]\.as：/);
  assert.doesNotThrow(() => parseProcedure({ ...unread, steps: [{ press: 'Enter' }] , messages: undefined, summary: undefined }));
});

test('a field with only attr reads the list item itself; without attr it needs an anchor', () => {
  const extractOf = (field: object) => ({ ...unread, messages: undefined, summary: undefined, steps: [{ extract: { list: { css: '.item' }, fields: { id: field } } }] });
  assert.deepEqual((parseProcedure(extractOf({ attr: 'data-id' })).steps[0] as { extract: { fields: object } }).extract.fields, { id: { attr: 'data-id' } });
  assert.throws(() => parseProcedure(extractOf({})), ProcedureError);
});

test('substitute only reads own values and turns null into empty', () => {
  assert.equal(substitute('{{constructor}}|{{a}}', { a: null }), '|');
});

test('a tool that runs before the alarm cannot send anything out', () => {
  assert.throws(() => parseProcedure({ name: 'bili_ping', description: 'x', params: {}, onAlarm: true, steps: [{ click: { role: 'button' }, outward: true }] }),
    (error: Error) => error instanceof ProcedureError && /^onAlarm：例行自动跑的操作不能有向外发出的步骤$/.test(error.message));
});

test('an open step takes only web addresses, or a parameter that is checked when it runs', () => {
  const open = (address: string) => () => parseProcedure({ ...unread, messages: undefined, summary: undefined, onAlarm: undefined, params: { url: { type: 'string' } }, steps: [{ open: address }] });
  for (const bad of ['file:///C:/', 'chrome://settings', 'edge://flags', 'javascript:alert(1)', 'data:text/html,x', 'example.com']) assert.throws(open(bad), (error: Error) => error instanceof ProcedureError && /只能打开 http 或 https 地址/.test(error.message));
  for (const good of ['https://example.com/', 'http://example.com/', 'about:blank', '{{url}}']) assert.doesNotThrow(open(good));
});

test('category has a default; names may be Chinese but never a path or the guide', () => {
  const plain = parseProcedure({ name: '发送消息', description: '发', params: {}, steps: [{ open: 'https://example.com/' }] });
  assert.equal(plain.category, '未分类');
  assert.equal(procedurePath(plain), '未分类/发送消息');
  assert.equal(parseProcedure({ name: 'x1', category: 'wechat', description: 'd', params: {}, steps: [{ open: 'https://e.com/' }] }).category, 'wechat');
  assert.equal(parseProcedure({ name: 'x1', description: 'd', params: {}, steps: [{ open: 'https://e.com/' }] }, 'bilibili').category, 'bilibili', 'a file without category takes its folder');
  for (const name of ['a/b', 'a.b', '目录', '', 'x'.repeat(41), 'a:b']) assert.throws(() => parseProcedure({ name, description: 'd', params: {}, steps: [{ open: 'https://e.com/' }] }), /^ProcedureError: name：/, name);
  assert.throws(() => parseProcedure({ name: 'x1', category: '../up', description: 'd', params: {}, steps: [{ open: 'https://e.com/' }] }), /category：/);
});

// ---- 执行语义：retry、onError、branch、label、waitFor、confirm ----
const plain = { name: 'exec_keys', description: '试新的执行键', params: {}, steps: [{ open: 'https://e.com/' }] };
const page = (steps: object[], patch: object = {}) => parseProcedure({ ...plain, steps, ...patch });
const desktop = (steps: object[]) => parseProcedure({ ...plain, name: 'exec_desk', where: 'desktop', steps });
const refused = (run: () => unknown, pattern: RegExp) => assert.throws(run, (error: Error) => error instanceof ProcedureError && pattern.test(error.message));

test('retry stays in its range: times 2–5, waitMs 0–5000; left out means the default', () => {
  const first = (steps: object[]) => page(steps).steps[0];
  assert.equal(first([{ open: 'https://e.com/' }])?.retry, undefined);
  assert.deepEqual(first([{ click: { role: 'button', name: '确定' }, retry: {} }])?.retry, { times: 3, waitMs: 500 });
  assert.deepEqual(first([{ click: { role: 'button' }, retry: { times: 50, waitMs: -5 } }])?.retry, { times: 5, waitMs: 0 });
  assert.deepEqual(first([{ click: { role: 'button' }, retry: { times: 1, waitMs: 1 } }])?.retry, { times: 2, waitMs: 1 });
  assert.deepEqual(desktop([{ press: 'Enter', retry: { times: 4 } }]).steps[0]?.retry, { times: 4, waitMs: 500 });
  refused(() => page([{ open: 'https://e.com/', retry: 3 }]), /^steps\[0\]\.retry：应该是一个对象/);
  refused(() => page([{ open: 'https://e.com/', retry: { times: 1.5 } }]), /^steps\[0\]\.retry\.times：应该是整数/);
  refused(() => page([{ open: 'https://e.com/', retry: { tries: 3 } }]), /^steps\[0\]\.retry：不认识 tries/);
  refused(() => desktop([{ press: 'Enter', retries: 3 }]), /^steps\[0\]：press 这一步不认识 retries/);
});

test('onError says where a failed step goes: stop, the agent, or a labelled step; a label names one step', () => {
  const procedure = page([
    { open: 'https://e.com/', onError: 'errorBranch', branch: '登录' },
    { click: { role: 'button', name: '登录' }, label: ' 登录 ' },
    { type: { into: { role: 'textbox' }, text: 'hi' }, onError: 'passInput', label: '说话' },
    { press: 'Enter', onError: 'stop' },
  ]);
  assert.deepEqual(procedure.steps.map(step => step.onError), ['errorBranch', undefined, 'passInput', 'stop']);
  assert.deepEqual(procedure.steps.map(step => step.label), [undefined, '登录', '说话', undefined]);
  assert.equal(labelIndex(procedure.steps, '说话'), 2);
  assert.equal(labelIndex(procedure.steps, '没有'), -1);
  refused(() => page([{ open: 'https://e.com/', onError: 'again' }]), /^steps\[0\]\.onError：只能是 stop、passInput 或 errorBranch/);
  refused(() => page([{ open: 'https://e.com/', branch: 'x' }]), /^steps\[0\]\.branch：只用在 onError:"errorBranch" 的步骤上/);
  refused(() => page([{ open: 'https://e.com/', onError: 'errorBranch' }]), /^steps\[0\]\.branch：onError:"errorBranch" 的步骤要有 branch/);
  refused(() => page([{ open: 'https://e.com/', onError: 'errorBranch', branch: '没有' }]), /^steps\[0\]\.branch：没有标签为「没有」的步骤/);
  refused(() => page([{ open: 'https://e.com/', label: 'a' }, { open: 'https://e.com/', label: ' a ' }]), /^steps\[1\]\.label：标签「a」和前面的某一步重复了/);
});

test('waitFor is one of page text, a window title, or a while; its numbers keep to their range', () => {
  const first = (steps: object[]) => page(steps).steps[0];
  assert.equal(WAIT_DEFAULT.timeoutMs, 10000);
  assert.deepEqual(first([{ click: { role: 'button' }, waitFor: { text: '好了' } }])?.waitFor, { text: '好了', timeoutMs: 10000, pollMs: 300 });
  assert.deepEqual(first([{ click: { role: 'button' }, waitFor: { text: 'x', timeoutMs: 5, pollMs: 1 } }])?.waitFor, { text: 'x', timeoutMs: 1000, pollMs: 50 });
  assert.deepEqual(first([{ click: { role: 'button' }, waitFor: { text: 'x', timeoutMs: 999999, pollMs: 9999 } }])?.waitFor, { text: 'x', timeoutMs: 60000, pollMs: 2000 });
  assert.deepEqual(first([{ click: { role: 'button' }, waitFor: { idleMs: 999999 } }])?.waitFor, { idleMs: 60000, timeoutMs: 10000, pollMs: 300 });
  assert.deepEqual(desktop([{ click: { x: 1, y: 2 }, waitFor: { title: '微信', timeoutMs: 2000, pollMs: 100 } }]).steps[0]?.waitFor, { title: '微信', timeoutMs: 2000, pollMs: 100 });
  refused(() => page([{ open: 'https://e.com/', waitFor: { text: 'a', idleMs: 1 } }]), /^steps\[0\]\.waitFor：text、title、idleMs 三选一/);
  refused(() => page([{ open: 'https://e.com/', waitFor: { timeoutMs: 1000 } }]), /^steps\[0\]\.waitFor：text、title、idleMs 三选一/);
  refused(() => page([{ open: 'https://e.com/', waitFor: { title: '微信' } }]), /^steps\[0\]\.waitFor\.title：网页操作用 text/);
  refused(() => desktop([{ press: 'Enter', waitFor: { text: 'a' } }]), /^steps\[0\]\.waitFor\.text：桌面上读不到文字/);
  refused(() => page([{ open: 'https://e.com/', waitFor: { text: 'a', seconds: 1 } }]), /^steps\[0\]\.waitFor：不认识 seconds/);
  refused(() => page([{ open: 'https://e.com/', waitFor: { text: 'a', timeoutMs: '久' } }]), /^steps\[0\]\.waitFor\.timeoutMs：应该是整数/);
  refused(() => page([{ open: 'https://e.com/', waitFor: { text: '{{nobody}}' } }]), /^steps\[0\]\.waitFor\.text：\{\{nobody\}\} 不是已声明的参数或字段/);
});

test('confirm says why a person must say yes; a routine, which nobody can answer, cannot have it', () => {
  assert.equal(page([{ click: { role: 'button', name: '删除' }, confirm: ' 要删一条消息 ' }]).steps[0]?.confirm, '要删一条消息');
  refused(() => page([{ open: 'https://e.com/', confirm: '   ' }]), /^steps\[0\]\.confirm：应该是 1 到 200 字的文字/);
  refused(() => page([{ open: 'https://e.com/', confirm: 'x' }], { onAlarm: true }), /^onAlarm：例行自动跑的操作不能有要人批准/);
});

test('a desktop step names its element by ref or anchor (one of them, never with x、y), a snapshot step names a window and its limits; each is checked where it is written', () => {
  const first = (steps: object[]) => desktop(steps).steps[0];
  assert.deepEqual(first([{ click: { ref: ' 5 ', snapshot: 'S3' } }]), { click: { ref: '#5', snapshot: 's3' } }, 'a ref with or without #, a snapshot in any case');
  assert.deepEqual(first([{ click: { anchor: { role: 'Button', name: ' 保存 ', nth: 1 } } }]), { click: { anchor: { role: 'Button', name: '保存', nth: 1 } } }, 'an anchor trimmed, nth from 0');
  assert.deepEqual(first([{ type: { anchor: { automationId: 'Search' }, text: '天气' } }]), { type: { anchor: { automationId: 'Search' }, text: '天气' } });
  assert.deepEqual(first([{ press: 'Enter', ref: '#2', snapshot: 's1' }]), { press: 'Enter', ref: '#2', snapshot: 's1' }, 'press carries its element at the step level');
  assert.deepEqual(first([{ snapshot: {} }]), { snapshot: {} }, 'the window in front, default limits');
  assert.deepEqual(first([{ snapshot: { target: { title: '记事本' }, budget: 200, maxNodes: 5000, timeoutMs: 2000 } }]), { snapshot: { target: { title: '记事本' }, budget: 200, maxNodes: 5000, timeoutMs: 2000 } });
  assert.deepEqual(first([{ snapshot: { target: { pid: 12, hwnd: 34 } } }]), { snapshot: { target: { pid: 12, hwnd: 34 } } });
  refused(() => desktop([{ click: { ref: '5', anchor: { name: '保存' } } }]), /^steps\[0\]\.click：ref 和 anchor 只写一个$/);
  refused(() => desktop([{ click: { ref: '#5', x: 1, y: 2 } }]), /^steps\[0\]\.click：元素要么写 x、y，要么写 ref 或 anchor，别混着写$/);
  refused(() => desktop([{ click: { anchor: { nth: 1 } } }]), /^steps\[0\]\.click\.anchor：anchor 至少写一项/);
  refused(() => desktop([{ click: { anchor: '保存' } }]), /^steps\[0\]\.click\.anchor：应该是一个对象/);
  refused(() => desktop([{ click: { anchor: { name: '保存', extra: 1 } } }]), /^steps\[0\]\.click\.anchor：不认识 extra/);
  refused(() => desktop([{ click: { anchor: { name: '保存', nth: -1 } } }]), /^steps\[0\]\.click\.anchor\.nth：nth 要是 0 起的整数/);
  refused(() => desktop([{ click: { ref: 'five' } }]), /^steps\[0\]\.click\.ref：ref 要写成 "#编号"/);
  refused(() => desktop([{ click: { ref: '#5', snapshot: 'nope' } }]), /^steps\[0\]\.click\.snapshot：snapshot 要写成 "s编号"/);
  refused(() => desktop([{ snapshot: { target: {} } }]), /^steps\[0\]\.snapshot\.target：target 里写 pid、hwnd、title、exe 中的至少一项/);
  refused(() => desktop([{ snapshot: { target: { hwnd: 'a' } } }]), /^steps\[0\]\.snapshot\.target\.hwnd：应该是整数/);
  refused(() => desktop([{ snapshot: { budget: 0 } }]), /^steps\[0\]\.snapshot\.budget：应该是正整数/);
  refused(() => desktop([{ snapshot: { zoom: true } }]), /^steps\[0\]\.snapshot：不认识 zoom/);
});

test('the gated apps are a fixed list, and a retry on an outward step is pointed out when it is saved', () => {
  assert.ok(GATED_APPS.includes('wechat') && GATED_APPS.includes('支付') && GATED_APPS.includes('submit'));
  const outward = page([{ open: 'https://message.bilibili.com/' }, { click: { role: 'button', name: '发送' }, outward: true, retry: { times: 2 } }]);
  const advice = retryAdvice(outward);
  assert.equal(advice.length, 1);
  assert.match(advice[0]!, /第 2 步/);
  assert.match(advice[0]!, /retry/);
  assert.deepEqual(retryAdvice(page([{ click: { role: 'button' }, retry: { times: 2 } }])), []);
});
