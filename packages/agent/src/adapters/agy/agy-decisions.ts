/**
 * Antigravity CLI (agy) 的 ask_question 交互卡片转换与 ConPTY 按键驱动：
 * 经阶段 0 真机实测验证（agy 1.5.25）：
 * - 单选：Down (\x1b[B) × index → Enter (\r)
 * - 多选：按升序索引依次 Down + Space (" ") 勾选 → Enter (\r) 提交
 * - Write-in（自定义输入）：Down × options.length → Enter → 写入文字 → Enter
 */
import type { Decision, DecisionAnswer } from "@carroxdock/shared";
import { keySequence } from "../../session/input";
import type { DecisionPtyContext } from "../types";
import { unwrapAgyArgs } from "./agy-tool-format";

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function buildAgyQuestionDecision(toolInput: unknown): Omit<Decision, "decisionId" | "createdAt" | "canAllowSession"> | null {
  const args = unwrapAgyArgs(toolInput);
  if (!Array.isArray(args.questions) || args.questions.length === 0) return null;
  const questions = args.questions
    .filter(isRec)
    .map((q) => {
      const rawOpts = Array.isArray(q.options) ? q.options : [];
      const options = rawOpts
        .map((o) => {
          if (typeof o === "string") return { label: o };
          if (isRec(o) && typeof o.label === "string") {
            return { label: o.label, ...(typeof o.description === "string" ? { description: o.description } : {}) };
          }
          return null;
        })
        .filter((x): x is { label: string; description?: string } => x !== null && x.label.length > 0);
      return {
        question: String(q.question ?? ""),
        multiSelect: q.is_multi_select === true || q.multiSelect === true,
        options,
      };
    })
    .filter((q) => q.question.length > 0 && q.options.length > 0);

  if (questions.length === 0) return null;
  const title = questions.length > 1 ? `Antigravity 提问（${questions.length} 题）` : "Antigravity 提问";
  return {
    kind: "question",
    toolName: "ask_question",
    title,
    inputPreview: questions.map((q) => q.question).join("\n"),
    questions,
    viaTerminal: true,
  };
}

/** 计算单道题要发往 ConPTY 的按键步骤（纯函数，便于单元测试） */
export function planAgyQuestionKeys(
  q: { multiSelect: boolean; options: Array<{ label: string }> },
  selectedLabels: string[],
  appCursor: boolean,
): string[] {
  const down = keySequence("down", appCursor);
  const seq: string[] = [];
  const labels = selectedLabels.map((s) => s.trim()).filter(Boolean);
  if (labels.length === 0) {
    seq.push("\x1b"); // Esc skip
    return seq;
  }

  const matchedIndices: number[] = [];
  const customTexts: string[] = [];
  for (const label of labels) {
    const idx = q.options.findIndex((o) => o.label === label);
    if (idx >= 0) matchedIndices.push(idx);
    else customTexts.push(label);
  }

  if (!q.multiSelect) {
    if (matchedIndices.length > 0) {
      const idx = matchedIndices[0]!;
      for (let i = 0; i < idx; i++) seq.push(down);
      seq.push("\r");
      return seq;
    }
    // Write-in... 在 agy 中固定位于最后一项（index = options.length）
    for (let i = 0; i < q.options.length; i++) seq.push(down);
    seq.push("\r");
    seq.push(customTexts[0]!);
    seq.push("\r");
    return seq;
  }

  // Multi-select：按升序定位并按 Space 勾选，最后 Enter 提交
  const sorted = [...new Set(matchedIndices)].sort((a, b) => a - b);
  let cursor = 0;
  for (const idx of sorted) {
    while (cursor < idx) {
      seq.push(down);
      cursor++;
    }
    seq.push(" ");
  }
  seq.push("\r");
  return seq;
}

export async function driveAgyQuestionDecision(
  decision: Decision,
  answer: DecisionAnswer,
  ctx: DecisionPtyContext,
  sleepFn: (ms: number) => Promise<void> = (ms) => Bun.sleep(ms),
): Promise<{ ok: boolean; error?: string }> {
  if (answer.action !== "answer") return { ok: false, error: "unsupported_action" };
  const questions = decision.questions ?? [];
  if (questions.length === 0) return { ok: false, error: "no_questions" };

  // 给 agy TUI 留一点点渲染缓冲
  await sleepFn(120);
  const appCursor = ctx.getApplicationCursorKeys();

  for (let qi = 0; qi < questions.length; qi++) {
    const q = questions[qi]!;
    const picked = answer.answers[q.question] ?? Object.values(answer.answers)[qi] ?? [];
    const keys = planAgyQuestionKeys(q, picked, appCursor);
    for (const k of keys) {
      ctx.writePty(k);
      await sleepFn(k.length > 2 ? 120 : 80);
    }
    if (qi + 1 < questions.length) {
      await sleepFn(250);
    }
  }
  return { ok: true };
}
