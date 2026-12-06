import { dlopen, FFIType, ptr } from "bun:ffi";
import type { PtyProcess } from "./pty";
import { Mirror9001Filter } from "./mirror-filter";

const STD_OUTPUT_HANDLE = -11;
const ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004;
const DISABLE_NEWLINE_AUTO_RETURN = 0x0008;

/**
 * Windows 镜像终端输出模式修正（v2.0.1）：
 * ConPTY（OpenConsole.exe）输出的纯 VT 流中，`\n` 语义是“仅下移一行、不回到第 0 列”，常紧跟 `\x1b[nD` 相对左移
 * （例如 agy 的多行 Logo 与状态头）。Windows 控制台默认未开 DISABLE_NEWLINE_AUTO_RETURN，会导致 `\n` 把光标
 * 拉回第 0 列、后续左移撞墙叠字。启动镜像时打开 0x0004 | 0x0008，退出时恢复原模式。
 */
export function enableWinStdoutVtRaw(): (() => void) | null {
  if (process.platform !== "win32") return null;
  try {
    const k32 = dlopen("kernel32.dll", {
      GetStdHandle: { args: [FFIType.i32], returns: FFIType.ptr },
      GetConsoleMode: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      SetConsoleMode: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    }).symbols;
    const handle = k32.GetStdHandle(STD_OUTPUT_HANDLE);
    if (!handle) return null;
    const orig = new Uint32Array(1);
    if (!k32.GetConsoleMode(handle, ptr(orig))) return null;
    const origMode = orig[0]!;
    const nextMode = origMode | ENABLE_VIRTUAL_TERMINAL_PROCESSING | DISABLE_NEWLINE_AUTO_RETURN;
    if (nextMode === origMode) return null;
    if (!k32.SetConsoleMode(handle, nextMode)) return null;
    return () => {
      try { k32.SetConsoleMode(handle, origMode); } catch { /* ignore */ }
    };
  } catch {
    return null;
  }
}

export interface MirrorStdin {
  on(event: "data", cb: (d: string | Uint8Array) => void): unknown;
  setRawMode?: (raw: boolean) => void;
}
export interface MirrorStdout {
  write(s: string): unknown;
  columns?: number;
  rows?: number;
  on?: (event: "resize", cb: () => void) => unknown;
}
export interface WindowSize { cols: number; rows: number }

export interface ConsoleMirrorOptions {
  pty: PtyProcess;
  stdin: MirrorStdin;
  stdout: MirrorStdout;
  onOutput?: (chunk: string) => void;
  debounceMs?: number;
  getWindowSize?: () => WindowSize | null;
  isNarrow?: () => boolean;
  onExitNarrow?: (size: WindowSize) => void;
  onPcKey?: () => void;
}

/**
 * 终端自动应答（整块只由应答组成时不计为用户按键，仍照常转发）。
 * P18-S7：新版 ConPTY 会请求 DA1 与焦点通知，应答可能与其他应答粘在一起到达，因此按"去掉所有应答后为空"判断。
 */
const AUTO_REPLY_ANY = new RegExp([
  /\x1b\[[?>][\d;]*c/.source, // DA1 / DA2
  /\x1b\[[IO]/.source, // 焦点进入/离开
  /\x1b\[\d+;\d+R/.source, // 光标位置
  /\x1b\[\?[\d;]*\$y/.source, // DECRQM 模式应答
  /\x1b\[\?\d*u/.source, // 键盘协议查询应答
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.source, // OSC 应答（颜色等）
  /\x1bP[^\x1b]*\x1b\\/.source, // DCS 应答（XTVERSION 等）
  /\x1b\[<\d+;\d+;\d+[Mm]/.source, // SGR 鼠标报告：鼠标移动/滚轮不是"电脑正在打字"（新版 ConPTY 下鼠标可用）
].join("|"), "g");
export function isTerminalAutoReply(s: string): boolean {
  return !!s && s.replace(AUTO_REPLY_ANY, "") === "";
}

export function initialPtySize(size: WindowSize | null | undefined): WindowSize {
  if (!size || !Number.isFinite(size.cols) || !Number.isFinite(size.rows)) return { cols: 120, rows: 40 };
  return { cols: Math.max(20, Math.floor(size.cols)), rows: Math.max(10, Math.floor(size.rows)) };
}

export class ConsoleMirror {
  lastPcKeyAt = 0;
  cols: number;
  rows: number;
  private pty: PtyProcess;
  private stdin: MirrorStdin;
  private stdout: MirrorStdout;
  private onOutput: (chunk: string) => void;
  private filter: Mirror9001Filter;
  private debounceMs: number;
  private getWindowSize: () => WindowSize | null;
  private isNarrowFn: () => boolean;
  private onExitNarrow?: (size: WindowSize) => void;
  private onPcKey?: () => void;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSize: WindowSize | null = null;
  private restoreWinStdout: (() => void) | null = null;
  private started = false;

  constructor(opts: ConsoleMirrorOptions) {
    this.pty = opts.pty;
    this.stdin = opts.stdin;
    this.stdout = opts.stdout;
    this.onOutput = opts.onOutput ?? (() => {});
    this.debounceMs = opts.debounceMs ?? 300;
    this.getWindowSize = opts.getWindowSize ?? (() => {
      const c = this.stdout.columns;
      const r = this.stdout.rows;
      return typeof c === "number" && typeof r === "number" && c > 0 && r > 0 ? { cols: c, rows: r } : null;
    });
    this.isNarrowFn = opts.isNarrow ?? (() => false);
    this.onExitNarrow = opts.onExitNarrow;
    this.onPcKey = opts.onPcKey;
    const init = initialPtySize(this.getWindowSize());
    this.cols = init.cols;
    this.rows = init.rows;
    this.filter = new Mirror9001Filter((s) => {
      try { this.stdout.write(s); } catch { /* ignore */ }
    });
  }

  get windowSize(): WindowSize { return { cols: this.cols, rows: this.rows }; }

  start(): void {
    if (this.started) return;
    this.started = true;
    try { this.stdin.setRawMode?.(true); } catch { /* 非 TTY 时忽略 */ }
    if (this.stdout === (process.stdout as unknown as MirrorStdout)) {
      this.restoreWinStdout = enableWinStdoutVtRaw();
    }
    this.stdin.on("data", (d) => this.handlePcInput(d));
    this.pty.onData((s) => this.handlePtyOutput(s));
    if (this.stdout.on) {
      try {
        this.stdout.on("resize", () => {
          const size = this.getWindowSize();
          if (size) this.notifyWindowResize(size);
        });
      } catch { /* ignore */ }
    }
  }

  stop(): void {
    if (this.resizeTimer) { clearTimeout(this.resizeTimer); this.resizeTimer = null; }
    try { this.filter.flush(); } catch { /* ignore */ }
    try { this.restoreWinStdout?.(); } catch { /* ignore */ }
    this.restoreWinStdout = null;
    try { this.stdin.setRawMode?.(false); } catch { /* ignore */ }
  }

  /** 电脑键盘输入（含 daemon.testPcInput 复用同一路径）：转发伪终端并更新 lastPcKeyAt */
  handlePcInput(d: string | Uint8Array): void {
    const s = typeof d === "string" ? d : new TextDecoder().decode(d);
    if (!s) return;
    if (!isTerminalAutoReply(s)) { this.lastPcKeyAt = Date.now(); try { this.onPcKey?.(); } catch { /* ignore */ } }
    this.pty.write(s);
  }

  handlePtyOutput(s: string): void {
    this.onOutput(s);
    this.filter.push(s);
  }

  /** 窗口尺寸变化：去抖后非窄屏调整伪终端，窄屏则请求退出窄屏 */
  notifyWindowResize(size: WindowSize): void {
    const norm = initialPtySize(size);
    // 记录窗口当前尺寸（窄屏恢复时以此为准）；窄屏判定用伪终端当前尺寸在执行时处理
    this.pendingSize = norm;
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      const target = this.pendingSize;
      this.pendingSize = null;
      if (!target) return;
      this.cols = target.cols;
      this.rows = target.rows;
      if (this.isNarrowFn()) this.onExitNarrow?.(target);
      else this.pty.resize(target.cols, target.rows);
    }, this.debounceMs);
    (this.resizeTimer as unknown as { unref?: () => void }).unref?.();
  }
}
