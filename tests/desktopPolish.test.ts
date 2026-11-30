// tests/desktopPolish.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { createDesktop } from '../src/desktop/desktop.ts';
import {
  CAP_HEIGHT, CAP_WIDTH, fitWithin, formatOcr, geometryDecision, geometryVerdict, gridFontSize, gridLabels, OCR_MAX_LINES, OCR_UNAVAILABLE,
  shotCaption, shotNotes, shotOptions, tightenCjk, UNSTABLE_NOTE,
} from '../src/desktop/polish.ts';

type Args = Record<string, unknown>;

test('fitWithin: the 1080p cap shrinks a 2880×1704 window to 1825×1080 and keeps the aspect', () => {
  const fitted = fitWithin(2880, 1704, CAP_WIDTH, CAP_HEIGHT)!;
  assert.equal(fitted.height, 1080);
  assert.equal(fitted.width, 1825);
  assert.ok(fitted.width / fitted.height - 2880 / 1704 < 1 / 1000, 'aspect kept');
  assert.ok(Math.abs(fitted.scale - 1080 / 1704) < 1e-12);
});

test('fitWithin: width is the long edge when the window is wider than 16:9', () => {
  const fitted = fitWithin(3440, 1440, CAP_WIDTH, CAP_HEIGHT)!;
  assert.equal(fitted.width, 1920);
  assert.equal(fitted.height, 804);
});

test('fitWithin: a picture already inside the cap is left alone, scale 1', () => {
  assert.deepEqual(fitWithin(1920, 1080, CAP_WIDTH, CAP_HEIGHT), { width: 1920, height: 1080, scale: 1 });
  assert.deepEqual(fitWithin(1000, 700, CAP_WIDTH, CAP_HEIGHT), { width: 1000, height: 700, scale: 1 });
});

test('fitWithin: never upscales a small picture and treats a 0 limit as no limit', () => {
  assert.deepEqual(fitWithin(800, 600, 0, 0), { width: 800, height: 600, scale: 1 });
  assert.deepEqual(fitWithin(2880, 1704, 0, 0), { width: 2880, height: 1704, scale: 1 });
  assert.deepEqual(fitWithin(2880, 1704, 0, 1080), { width: 1825, height: 1080, scale: 1080 / 1704 });
  assert.deepEqual(fitWithin(2880, 1704, 1920, 0), { width: 1920, height: 1136, scale: 1920 / 2880 });
});

test('fitWithin: nonsense sizes get no answer', () => {
  assert.equal(fitWithin(0, 100), undefined);
  assert.equal(fitWithin(-5, 100), undefined);
  assert.equal(fitWithin(Number.NaN, 10), undefined);
});

test('geometryVerdict: the same rect is stable; any edge moved, or the window got minimized or restored, is a move', () => {
  const frame = { left: 10, top: 20, right: 1290, bottom: 1044, minimized: false };
  assert.equal(geometryVerdict(frame, frame), 'stable');
  assert.equal(geometryVerdict(frame, { ...frame, right: 1291 }), 'moved');
  assert.equal(geometryVerdict(frame, { ...frame, top: 21 }), 'moved');
  assert.equal(geometryVerdict(frame, { ...frame, minimized: true }), 'moved');
  assert.equal(geometryVerdict({ ...frame, minimized: true }, { ...frame, minimized: true }), 'stable');
  assert.equal(geometryVerdict({ ...frame, minimized: true }, frame), 'moved');
});

test('geometryDecision: a still first take is kept; one change gets a retake; two in a row are reported unstable', () => {
  assert.equal(geometryDecision(['stable']), 'stable');
  assert.equal(geometryDecision(['stable', 'stable']), 'stable');
  assert.equal(geometryDecision(['moved', 'stable']), 'stable');
  assert.equal(geometryDecision(['moved']), 'retake');
  assert.equal(geometryDecision(['moved', 'moved']), 'unstable');
  assert.equal(geometryDecision([]), 'retake');
});

test('gridLabels: a label every 400 px along the top and the left, never at 0', () => {
  const labels = gridLabels(2880, 1704);
  assert.deepEqual(labels.slice(0, 3), [{ text: '400', x: 400, y: 0 }, { text: '800', x: 800, y: 0 }, { text: '1200', x: 1200, y: 0 }]);
  assert.deepEqual(labels.filter(label => label.x === 0), [{ text: '400', x: 0, y: 400 }, { text: '800', x: 0, y: 800 }, { text: '1200', x: 0, y: 1200 }, { text: '1600', x: 0, y: 1600 }]);
  assert.ok(labels.every(label => Number(label.text) === label.x + label.y && Number(label.text) % 400 === 0));
  assert.deepEqual(gridLabels(300, 300), []);
  assert.deepEqual(gridLabels(0, 100), []);
  assert.deepEqual(gridLabels(1000, 1000, 200, 100), [], 'labels closer together than the lines are refused');
});

test('gridFontSize: grows with the shrink so the labels survive the cap', () => {
  assert.equal(gridFontSize(1), 18);
  assert.equal(gridFontSize(0.5), 36);
  assert.equal(gridFontSize(1080 / 1704), 28);
  assert.equal(gridFontSize(0.0001), 1800);
});

test('formatOcr: lines sorted top to bottom then left to right, blank ones dropped, centers rounded', () => {
  const text = formatOcr([{ text: '底下', cx: 10, cy: 500 }, { text: '标题', cx: 300.4, cy: 40.6 }, { text: '  ', cx: 1, cy: 1 }, { text: '菜单', cx: 100, cy: 40 }]);
  assert.equal(text, '识别到的文字：\n菜单 (100,40)\n标题 (300,41)\n底下 (10,500)');
});

test('formatOcr: nothing read says so, and the list is capped at 80 lines with the rest counted', () => {
  assert.equal(formatOcr([]), '识别到的文字：（没有认出文字）');
  const many = Array.from({ length: 95 }, (_, i) => ({ text: `行${i}`, cx: i, cy: i }));
  const text = formatOcr(many);
  assert.equal(text.split('\n').length, 1 + OCR_MAX_LINES + 1);
  assert.ok(text.endsWith(`（还有 15 行没列）`));
  assert.equal(formatOcr(many, 3).split('\n').length, 1 + 3 + 1);
});

test('tightenCjk: the engine\'s gaps between CJK characters go; gaps next to Latin, digits and punctuation stay', () => {
  assert.equal(tightenCjk('工 作 台'), '工作台');
  assert.equal(tightenCjk('D S H 引 擎 · 淋 雨 家 的 工 作 台'), 'D S H 引擎 · 淋雨家的工作台');
  assert.equal(tightenCjk('Harness 已 ， 扌 妾'), 'Harness 已，扌妾');
  assert.equal(tightenCjk('CPU 55 ％ GPU 无 MEM 88 ％'), 'CPU 55 ％ GPU 无 MEM 88 ％'); // a gap next to a digit is not ours to judge
  assert.equal(tightenCjk('New 会话 12 × 34'), 'New 会话 12 × 34');
  assert.equal(tightenCjk('カタカナ 漢字'), 'カタカナ漢字');
  assert.equal(formatOcr([{ text: '刷 新 对 话', cx: 2410, cy: 128 }]), '识别到的文字：\n刷新对话 (2410,128)');
});

test('shotCaption: says the original only when the picture was shrunk', () => {
  assert.equal(shotCaption(1825, 1080, 2880, 1704), '截图 1825×1080，原图 2880×1704');
  assert.equal(shotCaption(1920, 1136, 2880, 1704), '截图 1920×1136，原图 2880×1704');
  assert.equal(shotCaption(1920, 1080, 1920, 1080), '截图 1920×1080');
  assert.equal(shotCaption(1280, 800), '截图 1280×800');
});

test('shotNotes: the warning for a window that moved, then the text read, or that OCR could not run', () => {
  const still = { width: 1825, height: 1080, fullWidth: 2880, fullHeight: 1704, unstable: false };
  const moving = { ...still, unstable: true };
  assert.equal(shotNotes(still, undefined), '');
  assert.equal(shotNotes(moving, undefined), `\n${UNSTABLE_NOTE}`);
  assert.equal(shotNotes(still, { lines: [{ text: '文件', cx: 1, cy: 2 }] }), '\n识别到的文字：\n文件 (1,2)');
  assert.equal(shotNotes(moving, { lines: [{ text: '文件', cx: 1, cy: 2 }] }), `\n${UNSTABLE_NOTE}\n识别到的文字：\n文件 (1,2)`);
  assert.equal(shotNotes(still, { lines: [], error: 'no OCR language on this machine (has: en-US)' }), `\n${OCR_UNAVAILABLE}`);
});

test('shotOptions: the cap unless fullRes; grid and ocr only when asked', () => {
  assert.deepEqual(shotOptions({}), { capW: 1920, capH: 1080, grid: false, ocr: false });
  assert.deepEqual(shotOptions({ fullRes: true }), { capW: 0, capH: 0, grid: false, ocr: false });
  assert.deepEqual(shotOptions({ fullRes: false }), { capW: 1920, capH: 1080, grid: false, ocr: false });
  assert.deepEqual(shotOptions({ grid: true, ocr: true }), { capW: 1920, capH: 1080, grid: true, ocr: true });
});

const TERMINAL = { hwnd: 500, pid: 9, exe: 'WindowsTerminal', title: 'Windows PowerShell', minimized: false, width: 2000, height: 1100 };
const NOTEPAD = { hwnd: 7, pid: 11, exe: 'Notepad', title: '无标题 - 记事本', minimized: false, width: 2880, height: 1704 };

/** The helper answering a capped shot of a maximized Notepad on a 200% display. */
function fake(shotAnswer: (args: Args) => Args) {
  const calls: [string, Args][] = [];
  const answers: Record<string, (args: Args) => Args> = {
    windows: () => ({ windows: [TERMINAL, NOTEPAD], foreground: TERMINAL.hwnd }),
    cursor: () => ({ cursor: [10, 20] }), tray: () => ({ result: 'missing', cursor: [10, 20] }), apps: () => ({ apps: [] }),
    refocus: () => ({ refocused: true }), restore: () => ({ restored: true }), shot: shotAnswer,
  };
  const driver = { call: async (op: string, args: Args = {}) => { calls.push([op, args]); return (answers[op] ?? (() => ({})))(args); } };
  const desktop = createDesktop({ driver, running: async () => false, settleMs: 0, appearMs: 50 });
  return { calls, desktop, shotArgs: () => calls.filter(([op]) => op === 'shot').map(([, args]) => args) };
}
const cappedShot = (args: Args) => { writeFileSync(String(args.file), 'png'); return { width: 1825, height: 1080, clientWidth: 2880, clientHeight: 1704, unstable: args.unstable, ocr: args.ocr ? [{ text: '文件', cx: 2000, cy: 40 }] : undefined }; };
/** An opened Notepad plus its first (open-time) shot call, so the test starts from the first `shot` action. */
async function opened(f: ReturnType<typeof fake>) { await f.desktop.act({ action: 'open', app: 'Notepad' }); f.shotArgs().length = 0; return f; }
const onlyShot = (f: ReturnType<typeof fake>) => f.shotArgs().at(-1)!;

test('desktop shot: the helper gets the cap by default and the result says the original size; a click on the capped picture lands on the window pixel', async () => {
  const f = await opened(fake(cappedShot));
  const shot = await f.desktop.act({ action: 'shot' });
  const args = onlyShot(f);
  assert.equal(args.capW, 1920);
  assert.equal(args.capH, 1080);
  assert.equal(args.grid, false);
  assert.equal(args.ocr, false);
  assert.equal(args.x, 0); assert.equal(args.w, 0);
  assert.match(shot.text!, /^Notepad 的截图附在结果里（截图 1825×1080，原图 2880×1704）。按图上的像素用 desktop click 带 x、y/);
  assert.doesNotMatch(shot.text!, /识别到的文字|坐标可能不准/);
  f.calls.length = 0;
  await f.desktop.act({ action: 'click', x: 1000, y: 540 });
  // 1000 picture pixels × (2880 / 1825) = 1578 window pixels; the helper's own click is what is sent.
  const click = f.calls.find(([op]) => op === 'click')![1];
  assert.equal(click.x, 1578);
  assert.equal(click.y, 852);
});

test('desktop shot: fullRes lifts the cap, grid and ocr go through, and the text read is appended with the unstable warning', async () => {
  const f = await opened(fake(cappedShot));
  await f.desktop.act({ action: 'shot', fullRes: true });
  assert.equal(onlyShot(f).capW, 0);
  assert.equal(onlyShot(f).capH, 0);
  const shot = await f.desktop.act({ action: 'shot', grid: true, ocr: true });
  const args = onlyShot(f);
  assert.equal(args.grid, true);
  assert.equal(args.ocr, true);
  assert.equal(args.edge, 1920);
  assert.match(shot.text!, /（截图 1825×1080，原图 2880×1704）。按图上的像素[^]*\n识别到的文字：\n文件 \(2000,40\)$/);
});

test('desktop shot: an unstable window is warned about, and OCR that failed says so without losing the picture', async () => {
  const f = await opened(fake(args => ({ ...cappedShot(args), ocrError: args.ocr ? 'no OCR language on this machine (has: en-US)' : undefined, ocr: [] })));
  const failed = await f.desktop.act({ action: 'shot', ocr: true });
  assert.ok(failed.text!.endsWith(`desktop zoom。\n${OCR_UNAVAILABLE}`), failed.text);
  const moving = await opened(fake(args => ({ ...cappedShot(args), unstable: true })));
  const taken = await moving.desktop.act({ action: 'shot' });
  assert.ok(taken.text!.endsWith(`desktop zoom。\n${UNSTABLE_NOTE}`), taken.text);
  assert.ok(taken.image, 'the picture is still there');
});
