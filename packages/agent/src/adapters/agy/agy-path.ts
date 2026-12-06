import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runHidden } from "../../proc";

export const AGY_INSTALL_HINT = "未找到 Antigravity CLI (agy)，请先安装 agy 或在配置中设置 agyPath";

export class AgyNotFoundError extends Error {
  constructor(message = AGY_INSTALL_HINT) {
    super(message);
    this.name = "AgyNotFoundError";
  }
}

export interface AgyResolution {
  cmd: string[];
  resolvedPath: string;
  version?: string;
}

export interface ResolveAgyDeps {
  configAgyPath?: string;
  envAgyPath?: string;
  platform?: NodeJS.Platform;
  exists?: (p: string) => boolean;
  which?: (name: string) => string | null;
  runVersion?: (cmd: string[]) => string | undefined;
}

function defaultWhich(name: string, platform: NodeJS.Platform): string | null {
  try {
    const r = runHidden(platform === "win32" ? ["where.exe", name] : ["which", name], 5000);
    if (r.exitCode !== 0) return null;
    const first = r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return first ?? null;
  } catch {
    return null;
  }
}

function defaultRunVersion(cmd: string[]): string | undefined {
  try {
    const r = runHidden([...cmd, "--version"], 5000);
    if (r.exitCode !== 0) return undefined;
    const first = r.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    return first || undefined;
  } catch {
    return undefined;
  }
}

export function resolveAgy(deps: ResolveAgyDeps = {}): AgyResolution {
  const platform = deps.platform ?? process.platform;
  const exists = deps.exists ?? existsSync;
  const which = deps.which ?? ((n: string) => defaultWhich(n, platform));
  const runVersion = deps.runVersion ?? defaultRunVersion;

  const explicit = (deps.configAgyPath ?? deps.envAgyPath ?? process.env.CARROXDOCK_AGY_PATH ?? "").trim();
  if (explicit) {
    if (!exists(explicit)) throw new AgyNotFoundError(`配置的 agyPath 不存在：${explicit}`);
    const cmd = [explicit];
    const version = runVersion(cmd);
    return { cmd, resolvedPath: explicit, ...(version ? { version } : {}) };
  }

  const found = which(platform === "win32" ? "agy.exe" : "agy") ?? (platform === "win32" ? which("agy") : null);
  if (found && exists(found)) {
    const cmd = [found];
    const version = runVersion(cmd);
    return { cmd, resolvedPath: found, ...(version ? { version } : {}) };
  }

  const home = homedir();
  const candidates =
    platform === "win32"
      ? [
          join(process.env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "agy", "bin", "agy.exe"),
          join(home, ".local", "bin", "agy.exe"),
        ]
      : ["/usr/local/bin/agy", join(home, ".local", "bin", "agy"), join(home, "bin", "agy"), "/usr/bin/agy"];

  for (const p of candidates) {
    if (exists(p)) {
      const cmd = [p];
      const version = runVersion(cmd);
      return { cmd, resolvedPath: p, ...(version ? { version } : {}) };
    }
  }

  throw new AgyNotFoundError();
}
