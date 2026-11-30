# src/ecosystem/computer/desktop/win32.ps1
# The agent's hands on the user's computer, from Windows itself: no driver to install. One request per stdin line,
# {"id":1,"op":"windows","args":{}}, one reply per stdout line, {"id":1,"data":...} or {"id":1,"error":"..."}.
# Input is posted to the window, never sent through the user's mouse and keyboard, so the pointer and the
# foreground stay theirs. Stdin closing is the only way this process ends.
# With -Pipe it is foreground mode's helper instead: started as administrator, it talks over that pipe (see below).
param([string]$Pipe = '', [string]$Key = '')
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

public class DeskWindow { public long hwnd { get; set; } public long owner { get; set; } public uint pid { get; set; } public string exe { get; set; } public string title { get; set; } public bool minimized { get; set; } public int width { get; set; } public int height { get; set; } }
public class DeskShot {
  public int width { get; set; } public int height { get; set; } public int clientWidth { get; set; } public int clientHeight { get; set; } public string print { get; set; } public int left { get; set; } public int top { get; set; }
  /** The window moved or resized while the picture was taken, twice in a row: its pixels may not be where they look. */
  public bool unstable { get; set; }
  /** The original pixels as a file, for the caller to read text from; removed by the caller. */
  public string ocrFile { get; set; }
  /** How many picture pixels one original pixel is (the cap and the fitting together), and where the picture's top left is in original pixels. */
  public double scale { get; set; } public int regionX { get; set; } public int regionY { get; set; }
  /** How long the picture took, in milliseconds, before any text was read. */
  public int ms { get; set; }
  /** Text the recognizer found, each `{text, cx, cy}`; the recognizer gives original pixels and the caller turns them into picture pixels, the ones the agent clicks with. */
  public object[] ocr { get; set; }
  /** The language the recognizer read in, and how long it took; or why it could not, in which case `ocr` is empty. */
  public string ocrLanguage { get; set; } public int ocrMs { get; set; } public string ocrError { get; set; }
}
/** A rectangle in screen pixels, as UI Automation reports it. */
public class TreeRect { public int x { get; set; } public int y { get; set; } public int w { get; set; } public int h { get; set; } }
/** One element of a window's interface as the agent reads it in a snapshot: what it is, where, and what can be done with it. */
public class TreeNode {
  public int n { get; set; } public string role { get; set; } public string name { get; set; } public string value { get; set; } public TreeRect rect { get; set; } public string actions { get; set; }
  public bool password { get; set; } public bool offscreen { get; set; } public bool enabled { get; set; } public int[] runtimeId { get; set; } public string automationId { get; set; }
}
/** A snapshot: `rect` is the client area in screen pixels and `frame` the whole window; `scanned` nodes were looked at, `found` qualified, `truncated` says any was left out by the budget, the node cap or the time. */
public class TreeSnap {
  public string snapshot { get; set; } public long hwnd { get; set; } public uint pid { get; set; } public string title { get; set; } public TreeRect rect { get; set; } public TreeRect frame { get; set; }
  public int scanned { get; set; } public int found { get; set; } public bool truncated { get; set; } public TreeNode[] elements { get; set; }
}
/** What the registry keeps of a snapshot: which window and how many elements, never the content. */
public class TreeKept { public string id { get; set; } public long hwnd { get; set; } public uint pid { get; set; } public string title { get; set; } public string createdAt { get; set; } public int elements { get; set; } }
/** What became of one element of a kept snapshot when the agent refers to it again: where it is now (the client area, as in the snapshot), whether it moved, and what it still allows. */
public class TreeHit {
  public bool found { get; set; } public string why { get; set; } public string snapshot { get; set; } public int n { get; set; } public long hwnd { get; set; }
  public string role { get; set; } public string name { get; set; } public TreeRect rect { get; set; } public bool offscreen { get; set; } public bool enabled { get; set; } public bool password { get; set; }
  public string actions { get; set; } public bool moved { get; set; }
  /** Where that window's client area starts on the screen, in screen pixels: with rect it places the element for the real mouse. */
  public TreeRect origin { get; set; }
}
/** Acting on a kept element through UI Automation itself: the pattern that was used, or none, so that the caller clicks instead. */
public class TreeAct { public string delivery { get; set; } public string pattern { get; set; } public bool pending { get; set; } public bool found { get; set; } public string why { get; set; } public string error { get; set; } }

public static class Desk {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct GUITHREADINFO { public int cbSize, flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attribute, out int value, int size);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  // The wide version: through PostMessageA a Chinese WM_CHAR is read as ANSI bytes and arrives garbled.
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  static bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l) { return PostMessageW(h, msg, w, l); }
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr h, POINT p, uint flags);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern bool GetKeyboardState(byte[] state);
  [DllImport("user32.dll")] static extern bool SetKeyboardState(byte[] state);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int command);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT key; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }

  // Per-monitor aware, so window sizes, screenshots and posted coordinates are all real pixels on a scaled screen.
  static readonly IntPtr PER_MONITOR = new IntPtr(-4);
  public static void Aware() { SetProcessDpiAwarenessContext(PER_MONITOR); SetThreadDpiAwarenessContext(PER_MONITOR); }

  public static long Foreground() { return GetForegroundWindow().ToInt64(); }

  /**
   * Top-level windows a person could look at: visible, not a tool window, not cloaked, titled. Owned ones count: a
   * program's dialogs and panels (WeChat's Moments composer) are owned by its main window.
   */
  public static List<DeskWindow> Windows() {
    Aware();
    var list = new List<DeskWindow>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || (GetWindowLong(h, -20) & 0x80) != 0) return true;
      int cloaked;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      var title = new StringBuilder(256);
      GetWindowText(h, title, 256);
      if (title.Length == 0) return true;
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      string exe = "";
      try { exe = Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { }
      RECT r;
      GetWindowRect(h, out r);
      list.Add(new DeskWindow { hwnd = h.ToInt64(), owner = GetWindow(h, 4).ToInt64(), pid = pid, exe = exe, title = title.ToString(), minimized = IsIconic(h), width = r.R - r.L, height = r.B - r.T });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  static IntPtr Live(long hwnd) {
    var h = new IntPtr(hwnd);
    if (!IsWindow(h)) throw new Exception("window " + hwnd + " is gone");
    return h;
  }

  /** The window's frame and state as one word: two reads of a window that held still are the same word. */
  static string Frame(IntPtr window) {
    RECT r; GetWindowRect(window, out r);
    return r.L + "," + r.T + "," + r.R + "," + r.B + "," + (IsIconic(window) ? 1 : 0);
  }
  /**
   * The client area as the window itself draws it, covered or not; a part of it when w > 0. The window is looked at
   * before and after the capture: a frame that changed is captured again once, and a window that still moves is
   * pictured with `unstable` set, so the agent is told its coordinates may be off. The picture is shrunk to fit `edge`
   * and enlarged at most `grow` times, so a small part can be looked at closely. Before that, the original pixels are
   * shrunk once to fit capW x capH when either is given (the 1080p cap: coordinates keep their mapping through
   * `clientWidth`, which stays the original's), a light grid is drawn on them when `grid` is set, and they are kept in
   * a file when `ocr` is set, for the caller to read text from. `fullRes` on the caller's side passes 0 for both.
   */
  public static DeskShot Shot(long hwnd, string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY, int capW, int capH, bool grid, bool ocr) {
    Aware();
    var window = Live(hwnd);
    var clock = System.Diagnostics.Stopwatch.StartNew();
    RECT c;
    GetClientRect(window, out c);
    if (c.R <= 0 || c.B <= 0) throw new Exception("the window has no client area");
    bool unstable = false;
    // The frame is read immediately before the capture and immediately after it: the same word means the window held still.
    string before = Frame(window);
    var full = Capture(window, c.R, c.B);
    if (before != Frame(window)) {
      // The window moved under the capture: once more, from a frame read immediately before it.
      full.Dispose();
      before = Frame(window);
      full = Capture(window, c.R, c.B);
      unstable = before != Frame(window);
    }
    using (full) return Finish(full, file, edge, grow, x, y, w, h, markX, markY, 0, 0, capW, capH, grid, ocr, unstable, clock);
  }
  /** The whole screen (every monitor), as foreground mode sees it; positions on it are screen positions from left, top. */
  public static DeskShot Screen(string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY, int capW, int capH, bool grid, bool ocr) {
    Aware();
    var clock = System.Diagnostics.Stopwatch.StartNew();
    int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
    using (var full = new Bitmap(width, height, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(left, top, 0, 0, full.Size);
      return Finish(full, file, edge, grow, x, y, w, h, markX, markY, left, top, capW, capH, grid, ocr, false, clock);
    }
  }
  /** The client area into a fresh bitmap of its own size, as the window draws it; an administrator's window is named. */
  static Bitmap Capture(IntPtr window, int width, int height) {
    var full = new Bitmap(width, height, PixelFormat.Format32bppArgb);
    using (var g = Graphics.FromImage(full)) {
      var dc = g.GetHdc();
      // PW_CLIENTONLY | PW_RENDERFULLCONTENT: without the second flag GPU-drawn windows come out black.
      bool drawn;
      try { drawn = PrintWindow(window, dc, 3); } finally { g.ReleaseHdc(dc); }
      if (!drawn) {
        full.Dispose();
        uint pid; GetWindowThreadProcessId(window, out pid);
        throw new Exception(Elevated(pid) ? "ELEVATED: the window belongs to a program running as administrator" : "PrintWindow failed");
      }
    }
    return full;
  }
  /** A process the helper cannot read the token of runs above it: as administrator, or protected. */
  static bool Elevated(uint pid) {
    var process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return true;
    try { IntPtr token; if (!OpenProcessToken(process, 0x8, out token)) return true; CloseHandle(token); return false; }
    finally { CloseHandle(process); }
  }
  /**
   * A picture on its way out: the original pixels shrunk once to the cap, gridded, kept for text, then the part of it
   * asked for, fitted to `edge` and enlarged at most `grow` times, with the last click marked.
   */
  static DeskShot Finish(Bitmap full, string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY, int left, int top, int capW, int capH, bool grid, bool ocr, bool unstable, System.Diagnostics.Stopwatch clock) {
    // The cap: k is how many picture pixels one original pixel is from here on; the region and the mark are in original pixels.
    double k = Fit(full.Width, full.Height, capW, capH);
    if (grid) Grid(full, k);
    string ocrFile = null;
    if (ocr) { ocrFile = System.IO.Path.GetTempFileName().Replace(".tmp", ".png"); full.Save(ocrFile, ImageFormat.Png); }
    if (k >= 1) return Render(full, file, edge, grow, x, y, w, h, markX, markY, left, top, 1, full.Width, full.Height, unstable, ocrFile, clock);
    int ow = Math.Max(1, Math.Min(capW > 0 ? capW : int.MaxValue, (int)Math.Round(full.Width * k))), oh = Math.Max(1, Math.Min(capH > 0 ? capH : int.MaxValue, (int)Math.Round(full.Height * k)));
    using (var small = Shrink(full, ow, oh)) return Render(small, file, edge, grow, x, y, w, h, markX, markY, left, top, k, full.Width, full.Height, unstable, ocrFile, clock);
  }
  /** How far a width x height picture is shrunk to fit within capW x capH on both sides; never enlarged, 1 when it already fits. */
  static double Fit(int width, int height, int capW, int capH) {
    if (capW <= 0 && capH <= 0) return 1;
    double k = Math.Min(capW > 0 ? (double)capW / width : double.MaxValue, capH > 0 ? (double)capH / height : double.MaxValue);
    return Math.Min(k, 1);
  }
  /** Shrunk once with the best interpolation there is, so the cap costs as little sharpness as it can. */
  static Bitmap Shrink(Bitmap full, int width, int height) {
    var small = new Bitmap(width, height, PixelFormat.Format32bppArgb);
    using (var g = Graphics.FromImage(small)) {
      g.InterpolationMode = InterpolationMode.HighQualityBicubic;
      g.PixelOffsetMode = PixelOffsetMode.HighQuality;
      g.CompositingMode = CompositingMode.SourceCopy;
      g.DrawImage(full, new Rectangle(0, 0, width, height), new Rectangle(0, 0, full.Width, full.Height), GraphicsUnit.Pixel);
    }
    return small;
  }
  /**
   * A light grid on the picture's own pixels: a hairline every 200 of them, and every 400 the count along the top and
   * the left edge, so a number read here is the pixel the agent clicks with. It is drawn on the original pixels, where
   * 200 picture pixels are 200 / k original ones, in letters sized to still read after the shrink to the cap (k) and at 200% screens.
   */
  static void Grid(Bitmap full, double k) {
    using (var g = Graphics.FromImage(full)) {
      int step = Math.Max(1, (int)Math.Round(200 / k)), every = Math.Max(step, (int)Math.Round(400 / k));
      using (var pen = new Pen(Color.FromArgb(96, 128, 128, 128), 1f)) {
        for (int x = step; x < full.Width; x += step) g.DrawLine(pen, x, 0, x, full.Height);
        for (int y = step; y < full.Height; y += step) g.DrawLine(pen, 0, y, full.Width, y);
      }
      // 18 picture pixels once shrunk, so on the original they are 18 / k; at least 18, so a full-size picture keeps letters small.
      float size = (float)Math.Max(18, Math.Round(18 / Math.Max(k, 0.01)));
      using (var font = new Font("Segoe UI", size, FontStyle.Regular, GraphicsUnit.Pixel))
      using (var paper = new SolidBrush(Color.FromArgb(160, 255, 255, 255)))
      using (var ink = new SolidBrush(Color.FromArgb(200, 0, 0, 0))) {
        for (int x = every; x < full.Width; x += every) { string t = Math.Round(x * k).ToString(); var box = g.MeasureString(t, font); g.FillRectangle(paper, x + 2, 2, box.Width + 4, box.Height); g.DrawString(t, font, ink, x + 4, 2); }
        for (int y = every; y < full.Height; y += every) { string t = Math.Round(y * k).ToString(); var box = g.MeasureString(t, font); g.FillRectangle(paper, 2, y + 2, box.Width + 4, box.Height); g.DrawString(t, font, ink, 4, y + 2); }
      }
    }
  }
  /** A part of `full` (all of it when w is 0; the part's pixels are original ones, scaled by k), fitted to `edge` and enlarged at most `grow` times, with the last click marked. `srcW` x `srcH` is the original the agent's pixels map back to. */
  static DeskShot Render(Bitmap full, string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY, int left, int top, double k, int srcW, int srcH, bool unstable, string ocrFile, System.Diagnostics.Stopwatch clock) {
    var whole = new Rectangle(0, 0, full.Width, full.Height);
    // The region and the mark come in original pixels; on this picture they are k times as near the corner.
    int px = (int)Math.Round(x * k), py = (int)Math.Round(y * k), pw = (int)Math.Round(w * k), ph = (int)Math.Round(h * k);
    var part = w > 0 ? Rectangle.Intersect(new Rectangle(px, py, pw, ph), whole) : whole;
    if (part.Width <= 0 || part.Height <= 0) throw new Exception("the region is outside the picture");
    double fit = edge > 0 ? (double)edge / Math.Max(part.Width, part.Height) : double.MaxValue;
    double scale = Math.Min(grow, fit);
    int ow = Math.Max(1, (int)Math.Round(part.Width * scale)), oh = Math.Max(1, (int)Math.Round(part.Height * scale));
    using (var picture = new Bitmap(ow, oh)) {
      using (var g = Graphics.FromImage(picture)) {
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.DrawImage(full, new Rectangle(0, 0, ow, oh), part, GraphicsUnit.Pixel);
        // Where the last click landed, so a miss of a few pixels is seen and corrected rather than repeated.
        if (markX >= 0 && markY >= 0) {
          float cx = (float)((markX * k - part.X) * scale), cy = (float)((markY * k - part.Y) * scale);
          using (var pen = new Pen(Color.Red, 3)) {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.DrawEllipse(pen, cx - 14, cy - 14, 28, 28);
            g.DrawLine(pen, cx - 22, cy, cx - 6, cy); g.DrawLine(pen, cx + 6, cy, cx + 22, cy);
            g.DrawLine(pen, cx, cy - 22, cx, cy - 6); g.DrawLine(pen, cx, cy + 6, cx, cy + 22);
          }
        }
      }
      // A recording keeps hundreds of frames, which as PNG would run to hundreds of megabytes.
      picture.Save(file, file.EndsWith(".jpg", StringComparison.OrdinalIgnoreCase) ? ImageFormat.Jpeg : ImageFormat.Png);
      // What the agent is told the window is: the original's size, so its pixels on the picture map back whatever the cap did.
      return new DeskShot { width = ow, height = oh, clientWidth = srcW, clientHeight = srcH, print = Print(picture), left = left, top = top, unstable = unstable, ocrFile = ocrFile, ms = (int)clock.ElapsedMilliseconds, scale = k * scale, regionX = (int)Math.Round(part.X / k), regionY = (int)Math.Round(part.Y / k) };
    }
  }

  /**
   * The picture shrunk to 16 by 16 greys, as hex: two pictures of the same window compare by it, so "did anything
   * move" is answered without looking at either. File sizes do not answer it: a paused video still differs by a spinner.
   */
  static string Print(Bitmap picture) {
    var text = new StringBuilder(512);
    using (var small = new Bitmap(16, 16)) {
      using (var g = Graphics.FromImage(small)) { g.InterpolationMode = InterpolationMode.HighQualityBilinear; g.DrawImage(picture, new Rectangle(0, 0, 16, 16)); }
      for (int y = 0; y < 16; y++) for (int x = 0; x < 16; x++) { var c = small.GetPixel(x, y); text.Append(((c.R * 30 + c.G * 59 + c.B * 11) / 100).ToString("x2")); }
    }
    return text.ToString();
  }

  /**
   * Frames of a recording side by side, each with its time in the corner, as one picture: a whole stretch of video
   * at the cost of a single image. Every tile takes the first frame's shape.
   */
  public static DeskShot Sheet(string[] files, string[] labels, string file, int columns, int tile) {
    if (files.Length == 0 || labels.Length != files.Length || columns < 1) throw new Exception("no frames to lay out");
    int th, gap = 4;
    using (var first = Image.FromFile(files[0])) th = Math.Max(1, (int)Math.Round((double)tile * first.Height / first.Width));
    int rows = (files.Length + columns - 1) / columns;
    int width = columns * tile + (columns + 1) * gap, height = rows * th + (rows + 1) * gap;
    using (var sheet = new Bitmap(width, height)) {
      using (var g = Graphics.FromImage(sheet))
      using (var font = new Font("Segoe UI", 15, FontStyle.Bold, GraphicsUnit.Pixel)) {
        g.Clear(Color.Black);
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        for (int i = 0; i < files.Length; i++) {
          int x = gap + (i % columns) * (tile + gap), y = gap + (i / columns) * (th + gap);
          using (var frame = Image.FromFile(files[i])) g.DrawImage(frame, new Rectangle(x, y, tile, th));
          var size = g.MeasureString(labels[i], font);
          g.FillRectangle(Brushes.Black, x, y, size.Width + 6, size.Height + 2);
          g.DrawString(labels[i], font, Brushes.Yellow, x + 3, y + 1);
        }
      }
      sheet.Save(file, ImageFormat.Jpeg);
    }
    return new DeskShot { width = width, height = height, clientWidth = width, clientHeight = height };
  }

  /** The innermost child window at a client point of `top`, with the point moved into its client coordinates. */
  static IntPtr Under(IntPtr top, ref POINT point) {
    var at = top;
    for (int depth = 0; depth < 16; depth++) {
      var child = ChildWindowFromPointEx(at, point, 1 | 2 | 4);
      if (child == IntPtr.Zero || child == at) break;
      ClientToScreen(at, ref point);
      ScreenToClient(child, ref point);
      at = child;
    }
    return at;
  }
  static IntPtr Pack(int low, int high) { return new IntPtr(((high & 0xFFFF) << 16) | (low & 0xFFFF)); }

  public static void Click(long hwnd, int x, int y, bool right, int count, int hold) {
    Aware();
    var point = new POINT { X = x, Y = y };
    var target = Under(Live(hwnd), ref point);
    var at = Pack(point.X, point.Y);
    uint down = right ? 0x204u : 0x201u, up = right ? 0x205u : 0x202u, twice = right ? 0x206u : 0x203u;
    var button = new IntPtr(right ? 2 : 1);
    PostMessage(target, 0x200, IntPtr.Zero, at);
    // A long press is one press, held: the button stays down until the time is up.
    if (hold > 0) { PostMessage(target, down, button, at); Thread.Sleep(hold); PostMessage(target, up, IntPtr.Zero, at); return; }
    for (int i = 0; i < count; i++) { PostMessage(target, i == 1 ? twice : down, button, at); PostMessage(target, up, IntPtr.Zero, at); }
  }

  /** Steps a drag takes between its two ends: enough that programs see the pointer travel, not jump. */
  const int DragSteps = 20;
  /**
   * Presses at one point, holds there as long as asked (a long press that starts the drag), moves to the other and lets
   * go; the button stays down throughout, as each move says. Both ends are in the window's own pixels.
   */
  public static void Drag(long hwnd, int x, int y, int x2, int y2, bool right, int hold) {
    Aware();
    var point = new POINT { X = x, Y = y };
    var target = Under(Live(hwnd), ref point);
    int dx = x2 - x, dy = y2 - y;
    uint down = right ? 0x204u : 0x201u, up = right ? 0x205u : 0x202u;
    var button = new IntPtr(right ? 2 : 1);
    PostMessage(target, 0x200, IntPtr.Zero, Pack(point.X, point.Y));
    PostMessage(target, down, button, Pack(point.X, point.Y));
    Thread.Sleep(hold > 0 ? hold : 80);
    for (int i = 1; i <= DragSteps; i++) { PostMessage(target, 0x200, button, Pack(point.X + dx * i / DragSteps, point.Y + dy * i / DragSteps)); Thread.Sleep(20); }
    PostMessage(target, up, IntPtr.Zero, Pack(point.X + dx, point.Y + dy));
  }

  public static void Scroll(long hwnd, int x, int y, int notchesUp, int notchesRight) {
    Aware();
    var top = Live(hwnd);
    var point = new POINT { X = x, Y = y };
    var target = Under(top, ref point);
    var screen = new POINT { X = x, Y = y };
    ClientToScreen(top, ref screen);
    var at = Pack(screen.X, screen.Y);
    if (notchesUp != 0) PostMessage(target, 0x20A, Pack(0, notchesUp * 120), at);
    if (notchesRight != 0) PostMessage(target, 0x20E, Pack(0, notchesRight * 120), at);
  }

  /** Where that window's own thread keeps the keyboard focus, which it keeps while in the background. */
  static IntPtr Focused(IntPtr top, out uint thread) {
    uint pid;
    thread = GetWindowThreadProcessId(top, out pid);
    var info = new GUITHREADINFO();
    info.cbSize = Marshal.SizeOf(info);
    return GetGUIThreadInfo(thread, ref info) && info.hwndFocus != IntPtr.Zero ? info.hwndFocus : top;
  }

  public static void Type(long hwnd, string text) {
    uint thread;
    var to = Focused(Live(hwnd), out thread);
    foreach (char c in text) PostMessage(to, 0x102, new IntPtr(c), new IntPtr(1));
  }

  static int Left(int modifier) { return modifier == 0x11 ? 0xA2 : modifier == 0x10 ? 0xA0 : 0xA4; }
  static bool Extended(int vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E; }
  static IntPtr KeyBits(int vk, bool up) {
    long bits = 1 | ((long)MapVirtualKey((uint)vk, 0) << 16);
    if (Extended(vk)) bits |= 1L << 24;
    if (up) bits |= 0xC0000000L;
    return new IntPtr(bits);
  }

  /**
   * Posted key messages do not change the keyboard state a program reads for Ctrl, Shift and Alt, so for a
   * combination that window's input state is shared for a moment and the modifiers set in it, then put back.
   */
  public static void Key(long hwnd, int vk, int[] modifiers, int hold) {
    uint thread;
    var to = Focused(Live(hwnd), out thread);
    uint me = GetCurrentThreadId();
    bool shared = modifiers.Length > 0 && AttachThreadInput(me, thread, true);
    var saved = new byte[256];
    bool alt = Array.IndexOf(modifiers, 0x12) >= 0;
    uint down = alt ? 0x104u : 0x100u, up = alt ? 0x105u : 0x101u;
    try {
      if (shared) {
        GetKeyboardState(saved);
        var state = (byte[])saved.Clone();
        // Qt and others ask for the left key (VK_LCONTROL), not only the generic one.
        foreach (var m in modifiers) { state[m] |= 0x80; state[Left(m)] |= 0x80; }
        SetKeyboardState(state);
      }
      foreach (var m in modifiers) PostMessage(to, m == 0x12 ? 0x104u : 0x100u, new IntPtr(m), KeyBits(m, false));
      PostMessage(to, down, new IntPtr(vk), KeyBits(vk, false));
      if (hold > 0) Thread.Sleep(hold);
      PostMessage(to, up, new IntPtr(vk), KeyBits(vk, true));
      for (int i = modifiers.Length - 1; i >= 0; i--) PostMessage(to, modifiers[i] == 0x12 ? 0x105u : 0x101u, new IntPtr(modifiers[i]), KeyBits(modifiers[i], true));
      // The program reads the state when it takes the messages, which is a moment later.
      if (shared) Thread.Sleep(200);
    } finally {
      if (shared) { SetKeyboardState(saved); AttachThreadInput(me, thread, false); }
    }
  }

  /** A minimized window back to its place, without activating it: the user keeps the focus. */
  public static bool Restore(long hwnd) {
    var window = Live(hwnd);
    ShowWindow(window, 4);
    Thread.Sleep(300);
    return !IsIconic(window);
  }

  /** Gives the foreground back to `hwnd`; only the thread that has it may hand it over, so its input is joined first. */
  public static bool Refocus(long hwnd) {
    var to = new IntPtr(hwnd);
    if (hwnd == 0 || !IsWindow(to)) return false;
    var front = GetForegroundWindow();
    if (front == to) return true;
    uint pid;
    uint thread = GetWindowThreadProcessId(front, out pid), me = GetCurrentThreadId();
    bool joined = thread != 0 && AttachThreadInput(me, thread, true);
    // Windows lets only the process that had the last input take the foreground, and a program that just pulled
    // itself in front holds it; a key event with no key (code 0) makes this one that process without typing anything.
    keybd_event(0, 0, 0, UIntPtr.Zero);
    keybd_event(0, 0, 2, UIntPtr.Zero);
    Takeover.Injected();
    try { SetForegroundWindow(to); } finally { if (joined) AttachThreadInput(me, thread, false); }
    return GetForegroundWindow() == to;
  }

  static void Send(INPUT input) { Takeover.Injected(); SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT))); }
  static void MouseAt(int x, int y) {
    int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
    var move = new INPUT { type = 0 };
    move.u.mouse = new MOUSEINPUT { dx = (int)Math.Round((x - left) * 65535.0 / Math.Max(1, width - 1)), dy = (int)Math.Round((y - top) * 65535.0 / Math.Max(1, height - 1)), flags = 0x0001 | 0x8000 | 0x4000 };
    Send(move);
  }
  static void MouseButton(uint flags) { var input = new INPUT { type = 0 }; input.u.mouse = new MOUSEINPUT { flags = flags }; Send(input); }
  static void KeyEvent(ushort vk, ushort scan, uint flags) { var input = new INPUT { type = 1 }; input.u.key = new KEYBDINPUT { vk = vk, scan = scan, flags = flags }; Send(input); }
  /** Moves the user's pointer there and clicks: x, y are screen pixels. */
  public static void RealClick(int x, int y, bool right, int count, int hold) {
    Aware();
    MouseAt(x, y); Thread.Sleep(60);
    if (hold > 0) { MouseButton(right ? 0x0008u : 0x0002u); Thread.Sleep(hold); MouseButton(right ? 0x0010u : 0x0004u); return; }
    for (int i = 0; i < Math.Max(1, count); i++) { MouseButton(right ? 0x0008u : 0x0002u); Thread.Sleep(40); MouseButton(right ? 0x0010u : 0x0004u); Thread.Sleep(60); }
  }
  /** The same drag with the user's real pointer; both ends are screen pixels. */
  public static void RealDrag(int x, int y, int x2, int y2, bool right, int hold) {
    Aware();
    MouseAt(x, y); Thread.Sleep(60);
    MouseButton(right ? 0x0008u : 0x0002u);
    Thread.Sleep(hold > 0 ? hold : 80);
    for (int i = 1; i <= DragSteps; i++) { MouseAt(x + (x2 - x) * i / DragSteps, y + (y2 - y) * i / DragSteps); Thread.Sleep(20); }
    Thread.Sleep(40);
    MouseButton(right ? 0x0010u : 0x0004u);
  }
  /** Types as characters, not keys, so any language goes in as written; a line break is the Enter key. */
  public static void RealType(string text) {
    foreach (var ch in text) {
      if (ch == '\r') continue;
      if (ch == '\n') { RealKey(0x0D, new int[0], 0); continue; }
      KeyEvent(0, ch, 0x0004); KeyEvent(0, ch, 0x0004 | 0x0002); Thread.Sleep(8);
    }
  }
  /** A key with its scan code too: games read the keyboard by scan code. */
  public static void RealKey(int vk, int[] modifiers, int hold) {
    foreach (var m in modifiers) KeyEvent((ushort)m, (ushort)MapVirtualKey((uint)m, 0), 0);
    KeyEvent((ushort)vk, (ushort)MapVirtualKey((uint)vk, 0), 0); Thread.Sleep(hold > 0 ? hold : 60);
    KeyEvent((ushort)vk, (ushort)MapVirtualKey((uint)vk, 0), 0x0002);
    for (int i = modifiers.Length - 1; i >= 0; i--) KeyEvent((ushort)modifiers[i], (ushort)MapVirtualKey((uint)modifiers[i], 0), 0x0002);
  }
  public static void RealScroll(int x, int y, int up, int right) {
    Aware();
    MouseAt(x, y); Thread.Sleep(60);
    if (up != 0) { var input = new INPUT { type = 0 }; input.u.mouse = new MOUSEINPUT { data = (uint)(up * 120), flags = 0x0800 }; Send(input); }
    if (right != 0) { var input = new INPUT { type = 0 }; input.u.mouse = new MOUSEINPUT { data = (uint)(right * 120), flags = 0x1000 }; Send(input); }
  }

  public static long[] Cursor() { POINT p; GetCursorPos(out p); return new long[] { p.X, p.Y }; }

  static AutomationElement Child(AutomationElement under, string className) {
    return under == null ? null : under.FindFirst(TreeScope.Children, new PropertyCondition(AutomationElement.ClassNameProperty, className));
  }
  /** On the taskbar only notification icons count: a taskbar button such as "WeChat - 1 running window" cannot be invoked. */
  static AutomationElement Icon(AutomationElement area, string name, bool notifyOnly) {
    if (area == null) return null;
    foreach (AutomationElement button in area.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button))) {
      if (notifyOnly && button.Current.AutomationId != "NotifyItemIcon") continue;
      var label = (button.Current.Name ?? "").Trim();
      if (label.StartsWith(name, StringComparison.OrdinalIgnoreCase)) return button;
    }
    return null;
  }
  static void Invoke(AutomationElement element) { ((InvokePattern)element.GetCurrentPattern(InvokePattern.Pattern)).Invoke(); }

  /**
   * Clicks a program's notification-area icon through UI Automation, which is how a program closed to the tray is
   * brought back as itself; showing its hidden window from outside leaves one that takes no input. Looks in the
   * visible icons, then in the hidden-icons flyout. Returns "missing", or "opened" once the click is made.
   */
  public static string Tray(string name) {
    var root = AutomationElement.RootElement;
    var bar = Child(root, "Shell_TrayWnd");
    var icon = Icon(bar, name, true);
    if (icon == null) {
      var flyout = Child(root, "TopLevelWindowForOverflowXamlIsland");
      if (flyout == null || flyout.Current.IsOffscreen) {
        // The hidden-icons chevron shares its id with the input indicator, but comes first; its name is localized.
        var chevron = bar == null ? null : bar.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "SystemTrayIcon"));
        if (chevron == null) return "missing";
        Invoke(chevron);
        Thread.Sleep(600);
        flyout = Child(root, "TopLevelWindowForOverflowXamlIsland");
      }
      icon = Icon(flyout, name, false);
    }
    if (icon == null) return "missing";
    Invoke(icon);
    return "opened";
  }
}

/**
 * The interface elements of one window through UI Automation, read only: buttons, boxes and lines of text with their
 * places on the screen, so the agent can name what to act on instead of guessing from pixels. The whole tree comes
 * from one FindAll on a worker thread, so a window that answers slowly holds the helper no longer than the budget;
 * Chromium builds its tree only once something asks, so an empty answer is asked again. Each snapshot is kept under
 * an id with its elements' runtime ids, which is how a later step finds an element again.
 */
public static class Tree {
  const int KEEP = 8;
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);

  class Found {
    public AutomationElement element; public ControlType type; public string name; public TreeRect rect; public int[] runtimeId; public string automationId;
    public bool offscreen, enabled, password, invoke, toggle, select, expand, edit; public string value;
    public bool Interactive { get { return (enabled && (invoke || toggle || select || expand || edit)) || Listed(type); } }
    public string Actions {
      get {
        var acts = new List<string>();
        if (invoke) acts.Add("Invoke"); if (toggle) acts.Add("Toggle"); if (select) acts.Add("Select"); if (expand) acts.Add("Expand"); if (edit) acts.Add("Value");
        return string.Join(",", acts.ToArray());
      }
    }
  }

  /** The walk, on its own MTA thread since UI Automation is best called from one; the caller takes the lists under `gate` when the budget runs out. */
  class Walk {
    public object gate = new object();
    public ManualResetEventSlim done = new ManualResetEventSlim(false);
    public List<Found> shown = new List<Found>(), hidden = new List<Found>(), text = new List<Found>();
    public Stopwatch clock = Stopwatch.StartNew();
    public int scanned; public bool walked, cut; public Exception error;
    public IntPtr window; public int maxNodes, budget, timeoutMs;
    public Walk(IntPtr window, int maxNodes, int budget, int timeoutMs) { this.window = window; this.maxNodes = maxNodes; this.budget = budget; this.timeoutMs = timeoutMs; }

    public void Run() {
      try {
        using (Request().Activate()) {
          var root = AutomationElement.FromHandle(window);
          var all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
          if (all.Count == 0) { Thread.Sleep(300); all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition); }
          if (all.Count == 0) {
            Levelled(root);
          } else {
            for (int i = 0; i < all.Count; i++) {
              if (i >= maxNodes) { cut = true; break; }
              lock (gate) { scanned = i + 1; }
              Add(Describe(all[i]));
            }
          }
          lock (gate) { walked = true; }
          // What an editable box holds is read last and only for what is listed: it is a call per box, and never a password's.
          var listed = new List<Found>();
          lock (gate) { listed.AddRange(shown); listed.AddRange(hidden); listed.AddRange(text); }
          if (listed.Count > budget) listed.RemoveRange(budget, listed.Count - budget);
          foreach (var found in listed) {
            if (clock.ElapsedMilliseconds >= timeoutMs) break;
            if (found.edit && !found.password) found.value = ReadValue(found.element, 60);
          }
        }
      } catch (Exception e) { error = e; }
      finally { done.Set(); }
    }

    void Add(Found found) { if (found == null) return; lock (gate) { (found.Interactive ? (found.offscreen ? hidden : shown) : text).Add(found); } }

    /** Breadth-first through the control view, for a window that answers navigation but not Find. */
    void Levelled(AutomationElement root) {
      var walker = TreeWalker.ControlViewWalker;
      var queue = new Queue<AutomationElement>(); queue.Enqueue(root);
      while (queue.Count > 0) {
        var element = queue.Dequeue();
        var child = walker.GetFirstChild(element);
        while (child != null) {
          if (scanned >= maxNodes) { cut = true; return; }
          lock (gate) { scanned++; }
          Add(Describe(child));
          queue.Enqueue(child);
          child = walker.GetNextSibling(child);
        }
      }
    }
  }

  /** A kept snapshot: what it was of, and for every listed element the id UI Automation gave it and where it was, in screen pixels. */
  class Entry { public TreeKept meta; public Dictionary<int, int[]> ids; public Dictionary<int, int[]> rects; }
  static object gate = new object();
  static int counter;
  static Dictionary<string, Entry> kept = new Dictionary<string, Entry>();
  static List<string> order = new List<string>();

  /**
   * The elements of window `hwnd`: up to `timeoutMs` of walking over `maxNodes` nodes, listing at most `budget` of them, what can be
   * acted on first (on the screen, then off it), then lines of text. `rect` is the client area, the extent of a screenshot, in screen
   * pixels; every element's rect is in screen pixels too.
   */
  public static TreeSnap Snapshot(long hwnd, int budget, int maxNodes, int timeoutMs) {
    var window = new IntPtr(hwnd);
    if (!IsWindow(window)) throw new Exception("window " + hwnd + " is gone");
    if (budget < 1) budget = 1;
    if (maxNodes < 1) maxNodes = 1;
    if (timeoutMs < 1) timeoutMs = 1;
    uint pid; GetWindowThreadProcessId(window, out pid);
    var text = new StringBuilder(512); GetWindowText(window, text, 512);
    RECT c, f; POINT at = new POINT();
    GetClientRect(window, out c); ClientToScreen(window, ref at); GetWindowRect(window, out f);
    var walk = new Walk(window, maxNodes, budget, timeoutMs);
    var thread = new Thread(walk.Run) { IsBackground = true };
    thread.SetApartmentState(ApartmentState.MTA);
    thread.Start();
    walk.done.Wait(Math.Max(0, timeoutMs - (int)walk.clock.ElapsedMilliseconds));
    var listed = new List<Found>();
    bool walked, cut;
    lock (walk.gate) {
      listed.AddRange(walk.shown); listed.AddRange(walk.hidden); listed.AddRange(walk.text);
      walked = walk.walked; cut = walk.cut;
    }
    if (walk.done.IsSet && walk.error != null) throw new Exception("snapshot: " + walk.error.GetType().Name + ": " + walk.error.Message + " at " + Frame(walk.error));
    var snap = new TreeSnap {
      snapshot = "", hwnd = hwnd, pid = pid, title = text.ToString(),
      rect = new TreeRect { x = at.X, y = at.Y, w = c.R, h = c.B }, frame = new TreeRect { x = f.L, y = f.T, w = f.R - f.L, h = f.B - f.T },
      scanned = walk.scanned, found = listed.Count, truncated = !walked || cut || listed.Count > budget, elements = new TreeNode[0]
    };
    if (listed.Count > budget) listed.RemoveRange(budget, listed.Count - budget);
    var nodes = new List<TreeNode>();
    for (int i = 0; i < listed.Count; i++) {
      var hit = listed[i];
      nodes.Add(new TreeNode {
        n = i + 1, role = hit.type.ProgrammaticName.Replace("ControlType.", ""), name = hit.name, value = hit.value, rect = hit.rect, actions = hit.Actions,
        password = hit.password, offscreen = hit.offscreen, enabled = hit.enabled, runtimeId = hit.runtimeId, automationId = hit.automationId
      });
    }
    snap.elements = nodes.ToArray();
    lock (gate) { snap.snapshot = "s" + (++counter); }
    Remember(snap);
    return snap;
  }

  /** The snapshots still kept, oldest first: their ids and what they were of, without the content. */
  public static TreeKept[] Registry() {
    lock (gate) { var list = new List<TreeKept>(); foreach (var id in order) list.Add(kept[id].meta); return list.ToArray(); }
  }

  static void Remember(TreeSnap snap) {
    lock (gate) {
      var entry = new Entry {
        meta = new TreeKept { id = snap.snapshot, hwnd = snap.hwnd, pid = snap.pid, title = snap.title, createdAt = DateTime.UtcNow.ToString("o"), elements = snap.elements.Length },
        ids = new Dictionary<int, int[]>(), rects = new Dictionary<int, int[]>()
      };
      foreach (var node in snap.elements) if (node.runtimeId != null) {
        entry.ids[node.n] = node.runtimeId;
        entry.rects[node.n] = new[] { node.rect.x, node.rect.y, node.rect.w, node.rect.h };
      }
      kept[snap.snapshot] = entry; order.Add(snap.snapshot);
      while (order.Count > KEEP) { kept.Remove(order[0]); order.RemoveAt(0); }
    }
  }

  static Entry Kept(string snapshotId) {
    lock (gate) { Entry entry; if (!string.IsNullOrEmpty(snapshotId) && kept.TryGetValue(snapshotId, out entry)) return entry; }
    throw new Exception("STALE_SNAPSHOT: " + snapshotId + " is not kept (only the last " + KEEP + " snapshots are); snapshot again");
  }

  /** The lookup of one element by the id UI Automation gave it, on its own MTA thread as the walk is: a busy window may take a moment to answer, so the caller waits a bounded time. */
  class Seek {
    public ManualResetEventSlim done = new ManualResetEventSlim(false);
    public AutomationElement element; public Exception error;
    public IntPtr window; public int[] runtimeId; public int tries;
    public Seek(IntPtr window, int[] runtimeId, int tries) { this.window = window; this.runtimeId = runtimeId; this.tries = tries; }
    public void Run() {
      try {
        using (Request().Activate()) {
          var root = AutomationElement.FromHandle(window);
          var condition = new PropertyCondition(AutomationElement.RuntimeIdProperty, runtimeId);
          for (var i = 0; i < tries; i++) {
            element = root.FindFirst(TreeScope.Descendants, condition);
            if (element != null) break;
            if (i + 1 < tries) Thread.Sleep(100);
          }
        }
      } catch (Exception e) { error = e; }
      finally { done.Set(); }
    }
  }

  /** One pattern call, on its own MTA thread: a provider may block in Invoke for as long as what it opened (a menu, a dialog) is up, and the caller must not wait for that. */
  class Act {
    public ManualResetEventSlim done = new ManualResetEventSlim(false);
    public AutomationElement element; public string pattern; public Exception error;
    public Act(AutomationElement element) { this.element = element; }
    public void Run() {
      try {
        if (Flag(element, AutomationElement.IsInvokePatternAvailableProperty)) { ((InvokePattern)element.GetCurrentPattern(InvokePattern.Pattern)).Invoke(); pattern = "Invoke"; }
        else if (Flag(element, AutomationElement.IsTogglePatternAvailableProperty)) { ((TogglePattern)element.GetCurrentPattern(TogglePattern.Pattern)).Toggle(); pattern = "Toggle"; }
        else if (Flag(element, AutomationElement.IsSelectionItemPatternAvailableProperty)) { ((SelectionItemPattern)element.GetCurrentPattern(SelectionItemPattern.Pattern)).Select(); pattern = "Select"; }
        else if (Flag(element, AutomationElement.IsExpandCollapsePatternAvailableProperty)) { ((ExpandCollapsePattern)element.GetCurrentPattern(ExpandCollapsePattern.Pattern)).Expand(); pattern = "Expand"; }
      } catch (Exception e) { error = e; }
      finally { done.Set(); }
    }
  }

  class Spot { public TreeHit hit; public AutomationElement element; }

  /**
   * Element `n` of a kept snapshot, found again by its UI Automation id: where it is now, in the client area as in the snapshot, and
   * whether it moved 4 px or more since. `found` is false when the element is gone, which the agent reads as a stale reference.
   */
  static Spot Locate(TreeKept meta, int n, int[] runtimeId, int[] was, int timeoutMs) {
    var gone = new TreeHit { found = false, snapshot = meta.id, n = n, hwnd = meta.hwnd, why = "gone" };
    var window = new IntPtr(meta.hwnd);
    if (!IsWindow(window)) return new Spot { hit = gone };
    if (timeoutMs < 1) timeoutMs = 1000;
    var seek = new Seek(window, runtimeId, 3);
    var thread = new Thread(seek.Run) { IsBackground = true };
    thread.SetApartmentState(ApartmentState.MTA);
    thread.Start();
    seek.done.Wait(timeoutMs);
    if (!seek.done.IsSet) throw new Exception("resolve: timed out after " + timeoutMs + " ms");
    if (seek.error != null) throw new Exception("resolve: " + seek.error.GetType().Name + ": " + seek.error.Message + " at " + Frame(seek.error));
    if (seek.element == null) return new Spot { hit = gone };
    var found = Describe(seek.element);
    if (found == null) return new Spot { hit = gone };
    RECT c; POINT at = new POINT();
    GetClientRect(window, out c); ClientToScreen(window, ref at);
    var hit = new TreeHit {
      found = true, snapshot = meta.id, n = n, hwnd = meta.hwnd, role = found.type.ProgrammaticName.Replace("ControlType.", ""), name = found.name,
      rect = new TreeRect { x = found.rect.x - at.X, y = found.rect.y - at.Y, w = found.rect.w, h = found.rect.h },
      origin = new TreeRect { x = at.X, y = at.Y, w = c.R, h = c.B },
      offscreen = found.offscreen, enabled = found.enabled, password = found.password, actions = found.Actions,
      moved = was != null && (Math.Abs(was[0] - found.rect.x) >= 4 || Math.Abs(was[1] - found.rect.y) >= 4)
    };
    return new Spot { hit = hit, element = seek.element };
  }

  /** Element `n` of kept snapshot `snapshotId` as it is now, for a click at its place; an unknown snapshot is an error, since nothing can be looked up at all. */
  public static TreeHit Resolve(string snapshotId, int n, int timeoutMs) {
    var entry = Kept(snapshotId);
    int[] runtimeId, was;
    lock (gate) {
      if (!entry.ids.TryGetValue(n, out runtimeId)) return new TreeHit { found = false, why = "missing", snapshot = snapshotId, n = n, hwnd = entry.meta.hwnd };
      entry.rects.TryGetValue(n, out was);
    }
    return Locate(entry.meta, n, runtimeId, was, timeoutMs).hit;
  }

  /**
   * Element `n` of kept snapshot `snapshotId`, acted on through UI Automation itself where it offers a pattern: Invoke, else Toggle,
   * else Select, else Expand. No input is sent and the window need not be in front. Nothing is done on a password box, or on what is
   * disabled or off the screen; `delivery` is null when no pattern was used, so that the caller goes on to click it. `pending` says the
   * provider was still busy when the time ran out, which happens when what it opened is still up: the action was delivered all the same.
   */
  public static TreeAct InvokePatternFirst(string snapshotId, int n, int timeoutMs) {
    var entry = Kept(snapshotId);
    int[] runtimeId, was;
    lock (gate) {
      if (!entry.ids.TryGetValue(n, out runtimeId)) return new TreeAct { found = false, why = "missing" };
      entry.rects.TryGetValue(n, out was);
    }
    var spot = Locate(entry.meta, n, runtimeId, was, timeoutMs);
    if (!spot.hit.found) return new TreeAct { found = false, why = spot.hit.why };
    if (spot.hit.password) throw new Exception("refusing: #" + n + " is a password box");
    if (!spot.hit.enabled) throw new Exception("refusing: #" + n + " is disabled");
    if (spot.hit.offscreen) throw new Exception("refusing: #" + n + " is off the screen");
    if (timeoutMs < 1) timeoutMs = 2000;
    var act = new Act(spot.element);
    var thread = new Thread(act.Run) { IsBackground = true };
    thread.SetApartmentState(ApartmentState.MTA);
    thread.Start();
    act.done.Wait(timeoutMs);
    if (!act.done.IsSet) return new TreeAct { delivery = "uia", pending = true, found = true };
    if (act.error != null) return new TreeAct { found = true, error = act.error.GetType().Name + ": " + act.error.Message };
    return new TreeAct { delivery = act.pattern == null ? null : "uia", pattern = act.pattern, found = true };
  }

  /** Everything an element is read by, fetched with the walk itself so that no second call per element is needed. */
  static CacheRequest Request() {
    var request = new CacheRequest();
    request.TreeScope = TreeScope.Element;
    foreach (var property in new AutomationProperty[] {
      AutomationElement.NameProperty, AutomationElement.ControlTypeProperty, AutomationElement.BoundingRectangleProperty, AutomationElement.IsEnabledProperty,
      AutomationElement.IsOffscreenProperty, AutomationElement.IsPasswordProperty, AutomationElement.RuntimeIdProperty, AutomationElement.AutomationIdProperty,
      AutomationElement.IsInvokePatternAvailableProperty, AutomationElement.IsTogglePatternAvailableProperty, AutomationElement.IsSelectionItemPatternAvailableProperty,
      AutomationElement.IsExpandCollapsePatternAvailableProperty, AutomationElement.IsValuePatternAvailableProperty }) request.Add(property);
    return request;
  }

  static bool Listed(ControlType type) {
    if (type == null) return false;
    return type == ControlType.Button || type == ControlType.Hyperlink || type == ControlType.MenuItem || type == ControlType.ListItem
      || type == ControlType.CheckBox || type == ControlType.RadioButton || type == ControlType.ComboBox || type == ControlType.TabItem
      || type == ControlType.Edit || type == ControlType.TreeItem || type == ControlType.DataItem || type == ControlType.Document
      || type == ControlType.ToolBar || type == ControlType.Slider || type == ControlType.Spinner;
  }
  static bool Flag(AutomationElement element, AutomationProperty property) { object value = element.GetCachedPropertyValue(property, false); return value is bool && (bool)value; }
  /** The id UI Automation hands an element for as long as it lives; it has no typed cached accessor, so it is fetched by its property. */
  static int[] Runtime(AutomationElement element) {
    try { var id = element.GetCachedPropertyValue(AutomationElement.RuntimeIdProperty, false) as int[]; if (id != null) return id; } catch (Exception) { }
    try { return element.GetRuntimeId(); } catch (Exception) { return null; }
  }
  static string Squash(string text) { return text == null ? "" : System.Text.RegularExpressions.Regex.Replace(text, @"\s+", " ").Trim(); }
  /** Where in this class an exception was raised, by its first stack frame: which method, for the agent's and our own reading. */
  static string Frame(Exception error) {
    if (error == null || error.StackTrace == null) return "?";
    foreach (var line in error.StackTrace.Split('\n')) {
      var at = line.IndexOf(" in Tree+");
      if (at < 0) at = line.IndexOf(" in Tree.");
      if (at > 0) { var start = line.IndexOf("at ") + 3; return line.Substring(start, at - start).Trim(); }
    }
    return error.StackTrace.Split('\n')[0].Trim();
  }
  /** Name and value are clipped to one short line; the file is read as ASCII by Windows PowerShell, so no ellipsis here. */
  static string Clip(string text, int max) { return text.Length <= max ? text : text.Substring(0, max - 3) + "..."; }

  /** One element as it is listed, or nothing when it has no place on the screen or is neither anything to act on nor text. */
  static Found Describe(AutomationElement element) {
    try {
      var place = element.Cached.BoundingRectangle;
      if (place.IsEmpty || double.IsNaN(place.Left) || double.IsInfinity(place.Left) || place.Width <= 0 || place.Height <= 0) return null;
      var found = new Found();
      found.element = element; found.type = element.Cached.ControlType ?? ControlType.Custom; found.name = Clip(Squash(element.Cached.Name), 80);
      found.rect = new TreeRect { x = (int)Math.Round(place.Left), y = (int)Math.Round(place.Top), w = (int)Math.Round(place.Width), h = (int)Math.Round(place.Height) };
      found.offscreen = element.Cached.IsOffscreen; found.enabled = element.Cached.IsEnabled; found.password = element.Cached.IsPassword;
      found.runtimeId = Runtime(element); found.automationId = element.Cached.AutomationId;
      found.invoke = Flag(element, AutomationElement.IsInvokePatternAvailableProperty); found.toggle = Flag(element, AutomationElement.IsTogglePatternAvailableProperty);
      found.select = Flag(element, AutomationElement.IsSelectionItemPatternAvailableProperty); found.expand = Flag(element, AutomationElement.IsExpandCollapsePatternAvailableProperty);
      found.edit = Flag(element, AutomationElement.IsValuePatternAvailableProperty);
      if (!found.Interactive && found.type != ControlType.Text) return null;
      return found;
    } catch (ElementNotAvailableException) { return null; } catch (InvalidOperationException) { return null; }
  }

  /** What an editable box holds; nothing when it cannot be read, which a box that went away or refuses cannot. */
  static string ReadValue(AutomationElement element, int max) {
    try {
      var pattern = element.GetCurrentPattern(ValuePattern.Pattern) as ValuePattern;
      if (pattern == null) return null;
      return Clip(Squash(pattern.Current.Value), max);
    } catch (Exception) { return null; }
  }
}

/** The watch for the user taking the computer back while the agent works (ops takeover, takeoverStatus, takeoverReset). */
public static class Takeover {
  /**
   * A thread of its own holds two low-level hooks, which see every mouse and key event on the system before any window
   * does. An event a program sent carries the injected flag; in foreground mode that is the agent's own SendInput, never
   * the user, so those are only counted. What the user did since arming is counted, and arming starts the count over.
   * Each event's cost inside the hook is timed and the last thousand kept, since a slow hook is dropped by the system.
   * Without the hooks (the thread got no message pump, or Windows would not allow it) the system's last-input time is
   * read instead; that time moves for the agent's own injected input too, so in that mode an input counts as the user's
   * only when it came after arming and more than 300 ms after the agent's last injection (marked by Injected). Its kind
   * is then guessed from whether the cursor moved since arming.
   */
  const int WH_KEYBOARD_LL = 13, WH_MOUSE_LL = 14, Kept = 1000;
  const uint LLKHF_INJECTED = 0x10, LLMHF_INJECTED = 0x01;
  public const int OwnGraceMs = 300;

  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public POINT pt; }
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize, dwTime; }
  delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);

  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hook);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hwnd, uint min, uint max);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr DispatchMessage(ref MSG msg);
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT point);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);

  public class HookInfo { public bool installed { get; set; } public string mode { get; set; } public long events { get; set; } public long ignored { get; set; } public double avgMicros { get; set; } public double maxMicros { get; set; } }
  public class ArmInfo { public bool armed { get; set; } public long since { get; set; } public long userInputCount { get; set; } public string lastKind { get; set; } public long lastUserInputAt { get; set; } public HookInfo hook { get; set; } }
  public class StatusInfo { public bool armed { get; set; } public bool tookOver { get; set; } public long userInputCount { get; set; } public string lastKind { get; set; } public long msAgo { get; set; } }

  static readonly object gate = new object();
  static readonly ManualResetEvent ready = new ManualResetEvent(false);
  static readonly long[] costs = new long[Kept];
  static HookProc keyboardProc, mouseProc;
  static IntPtr keyboard, mouse;
  static bool installed, tried, armed, seen;
  static int since, lastAt, ownAt, ownX, ownY, head, kept;
  static long count, events, ignored;
  static string lastKind;

  static void Watch() {
    keyboard = SetWindowsHookEx(WH_KEYBOARD_LL, keyboardProc, GetModuleHandle(null), 0);
    mouse = SetWindowsHookEx(WH_MOUSE_LL, mouseProc, GetModuleHandle(null), 0);
    lock (gate) { installed = keyboard != IntPtr.Zero && mouse != IntPtr.Zero; ready.Set(); }
    if (!installed) return;
    // The hooks are called from this thread while it fetches messages, so it pumps until the process ends.
    MSG msg;
    while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) { TranslateMessage(ref msg); DispatchMessage(ref msg); }
    if (keyboard != IntPtr.Zero) UnhookWindowsHookEx(keyboard);
    if (mouse != IntPtr.Zero) UnhookWindowsHookEx(mouse);
    lock (gate) { keyboard = IntPtr.Zero; mouse = IntPtr.Zero; installed = false; }
  }

  static void EnsureHook() {
    lock (gate) { if (tried) return; tried = true; }
    keyboardProc = OnKey; mouseProc = OnMouse;
    var thread = new Thread(Watch) { IsBackground = true, Name = "takeover" };
    thread.Start();
    ready.WaitOne(5000);
  }

  static IntPtr OnKey(int code, IntPtr w, IntPtr l) {
    if (code < 0) return CallNextHookEx(keyboard, code, w, l);
    long start = Stopwatch.GetTimestamp();
    lock (gate) {
      events++;
      // KBDLLHOOKSTRUCT.flags sits at offset 8; LLKHF_INJECTED means a program sent it, which here is the agent.
      if (((uint)Marshal.ReadInt32(l, 8) & LLKHF_INJECTED) != 0) ignored++; else User("keyboard");
      Cost(start);
    }
    return CallNextHookEx(keyboard, code, w, l);
  }

  static IntPtr OnMouse(int code, IntPtr w, IntPtr l) {
    if (code < 0) return CallNextHookEx(mouse, code, w, l);
    long start = Stopwatch.GetTimestamp();
    lock (gate) {
      events++;
      // MSLLHOOKSTRUCT.flags sits at offset 12, after the point and the wheel data; LLMHF_INJECTED is the same story.
      if (((uint)Marshal.ReadInt32(l, 12) & LLMHF_INJECTED) != 0) ignored++; else User("mouse");
      Cost(start);
    }
    return CallNextHookEx(mouse, code, w, l);
  }

  static void User(string kind) {
    lastAt = Environment.TickCount; seen = true; lastKind = kind;
    if (armed) count++;
  }

  static void Cost(long start) {
    costs[head] = Stopwatch.GetTimestamp() - start;
    head = (head + 1) % Kept; if (kept < Kept) kept++;
  }

  static HookInfo Hooked() {
    var hook = new HookInfo { installed = installed, mode = installed ? "hook" : "poll", events = events, ignored = ignored };
    long sum = 0, top = 0;
    for (int i = 0; i < kept; i++) { var cost = costs[i]; sum += cost; if (cost > top) top = cost; }
    double micros = (double)Stopwatch.Frequency / 1000000.0;
    if (kept > 0) { hook.avgMicros = Math.Round(sum / micros / kept, 2); hook.maxMicros = Math.Round(top / micros, 2); }
    return hook;
  }

  /** Arms or disarms; arming starts the count of the user's input over, from now. */
  public static ArmInfo Arm(bool on) {
    EnsureHook();
    lock (gate) {
      armed = on; since = Environment.TickCount; count = 0;
      POINT point; GetCursorPos(out point);
      if (on) { ownX = point.X; ownY = point.Y; } else { seen = false; lastAt = 0; lastKind = null; }
      return new ArmInfo { armed = armed, since = since, userInputCount = 0, lastKind = lastKind, lastUserInputAt = seen ? lastAt : 0, hook = Hooked() };
    }
  }

  /** Disarms and forgets what was seen; the next arming starts clean. */
  public static ArmInfo Reset() { return Arm(false); }

  /** Whether the user touched mouse or keyboard since arming, and how long ago. */
  public static StatusInfo Status() {
    lock (gate) {
      int now = Environment.TickCount;
      var status = new StatusInfo { armed = armed, userInputCount = count, lastKind = lastKind, msAgo = -1 };
      if (installed) {
        if (armed && count > 0) { status.tookOver = true; status.msAgo = now - lastAt; }
        return status;
      }
      // No hooks: the system's last input, which the agent's own injected input moves as well.
      var info = new LASTINPUTINFO { cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO)) };
      if (!armed || !GetLastInputInfo(ref info)) return status;
      int last = (int)info.dwTime;
      if (last - since <= 0 || (ownAt != 0 && last - ownAt <= OwnGraceMs)) return status;
      status.tookOver = true; status.userInputCount = 1; status.msAgo = now - last;
      POINT point; GetCursorPos(out point);
      status.lastKind = point.X != ownX || point.Y != ownY ? "mouse" : "keyboard";
      return status;
    }
  }

  /** Called by every injection the agent makes, so the fallback can tell its own input from the user's. */
  public static void Injected() {
    lock (gate) { ownAt = Environment.TickCount; POINT point; GetCursorPos(out point); ownX = point.X; ownY = point.Y; }
  }
}
'@

[Desk]::Aware()
$utf8 = New-Object System.Text.UTF8Encoding $false
if ($Pipe) {
  # Foreground mode: started as administrator through UAC, which leaves no stdin or stdout shared with the plugin, so it
  # dials back to the pipe the plugin opened and says the key the plugin gave it before anything else. The pipe closing ends it.
  $stream = New-Object System.IO.Pipes.NamedPipeClientStream('.', $Pipe, [System.IO.Pipes.PipeDirection]::InOut)
  $stream.Connect(15000)
  $reader = New-Object System.IO.StreamReader($stream, $utf8)
  $writer = New-Object System.IO.StreamWriter($stream, $utf8)
  $writer.AutoFlush = $true
  $writer.WriteLine((@{ hello = $Key } | ConvertTo-Json -Compress))
} else {
  $reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
  $writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
  $writer.AutoFlush = $true
}

# The notification listener is loaded on first use: a machine without it still gets every other operation.
$listener = $null
$asTask = $null
function Await($operation, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  if (-not $task.Wait(15000)) { throw 'a Windows Runtime call did not answer in time' }
  return $task.Result
}
function Notifications {
  if ($null -eq $script:listener) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $null = [Windows.UI.Notifications.NotificationKinds, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
    $script:listener = [Windows.UI.Notifications.Management.UserNotificationListener]::Current
  }
  $status = "$($script:listener.GetAccessStatus())"
  if ($status -eq 'Unspecified') { $status = "$(Await ($script:listener.RequestAccessAsync()) ([Windows.UI.Notifications.Management.UserNotificationListenerAccessStatus]))" }
  if ($status -ne 'Allowed') { throw 'notification access denied' }
  $posted = Await ($script:listener.GetNotificationsAsync([Windows.UI.Notifications.NotificationKinds]::Toast)) ([System.Collections.Generic.IReadOnlyList[Windows.UI.Notifications.UserNotification]])
  $list = foreach ($one in $posted) {
    $app = ''; $appId = ''; $texts = @()
    # A sender that has been uninstalled has no AppInfo; a notification without the generic template has no text.
    try { $appId = [string]$one.AppInfo.AppUserModelId; $app = [string]$one.AppInfo.DisplayInfo.DisplayName } catch { }
    try { $binding = $one.Notification.Visual.GetBinding('ToastGeneric'); if ($binding) { $texts = @($binding.GetTextElements() | ForEach-Object { [string]$_.Text }) } } catch { }
    @{ id = [long]$one.Id; app = $app; appId = $appId; at = $one.CreationTime.UtcDateTime.ToString('o'); texts = @($texts) }
  }
  return @{ notifications = @($list) }
}

# Text on a picture, read by Windows' own recognizer (Windows Runtime): loaded on first use like the notification
# listener, so a machine without the engine still gets every other picture. Chinese is asked for when Windows has
# it, else the user's own languages; the original pixels are what it reads, so what it finds is in original pixels.
$ocrLoaded = $false
$ocrEngine = $null
function OcrInit {
  if ($script:ocrLoaded) { return }
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime]
  $null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
  $null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
  $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
  # The languages Windows can read here; zh-Hans when it is among them, else whatever the user writes in.
  $languages = @([Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages | ForEach-Object { $_.LanguageTag })
  $engine = $null
  if ($languages -contains 'zh-Hans') { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage([Windows.Globalization.Language]::new('zh-Hans')) }
  if ($null -eq $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }
  if ($null -eq $engine) { throw "no OCR language on this machine (has: $($languages -join ', '))" }
  $script:ocrEngine = $engine
  $script:ocrLanguages = $languages
  $script:ocrLoaded = $true
}
function OcrLines($file) {
  OcrInit
  $stream = $null
  try {
    $storage = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($file)) ([Windows.Storage.StorageFile])
    $stream = Await ($storage.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $result = Await ($script:ocrEngine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    $lines = foreach ($line in $result.Lines) {
      # The line's box is the spread of its words; what is told is the center of it, in original pixels.
      $left = [double]::MaxValue; $top = [double]::MaxValue; $right = [double]::MinValue; $bottom = [double]::MinValue
      foreach ($word in $line.Words) { $r = $word.BoundingRect; if ($r.X -lt $left) { $left = $r.X }; if ($r.Y -lt $top) { $top = $r.Y }; if (($r.X + $r.Width) -gt $right) { $right = $r.X + $r.Width }; if (($r.Y + $r.Height) -gt $bottom) { $bottom = $r.Y + $r.Height } }
      if ($right -lt $left) { continue }
      @{ text = [string]$line.Text; cx = [int](($left + $right) / 2); cy = [int](($top + $bottom) / 2) }
    }
    return @{ lines = @($lines); language = $script:ocrEngine.RecognizerLanguage.LanguageTag }
  } finally { if ($null -ne $stream) { $stream.Dispose() } }
}

# What the user sees while the agent works: a capsule at the top of the screen and a soft glow around the window the agent
# is on, and a way to stop it (Esc twice, or the capsule's button). Loaded on first use, like the notification
# listener, so a machine where it cannot be drawn still has every other operation. Its words come from the caller:
# this file has no byte-order mark, and Windows PowerShell would misread any that were written here.
$signLoaded = $false
function Sign($a) {
  if (-not $script:signLoaded) {
    Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public static class Sign {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct SIZE { public int W, H; }
  [StructLayout(LayoutKind.Sequential, Pack = 1)] struct BLEND { public byte Op, Flags, Alpha, Format; }
  delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetWindowLongPtr(IntPtr h, int index, IntPtr value);
  [DllImport("user32.dll")] static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr o);
  [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h, uint affinity);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int ht, uint flags);
  [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr h, IntPtr dst, ref POINT at, ref SIZE size, IntPtr src, ref POINT from, int key, ref BLEND blend, int flags);

  /**
   * A window drawn from a picture with its own transparency, so edges and shadows are smooth. It never takes the focus
   * and is in neither the taskbar nor Alt+Tab; `Through` lets every click fall to what is under it.
   */
  class Layer : Form {
    public bool Through;
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var p = base.CreateParams; p.ExStyle |= 0x80000 | 0x08000000 | 0x80 | (Through ? 0x20 : 0); return p; }
    }
    protected override void OnPaint(PaintEventArgs e) { }
    protected override void OnPaintBackground(PaintEventArgs e) { }
    public void Put(Bitmap picture, Point at) {
      IntPtr screen = GetDC(IntPtr.Zero), memory = CreateCompatibleDC(screen), bits = picture.GetHbitmap(Color.FromArgb(0)), old = SelectObject(memory, bits);
      try {
        var size = new SIZE { W = picture.Width, H = picture.Height };
        var source = new POINT(); var where = new POINT { X = at.X, Y = at.Y };
        var blend = new BLEND { Op = 0, Flags = 0, Alpha = 255, Format = 1 };
        UpdateLayeredWindow(Handle, screen, ref where, ref size, memory, ref source, 0, ref blend, 2);
      } finally { SelectObject(memory, old); DeleteObject(bits); DeleteDC(memory); ReleaseDC(IntPtr.Zero, screen); }
    }
  }

  /** The helper's stdout, shared with the request loop: a line is written whole, under this object's lock. */
  public static StreamWriter Out;
  static readonly Color Blue = Color.FromArgb(64, 140, 255);
  static readonly ManualResetEvent ready = new ManualResetEvent(false);
  static Layer capsule, glow;
  static System.Windows.Forms.Timer follow, fade, breathe;
  static HookProc hook;
  static Font strong, quiet;
  static IntPtr target = IntPtr.Zero;
  static bool active;
  static string name = "", hint = "", stopText = "", stoppedText = "";
  /** Where the button is on the capsule, for the click; empty once the agent has been stopped. */
  static Rectangle button = Rectangle.Empty;
  static Rectangle glowAt = Rectangle.Empty;
  static long lastEscape;
  static double scale = 1, phase;
  static int S(double v) { return (int)Math.Round(v * scale); }

  static void Emit(string line) { var o = Out; if (o == null) return; lock (o) { o.WriteLine(line); o.Flush(); } }

  static GraphicsPath Round(RectangleF r, float radius) {
    var path = new GraphicsPath(); float d = Math.Min(radius * 2, Math.Min(r.Width, r.Height));
    path.AddArc(r.X, r.Y, d, d, 180, 90); path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90); path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    path.CloseFigure(); return path;
  }
  static SizeF Measure(Graphics g, string text, Font font) { return text.Length == 0 ? SizeF.Empty : g.MeasureString(text, font, PointF.Empty, StringFormat.GenericTypographic); }

  /** The capsule, drawn whole: its width follows the words, so they never run under the button. */
  static void DrawCapsule() {
    int shadow = S(10), height = S(38), pad = S(16), dot = S(8), gap = S(10);
    SizeF nameSize, hintSize, stopSize;
    using (var probe = new Bitmap(1, 1)) using (var g = Graphics.FromImage(probe)) {
      g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
      nameSize = Measure(g, active ? name : stoppedText, strong); hintSize = active ? Measure(g, hint, quiet) : SizeF.Empty; stopSize = Measure(g, stopText, quiet);
    }
    int buttonWidth = active ? (int)stopSize.Width + S(24) : 0;
    int inner = pad + dot + gap + (int)Math.Ceiling(nameSize.Width) + (active ? S(12) + (int)Math.Ceiling(hintSize.Width) + S(14) + buttonWidth - S(6) : pad - S(6)) + S(6) + (active ? S(5) : 0);
    int width = inner + shadow * 2, total = height + shadow * 2;
    using (var picture = new Bitmap(width, total, PixelFormat.Format32bppPArgb))
    using (var g = Graphics.FromImage(picture)) {
      g.SmoothingMode = SmoothingMode.AntiAlias; g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
      var body = new RectangleF(shadow, shadow - S(4), inner, height);
      for (int i = shadow; i > 0; i--) using (var path = Round(new RectangleF(body.X - i, body.Y - i + S(3), body.Width + i * 2, body.Height + i * 2), height / 2f + i))
        using (var soft = new SolidBrush(Color.FromArgb((int)(26 * Math.Pow(1 - (double)i / shadow, 2)), 0, 0, 0))) g.FillPath(soft, path);
      using (var path = Round(body, height / 2f)) {
        using (var fill = new SolidBrush(Color.FromArgb(236, 24, 26, 32))) g.FillPath(fill, path);
        using (var line = new Pen(Color.FromArgb(40, 255, 255, 255), Math.Max(1, S(1)))) g.DrawPath(line, path);
      }
      float cx = body.X + pad + dot / 2f, cy = body.Y + height / 2f;
      if (active) {
        // A slow breath around the dot: something is happening, without anything flashing.
        double b = (Math.Sin(phase) + 1) / 2; float halo = dot / 2f + S(2) + (float)(b * S(4));
        using (var ring = new SolidBrush(Color.FromArgb((int)(70 * (1 - b) + 20), Blue))) g.FillEllipse(ring, cx - halo, cy - halo, halo * 2, halo * 2);
      }
      using (var core = new SolidBrush(active ? Blue : Color.FromArgb(150, 155, 165))) g.FillEllipse(core, cx - dot / 2f, cy - dot / 2f, dot, dot);
      float x = body.X + pad + dot + gap;
      using (var white = new SolidBrush(Color.FromArgb(245, 247, 250))) g.DrawString(active ? name : stoppedText, strong, white, x, cy - nameSize.Height / 2f, StringFormat.GenericTypographic);
      button = Rectangle.Empty;
      if (active) {
        x += nameSize.Width + S(12);
        using (var grey = new SolidBrush(Color.FromArgb(150, 156, 168))) g.DrawString(hint, quiet, grey, x, cy - hintSize.Height / 2f, StringFormat.GenericTypographic);
        var pill = new RectangleF(body.Right - S(5) - buttonWidth, body.Y + S(5), buttonWidth, height - S(10));
        using (var path = Round(pill, pill.Height / 2f)) using (var fill = new SolidBrush(Color.FromArgb(34, 255, 255, 255))) g.FillPath(fill, path);
        using (var white = new SolidBrush(Color.FromArgb(240, 242, 246))) g.DrawString(stopText, quiet, white, pill.X + (pill.Width - stopSize.Width) / 2f, pill.Y + (pill.Height - stopSize.Height) / 2f, StringFormat.GenericTypographic);
        button = Rectangle.Round(pill);
      }
      var screen = Screen.PrimaryScreen.WorkingArea;
      capsule.Put(picture, new Point(screen.Left + (screen.Width - width) / 2, screen.Top + S(6)));
    }
  }
  /** A soft blue glow with rounded corners just around the window; owned by it, so above it and under whatever covers it. */
  static void Follow() {
    RECT r;
    int spread = S(9);
    // No window: foreground mode, where the agent has the whole screen; the glow runs just inside its edge.
    if (active && target == IntPtr.Zero) {
      var all = Screen.PrimaryScreen.Bounds;
      r = new RECT { L = all.Left + spread, T = all.Top + spread, R = all.Right - spread, B = all.Bottom - spread };
    } else if (!active || !IsWindow(target) || !IsWindowVisible(target) || IsIconic(target) || !GetWindowRect(target, out r)) { if (glow.Visible) glow.Hide(); glowAt = Rectangle.Empty; return; }
    // A maximized window reaches past the screen and under the taskbar; the glow is kept where it can be seen.
    var area = target == IntPtr.Zero ? Screen.PrimaryScreen.Bounds : Screen.FromHandle(target).WorkingArea;
    var bounds = Rectangle.Intersect(new Rectangle(r.L - spread, r.T - spread, r.R - r.L + spread * 2, r.B - r.T + spread * 2), area);
    if (bounds.Width <= spread * 2 || bounds.Height <= spread * 2) { if (glow.Visible) glow.Hide(); glowAt = Rectangle.Empty; return; }
    if (bounds != glowAt) {
      var edge = Rectangle.Intersect(new Rectangle(r.L, r.T, r.R - r.L, r.B - r.T), area);
      using (var picture = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppPArgb))
      using (var g = Graphics.FromImage(picture)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var rim = new RectangleF(edge.X - bounds.X, edge.Y - bounds.Y, edge.Width, edge.Height);
        float radius = S(8);
        for (int i = spread; i >= 1; i--) using (var pen = new Pen(Color.FromArgb((int)(60 * Math.Pow(1 - (double)i / (spread + 1), 2)), Blue), 2))
          using (var path = Round(new RectangleF(rim.X - i, rim.Y - i, rim.Width + i * 2, rim.Height + i * 2), radius + i)) g.DrawPath(pen, path);
        using (var pen = new Pen(Color.FromArgb(230, Blue), Math.Max(2, S(2)))) using (var path = Round(rim, radius)) g.DrawPath(pen, path);
        glow.Put(picture, bounds.Location);
      }
      glowAt = bounds;
    }
    if (!glow.Visible) glow.Show();
    // A full-screen game is often always-on-top too and comes back over the sign each time the agent clicks into it:
    // while the agent is on the whole screen, the sign is put back on top, without taking the focus.
    if (target == IntPtr.Zero) { SetWindowPos(glow.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x13); SetWindowPos(capsule.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x13); }
  }
  static void Halt() {
    if (!active) return;
    active = false;
    Follow(); DrawCapsule();
    fade.Stop(); fade.Start();
    Emit("{\"event\":\"stop\"}");
  }
  /** Looks at every key press and passes it on untouched: the user's own Esc is theirs; only two in half a second stop the agent. */
  static IntPtr Keys(int code, IntPtr w, IntPtr l) {
    try {
      // LLKHF_INJECTED: a key the agent sent itself in foreground mode is not the user asking it to stop.
      if (code >= 0 && active && w.ToInt64() == 0x100 && Marshal.ReadInt32(l) == 27 && (Marshal.ReadInt32(l, 8) & 0x10) == 0) {
        long now = Environment.TickCount;
        if (lastEscape != 0 && now - lastEscape < 500) { lastEscape = 0; capsule.BeginInvoke((MethodInvoker)Halt); } else lastEscape = now;
      }
    } catch { }
    return CallNextHookEx(IntPtr.Zero, code, w, l);
  }
  static void Run() {
    try {
      SetThreadDpiAwarenessContext(new IntPtr(-4));
      scale = GetDpiForSystem() / 96.0;
      strong = new Font("Microsoft YaHei UI", (float)(14 * scale), FontStyle.Bold, GraphicsUnit.Pixel);
      quiet = new Font("Microsoft YaHei UI", (float)(12.5 * scale), FontStyle.Regular, GraphicsUnit.Pixel);
      capsule = new Layer { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, TopMost = true, ShowInTaskbar = false, Cursor = Cursors.Hand };
      capsule.MouseUp += delegate(object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left && button.Contains(e.Location)) Halt(); };
      glow = new Layer { Through = true, FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, ShowInTaskbar = false };
      var made = capsule.Handle; made = glow.Handle;
      // WDA_EXCLUDEFROMCAPTURE: the agent's screenshots of the screen do not show the sign over what the agent is looking at.
      SetWindowDisplayAffinity(capsule.Handle, 0x11); SetWindowDisplayAffinity(glow.Handle, 0x11);
      follow = new System.Windows.Forms.Timer { Interval = 150 };
      follow.Tick += delegate { try { Follow(); } catch { } };
      breathe = new System.Windows.Forms.Timer { Interval = 50 };
      breathe.Tick += delegate { if (!active) return; phase += 0.12; try { DrawCapsule(); } catch { } };
      fade = new System.Windows.Forms.Timer { Interval = 2500 };
      fade.Tick += delegate { fade.Stop(); if (!active) { capsule.Hide(); follow.Stop(); breathe.Stop(); } };
      hook = Keys;
      SetWindowsHookEx(13, hook, GetModuleHandle(null), 0);
    } finally { ready.Set(); }
    Application.Run();
  }
  static void OnUi(MethodInvoker work) {
    if (capsule == null) {
      var thread = new Thread(Run) { IsBackground = true };
      thread.SetApartmentState(ApartmentState.STA);
      thread.Start();
      ready.WaitOne(10000);
    }
    if (capsule == null || !capsule.IsHandleCreated) throw new Exception("the sign could not be drawn");
    capsule.BeginInvoke(work);
  }

  public static void Show(long hwnd, string who, string help, string stop, string stopped) {
    OnUi(delegate {
      fade.Stop();
      var next = new IntPtr(hwnd);
      if (next != target) { glow.Hide(); glowAt = Rectangle.Empty; target = next; SetWindowLongPtr(glow.Handle, -8, target); }
      // Set every time: the elevated helper's first sign is on the whole screen, which is no change from where it starts.
      glow.TopMost = target == IntPtr.Zero;
      name = who; hint = help; stopText = stop; stoppedText = stopped;
      if (!active) lastEscape = 0;
      active = true;
      DrawCapsule();
      if (!capsule.Visible) capsule.Show();
      follow.Start(); breathe.Start();
      Follow();
    });
  }
  public static void Hide() {
    if (capsule == null) return;
    OnUi(delegate { if (!active) return; active = false; Follow(); capsule.Hide(); follow.Stop(); breathe.Stop(); });
  }
}
'@
    [Sign]::Out = $writer
    $script:signLoaded = $true
  }
  if ($a.show) { [Sign]::Show([long]$a.hwnd, [string]$a.text, [string]$a.hint, [string]$a.stop, [string]$a.stopped) } else { [Sign]::Hide() }
  return @{}
}

# Taskbar buttons that ask for attention, for the agent's inbox: the shell tells a window registered for its hook which window
# flashed, so no picture is looked at. Started on first use, on a thread of its own; `flashes` hands over what came
# since the last call. A program is named by its own description, never by its window title, which can hold a message.
$flashLoaded = $false
function Flashes {
  if (-not $script:flashLoaded) {
    Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public static class Flash {
  [DllImport("user32.dll")] static extern bool RegisterShellHookWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterWindowMessage(string name);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  public class Seen { public string app { get; set; } public string exe { get; set; } public string at { get; set; } }
  class Ear : NativeWindow {
    readonly uint shell;
    public Ear() { CreateHandle(new CreateParams()); shell = RegisterWindowMessage("SHELLHOOK"); RegisterShellHookWindow(Handle); }
    protected override void WndProc(ref Message m) {
      // A flashing button comes as HSHELL_FLASH on some systems and as HSHELL_REDRAW on others (Windows 11 here), which
      // is also what a new title sends; so a redraw counts only when the window's title is the one it already had.
      if (m.Msg == shell) {
        long code = m.WParam.ToInt64();
        if (code == 0x8006) Heard(m.LParam);
        else if (code == 6) { string was, now = Title(m.LParam); lock (titles) { if (titles.TryGetValue(m.LParam, out was) && was == now) Heard(m.LParam); titles[m.LParam] = now; } }
      }
      base.WndProc(ref m);
    }
  }
  static readonly List<Seen> heard = new List<Seen>();
  static readonly Dictionary<IntPtr, string> titles = new Dictionary<IntPtr, string>();
  static string Title(IntPtr h) { var t = new System.Text.StringBuilder(512); GetWindowText(h, t, 512); return t.ToString(); }
  static readonly ManualResetEvent ready = new ManualResetEvent(false);
  static Thread thread;
  static void Heard(IntPtr window) {
    uint pid; GetWindowThreadProcessId(window, out pid);
    if (pid == (uint)Process.GetCurrentProcess().Id) return;
    string exe = "", app = "";
    try {
      var process = Process.GetProcessById((int)pid);
      exe = process.ProcessName;
      try { app = process.MainModule.FileVersionInfo.FileDescription; } catch { }
    } catch { }
    if (string.IsNullOrWhiteSpace(app)) app = exe;
    lock (heard) { heard.Add(new Seen { app = app.Trim(), exe = exe, at = DateTime.UtcNow.ToString("o") }); if (heard.Count > 200) heard.RemoveAt(0); }
  }
  public static Seen[] Take() {
    if (thread == null) {
      // The titles windows have now, so the first flash of a window already open is told from a new title.
      EnumWindows((h, l) => { if (IsWindowVisible(h)) titles[h] = Title(h); return true; }, IntPtr.Zero);
      thread = new Thread(() => { new Ear(); ready.Set(); Application.Run(); }) { IsBackground = true };
      thread.SetApartmentState(ApartmentState.STA);
      thread.Start();
      if (!ready.WaitOne(10000)) throw new Exception("the taskbar listener did not start");
    }
    lock (heard) { var all = heard.ToArray(); heard.Clear(); return all; }
  }
}
'@
    $script:flashLoaded = $true
  }
  return @{ flashes = @([Flash]::Take()) }
}

# A picture the helper took, with its text read when it was asked for: the recognizer's failure never loses the picture,
# it is told as ocrError instead. (No backticks here: outside a here-string one escapes the line's end in PowerShell 5.1.)
function Decorate($shot, $a) {
  if ($shot -and $a.ocr -eq $true -and $shot.ocrFile) {
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    try {
      $read = OcrLines $shot.ocrFile
      # The recognizer works on the original pixels; the agent clicks with picture pixels, so each center is moved the same way the picture was.
      $k = [double]$shot.scale; if ($k -le 0) { $k = 1 }
      $ox = [int]$shot.regionX; $oy = [int]$shot.regionY
      $shot.ocr = @($read.lines | ForEach-Object { @{ text = $_.text; cx = [int](($_.cx - $ox) * $k); cy = [int](($_.cy - $oy) * $k) } })
      $shot.ocrLanguage = $read.language
    }
    catch { $shot.ocr = @(); $shot.ocrError = $_.Exception.Message }
    $shot.ocrMs = [int]$clock.ElapsedMilliseconds
    Remove-Item -LiteralPath $shot.ocrFile -Force -ErrorAction SilentlyContinue
    $shot.ocrFile = $null
  } elseif ($shot) { $shot.ocrFile = $null }
  return $shot
}

function Run($op, $a) {
  switch ($op) {
    'windows' { return @{ windows = @([Desk]::Windows()); foreground = [Desk]::Foreground() } }
    'apps' { return @{ apps = @(Get-StartApps | ForEach-Object { @{ name = $_.Name; appId = $_.AppID } }) } }
    'launch' { Start-Process "shell:AppsFolder\$($a.appId)"; return @{} }
    'shot' {
      $shot = [Desk]::Shot([long]$a.hwnd, [string]$a.file, [int]$a.edge, [double]$a.grow, [int]$a.x, [int]$a.y, [int]$a.w, [int]$a.h, [int]$a.markX, [int]$a.markY, [int]$a.capW, [int]$a.capH, [bool]$a.grid, [bool]$a.ocr)
      return (Decorate $shot $a)
    }
    'click' { [Desk]::Click([long]$a.hwnd, [int]$a.x, [int]$a.y, [bool]$a.right, [int]$a.count, [int]$a.hold); return @{} }
    'scroll' { [Desk]::Scroll([long]$a.hwnd, [int]$a.x, [int]$a.y, [int]$a.up, [int]$a.right); return @{} }
    'type' { [Desk]::Type([long]$a.hwnd, [string]$a.text); return @{} }
    'key' { [Desk]::Key([long]$a.hwnd, [int]$a.vk, [int[]]@($a.modifiers | Where-Object { $null -ne $_ }), [int]$a.hold); return @{} }
    'restore' { return @{ restored = [Desk]::Restore([long]$a.hwnd) } }
    'refocus' { return @{ refocused = [Desk]::Refocus([long]$a.hwnd) } }
    'tray' { return @{ result = [Desk]::Tray([string]$a.name); cursor = [Desk]::Cursor() } }
    'cursor' { return @{ cursor = [Desk]::Cursor() } }
    'screen' {
      $shot = [Desk]::Screen([string]$a.file, [int]$a.edge, [double]$a.grow, [int]$a.x, [int]$a.y, [int]$a.w, [int]$a.h, [int]$a.markX, [int]$a.markY, [int]$a.capW, [int]$a.capH, [bool]$a.grid, [bool]$a.ocr)
      return (Decorate $shot $a)
    }
    'drag' { [Desk]::Drag([long]$a.hwnd, [int]$a.x, [int]$a.y, [int]$a.x2, [int]$a.y2, [bool]$a.right, [int]$a.hold); return @{} }
    'rdrag' { [Desk]::RealDrag([int]$a.x, [int]$a.y, [int]$a.x2, [int]$a.y2, [bool]$a.right, [int]$a.hold); return @{} }
    'rclick' { [Desk]::RealClick([int]$a.x, [int]$a.y, [bool]$a.right, [int]$a.count, [int]$a.hold); return @{} }
    'rtype' { [Desk]::RealType([string]$a.text); return @{} }
    'rkey' { [Desk]::RealKey([int]$a.vk, [int[]]@($a.modifiers | Where-Object { $null -ne $_ }), [int]$a.hold); return @{} }
    'rscroll' { [Desk]::RealScroll([int]$a.x, [int]$a.y, [int]$a.up, [int]$a.right); return @{} }
    'sign' { return Sign $a }
    'sheet' { return [Desk]::Sheet([string[]]@($a.files), [string[]]@($a.labels), [string]$a.file, [int]$a.columns, [int]$a.tile) }
    'notifications' { return Notifications }
    'flashes' { return Flashes }
    'snapshot' { return [Tree]::Snapshot([long]$a.hwnd, [int]$a.budget, [int]$a.maxNodes, [int]$a.timeoutMs) }
    'snapshotRegistry' { return @{ snapshots = @([Tree]::Registry()); kept = 8 } }
    'takeover' { return [Takeover]::Arm([bool]$a.arm) }
    'takeoverStatus' { return [Takeover]::Status() }
    'takeoverReset' { return [Takeover]::Reset() }
    'resolve' { return [Tree]::Resolve([string]$a.snapshot, [int]$a.n, [int]$a.timeoutMs) }
    'invoke' { return [Tree]::InvokePatternFirst([string]$a.snapshot, [int]$a.n, [int]$a.timeoutMs) }
    default { throw "unknown op $op" }
  }
}

while ($null -ne ($line = $reader.ReadLine())) {
  $request = $line | ConvertFrom-Json
  try { $reply = @{ id = $request.id; data = (Run $request.op $request.args) } }
  catch { $reply = @{ id = $request.id; error = $_.Exception.Message } }
  # The sign's own thread writes its events to the same stream, so a line is written whole under one lock.
  $text = $reply | ConvertTo-Json -Compress -Depth 6
  [System.Threading.Monitor]::Enter($writer)
  try { $writer.WriteLine($text) } finally { [System.Threading.Monitor]::Exit($writer) }
}
