/**
 * Antigravity CLI (agy) 托管插件安装器（幂等、按内容变更按需落盘）：
 * - 安装路径：~/.gemini/config/plugins/carrox-dock/（agy 原生自动发现并默认启用）
 * - 强门控原则：hooks 与 mcp-bridge 均以会话级环境变量（CARROXDOCK_HOOK_URL / CARROXDOCK_SESSION_ID）为开关，
 *   用户在终端独立运行 agy 时 0 网络请求、0 额外工具、0 副作用。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { APP_VERSION } from "../../main-shared";
import { selfCommand } from "../../self-command";

export const AGY_PLUGIN_NAME = "carrox-dock";

export function defaultAgyPluginDir(): string {
  return join(homedir(), ".gemini", "config", "plugins", AGY_PLUGIN_NAME);
}

function quoteShellArg(arg: string, platform: NodeJS.Platform): string {
  if (platform === "win32") {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function buildAgyHookCommand(eventName: string, selfCmd: string[] = selfCommand(), platform: NodeJS.Platform = process.platform): string {
  return [...selfCmd, "agy-hook", eventName].map((a) => quoteShellArg(a, platform)).join(" ");
}

export function buildAgyHooksJson(selfCmd: string[] = selfCommand(), platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const mk = (ev: string) => ({ type: "command", command: buildAgyHookCommand(ev, selfCmd, platform), timeout: 10 });
  return {
    [AGY_PLUGIN_NAME]: {
      SessionStart: [mk("SessionStart")],
      PreInvocation: [mk("PreInvocation")],
      PreToolUse: [{ matcher: "*", hooks: [mk("PreToolUse")] }],
      PostToolUse: [{ matcher: "*", hooks: [mk("PostToolUse")] }],
      Stop: [mk("Stop")],
    },
  };
}

export function buildAgyMcpConfigJson(selfCmd: string[] = selfCommand()): Record<string, unknown> {
  return {
    mcpServers: {
      cdock: {
        command: selfCmd[0]!,
        args: [...selfCmd.slice(1), "mcp-bridge"],
      },
    },
  };
}

function writeIfChanged(filePath: string, content: string): boolean {
  try {
    if (existsSync(filePath) && readFileSync(filePath, "utf8") === content) return false;
  } catch { /* rewrite */ }
  writeFileSync(filePath, content, "utf8");
  return true;
}

export interface EnsureAgyPluginResult {
  dir: string;
  updated: boolean;
}

export function ensureAgyPlugin(opts: {
  pluginDir?: string;
  selfCmd?: string[];
  platform?: NodeJS.Platform;
} = {}): EnsureAgyPluginResult {
  const dir = opts.pluginDir ?? defaultAgyPluginDir();
  const selfCmd = opts.selfCmd ?? selfCommand();
  const platform = opts.platform ?? process.platform;
  mkdirSync(dir, { recursive: true });

  const pluginJson = JSON.stringify(
    {
      name: AGY_PLUGIN_NAME,
      version: APP_VERSION,
      description: "Carrox Dock remote control bridge (env-gated, zero overhead outside Carrox Dock)",
    },
    null,
    2,
  );
  const hooksJson = JSON.stringify(buildAgyHooksJson(selfCmd, platform), null, 2);
  const mcpJson = JSON.stringify(buildAgyMcpConfigJson(selfCmd), null, 2);

  let updated = false;
  if (writeIfChanged(join(dir, "plugin.json"), pluginJson)) updated = true;
  if (writeIfChanged(join(dir, "hooks.json"), hooksJson)) updated = true;
  if (writeIfChanged(join(dir, "mcp_config.json"), mcpJson)) updated = true;

  return { dir, updated };
}
