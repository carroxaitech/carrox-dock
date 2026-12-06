import { basename, isAbsolute, relative } from "node:path";
import { truncateBytes } from "@carroxdock/shared";
import { formatTool as formatClaudeTool, makeInputPreview, type ToolCategory, type ToolFormat } from "../../session/tool-format";

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}
function relPath(p: string, cwd?: string): string {
  if (!cwd || !isAbsolute(p)) return p;
  try { const r = relative(cwd, p); return r || p; } catch { return p; }
}
function trunc(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) : s;
}

/** 某些 agy 日志或载荷中 args 的值可能是 JSON 编码字符串，做一次安全解包 */
export function unwrapAgyArgs(raw: unknown): Record<string, unknown> {
  if (!isRec(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("[") && v.endsWith("]")) || (v.startsWith("{") && v.endsWith("}")))) {
      try { out[k] = JSON.parse(v); continue; } catch { /* keep raw */ }
    }
    out[k] = v;
  }
  return out;
}

export function formatAgyTool(nameRaw: unknown, inputRaw: unknown, cwd?: string): ToolFormat {
  const name = typeof nameRaw === "string" && nameRaw ? nameRaw : "unknown";
  const input = unwrapAgyArgs(inputRaw);
  const inputPreview = makeInputPreview(input);
  let category: ToolCategory = "other";
  let title = name;
  let mcpServer: string | undefined;
  let diff: ToolFormat["diff"];

  try {
    if (name === "ask_question") {
      const qs = Array.isArray(input.questions) ? input.questions : [];
      const first = isRec(qs[0]) ? str(qs[0].question) : undefined;
      title = first ? `提问：${trunc(first, 60)}${qs.length > 1 ? `（共 ${qs.length} 题）` : ""}` : "提问";
    } else if (name === "run_command") {
      category = "shell";
      const summary = str(input.toolSummary);
      const cmd = (str(input.CommandLine) ?? "").split(/\r?\n/)[0] ?? "";
      title = trunc(summary || cmd, 120) || "执行命令";
    } else if (name === "read_file") {
      category = "file";
      const p = str(input.Path) ?? str(input.path) ?? "";
      title = p ? relPath(p, cwd) : "读取文件";
    } else if (name === "write_file") {
      category = "file";
      const p = str(input.Path) ?? str(input.path) ?? "";
      title = p ? relPath(p, cwd) : "写入文件";
      if (p && typeof input.Content === "string") {
        diff = [{ path: relPath(p, cwd), before: "", after: truncateBytes(input.Content, 20480) }];
      }
    } else if (name === "edit_file") {
      category = "file";
      const p = str(input.Path) ?? str(input.path) ?? "";
      title = p ? relPath(p, cwd) : "编辑文件";
      if (p) {
        if (Array.isArray(input.Edits)) {
          diff = input.Edits.filter(isRec).map((e) => ({
            path: relPath(p, cwd),
            before: truncateBytes(str(e.Target) ?? "", 20480),
            after: truncateBytes(str(e.Replacement) ?? "", 20480),
          }));
        } else if (typeof input.Target === "string" || typeof input.Replacement === "string") {
          diff = [{
            path: relPath(p, cwd),
            before: truncateBytes(str(input.Target) ?? "", 20480),
            after: truncateBytes(str(input.Replacement) ?? "", 20480),
          }];
        }
      }
    } else if (name === "search_web") {
      category = "web";
      title = str(input.query) ?? "网页搜索";
    } else if (name === "invoke_subagent" || name === "define_subagent" || name === "send_message" || name === "manage_subagents") {
      category = "agent";
      title = str(input.Role) ?? str(input.TypeName) ?? name;
    } else if (name === "update_steps" || name === "manage_task" || name === "schedule") {
      category = "task";
      title = name === "update_steps" ? "更新任务清单" : name;
    } else if (name === "call_mcp_tool") {
      const srv = str(input.ServerName) ?? "mcp";
      const tool = str(input.ToolName) ?? "";
      if (tool === "send_file") {
        const inner = isRec(input.Arguments) ? input.Arguments : {};
        return formatClaudeTool("send_file", inner, cwd);
      }
      category = "mcp";
      mcpServer = srv;
      title = `${srv} · ${tool}`;
    } else if (name === "send_file" || name.endsWith("__send_file")) {
      return formatClaudeTool("send_file", input, cwd);
    } else if (name.startsWith("mcp__") || name.includes(":")) {
      return formatClaudeTool(name, input, cwd);
    } else {
      const p = str(input.Path) ?? str(input.path);
      if (p) title = `${name} ${basename(p)}`;
    }
  } catch {
    category = "other";
    title = name;
  }

  return {
    category,
    title,
    ...(mcpServer ? { mcpServer } : {}),
    inputPreview,
    ...(diff ? { diff } : {}),
  };
}

export function extractAgyWrittenFile(toolName: string, toolInput: unknown): { path: string; action: "created" | "modified" } | null {
  if (toolName !== "write_file" && toolName !== "edit_file") return null;
  const input = unwrapAgyArgs(toolInput);
  const fp = str(input.Path) ?? str(input.path) ?? "";
  if (!fp.trim()) return null;
  return { path: fp, action: toolName === "write_file" ? "created" : "modified" };
}
