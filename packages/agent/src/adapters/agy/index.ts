import { existsSync, readFileSync } from "node:fs";
import type { DockConfig } from "../../config";
import type { AdapterPrepareContext, AgentAdapter, NormalizedHookResult, PreparedLaunch, TrustSelectionStep } from "../types";
import { buildAgyQuestionDecision, driveAgyQuestionDecision } from "./agy-decisions";
import { AGY_INSTALL_HINT, AgyNotFoundError, resolveAgy } from "./agy-path";
import { ensureAgyPlugin } from "./agy-plugin";
import { extractAgyWrittenFile, formatAgyTool, unwrapAgyArgs } from "./agy-tool-format";
import { AgyTranscriptReader } from "./agy-transcript";

export const AGY_NESTED_ENV = [
  "ANTIGRAVITY_CONVERSATION_ID",
  "AGY_SESSION_ID",
] as const;

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

export function buildAgyArgs(opts: {
  agyCmd: string[];
  continueLast: boolean;
  agyModel?: string;
  agyArgs: string[];
}): string[] {
  const extra = opts.agyArgs.filter((a) => a !== "--dangerously-skip-permissions");
  const modelArgs = opts.agyModel && opts.agyModel.trim() ? ["--model", opts.agyModel.trim()] : [];
  const contArgs = opts.continueLast ? ["--continue"] : [];
  return [
    ...opts.agyCmd,
    "--dangerously-skip-permissions",
    "--settings",
    JSON.stringify({ altScreenMode: "default" }),
    ...contArgs,
    ...modelArgs,
    ...extra,
  ];
}

/** 创建会话级 AgyAdapter 实例（内部维护回合边界状态，避免同回合内多次 PreInvocation 重复插入用户提问块） */
export function createAgyAdapter(): AgentAdapter {
  let inTurn = false;
  let lastTurnPrompt = "";

  return {
    kind: "agy",
    displayName: "Antigravity",
    shortLabel: "Antigravity",
    capabilities: {
      structuredTimeline: true,
      questionCard: "pty",
      planApprovalCard: false,
      mcpSendFile: "plugin",
      tuiSlashCommands: true,
      resumeByContinue: true,
    },

    checkBinary(cfg: DockConfig): string | null {
      try {
        resolveAgy({ configAgyPath: cfg.agyPath, runVersion: () => undefined });
        return null;
      } catch (e) {
        if (e instanceof AgyNotFoundError) return e.message;
        return AGY_INSTALL_HINT;
      }
    },

    inspectBinary(cfg: DockConfig) {
      try {
        const a = resolveAgy({ configAgyPath: cfg.agyPath });
        return { ok: true, path: a.resolvedPath, ...(a.version ? { version: a.version } : {}) };
      } catch (e) {
        return { ok: false, error: e instanceof AgyNotFoundError ? e.message : String(e).slice(0, 120) };
      }
    },

    prepareSession(ctx: AdapterPrepareContext): PreparedLaunch {
      ensureAgyPlugin();
      const agy = resolveAgy({ configAgyPath: ctx.config.agyPath, runVersion: () => undefined });
      const effectiveModel = ctx.overrides?.model !== undefined ? ctx.overrides.model : ctx.config.agyModel;
      const argv = buildAgyArgs({
        agyCmd: agy.cmd,
        continueLast: ctx.continueLast,
        agyModel: effectiveModel,
        agyArgs: ctx.config.agyArgs,
      });

      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(ctx.baseEnv)) if (v !== undefined) env[k] = v;
      for (const k of AGY_NESTED_ENV) delete env[k];
      Object.assign(env, ctx.config.env);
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

      // 会话级门控环境变量：只有 Carrox Dock 托管启动的 agy 子进程才会激活 hook 与 send_file MCP
      env.CARROXDOCK_HOOK_URL = ctx.hookBaseUrl;
      env.CARROXDOCK_HOOK_TOKEN = ctx.hookToken;
      env.CARROXDOCK_SESSION_ID = ctx.sessionId;
      env.CARROXDOCK_HOME = ctx.home;

      return {
        argv,
        env,
        cleanup: () => { /* 插件为全局幂等安装，会话级凭据仅存在于子进程 env，无需清盘 */ },
      };
    },

    createTranscriptReader(path: string) {
      return new AgyTranscriptReader(path);
    },

    normalizeHookEvent(event: string, body: Record<string, unknown>): NormalizedHookResult {
      const common: Record<string, unknown> = {};
      if (str(body.conversationId)) common.session_id = str(body.conversationId);
      if (str(body.transcriptPath)) common.transcript_path = str(body.transcriptPath);
      if (str(body.modelName)) common.model = str(body.modelName);

      if (event === "SessionStart") {
        return { event: "SessionStart", body: { ...common, source: "startup" } };
      }

      if (event === "PreInvocation") {
        const prompt = typeof body.lastUserInput === "string" ? body.lastUserInput : "";
        // agy 在同一回合的每次工具调用后都会再次触发 PreInvocation；仅在回合首调或新提问时转成 UserPromptSubmit
        if (!inTurn || (prompt && prompt !== lastTurnPrompt)) {
          inTurn = true;
          lastTurnPrompt = prompt;
          return { event: "UserPromptSubmit", body: { ...common, prompt } };
        }
        return { event: "AgySubInvocation", body: common };
      }

      if (event === "PreToolUse") {
        const tc = isRec(body.toolCall) ? body.toolCall : {};
        const name = str(tc.name) ?? "unknown";
        const id = str(tc.id) ?? `agy-tc-${Date.now()}`;
        const args = unwrapAgyArgs(tc.args);
        const result: NormalizedHookResult = {
          event: "PreToolUse",
          body: { ...common, tool_name: name, tool_use_id: id, tool_input: args },
        };
        if (name === "ask_question") {
          const decision = buildAgyQuestionDecision(args);
          if (decision) {
            result.openLocalDecision = { toolUseId: id, decision };
          }
        }
        return result;
      }

      if (event === "PostToolUse") {
        const tc = isRec(body.toolCall) ? body.toolCall : {};
        const name = str(tc.name) ?? "unknown";
        const id = str(tc.id) ?? `agy-tc-${Date.now()}`;
        const args = unwrapAgyArgs(tc.args);
        const err = str(body.error);
        return {
          event: err ? "PostToolUseFailure" : "PostToolUse",
          body: {
            ...common,
            tool_name: name,
            tool_use_id: id,
            tool_input: args,
            ...(err ? { error: err } : {}),
          },
          ...(name === "ask_question" ? { closeLocalDecisionToolId: id } : {}),
        };
      }

      if (event === "Stop") {
        inTurn = false;
        const err = str(body.error);
        const reason = str(body.terminationReason);
        if (err || reason === "ERROR") {
          return { event: "StopFailure", body: { ...common, error: err || reason || "error" } };
        }
        return { event: "Stop", body: { ...common, termination_reason: reason } };
      }

      return { event, body: { ...common, ...body } };
    },

    driveLocalDecision: driveAgyQuestionDecision,

    formatTool: formatAgyTool,

    extractWrittenFile: extractAgyWrittenFile,

    nestedEnvKeys() {
      return AGY_NESTED_ENV;
    },

    selectTrustStep(yes: boolean, screenText: string): TrustSelectionStep {
      // agy 信任目录界面实测："> Yes, I trust this folder" / "  No, exit"（默认在 Yes 上）
      const onYes = /[>❯]\s*Yes, I trust/.test(screenText);
      const onNo = /[>❯]\s*No, exit/.test(screenText);
      if ((yes && onYes) || (!yes && onNo)) return { shouldEnter: true };
      if (!onYes && !onNo) return { shouldEnter: false };
      return { shouldEnter: false, moveKey: yes ? "up" : "down" };
    },
  };
}
