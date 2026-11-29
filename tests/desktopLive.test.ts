// tests/desktopLive.test.ts
// On the real desktop, with WeChat open: set ECU_DESKTOP_TEST=1. Nothing is clicked or typed, and no screen
// content is printed: only sizes and the plugin's own words.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Faults } from '../src/shared/faults.ts';
import { createDesktop } from '../src/desktop/desktop.ts';
import { createDesktopDriver } from '../src/desktop/driver.ts';
import { CAP_HEIGHT, CAP_WIDTH, OCR_UNAVAILABLE } from '../src/desktop/polish.ts';

const live = { skip: !process.env.ECU_DESKTOP_TEST || process.platform !== 'win32' };

/** The size the caption of a shot says: `截图 W×H，原图 FW×FH` or `截图 W×H`. */
function sized(text: string) {
  const match = /的截图附在结果里（截图 (\d+)×(\d+)(?:，原图 (\d+)×(\d+))?）/.exec(text);
  assert.ok(match, text.slice(0, 120));
  return { width: Number(match[1]), height: Number(match[2]), fullWidth: match[3] ? Number(match[3]) : Number(match[1]), fullHeight: match[4] ? Number(match[4]) : Number(match[2]) };
}

test('WeChat with a window is pictured at real pixels and a part of it zoomed, with the pointer left alone', live, async t => {
  const faults = new Faults();
  const driver = createDesktopDriver({ faults });
  t.after(() => driver.stop());
  const desktop = createDesktop({ driver });
  const pointer = (await driver.call('cursor')).cursor;
  assert.match((await desktop.act({ action: 'open' })).text, /^开着的窗口：/);
  const opened = await desktop.act({ action: 'open', app: '微信' });
  console.log(opened.text.split('\n').join(' / '));
  assert.match(opened.text, /微信 的截图附在结果里（截图 \d+×\d+/);
  assert.ok(opened.image && opened.image.data.length > 10_000, 'a real picture, not a black one');
  assert.ok((await desktop.act({ action: 'zoom', x: 0, y: 0, x2: 200, y2: 120 })).image);
  assert.deepEqual((await driver.call('cursor')).cursor, pointer);
  assert.deepEqual(faults.list(), []);
});

test('a Notepad opened by the test is capped at 1080p unless fullRes, stays still, and its text is read or OCR is reported missing', live, async t => {
  const faults = new Faults();
  const driver = createDesktopDriver({ faults });
  t.after(() => driver.stop());
  const desktop = createDesktop({ driver });
  const pointer = (await driver.call('cursor')).cursor;
  const opened = await desktop.act({ action: 'open', app: '记事本' });
  const capped = sized(opened.text);
  const cappedMs = Date.now();
  const again = await desktop.act({ action: 'shot' });
  const cappedShotMs = Date.now() - cappedMs;
  const size = sized(again.text);
  assert.ok(size.width <= CAP_WIDTH && size.height <= CAP_HEIGHT, `capped shot ${size.width}×${size.height}`);
  assert.ok(size.fullWidth > size.width || size.fullHeight > size.height, 'the original is said when the window is bigger than the cap');
  assert.doesNotMatch(again.text, /坐标可能不准/);
  assert.ok(again.image && again.image.data.length > 10_000, 'a real picture, not a black one');

  const fullMs = Date.now();
  const full = sized((await desktop.act({ action: 'shot', fullRes: true })).text);
  const fullResMs = Date.now() - fullMs;
  assert.deepEqual([full.width, full.height], [size.fullWidth, size.fullHeight], 'fullRes gives the original pixels');

  const ocrMs = Date.now();
  const read = await desktop.act({ action: 'shot', ocr: true });
  const ocrShotMs = Date.now() - ocrMs;
  const lines = (/\n识别到的文字：\n((?:.*\n?)*)/.exec(read.text) ?? [, ''])[1].split('\n').filter(Boolean);
  const readOk = lines.length > 0 || read.text.includes(OCR_UNAVAILABLE);
  assert.ok(readOk, 'OCR read something or said it cannot run');
  assert.ok(lines.length <= 80, `at most 80 lines, got ${lines.length}`);

  const gridded = await desktop.act({ action: 'shot', grid: true });
  assert.ok(gridded.image, 'a grid shot comes back');
  assert.deepEqual((await driver.call('cursor')).cursor, pointer);
  assert.deepEqual(faults.list(), []);
  console.log(`notepad: original ${size.fullWidth}×${size.fullHeight}; capped ${size.width}×${size.height} in ${cappedShotMs} ms (open shot ${capped.width}×${capped.height}); fullRes in ${fullResMs} ms; ocr in ${ocrShotMs} ms: ${lines.length ? `${lines.length} lines, e.g. ${lines[0].replace(/\(.*\)/, '').trim().slice(0, 20)}` : OCR_UNAVAILABLE}`);
});
