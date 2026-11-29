// tests/desktopTakeoverLive.test.ts
// On the real desktop: set ECU_DESKTOP_TEST=1. The helper installs its low-level hooks, the watch is armed, Notepad
// is opened by this test and brought in front, and it gets one harmless Shift press/release of our own, which the
// watch must ignore. The real pointer is not moved and nothing is typed; only numbers are printed.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { Faults } from '../src/shared/faults.ts';
import type { Listed } from '../src/desktop/desktop.ts';
import { createDesktopDriver } from '../src/desktop/driver.ts';

const live = { skip: !process.env.ECU_DESKTOP_TEST || process.platform !== 'win32' };
const NOTEPAD = 'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App';
const VK_SHIFT = 0x10;
type Args = Record<string, unknown>;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** Closes a window politely, the way its close button does, so an empty Notepad asks nothing. */
function closeWindow(pid: number) {
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid}).CloseMainWindow()`], () => {});
}

test('the helper installs its hooks, counts nothing from our own injected Shift, and knows its cost per event', live, async t => {
  const faults = new Faults();
  const driver = createDesktopDriver({ faults });
  t.after(() => driver.stop());
  const armed = (await driver.call('takeover', { arm: true })) as Args & { hook: Args };
  console.log(`armed: ${JSON.stringify(armed.hook)}`);
  assert.equal(armed.hook.installed, true, 'the low-level hooks went in');
  assert.equal(armed.hook.mode, 'hook');
  const pointer = (await driver.call('cursor')).cursor;
  const listed = await driver.call('windows');
  const before = listed.windows as Listed[], foreground = listed.foreground as number;
  await driver.call('launch', { appId: NOTEPAD });
  let mine: Listed | undefined;
  for (let i = 0; i < 40 && !mine; i++) { await sleep(250); mine = ((await driver.call('windows')).windows as Listed[]).find(w => w.exe === 'Notepad' && !before.some(b => b.pid === w.pid)); }
  assert.ok(mine, 'Notepad showed a window of its own');
  t.after(() => closeWindow(mine!.pid));
  await sleep(500);
  assert.equal((await driver.call('refocus', { hwnd: mine.hwnd })).refocused, true, 'Notepad is in front, so the key is its');
  // One harmless key of our own, through the same funnel every real input of ours takes.
  await driver.call('rkey', { vk: VK_SHIFT, modifiers: [], hold: 0 });
  await sleep(200);
  const status = (await driver.call('takeoverStatus')) as Args;
  console.log(`status: ${JSON.stringify(status)}`);
  assert.equal(status.tookOver, false, 'our own injected key is not the user');
  assert.equal(status.userInputCount, 0);
  const again = (await driver.call('takeover', { arm: true })) as Args & { hook: Args };
  console.log(`hook: ${JSON.stringify(again.hook)}`);
  assert.ok(Number(again.hook.ignored) >= 2, `the hook saw and ignored the Shift press and release (${again.hook.ignored})`);
  assert.ok(Number(again.hook.maxMicros) >= 0 && Number(again.hook.avgMicros) >= 0);
  assert.deepEqual((await driver.call('cursor')).cursor, pointer, 'the pointer stayed where it was');
  await driver.call('refocus', { hwnd: foreground });
  await driver.call('takeover', { arm: false });
  assert.deepEqual(faults.list(), []);
});
