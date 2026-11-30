// 一次性实机检查（只读，不发任何输入）：像 driver.ts 那样启动 win32.ps1，打开记事本，对几个窗口做 snapshot，
// 打印排好的文字、元素数和用时，再查登记表的裁剪和预算截断，最后关掉自己开的记事本（--open-explorer 时另开一个独立的资源管理器窗口，也只关它）。
// 用法：node scripts/snapshot-live.mjs [--title 文字] [--exe 进程名] [--budget 500] [--maxNodes 10000] [--timeoutMs 1000] [--lines 40] [--no-notepad] [--open-explorer]
import { spawn, execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { formatSnapshot } from '../src/desktop/snapshot.ts';

const HELPER = fileURLToPath(new URL('../src/desktop/win32.ps1', import.meta.url));
const argv = process.argv.slice(2);
const option = (name, fallback) => { const at = argv.indexOf(`--${name}`); return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback; };
const flag = name => argv.includes(`--${name}`);
const BUDGET = Number(option('budget', 500)), MAX_NODES = Number(option('maxNodes', 10000)), TIMEOUT = Number(option('timeoutMs', 1000));
const LINES = Number(option('lines', 40));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

const helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', HELPER], { stdio: ['pipe', 'pipe', 'pipe'] });
helper.stderr.on('data', chunk => process.stderr.write(`[helper stderr] ${chunk}`));
let buffer = '', nextId = 1;
const waiting = new Map();
helper.stdout.setEncoding('utf8');
helper.stdout.on('data', chunk => {
  buffer += chunk;
  let cut;
  while ((cut = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, cut); buffer = buffer.slice(cut + 1);
    if (!line.trim()) continue;
    if (!line.startsWith('{')) { process.stderr.write(`[helper 说] ${line}\n`); continue; }
    const reply = JSON.parse(line);
    const waiter = waiting.get(reply.id);
    if (waiter) { waiting.delete(reply.id); reply.error ? waiter.reject(new Error(reply.error)) : waiter.resolve(reply.data); }
  }
});
const call = (op, args = {}, ms = 60000) => new Promise((resolve, reject) => {
  const id = nextId++;
  const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`${op} 没有回应（${ms} ms）`)); }, ms);
  waiting.set(id, { resolve: data => { clearTimeout(timer); resolve(data); }, reject: error => { clearTimeout(timer); reject(error); } });
  helper.stdin.write(`${JSON.stringify({ id, op, args })}\n`);
});

async function snapshot(target, extra = {}) {
  const at = Date.now();
  const data = await call('snapshot', { hwnd: target.hwnd, budget: BUDGET, maxNodes: MAX_NODES, timeoutMs: TIMEOUT, ...extra }, TIMEOUT + 30000);
  const ms = Date.now() - at;
  return { data, ms, text: formatSnapshot(data) };
}
const interactive = data => data.elements.filter(e => e.actions).length;

/** The explorer.exe that runs the taskbar, started first of all: never touched. */
const shellExplorer = () => { try { return Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-Process explorer | Sort-Object StartTime | Select-Object -First 1).Id'], { encoding: 'utf8' }).trim()); } catch { return 0; } };

let notepad = null, explorer = null;
try {
  const windows = async () => ((await call('windows')).windows ?? []);
  if (!flag('no-notepad')) {
    const child = spawn('notepad.exe', { detached: true, stdio: 'ignore' }); child.on('error', () => {}); child.unref();
    for (let i = 0; i < 40 && !notepad; i++) { await pause(250); notepad = (await windows()).find(w => w.exe.toLowerCase() === 'notepad' && w.title) ?? null; }
    if (notepad) await pause(600);
  }
  const shell = flag('open-explorer') ? shellExplorer() : 0;
  if (flag('open-explorer')) {
    // /separate: its own explorer.exe, so closing it is closing one window, not the shell.
    const child = spawn('explorer.exe', ['/separate', tmpdir()], { detached: true, stdio: 'ignore' }); child.on('error', () => {}); child.unref();
    for (let i = 0; i < 40 && !explorer; i++) { await pause(250); explorer = (await windows()).find(w => w.exe.toLowerCase() === 'explorer' && w.title && w.pid !== shell) ?? null; }
    if (explorer) await pause(800);
  }
  const listed = await windows();
  const wanted = option('title', null) ? { title: option('title') } : option('exe', null) ? { exe: option('exe') } : null;
  const targets = [
    notepad && { label: 'Notepad', hwnd: notepad.hwnd, title: notepad.title },
    explorer && { label: 'Explorer (/separate)', hwnd: explorer.hwnd, title: explorer.title },
    ...listed.filter(w => wanted && (wanted.exe ? w.exe.toLowerCase() === wanted.exe.toLowerCase() : w.title.includes(wanted.title))).map(w => ({ label: `--${wanted.exe ? 'exe' : 'title'} ${wanted.exe ?? wanted.title}`, hwnd: w.hwnd, title: w.title })),
    ...listed.filter(w => w.exe.toLowerCase() === 'explorer' && w.title && !w.minimized && w.pid !== shell && !(explorer && w.hwnd === explorer.hwnd)).slice(0, 1).map(w => ({ label: 'Explorer (open)', hwnd: w.hwnd, title: w.title })),
    ...listed.filter(w => w.title.includes('DSH 引擎')).slice(0, 1).map(w => ({ label: 'DSH (Electron)', hwnd: w.hwnd, title: w.title })),
  ].filter(Boolean);
  if (targets.length === 0) console.log('没有可截的窗口');
  const summary = [];
  for (const target of targets.slice(0, wanted ? 1 : 4)) {
    const { data, ms, text } = await snapshot(target);
    const roles = {}; for (const e of data.elements) roles[e.role] = (roles[e.role] ?? 0) + 1;
    const noRuntime = data.elements.filter(e => !Array.isArray(e.runtimeId)).length;
    summary.push({ label: target.label, title: target.title, snapshot: data.snapshot, hwnd: data.hwnd, scanned: data.scanned, found: data.found, listed: data.elements.length, interactive: interactive(data), truncated: data.truncated, ms, rect: data.rect, frame: data.frame, noRuntime, roles });
    console.log(`\n===== ${target.label} · "${target.title}" · ${ms} ms =====`);
    console.log(text.split('\n').slice(0, LINES + 2).join('\n'));
    if (text.split('\n').length > LINES + 2) console.log(`… 还有 ${text.split('\n').length - LINES - 2} 行`);
  }
  // Registry: ten small snapshots of the first window must leave exactly the last eight ids.
  if (targets.length) {
    const ids = [];
    for (let i = 0; i < 10; i++) ids.push((await snapshot(targets[0], { budget: 5 })).snapshot);
    const registry = await call('snapshotRegistry');
    console.log(`\n登记表：要 ${ids.length} 次，留 ${registry.snapshots.length} 个（上限 ${registry.kept}）：${registry.snapshots.map(s => `${s.id}(hwnd ${s.hwnd}, ${s.elements} 行, ${s.createdAt})`).join(' ')}`);
    console.log(`最早的两个 ${ids[0]} ${ids[1]} 该已被裁掉：${registry.snapshots.some(s => s.id === ids[0]) || registry.snapshots.some(s => s.id === ids[1]) ? '没有！' : '是的'}`);
    const cut = await snapshot(targets[0], { budget: 20 });
    console.log(`预算截断：budget=20 → 列 ${cut.data.elements.length} 行，合格 ${cut.data.found} 个，截断=${cut.data.truncated}，${cut.ms} ms`);
    const small = await snapshot(targets[0], { maxNodes: 10 });
    console.log(`节点上限：maxNodes=10 → 扫描 ${small.data.scanned} 节点，列 ${small.data.elements.length} 行，截断=${small.data.truncated}，${small.ms} ms`);
    const last = targets[targets.length - 1];
    const short = await snapshot(last, { timeoutMs: 30 });
    const again = await snapshot(last, {});
    console.log(`超时：timeoutMs=30 → 扫描 ${short.data.scanned} 节点，列 ${short.data.elements.length} 行，截断=${short.data.truncated}，${short.ms} ms；之后默认再截一次 ${again.ms} ms 截断=${again.data.truncated}`);
    try { await call('snapshot', { hwnd: 1, budget: 1, maxNodes: 1, timeoutMs: 1 }); console.log('hwnd=1 竟然成功了'); } catch (error) { console.log(`坏窗口：${error.message}`); }
    const still = await call('windows');
    console.log(`助手还活着：windows 返回 ${still.windows.length} 个窗口，foreground=${still.foreground}`);
  }
  console.log('\n===== 汇总 =====');
  for (const row of summary) console.log(JSON.stringify(row));
} finally {
  if (notepad) { try { process.kill(notepad.pid); } catch {} }
  // Only the explorer.exe started by this script, never the shell's.
  if (explorer && explorer.pid !== shellExplorer()) { try { process.kill(explorer.pid); } catch {} }
  helper.stdin.end();
  await Promise.race([new Promise(resolve => helper.on('exit', resolve)), pause(3000)]);
  if (helper.exitCode === null) helper.kill();
}
