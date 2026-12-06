/**
 * Antigravity CLI (agy) 对话日志增量读取器：
 * 解析 brain/<conversationId>/.system_generated/logs/transcript_full.jsonl（或 transcript.jsonl），
 * 实现与 Claude JsonlReader 完全一致的 TranscriptReader 接口。
 */
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import type { HistoryItem, JsonlReadResult, TranscriptReader } from "../../session/jsonl-reader";

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 剥离 agy 在 USER_INPUT 中包裹的 <USER_REQUEST> 与 <ADDITIONAL_METADATA> 标签 */
export function cleanAgyUserContent(raw: string): string {
  let s = raw;
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(s);
  if (reqMatch) {
    s = reqMatch[1]!;
  } else {
    s = s.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "");
  }
  return s.trim();
}

export class AgyTranscriptReader implements TranscriptReader {
  readonly path: string;
  private offset = 0;
  private partial: Buffer = Buffer.alloc(0);
  parseErrors = 0;
  sessionSummary: string | undefined;
  private emittedThinking = new Set<string>();
  private emittedText = new Map<string, string>();
  private fallbackIndex = 0;

  constructor(path: string) {
    // 优先读未截断的 transcript_full.jsonl（若传入 transcript.jsonl 且同目录存在 full 版本则自动切换）
    const full = path.replace(/transcript\.jsonl$/, "transcript_full.jsonl");
    this.path = full !== path && existsSync(full) ? full : path;
  }

  readNew(): JsonlReadResult {
    const out: JsonlReadResult = { assistantTexts: [], commands: [], thinking: [], order: [] };
    if (!this.path || !existsSync(this.path)) return out;

    let chunk: Buffer;
    let fd: number;
    try { fd = openSync(this.path, "r"); } catch { return out; }
    try {
      const size = fstatSync(fd).size;
      if (size < this.offset) {
        this.offset = 0;
        this.partial = Buffer.alloc(0);
        this.emittedText.clear();
        this.emittedThinking.clear();
      }
      if (size === this.offset) return out;
      const len = size - this.offset;
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const n = readSync(fd, buf, got, len - got, this.offset + got);
        if (n <= 0) break;
        got += n;
      }
      this.offset += got;
      chunk = this.partial.length ? Buffer.concat([this.partial, buf.subarray(0, got)]) : buf.subarray(0, got);
    } catch {
      return out;
    } finally {
      try { closeSync(fd); } catch { /* ignore */ }
    }

    const lines: string[] = [];
    let start = 0;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 0x0a) {
        lines.push(chunk.subarray(start, i).toString("utf8"));
        start = i + 1;
      }
    }
    this.partial = Buffer.from(chunk.subarray(start));

    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      let obj: unknown;
      try { obj = JSON.parse(t); } catch { this.parseErrors++; continue; }
      if (!isRec(obj)) continue;

      const type = obj.type;
      const stepIdx = typeof obj.step_index === "number" ? obj.step_index : ++this.fallbackIndex;

      if (type === "USER_INPUT" && typeof obj.content === "string") {
        const cleaned = cleanAgyUserContent(obj.content);
        if (!this.sessionSummary && cleaned && !cleaned.startsWith("/")) {
          this.sessionSummary = cleaned;
        }
        continue;
      }

      if (type === "PLANNER_RESPONSE") {
        const mid = `agy-${stepIdx}`;
        if (typeof obj.thinking === "string" && obj.thinking.trim()) {
          const tKey = `${mid}:thinking`;
          if (!this.emittedThinking.has(tKey)) {
            this.emittedThinking.add(tKey);
            out.order.push({ kind: "thinking", index: out.thinking.length });
            out.thinking.push({ key: tKey, messageId: mid, text: obj.thinking.trim() });
          }
        }
        if (typeof obj.content === "string" && obj.content.trim()) {
          const text = obj.content;
          if (this.emittedText.get(mid) !== text) {
            this.emittedText.set(mid, text);
            out.order.push({ kind: "text", index: out.assistantTexts.length });
            out.assistantTexts.push({ messageId: mid, text });
          }
        }
      }
    }
    return out;
  }

  readHistory(limit = 50): HistoryItem[] {
    if (!this.path || !existsSync(this.path)) return [];
    let raw = "";
    try { raw = readFileSync(this.path, "utf8"); } catch { return []; }
    const items: HistoryItem[] = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t) continue;
      let obj: unknown;
      try { obj = JSON.parse(t); } catch { continue; }
      if (!isRec(obj)) continue;
      if (obj.type === "USER_INPUT" && typeof obj.content === "string") {
        const text = cleanAgyUserContent(obj.content);
        if (!text) continue;
        if (!this.sessionSummary && !text.startsWith("/")) this.sessionSummary = text;
        items.push({ kind: "user", text });
      } else if (obj.type === "PLANNER_RESPONSE" && typeof obj.content === "string" && obj.content.trim()) {
        const stepIdx = typeof obj.step_index === "number" ? obj.step_index : items.length;
        items.push({ kind: "assistant", text: obj.content, messageId: `agy-${stepIdx}` });
      }
    }
    return items.slice(-limit);
  }
}
