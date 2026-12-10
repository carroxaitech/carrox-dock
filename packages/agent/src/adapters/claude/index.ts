import { existsSync, readFileSync } from "node:fs";
import { CLAUDE_INSTALL_HINT, ClaudeNotFoundError, resolveClaude } from "../../claude-path";
import type { DockConfig } from "../../config";
import { log } from "../../log";
import { runDir } from "../../paths";
import { clearProxyEnv, profileArgs, readProfile, stripModelSettingsArgs, writeSessionSettings } from "../../profile";
import { JsonlReader } from "../../session/jsonl-reader";
import { createSessionMcpConfig, createSessionPlugin, removeSessionRun } from "../../session/plugin";
import { formatTool } from "../../session/tool-format";
import type { AdapterPrepareContext, AgentAdapter, NormalizedHookResult, PreparedLaunch, TrustSelectionStep } from "../types";

export const CLAUDE_NESTED_ENV = [
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
] as const;

const CLAUDE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 组装 claude 参数：恰好一次 --dangerously-skip-permissions（与 origin 无关，D11） */
export function buildClaudeArgs(opts: {
  claudeCmd: string[];
  claudeSessionId: string;
  continueLast: boolean;
  pluginDir: string;
  mcpConfig?: string;
  claudeArgs: string[];
}): string[] {
  const extra = opts.claudeArgs.filter((a) => a !== "--dangerously-skip-permissions");
  const mcp = opts.mcpConfig ? ["--mcp-config", opts.mcpConfig] : [];
  if (opts.continueLast) {
    return [...opts.claudeCmd, "--continue", "--plugin-dir", opts.pluginDir, ...mcp, "--dangerously-skip-permissions", ...extra];
  }
  return [...opts.claudeCmd, "--session-id", opts.claudeSessionId, "--plugin-dir", opts.pluginDir, ...mcp, "--dangerously-skip-permissions", ...extra];
}

/** 删除嵌套启动变量后合并 config.env */
export function buildClaudeEnv(base: Record<string, string | undefined>, configEnv: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined) env[k] = v;
  for (const k of CLAUDE_NESTED_ENV) delete env[k];
  return { ...env, ...configEnv };
}

export const claudeAdapter: AgentAdapter = {
  kind: "claude",
  displayName: "Claude Code",
  shortLabel: "Claude",
  capabilities: {
    structuredTimeline: true,
    questionCard: "hook",
    planApprovalCard: true,
    mcpSendFile: "ephemeral",
    tuiSlashCommands: true,
    resumeByContinue: true,
  },

  checkBinary(cfg: DockConfig): string | null {
    try {
      resolveClaude({ configClaudePath: cfg.claudePath, runVersion: () => undefined });
      return null;
    } catch (e) {
      if (e instanceof ClaudeNotFoundError) return e.message;
      return CLAUDE_INSTALL_HINT;
    }
  },

  inspectBinary(cfg: DockConfig) {
    try {
      const c = resolveClaude({ configClaudePath: cfg.claudePath });
      return { ok: true, path: c.cmd.join(" "), ...(c.version ? { version: c.version } : {}) };
    } catch (e) {
      return { ok: false, error: e instanceof ClaudeNotFoundError ? e.message : String(e).slice(0, 120) };
    }
  },

  prepareSession(ctx: AdapterPrepareContext): PreparedLaunch {
    const plugin = createSessionPlugin({ sessionId: ctx.sessionId, home: ctx.home, hookBase: ctx.hookBaseUrl });
    const mcpConfig = createSessionMcpConfig({ sessionId: ctx.sessionId, home: ctx.home });
    const claude = resolveClaude({ configClaudePath: ctx.config.claudePath, runVersion: () => undefined });
    const claudeSessionNew = crypto.randomUUID();
    const profile = ctx.overrides?.settingsPath ? null : readProfile(ctx.product);
    let claudeArgs = ctx.config.claudeArgs;
    if (ctx.overrides?.settingsPath) {
      claudeArgs = [
        ...stripModelSettingsArgs(ctx.config.claudeArgs),
        ...(ctx.overrides.model ? ["--model", ctx.overrides.model] : []),
        "--settings",
        ctx.overrides.settingsPath,
      ];
      log("info", "session", "session override settings applied", { settingsPath: ctx.overrides.settingsPath });
    } else if (profile) {
      const settingsPath = writeSessionSettings(runDir(ctx.sessionId, ctx.home), profile);
      claudeArgs = [...stripModelSettingsArgs(ctx.config.claudeArgs), ...profileArgs(profile.model, settingsPath)];
      log("info", "session", "profile applied", { model: profile.model, clearProxy: profile.clearProxyEnv });
    }
    const argv = buildClaudeArgs({
      claudeCmd: claude.cmd,
      claudeSessionId: claudeSessionNew,
      continueLast: ctx.continueLast,
      pluginDir: plugin.dir,
      mcpConfig,
      claudeArgs,
    });
    let env = buildClaudeEnv(ctx.baseEnv, ctx.config.env);
    if (profile?.clearProxyEnv) env = clearProxyEnv(env);
    if (ctx.overrides?.envFile && existsSync(ctx.overrides.envFile)) {
      const text = readFileSync(ctx.overrides.envFile, "utf8").replace(/^\uFEFF/, "");
      for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq <= 0) continue;
        const k = line.slice(0, eq).trim();
        let v = line.slice(eq + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
        if (k) env[k] = v;
      }
    }
    return {
      argv,
      env,
      nativeSessionId: claudeSessionNew,
      cleanup: () => removeSessionRun(ctx.sessionId, ctx.home),
    };
  },

  createTranscriptReader(path: string) {
    return new JsonlReader(path);
  },

  normalizeHookEvent(event: string, body: Record<string, unknown>): NormalizedHookResult {
    return { event, body };
  },

  formatTool(name: unknown, input: unknown, cwd?: string) {
    return formatTool(name, input, cwd);
  },

  extractWrittenFile(toolName: string, toolInput: unknown) {
    if (!CLAUDE_WRITE_TOOLS.has(toolName) || !isRec(toolInput)) return null;
    const fp =
      typeof toolInput.file_path === "string"
        ? toolInput.file_path
        : typeof toolInput.path === "string"
          ? toolInput.path
          : typeof toolInput.notebook_path === "string"
            ? toolInput.notebook_path
            : "";
    if (!fp.trim()) return null;
    return { path: fp, action: toolName === "Write" ? "created" : "modified" };
  },

  nestedEnvKeys() {
    return CLAUDE_NESTED_ENV;
  },

  selectTrustStep(yes: boolean, screenText: string): TrustSelectionStep {
    const onYes = /❯\s*Yes, I trust/.test(screenText);
    const onNo = /❯\s*No, exit/.test(screenText);
    if ((yes && onYes) || (!yes && onNo)) return { shouldEnter: true };
    if (!onYes && !onNo) return { shouldEnter: false };
    return { shouldEnter: false, moveKey: yes ? "down" : "up" };
  },
};
