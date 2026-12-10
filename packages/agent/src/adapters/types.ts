/**
 * 多 Agent 核心适配器接口（Carrox Dock v2.0）：
 * 所有底层 Agent（Claude Code / Antigravity CLI `agy` / 未来扩展引擎）的差异均收敛在此契约内，
 * 上层控制端（Web PWA / 飞书 / Telegram / 守护进程）只消费统一协议与 capabilities。
 */
import type { AgentCapabilities, AgentKind, Decision, DecisionAnswer } from "@carroxdock/shared";
import type { DockConfig } from "../config";
import type { LoadedProduct } from "../product";
import type { TranscriptReader } from "../session/jsonl-reader";
import type { ToolFormat } from "../session/tool-format";

export interface SessionLaunchOverrides {
  /** 会话级 Claude settings.json 路径（供外部多模型启动器如 carrox-switch 传入） */
  settingsPath?: string;
  /** 会话级模型名覆盖（agy 传 --model，claude 传 --model） */
  model?: string;
  /** 会话级 .env 文件路径（注入该会话子进程的环境变量，如 GEMINI_API_KEY / GOOGLE_GEMINI_BASE_URL / 代理） */
  envFile?: string;
  /** 会话级窗口标题覆盖 */
  windowTitle?: string;
}

export interface AdapterPrepareContext {
  home: string;
  sessionId: string;
  cwd: string;
  continueLast: boolean;
  config: DockConfig;
  product: LoadedProduct | null;
  hookPort: number;
  hookToken: string;
  hookBaseUrl: string;
  baseEnv: Record<string, string | undefined>;
  overrides?: SessionLaunchOverrides;
}

export interface PreparedLaunch {
  argv: string[];
  env: Record<string, string>;
  nativeSessionId?: string;
  cleanup: () => void;
}

export interface NormalizedHookResult {
  event: string;
  body: Record<string, unknown>;
  /** 非阻塞工具提问（如 agy 的 ask_question）：由宿主通过 local decision 弹出卡片 */
  openLocalDecision?: {
    toolUseId: string;
    decision: Omit<Decision, "decisionId" | "createdAt" | "canAllowSession">;
  };
  /** 工具完成时关闭对应的 local decision（电脑端先答时自然收口） */
  closeLocalDecisionToolId?: string;
}

export interface DecisionPtyContext {
  writePty: (data: string) => void;
  getScreenText: () => Promise<string>;
  getApplicationCursorKeys: () => boolean;
}

export interface TrustSelectionStep {
  /** 是否已在期望选项上（可直接回车） */
  shouldEnter: boolean;
  /** 不在目标选项上时应按的方向键；undefined 表示无法识别当前高亮 */
  moveKey?: "up" | "down";
}

export interface AgentAdapter {
  readonly kind: AgentKind;
  readonly displayName: string;
  readonly shortLabel: string;
  readonly capabilities: AgentCapabilities;

  /** 环境检查：返回 null 表示可用，否则返回中文错误说明 */
  checkBinary(cfg: DockConfig): string | null;

  /** 诊断用：解析版本与路径信息 */
  inspectBinary(cfg: DockConfig): { ok: boolean; path?: string; version?: string; error?: string };

  /** 准备单次会话的启动参数、环境变量与钩子/MCP 挂载 */
  prepareSession(ctx: AdapterPrepareContext): PreparedLaunch;

  /** 创建对应原生对话日志的增量读取器 */
  createTranscriptReader(path: string): TranscriptReader;

  /** 归一化钩子事件载荷，屏蔽不同 Agent 的字段与事件名差异 */
  normalizeHookEvent(event: string, body: Record<string, unknown>): NormalizedHookResult;

  /** 当用户从手机/飞书/TG 回答走终端驱动的 local decision（如 agy ask_question）时执行 */
  driveLocalDecision?: (
    decision: Decision,
    answer: DecisionAnswer,
    ctx: DecisionPtyContext,
  ) => Promise<{ ok: boolean; error?: string }>;

  /** 工具调用人类可读格式化 */
  formatTool(name: unknown, input: unknown, cwd?: string): ToolFormat;

  /** 判断是否为写入类工具并提取绝对路径（供 ArtifactTracker 跨目录追踪） */
  extractWrittenFile(toolName: string, toolInput: unknown): { path: string; action: "created" | "modified" } | null;

  /** 清理嵌套会话标记环境变量 */
  nestedEnvKeys(): readonly string[];

  /** 启动阶段信任目录对话框的选项定位逻辑 */
  selectTrustStep(yes: boolean, screenText: string): TrustSelectionStep;
}
