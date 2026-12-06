import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgyAdapter } from "../src/adapters/agy";
import { buildAgyQuestionDecision, driveAgyQuestionDecision, planAgyQuestionKeys } from "../src/adapters/agy/agy-decisions";
import { AgyNotFoundError, resolveAgy } from "../src/adapters/agy/agy-path";
import { ensureAgyPlugin } from "../src/adapters/agy/agy-plugin";
import { extractAgyWrittenFile, formatAgyTool, unwrapAgyArgs } from "../src/adapters/agy/agy-tool-format";
import { AgyTranscriptReader, cleanAgyUserContent } from "../src/adapters/agy/agy-transcript";
import { claudeAdapter } from "../src/adapters/claude";
import { handleMcpMessage } from "../src/mcp-bridge";
import { startHookServer } from "../src/session/hook-server";

const mainPath = join(import.meta.dir, "..", "src", "main.ts");
const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    try { rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("AgyAdapter 寻址与插件安装", () => {
  test("resolveAgy 支持显式路径、which 与缺失报错", () => {
    const r = resolveAgy({
      configAgyPath: "/usr/local/bin/agy",
      exists: (p) => p === "/usr/local/bin/agy",
      runVersion: () => "1.5.25",
    });
    expect(r.resolvedPath).toBe("/usr/local/bin/agy");
    expect(r.version).toBe("1.5.25");

    const r2 = resolveAgy({
      platform: "linux",
      which: (n) => (n === "agy" ? "/opt/agy/bin/agy" : null),
      exists: (p) => p === "/opt/agy/bin/agy",
      runVersion: () => "1.5.25",
    });
    expect(r2.cmd).toEqual(["/opt/agy/bin/agy"]);

    expect(() =>
      resolveAgy({
        platform: "linux",
        which: () => null,
        exists: () => false,
      }),
    ).toThrow(AgyNotFoundError);
  });

  test("ensureAgyPlugin 幂等写入 plugin.json / hooks.json / mcp_config.json", () => {
    const dir = join(mkTmp("agy-plug-"), "carrox-dock");
    const r1 = ensureAgyPlugin({ pluginDir: dir, selfCmd: ["/usr/local/bin/cdock"], platform: "linux" });
    expect(r1.updated).toBe(true);

    const hooks = JSON.parse(readFileSync(join(dir, "hooks.json"), "utf8")) as Record<string, any>;
    expect(Array.isArray(hooks["carrox-dock"].SessionStart)).toBe(true);
    expect(Array.isArray(hooks["carrox-dock"].PreInvocation)).toBe(true);
    expect(Array.isArray(hooks["carrox-dock"].Stop)).toBe(true);
    expect(hooks["carrox-dock"].PreToolUse[0].matcher).toBe("*");
    expect(hooks["carrox-dock"].PreToolUse[0].hooks[0].command).toContain("agy-hook");

    const mcp = JSON.parse(readFileSync(join(dir, "mcp_config.json"), "utf8")) as { mcpServers: { cdock: { command: string; args: string[] } } };
    expect(mcp.mcpServers.cdock.command).toBe("/usr/local/bin/cdock");
    expect(mcp.mcpServers.cdock.args).toEqual(["mcp-bridge"]);

    // 重复调用无变更
    const r2 = ensureAgyPlugin({ pluginDir: dir, selfCmd: ["/usr/local/bin/cdock"], platform: "linux" });
    expect(r2.updated).toBe(false);
  });
});

describe("agy-hook 与 mcp-bridge 环境变量门控", () => {
  test("未设 CARROXDOCK_HOOK_URL 时 0 请求直接放行；设置后正确转发到本地 HookServer", async () => {
    const envClean = { ...process.env };
    delete envClean.CARROXDOCK_HOOK_URL;

    const p1 = Bun.spawn([process.execPath, mainPath, "agy-hook", "PreToolUse"], {
      env: envClean,
      stdin: "pipe",
      stdout: "pipe",
    });
    p1.stdin.write("{}");
    p1.stdin.end();
    const out1 = await new Response(p1.stdout).text();
    expect(await p1.exited).toBe(0);
    expect(JSON.parse(out1)).toEqual({ decision: "allow" });

    // 转发到本地 HookServer
    const received: Array<{ event: string; body: Record<string, unknown> }> = [];
    const srv = startHookServer({
      onEvent: (rec) => { received.push({ event: rec.event, body: rec.body }); },
    });
    try {
      const p2 = Bun.spawn([process.execPath, mainPath, "agy-hook", "PreToolUse"], {
        env: { ...envClean, CARROXDOCK_HOOK_URL: srv.base },
        stdin: "pipe",
        stdout: "pipe",
      });
      p2.stdin.write(JSON.stringify({ conversationId: "conv-1", toolCall: { id: "tc-1", name: "read_file", args: {} } }));
      p2.stdin.end();
      const out2 = await new Response(p2.stdout).text();
      expect(await p2.exited).toBe(0);
      expect(JSON.parse(out2)).toEqual({ decision: "allow" });
      await Bun.sleep(50);
      expect(received.length).toBe(1);
      expect(received[0]?.event).toBe("PreToolUse");
      expect(received[0]?.body.conversationId).toBe("conv-1");
    } finally {
      srv.stop();
    }
  });

  test("mcp-bridge disabled=true 时 tools/list 返回空列表，不干扰独立 agy 会话", async () => {
    const rOff = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { home: "/tmp", sessionId: "", disabled: true });
    expect((rOff?.result as { tools: unknown[] }).tools).toEqual([]);

    const rOn = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { home: "/tmp", sessionId: "s-1", disabled: false });
    expect((rOn?.result as { tools: unknown[] }).tools.length).toBe(1);
  });
});

describe("AgyTranscriptReader 与工具格式化", () => {
  test("增量解析 USER_INPUT / PLANNER_RESPONSE（thinking + content）与 readHistory", () => {
    const dir = mkTmp("agy-tr-");
    const file = join(dir, "transcript_full.jsonl");
    const lines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        content: "<USER_REQUEST>\n帮我整理季度报告\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        thinking: "先检查目录结构",
        content: "好的，已完成整理。",
      }),
    ];
    writeFileSync(file, lines.join("\n") + "\n", "utf8");

    expect(cleanAgyUserContent(JSON.parse(lines[0]!).content)).toBe("帮我整理季度报告");

    const reader = new AgyTranscriptReader(file);
    const res = reader.readNew();
    expect(reader.sessionSummary).toBe("帮我整理季度报告");
    expect(res.thinking.length).toBe(1);
    expect(res.thinking[0]?.text).toBe("先检查目录结构");
    expect(res.assistantTexts.length).toBe(1);
    expect(res.assistantTexts[0]?.text).toBe("好的，已完成整理。");
    expect(res.order).toEqual([{ kind: "thinking", index: 0 }, { kind: "text", index: 0 }]);

    // 再次读取无增量
    expect(reader.readNew().assistantTexts.length).toBe(0);

    // 历史回填
    const hist = reader.readHistory(10);
    expect(hist.map((h) => h.kind)).toEqual(["user", "assistant"]);
    expect(hist[0]?.text).toBe("帮我整理季度报告");
  });

  test("formatAgyTool 与 extractAgyWrittenFile 支持 JSON 编码字符串参数解包与 diff", () => {
    const rawArgs = { Path: JSON.stringify("/home/u/app/demo.ts"), Content: JSON.stringify("const x = 1;") };
    expect(unwrapAgyArgs(rawArgs)).toEqual({ Path: "/home/u/app/demo.ts", Content: "const x = 1;" });

    const fmt = formatAgyTool("write_file", rawArgs, "/home/u/app");
    expect(fmt.category).toBe("file");
    expect(fmt.title).toBe("demo.ts");
    expect(fmt.diff?.[0]?.after).toBe("const x = 1;");

    const ext = extractAgyWrittenFile("write_file", rawArgs);
    expect(ext).toEqual({ path: "/home/u/app/demo.ts", action: "created" });

    const sendFmt = formatAgyTool("call_mcp_tool", { ServerName: "cdock", ToolName: "send_file", Arguments: { paths: ["/tmp/report.pdf"] } });
    expect(sendFmt.category).toBe("file");
    expect(sendFmt.title).toBe("发送文件：report.pdf");
  });
});

describe("AgyAdapter ask_question 卡片、按键驱动与钩子归一化", () => {
  test("单选、多选与自定义 Write-in 按键序列计算正确", async () => {
    const dec = buildAgyQuestionDecision({
      questions: [
        { question: "Pick fruit?", options: ["Apple", "Banana"], is_multi_select: false },
        { question: "Pick colors?", options: ["Red", "Green", "Blue"], is_multi_select: true },
      ],
    });
    expect(dec).not.toBeNull();
    expect(dec!.questions?.length).toBe(2);

    // 单选第 2 项
    expect(planAgyQuestionKeys(dec!.questions![0]!, ["Banana"], false)).toEqual(["\x1b[B", "\r"]);
    // 多选第 1 + 第 3 项
    expect(planAgyQuestionKeys(dec!.questions![1]!, ["Blue", "Red"], false)).toEqual([" ", "\x1b[B", "\x1b[B", " ", "\r"]);
    // Write-in
    expect(planAgyQuestionKeys(dec!.questions![0]!, ["Mango"], false)).toEqual(["\x1b[B", "\x1b[B", "\r", "Mango", "\r"]);

    // 驱动完整多题回答
    const sent: string[] = [];
    const r = await driveAgyQuestionDecision(
      { ...dec!, decisionId: "d1", createdAt: Date.now(), canAllowSession: false },
      { action: "answer", answers: { "Pick fruit?": ["Banana"], "Pick colors?": ["Red", "Blue"] } },
      { writePty: (d) => sent.push(d), getScreenText: async () => "", getApplicationCursorKeys: () => false },
      async () => {},
    );
    expect(r.ok).toBe(true);
    expect(sent).toEqual(["\x1b[B", "\r", " ", "\x1b[B", "\x1b[B", " ", "\r"]);
  });

  test("normalizeHookEvent 正确处理回合边界、PreToolUse(ask_question) 与 PostToolUse 收口", () => {
    const adapter = createAgyAdapter();

    const s0 = adapter.normalizeHookEvent("SessionStart", { conversationId: "c1", transcriptPath: "/tmp/t.jsonl", modelName: "gemini-4" });
    expect(s0.event).toBe("SessionStart");
    expect(s0.body.session_id).toBe("c1");

    const p1 = adapter.normalizeHookEvent("PreInvocation", { conversationId: "c1", lastUserInput: "你好" });
    expect(p1.event).toBe("UserPromptSubmit");
    expect(p1.body.prompt).toBe("你好");

    // 同一回合内再次 PreInvocation 不重复发 UserPromptSubmit
    const p2 = adapter.normalizeHookEvent("PreInvocation", { conversationId: "c1", lastUserInput: "你好" });
    expect(p2.event).toBe("AgySubInvocation");

    const pre = adapter.normalizeHookEvent("PreToolUse", {
      conversationId: "c1",
      toolCall: { id: "call-1", name: "ask_question", args: { questions: [{ question: "Q1", options: ["A", "B"] }] } },
    });
    expect(pre.event).toBe("PreToolUse");
    expect(pre.openLocalDecision?.toolUseId).toBe("call-1");
    expect(pre.openLocalDecision?.decision.kind).toBe("question");

    const post = adapter.normalizeHookEvent("PostToolUse", {
      conversationId: "c1",
      toolCall: { id: "call-1", name: "ask_question", args: {} },
    });
    expect(post.event).toBe("PostToolUse");
    expect(post.closeLocalDecisionToolId).toBe("call-1");

    const st = adapter.normalizeHookEvent("Stop", { conversationId: "c1", terminationReason: "NO_TOOL_CALL" });
    expect(st.event).toBe("Stop");

    // Stop 后新一轮 PreInvocation 恢复触发 UserPromptSubmit
    const p3 = adapter.normalizeHookEvent("PreInvocation", { conversationId: "c1", lastUserInput: "第二轮" });
    expect(p3.event).toBe("UserPromptSubmit");
  });

  test("selectTrustStep 精准区分 Claude 与 agy 信任目录高亮符号", () => {
    expect(claudeAdapter.selectTrustStep(true, "❯ Yes, I trust this folder\n  No, exit")).toEqual({ shouldEnter: true });
    expect(claudeAdapter.selectTrustStep(true, "  Yes, I trust this folder\n❯ No, exit")).toEqual({ shouldEnter: false, moveKey: "down" });

    const agy = createAgyAdapter();
    expect(agy.selectTrustStep(true, "> Yes, I trust this folder\n  No, exit")).toEqual({ shouldEnter: true });
    expect(agy.selectTrustStep(false, "> Yes, I trust this folder\n  No, exit")).toEqual({ shouldEnter: false, moveKey: "down" });
  });
});
