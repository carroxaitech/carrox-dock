import type { LogLevel } from "./log";

export interface DockEnv {
  home?: string;
  claudeCmd?: string[];
  launcher?: string;
  startupDir?: string;
  logLevel: LogLevel;
}
export function getEnv(source: Record<string, string | undefined> = process.env): DockEnv {
  let claudeCmd: string[] | undefined;
  const raw = source.CARROXDOCK_CLAUDE_CMD;
  if (raw && raw.trim()) {
    try {
      const p: unknown = JSON.parse(raw);
      if (Array.isArray(p) && p.every((x) => typeof x === "string") && p.length > 0) claudeCmd = p as string[];
    } catch { /* 非法时忽略，claude-path 会回退 */ }
  }
  const lvl = source.CARROXDOCK_LOG_LEVEL;
  const logLevel: LogLevel = lvl === "debug" || lvl === "warn" || lvl === "error" ? lvl : "info";
  return {
    home: source.CARROXDOCK_HOME || undefined,
    claudeCmd,
    launcher: source.CARROXDOCK_LAUNCHER || undefined,
    startupDir: source.CARROXDOCK_STARTUP_DIR || undefined,
    logLevel,
  };
}
export function claudeCmdOverride(source: Record<string, string | undefined> = process.env): string[] | undefined {
  return getEnv(source).claudeCmd;
}
