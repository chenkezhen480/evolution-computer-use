// The arithmetic behind a picture's quality and its coordinates' reliability, kept pure so it is tested without the
// helper: how a shot is capped at 1080p, whether the window held still while it was taken, where a grid's labels go,
// and how recognized text is told.

/** A shot is at most this wide and high; a larger window is shrunk once to fit, so the model's picture stays cheap and sharp. */
export const CAP_WIDTH = 1920, CAP_HEIGHT = 1080;

/** A size fitted into `maxWidth`×`maxHeight`, the same shape; `scale` is how many picture pixels one original pixel is. */
export interface Fitted { width: number; height: number; scale: number }

/**
 * The size a `width`×`height` picture is shrunk to so it fits within `maxWidth`×`maxHeight` on both sides, never
 * made larger: a picture already inside is returned as it is (`scale` 1). Either limit of 0 means no limit there.
 */
export function fitWithin(width: number, height: number, maxWidth = CAP_WIDTH, maxHeight = CAP_HEIGHT): Fitted | undefined {
  if (!(width > 0 && height > 0)) return undefined;
  const k = Math.min(maxWidth > 0 ? maxWidth / width : Infinity, maxHeight > 0 ? maxHeight / height : Infinity, 1);
  if (k >= 1) return { width, height, scale: 1 };
  // Rounded, then clamped: a rounded-up edge must not stick out of the limit by a pixel.
  const w = Math.max(1, Math.round(width * k)), h = Math.max(1, Math.round(height * k));
  return { width: maxWidth > 0 ? Math.min(w, maxWidth) : w, height: maxHeight > 0 ? Math.min(h, maxHeight) : h, scale: k };
}

/** `截图 1920×1136（原图 2880×1704）`: the picture's size, and the window's when it was shrunk. */
export function shotCaption(width: number, height: number, fullWidth?: number, fullHeight?: number): string {
  const shrunk = fullWidth !== undefined && fullHeight !== undefined && (fullWidth !== width || fullHeight !== height);
  return `截图 ${width}×${height}${shrunk ? `，原图 ${fullWidth}×${fullHeight}` : ''}`;
}

/** Where the window was when the helper looked: its frame in screen pixels, and whether it was minimized. */
export interface Frame { left: number; top: number; right: number; bottom: number; minimized: boolean }

/**
 * Whether the window held still between the look before the shot and the look after it. A frame that moved, resized
 * or went to the taskbar means the picture shows a window that is no longer where the agent would click.
 */
export function geometryVerdict(before: Frame, after: Frame): 'stable' | 'moved' {
  if (before.minimized !== after.minimized) return 'moved';
  if (before.minimized) return 'stable';
  return before.left === after.left && before.top === after.top && before.right === after.right && before.bottom === after.bottom ? 'stable' : 'moved';
}

/**
 * What to do with a shot whose window moved while it was taken: take it again once, and if the window is still moving
 * give it back marked unstable, so the agent is told its coordinates may be off instead of trusting them.
 */
export function geometryDecision(verdicts: readonly ('stable' | 'moved')[]): 'stable' | 'retake' | 'unstable' {
  const last = verdicts.at(-1);
  if (last === 'stable') return 'stable';
  return verdicts.length >= 2 ? 'unstable' : 'retake';
}

/** `⚠ 窗口在截图时变了，坐标可能不准`: said in the result of a shot whose window would not hold still. */
export const UNSTABLE_NOTE = '⚠ 窗口在截图时变了，坐标可能不准';

/** The grid: a line every so many original pixels, a label at every second line along the top and left edges. */
export const GRID_STEP = 200, GRID_LABEL_EVERY = 400;
/** The label's font in original pixels at 100% scaling; it grows with the screen's so it survives the 1080p shrink. */
export const GRID_FONT = 18;

/** One label of the grid: what it says and the original pixel its text starts at. */
export interface GridLabel { text: string; x: number; y: number }

/**
 * The grid's labels for a `width`×`height` original: the pixel count at every `labelEvery` along the top (its x)
 * and down the left edge (its y). The first line (0) is left out: the edge is the edge.
 */
export function gridLabels(width: number, height: number, step = GRID_STEP, labelEvery = GRID_LABEL_EVERY): GridLabel[] {
  const labels: GridLabel[] = [];
  if (!(width > 0 && height > 0) || !(step > 0) || !(labelEvery >= step)) return labels;
  for (let x = labelEvery; x < width; x += labelEvery) labels.push({ text: String(x), x, y: 0 });
  for (let y = labelEvery; y < height; y += labelEvery) labels.push({ text: String(y), x: 0, y });
  return labels;
}

/** The font size in original pixels that reads as `base` after the shrink to `scale`, so a label survives it. */
export const gridFontSize = (scale: number, base = GRID_FONT) => Math.max(base, Math.round(base / Math.max(scale, 0.01)));

/** One line of text the engine found: what it says and the original pixel at the center of its box. */
export interface OcrLine { text: string; cx: number; cy: number }

/** At most this many lines are told: a document's whole page is not a result, a window's labels are. */
export const OCR_MAX_LINES = 80;

/** CJK ideographs, kana, bopomofo and full-width forms: the engine puts a space between every two of them ("工 作 台"), which is noise for a label. */
const CJK = '\\u3000-\\u303f\\u3040-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff\\uff00-\\uffef';
const CJK_GAP = new RegExp(`([${CJK}])\\s+(?=[${CJK}])`, 'gu');
/** The gaps between two CJK characters removed ("工 作 台" → "工作台"); gaps next to Latin, digits or punctuation stay. */
export function tightenCjk(text: string): string {
  let now = text;
  for (let again = ''; now !== again; now = now.replace(CJK_GAP, '$1')) again = now;
  return now;
}

/**
 * The recognized lines sorted from the top down (then left to right), each with the center of its box in original
 * pixels, as the block appended to a result; `none` is said when nothing was recognized, so the agent knows the
 * engine ran and found nothing rather than that it did not run.
 */
export function formatOcr(lines: readonly OcrLine[], max = OCR_MAX_LINES): string {
  const sorted = [...lines].filter(line => line.text.trim()).sort((a, b) => a.cy - b.cy || a.cx - b.cx);
  if (!sorted.length) return '识别到的文字：（没有认出文字）';
  const shown = sorted.slice(0, max).map(line => `${tightenCjk(line.text.trim())} (${Math.round(line.cx)},${Math.round(line.cy)})`);
  return `识别到的文字：\n${shown.join('\n')}${sorted.length > max ? `\n（还有 ${sorted.length - max} 行没列）` : ''}`;
}

/** The OCR engine's answer when it cannot run on this machine; said in the result instead of a block of text. */
export const OCR_UNAVAILABLE = 'OCR 未实现';

/** What a `shot` may ask for beyond the picture: the cap off, a grid on it, and its text read. */
export interface ShotOptions { fullRes?: boolean; grid?: boolean; ocr?: boolean }
/** The helper's arguments for them: the cap's two limits (0 for no cap), the grid, and whether to keep the original for text. */
export function shotOptions(options: ShotOptions): { capW: number; capH: number; grid: boolean; ocr: boolean } {
  return { capW: options.fullRes === true ? 0 : CAP_WIDTH, capH: options.fullRes === true ? 0 : CAP_HEIGHT, grid: options.grid === true, ocr: options.ocr === true };
}

/** What the helper says of a picture it took: what the agent sees, the original's size, and whether the window held still. */
export interface Taken { width: number; height: number; fullWidth: number; fullHeight: number; unstable: boolean }

/** The lines after the caption: the warning when the window moved under the capture, then the text that was read. */
export function shotNotes(taken: Taken, ocr: { lines: readonly OcrLine[]; error?: string } | undefined): string {
  let notes = taken.unstable ? `\n${UNSTABLE_NOTE}` : '';
  if (ocr) notes += `\n${ocr.error ? OCR_UNAVAILABLE : formatOcr(ocr.lines)}`;
  return notes;
}
