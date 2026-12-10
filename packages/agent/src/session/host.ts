import { basename } from "node:path";
import type { AgentKind, BrowserMsg, SessionState, SessionSummary } from "@carroxdock/shared";
import { buildClaudeArgs, buildClaudeEnv, CLAUDE_NESTED_ENV } from "../adapters/claude";
import { createAdapter, resolveDefaultAgent } from "../adapters/registry";
import { loadConfig, type DockConfig } from "../config";
import { ensureDaemon } from "../daemon/daemon";
import { ensureLocal } from "../identity";
import { initLog, log } from "../log";
import { homeDir } from "../paths";
import { loadProduct } from "../product";
import { ConsoleMirror, initialPtySize, type MirrorStdout } from "./console-mirror";
import { InputHandler, keySequence } from "./input";
import { DaemonLink } from "./daemon-link";
import { startHookServer, type HookServerHandle } from "./hook-server";
import { hookBase, newHookToken } from "./plugin";
import { spawnPty, type PtyProcess } from "./pty";
import { sessionBaseEnv } from "./login-env";
import { BlockStore } from "./block-store";
import { ArtifactTracker } from "./artifacts";
import { BlockEngine } from "./block-engine";
import { DecisionManager } from "./decisions";
import { ScreenModel } from "./screen-model";
import { TerminalView, TRUST_PROMPT_RE, detectStartupDialog } from "./terminal-view";

export { buildClaudeArgs, buildClaudeEnv };
export const NESTED_ENV = CLAUDE_NESTED_ENV;

export const TRUST_YES = "信任此目录";
export const TRUST_NO = "不信任，退出";

export interface SessionArgs {
  hostId: string;
  cwd: string;
  origin: "pc" | "phone";
  continueLast: boolean;
  agent?: AgentKind;
  settingsPath?: string;
  model?: string;
  envFile?: string;
}

export function parseSessionArgs(flags: Record<string, string | boolean>): SessionArgs | null {
  const hostId = typeof flags["host-id"] === "string" ? flags["host-id"] : "";
  const cwd = typeof flags.cwd === "string" ? flags.cwd : "";
  if (!hostId || !cwd) return null;
  const rawAgent = typeof flags.agent === "string" ? flags.agent.trim().toLowerCase() : "";
  const agent: AgentKind | undefined = rawAgent === "agy" ? "agy" : rawAgent === "claude" ? "claude" : undefined;
  const settingsPath = typeof flags.settings === "string" && flags.settings.trim() ? flags.settings.trim() : undefined;
  const model = typeof flags.model === "string" && flags.model.trim() ? flags.model.trim() : undefined;
  const envFile = typeof flags["env-file"] === "string" && flags["env-file"].trim() ? flags["env-file"].trim() : undefined;
  return {
    hostId,
    cwd,
    origin: flags.origin === "phone" ? "phone" : "pc",
    continueLast: flags.continue === true || flags.continue === "true",
    ...(agent ? { agent } : {}),
    ...(settingsPath ? { settingsPath } : {}),
    ...(model ? { model } : {}),
    ...(envFile ? { envFile } : {}),
  };
}

export function sessionTitle(cwd: string, sessionId: string): string {
  return `${basename(cwd) || cwd} · ${sessionId.slice(0, 8)}`;
}

export interface SessionHostHandle {
  sessionId: string;
  claudePid: number;
  summary: () => SessionSummary;
  state: () => SessionState;
  hookBase: string;
  writePcInput: (data: string) => void;
  requestClose: () => void;
  setBrowserMsgHandler: (fn: ((from: string, msg: BrowserMsg) => void) | null) => void;
  setSyncHandler: (fn: ((browser: string, lastSeq: number) => void) | null) => void;
  sendOut: (to: string, msg: import("@carroxdock/shared").AgentMsg) => void;
  sendPush: (kind: "decision" | "done" | "error") => void;
  setPermissionHandler: (fn: ((body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>) | null) => void;
  setPermissionAbortHandler: (fn: ((body: Record<string, unknown>) => void) | null) => void;
  setHookEventHandler: (fn: ((rec: { event: string; body: Record<string, unknown>; receivedAt: number }) => void) | null) => void;
  onPtyOutput: (fn: ((chunk: string) => void) | null) => void;
  phoneTexts: () => string[];
  blockStore: () => BlockStore;
  blockEngine: () => BlockEngine;
  pendingDecisionCount: () => number;
  setPendingDecisionCountProvider: (fn: (() => number) | null) => void;
  setDecisionSyncProvider: (fn: ((browser: string) => void) | null) => void;
  setDecisionRespondHandler: (fn: ((decisionId: string, answer: import("@carroxdock/shared").DecisionAnswer) => { ok: boolean; code?: string }) | null) => void;
  lastPcKeyAt: () => number;
  ptySize: () => { cols: number; rows: number };
  resizePty: (cols: number, rows: number) => void;
  screen: () => ScreenModel;
  terminal: () => TerminalView;
  exited: Promise<number>;
}

export async function startSessionHost(args: SessionArgs & { home?: string }): Promise<SessionHostHandle> {
  const home = args.home ?? homeDir();
  initLog("session", home);
  const cfg: DockConfig = loadConfig(home);
  const product = loadProduct(home);
  const agentKind: AgentKind = args.agent ?? resolveDefaultAgent(cfg, product);
  const adapter = createAdapter(agentKind);
  ensureLocal(home);
  void ensureDaemon(home).catch(() => false);

  const startedAt = Date.now();
  let phase: SessionState["phase"] = "starting";
  let since = startedAt;
  let claudeSessionId: string | undefined;
  let transcriptPath: string | undefined;
  let model: string | undefined;
  let permissionMode: string | undefined;
  void transcriptPath;

  let browserMsgHandler: ((from: string, msg: BrowserMsg) => void) | null = null;
  let syncHandler: ((browser: string, lastSeq: number) => void) | null = null;
  let permissionHandler: ((body: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>) | null = null;
  let permissionAbortHandler: ((body: Record<string, unknown>) => void) | null = null;
  let hookEventHandler: ((rec: { event: string; body: Record<string, unknown>; receivedAt: number }) => void) | null = null;
  let ptyOutputHandler: ((chunk: string) => void) | null = null;
  let inputHandler: InputHandler | null = null;
  let terminalRef: TerminalView | null = null;
  let screenRef: ScreenModel | null = null;

  const blockStore = new BlockStore();
  let linkRef: DaemonLink | null = null;
  let lastSummaryAt = 0;
  let summaryTimer: ReturnType<typeof setTimeout> | null = null;
  const sendSummaryThrottled = () => {
    if (!linkRef) return;
    const now = Date.now();
    if (now - lastSummaryAt >= 1000) { lastSummaryAt = now; linkRef.sendSummary(summary()); return; }
    if (!summaryTimer) { summaryTimer = setTimeout(() => { summaryTimer = null; lastSummaryAt = Date.now(); linkRef?.sendSummary(summary()); }, Math.max(0, 1000 - (now - lastSummaryAt))); (summaryTimer as unknown as { unref?: () => void }).unref?.(); }
  };
  const artifacts = new ArtifactTracker({
    home,
    cwd: args.cwd,
    sessionId: args.hostId,
    sessionTitle: sessionTitle(args.cwd, args.hostId),
    extractWrittenFile: (toolName, toolInput) => adapter.extractWrittenFile(toolName, toolInput),
    onChange: (changed) => {
      if (changed.length) linkRef?.sendArtifacts(changed, false, artifacts.all());
    },
  });
  const engine = new BlockEngine({
    cwd: args.cwd, store: blockStore, artifacts, doneMinSeconds: cfg.notify.doneMinSeconds,
    createTranscriptReader: (p) => adapter.createTranscriptReader(p),
    formatToolFn: (name, input, cwd) => adapter.formatTool(name, input, cwd),
    onBlocks: (blocks) => { linkRef?.sendOut("*", { type: "blocks", v: 1, sessionId: args.hostId, reset: false, blocks }); },
    onState: (st) => { linkRef?.sendOut("*", { type: "state", v: 1, sessionId: args.hostId, state: st }); sendSummaryThrottled(); },
    onPush: (kind) => { linkRef?.sendPush(kind); },
    getPhoneTexts: () => [...(inputHandler?.phoneTexts ?? [])],
  });
  let decisionRespondHandler: ((decisionId: string, answer: import("@carroxdock/shared").DecisionAnswer) => { ok: boolean; code?: string }) | null = null;
  let pendingCountProvider: (() => number) | null = null;
  let decisionSyncProvider: ((browser: string) => void) | null = null;
  const decisions = new DecisionManager({
    engine, cwd: args.cwd,
    onDecisionOpen: (d) => { linkRef?.sendOut("*", { type: "decision.open", v: 1, sessionId: args.hostId, decision: d }); },
    onDecisionClosed: (decisionId, outcome, by) => { linkRef?.sendOut("*", { type: "decision.closed", v: 1, sessionId: args.hostId, decisionId, outcome, by }); },
    onPush: (kind) => { linkRef?.sendPush(kind); },
  });
  decisionRespondHandler = (decisionId, answer) => decisions.respond(decisionId, answer);
  pendingCountProvider = () => decisions.pendingCount;
  // 重连同步：发送待处理选择的权威清单，浏览器据此替换（离线期间已关闭的卡片随之消失，P18-S6）
  decisionSyncProvider = (browser) => { linkRef?.sendOut(browser, { type: "decision.pending", v: 1, sessionId: args.hostId, decisions: decisions.pendingDecisions() }); };
  permissionHandler = (body, signal) => decisions.handlePermissionRequest(body, signal);
  permissionAbortHandler = (body) => decisions.notifyAbort(body);
  const defaultBrowserMsg = (from: string, msg: BrowserMsg): void => {
    if (msg.type === "block.full") {
      const full = blockStore.getFull(msg.blockId);
      if (full === undefined) { linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "not_found" }); return; }
      linkRef?.sendOut(from, { type: "block.full.result", v: 1, sessionId: args.hostId, blockId: msg.blockId, content: full, truncated: false });
      linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
      return;
    }
    if (msg.type === "decision.respond") {
      if (!decisionRespondHandler) { linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "decision_closed" }); return; }
      const r = decisionRespondHandler(msg.decisionId, msg.answer);
      linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: r.ok, ...(r.code ? { code: r.code } : {}) });
      return;
    }
    if (msg.type === "terminal.open") { void terminalRef?.open(from, msg.cols, msg.rows); return; }
    if (msg.type === "terminal.close") { terminalRef?.close(from); return; }
    if (msg.type === "terminal.refresh") { void terminalRef?.refresh(from); return; }
    if (msg.type === "terminal.snapshot") {
      void (async () => {
        if (!screenRef) {
          linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "not_found" });
          return;
        }
        await screenRef.flush();
        linkRef?.sendOut(from, {
          type: "terminal.snapshot.result",
          v: 1,
          reqId: msg.reqId,
          sessionId: args.hostId,
          text: screenRef.snapshotText(),
          cols: screenRef.cols,
          rows: screenRef.rows,
          altBuffer: screenRef.isAlternateBuffer,
        });
      })();
      return;
    }
    if (msg.type === "terminal.scroll") {
      void (async () => {
        const r = terminalRef ? await terminalRef.scroll(from, msg.epoch, msg.deltaLines) : { ok: false, code: "not_found" };
        linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: r.ok, ...(r.code ? { code: r.code } : {}) });
      })();
      return;
    }
    if (!inputHandler) return;
    if (msg.type === "input.text") {
      // 启动阶段（信任目录、风险确认等提示尚未处理）拒绝文字输入：文字后的回车会选中对话框的默认项 No, exit（P17-S8 用户实测）
      const submit = msg.submit !== false;
      if (submit && engine.state.phase === "starting") {
        linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "busy", message: `${adapter.displayName} 还在启动，可能在等你处理信任目录等提示；请先处理提示卡片或打开终端面板` });
        return;
      }
      // 键盘面板"只输入不回车"：按键语义，不登记为手机提问，也不做电脑打字保护
      if (!submit) {
        void inputHandler.handleText(msg.text, false).then(() => {
          linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
        }).catch(() => linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "invalid" }));
        return;
      }
      // 电脑正在打字时保护：除非手机带了 force，否则拒绝并提示 pc_typing（P10-S3）
      if (!msg.force && mirrorRef && Date.now() - mirrorRef.lastPcKeyAt < cfg.pcTypingGuardSeconds * 1000) {
        linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "pc_typing" });
        return;
      }
      engine.notePhoneText(msg.text);
      void inputHandler.handleText(msg.text).then(() => {
        linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
      }).catch(() => linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: false, code: "invalid" }));
      return;
    }
    if (msg.type === "input.keys") {
      inputHandler.handleKeys(msg.keys);
      linkRef?.sendOut(from, { type: "ack", v: 1, reqId: msg.reqId, ok: true });
    }
  };

  const link = new DaemonLink({
    home,
    sessionId: args.hostId,
    cwd: args.cwd,
    origin: args.origin,
    startedAt,
    handlers: {
      onDaemonIn: (from, msg) => { try { if (browserMsgHandler) browserMsgHandler(from, msg); else defaultBrowserMsg(from, msg); } catch { /* ignore */ } },
      onSync: (browser, lastSeq) => {
        try {
          if (syncHandler) { syncHandler(browser, lastSeq); return; }
          const r = blockStore.since(lastSeq);
          link.sendOut(browser, { type: "blocks", v: 1, sessionId: args.hostId, reset: r.reset, blocks: r.blocks });
          link.sendOut(browser, { type: "state", v: 1, sessionId: args.hostId, state: engine.state });
          const artList = artifacts.refreshAll();
          if (artList.length) link.sendOut(browser, { type: "artifacts", v: 1, sessionId: args.hostId, reset: true, items: artList });
          try { decisionSyncProvider?.(browser); } catch { /* ignore */ }
          if (terminalRef) link.sendOut(browser, terminalRef.statusMsg());
          else { const sz = mirrorRef ? mirrorRef.windowSize : { cols: 120, rows: 40 }; link.sendOut(browser, { type: "terminal.status", v: 1, sessionId: args.hostId, open: false, narrow: false, cols: sz.cols, rows: sz.rows }); }
        } catch { /* ignore */ }
      },
      onClose: () => requestClose(),
      onPresence: (browser, state) => { if (state === "leave") terminalRef?.presenceLeave(browser); },
      onTestPcInput: (data) => mirror.handlePcInput(data),
    },
  });

  linkRef = link;
  let mirrorRef: ConsoleMirror | null = null;
  const hookToken = newHookToken();
  let hooks!: HookServerHandle;
  const markReady = () => {
    if (engine.state.phase !== "starting") return;
    // 停在启动对话框（跳过权限风险确认、信任目录等）时不得视为就绪（P17-S3）：须用户在窗口/面板作答后才进入空闲
    try { if (screenRef && detectStartupDialog(screenRef.visibleText())) return; } catch { /* ignore */ }
    if (terminalRef?.startupNotifiedKind === "bypass_confirm") return;
    engine.setPhaseExternal("idle");
    phase = "idle"; since = Date.now();
    link.sendSummary(summary());
  };
  let screenReadyTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleScreenReady = () => {
    if (engine.state.phase !== "starting" || screenReadyTimer) return;
    screenReadyTimer = setTimeout(() => {
      screenReadyTimer = null;
      // ConPTY 启动时会自发输出清屏/标题等握手序列（无可见文字），不能算"屏幕就绪"；
      // 否则静默卡住（如 FAKE_STARTUP_DELAY_MS 模拟的启动停滞）也会在 800ms 后误判 idle，
      // P10-S1 的 startup_prompt 将永远无法触发。只在有可见文字时才视为就绪。
      void (async () => {
        try { await screenRef?.flush(); } catch { /* ignore */ }
        let text = "";
        try { text = screenRef?.visibleText() ?? ""; } catch { /* ignore */ }
        if (!text.trim()) return;
        markReady();
      })();
    }, 800);
    (screenReadyTimer as unknown as { unref?: () => void }).unref?.();
  };

  const localDecisionByToolId = new Map<string, string>();
  let ptyRef: PtyProcess | null = null;

  function summary(): SessionSummary {
    const st = engine.state;
    return {
      sessionId: args.hostId,
      title: sessionTitle(args.cwd, args.hostId),
      ...(engine.topic ? { topic: engine.topic } : {}),
      cwd: args.cwd,
      origin: args.origin,
      startedAt,
      ...(engine.claudeSessionId || claudeSessionId ? { claudeSessionId: engine.claudeSessionId ?? claudeSessionId } : {}),
      ...(engine.model || model ? { model: engine.model ?? model } : {}),
      ...(engine.permissionMode || permissionMode ? { permissionMode: engine.permissionMode ?? permissionMode } : {}),
      agent: adapter.kind,
      agentLabel: adapter.displayName,
      capabilities: adapter.capabilities,
      state: st,
      pendingDecisions: pendingCountProvider ? pendingCountProvider() : 0,
      lastSeq: blockStore.lastSeq,
    };
  }

  hooks = startHookServer({
    token: hookToken,
    onEvent: (rec) => {
      try {
        const norm = adapter.normalizeHookEvent(rec.event, rec.body);
        const b = norm.body;
        if (typeof b.session_id === "string" && b.session_id) claudeSessionId = b.session_id;
        if (typeof b.transcript_path === "string" && b.transcript_path) transcriptPath = b.transcript_path;
        if (typeof b.model === "string" && b.model) model = b.model;
        if (typeof b.permission_mode === "string" && b.permission_mode) permissionMode = b.permission_mode;
        log("info", "session", "hook", { agent: adapter.kind, event: norm.event, sessionId: args.hostId });
        engine.handleEvent(norm.event, b, rec.receivedAt);

        if (norm.openLocalDecision && adapter.driveLocalDecision) {
          const { toolUseId, decision } = norm.openLocalDecision;
          const driver = adapter.driveLocalDecision;
          const decId = decisions.openLocal(decision, (answer) => {
            if (answer.action !== "answer") return { ok: false, code: "invalid" };
            const fullDecision = decisions.pendingDecisions().find((d) => d.decisionId === decId);
            if (!fullDecision || !ptyRef) return { ok: false, code: "invalid" };
            if (engine.state.phase === "waiting_decision") engine.setPhaseExternal("thinking");
            void driver(fullDecision, answer, {
              writePty: (data) => ptyRef?.write(data),
              getScreenText: async () => {
                try { await screenRef?.flush(); } catch { /* ignore */ }
                return screenRef?.visibleText() ?? "";
              },
              getApplicationCursorKeys: () => screenRef?.applicationCursorKeys ?? false,
            }).catch((err) => {
              log("warn", "session", "driveLocalDecision failed", { error: String(err).slice(0, 120) });
              engine.upsertExternal({
                id: `n-q-fail-${Date.now()}`,
                ts: Date.now(),
                kind: "notice",
                level: "warn",
                text: "自动填写终端选项失败，请在电脑窗口或发送 /screen 手动操作",
              });
            });
            return { ok: true };
          });
          localDecisionByToolId.set(toolUseId, decId);
          engine.setPhaseExternal("waiting_decision");
        }

        if (norm.closeLocalDecisionToolId) {
          const decId = localDecisionByToolId.get(norm.closeLocalDecisionToolId);
          if (decId) {
            localDecisionByToolId.delete(norm.closeLocalDecisionToolId);
            if (decisions.isLocalOpen(decId)) {
              decisions.closeLocal(decId, "answered", "pc");
            }
            if (decisions.pendingCount === 0 && engine.state.phase === "waiting_decision") {
              engine.setPhaseExternal("thinking");
            }
          }
        }

        if (norm.event === "PostToolUse" || norm.event === "PostToolUseFailure" || norm.event === "PermissionDenied") decisions.notifyToolEvent(norm.event, b);
        else if (norm.event === "UserPromptSubmit" || norm.event === "Stop" || norm.event === "SubagentStop") {
          decisions.notifySessionSignal(norm.event, b);
          if (norm.event === "Stop" && localDecisionByToolId.size > 0) {
            for (const decId of localDecisionByToolId.values()) {
              if (decisions.isLocalOpen(decId)) decisions.closeLocal(decId, "cancelled", "pc");
            }
            localDecisionByToolId.clear();
          }
        }
        phase = engine.state.phase; since = engine.state.since;
        if (norm.event === "SessionStart") {
          link.sendSummary(summary());
        } else if (engine.state.phase === "starting") {
          markReady();
        }
        hookEventHandler?.({ event: norm.event, body: b, receivedAt: rec.receivedAt });
      } catch (e) { log("warn", "session", "hook handle error", { error: String(e).slice(0, 120) }); }
    },
    onPermissionRequest: async (body, signal) => {
      if (permissionHandler) return permissionHandler(body, signal);
      return {};
    },
    onPermissionAbort: (body) => { try { permissionAbortHandler?.(body); } catch { /* ignore */ } },
  });

  const overrides = (args.settingsPath || args.model || args.envFile)
    ? {
      ...(args.settingsPath ? { settingsPath: args.settingsPath } : {}),
      ...(args.model ? { model: args.model } : {}),
      ...(args.envFile ? { envFile: args.envFile } : {}),
    }
    : undefined;
  const prepared = adapter.prepareSession({
    home,
    sessionId: args.hostId,
    cwd: args.cwd,
    continueLast: args.continueLast,
    config: cfg,
    product,
    hookPort: hooks.port,
    hookToken,
    hookBaseUrl: hookBase(hooks.port, hookToken),
    baseEnv: sessionBaseEnv(process.env),
    ...(overrides ? { overrides } : {}),
  });
  const stdout = process.stdout as unknown as MirrorStdout;
  const initSize = initialPtySize(
    typeof process.stdout.columns === "number" ? { cols: process.stdout.columns, rows: process.stdout.rows ?? 40 } : null,
  );
  const pty: PtyProcess = spawnPty(prepared.argv, { cwd: args.cwd, env: prepared.env, cols: initSize.cols, rows: initSize.rows });
  ptyRef = pty;
  const screen = new ScreenModel(initSize.cols, initSize.rows);
  screenRef = screen;
  inputHandler = new InputHandler({ write: (s) => pty.write(s), getApplicationCursorKeys: () => screenRef?.applicationCursorKeys ?? false });
  const terminal = new TerminalView({
    sessionId: args.hostId, screen,
    send: (to, msg) => link.sendOut(to, msg),
    writePty: (d) => pty.write(d as string),
    resizePty: (c, r) => pty.resize(c, r),
    getWindowSize: () => (mirrorRef ? mirrorRef.windowSize : initSize),
    getLastPcKeyAt: () => (mirrorRef ? mirrorRef.lastPcKeyAt : 0),
    narrowIdleSeconds: cfg.narrowIdleSeconds,
  });
  terminalRef = terminal;

  /**
   * 信任目录提示 → 手机选择卡片（用户 2026-11-23 决定 D13：由用户在手机上点，不自动确认）。
   * 手机回答后，由当前 AgentAdapter 识别屏幕高亮并按键确认；电脑先处理时撤销卡片。
   */
  function openTrustDecision(): void {
    const question = `是否信任目录 ${args.cwd}？`;
    const id = decisions.openLocal({
      kind: "question", toolName: "TrustFolder", title: "是否信任此目录", inputPreview: args.cwd,
      questions: [{ question, header: "信任目录", multiSelect: false, options: [
        { label: TRUST_YES, description: "Yes, I trust this folder" },
        { label: TRUST_NO, description: `No, exit：${adapter.displayName} 退出，会话结束` },
      ] }],
    }, (answer) => {
      if (answer.action !== "answer") return { ok: false, code: "invalid" };
      const pick = Object.values(answer.answers)[0]?.[0];
      if (pick !== TRUST_YES && pick !== TRUST_NO) return { ok: false, code: "invalid" };
      void selectTrustOption(pick === TRUST_YES);
      return { ok: true };
    });
    let missing = 0;
    const watch = setInterval(() => {
      if (!decisions.isLocalOpen(id)) { clearInterval(watch); return; }
      let visible = true;
      try { visible = TRUST_PROMPT_RE.test(screen.visibleText()); } catch { /* ignore */ }
      missing = visible ? 0 : missing + 1;
      if (missing >= 2) { clearInterval(watch); decisions.closeLocal(id, "cancelled", "pc"); }
    }, 500);
    (watch as unknown as { unref?: () => void }).unref?.();
  }
  async function selectTrustOption(yes: boolean): Promise<void> {
    for (let i = 0; i < 6; i++) {
      try { await screen.flush(); } catch { /* ignore */ }
      const t = screen.visibleText();
      if (!TRUST_PROMPT_RE.test(t)) return; // 对话框已不在
      const step = adapter.selectTrustStep(yes, t);
      if (step.shouldEnter) { pty.write("\r"); return; }
      if (!step.moveKey && i > 0) break; // 看不出高亮在哪，不盲按回车
      if (step.moveKey) pty.write(keySequence(step.moveKey, screen.applicationCursorKeys));
      await Bun.sleep(600);
    }
    engine.upsertExternal({ id: `n-trust-fail-${Date.now()}`, ts: Date.now(), kind: "notice", level: "warn", text: "无法自动完成信任目录的选择，请在终端面板或电脑窗口中操作" });
  }

  terminal.startStartupWatch(() => engine.state.phase, startedAt, (ev) => {
    if (ev === "bypass_confirm") {
      engine.upsertExternal({ id: `n-bypass-${Date.now()}`, ts: Date.now(), kind: "notice", level: "warn", text: "首次以跳过权限模式启动：请在电脑窗口或终端面板中选择接受（Yes, I accept）" });
      engine.setPhaseExternal("starting", "bypass_confirm");
      link.sendPush("decision");
    } else if (ev === "trust_prompt") {
      engine.upsertExternal({ id: `n-trust-${Date.now()}`, ts: Date.now(), kind: "notice", level: "warn", text: `${adapter.displayName} 在询问是否信任此目录，请在手机卡片、电脑窗口或终端面板中选择` });
      engine.setPhaseExternal("starting", "startup_prompt");
      openTrustDecision(); // 推送由选择管理发出
    } else {
      engine.upsertExternal({ id: `n-startup-${Date.now()}`, ts: Date.now(), kind: "notice", level: "warn", text: `${adapter.displayName} 停在启动提示上，请在电脑窗口或终端面板中处理` });
      engine.setPhaseExternal("starting", "startup_prompt");
      link.sendPush("decision");
    }
    link.sendSummary(summary());
  });
  const mirror = new ConsoleMirror({
    pty,
    stdin: process.stdin as never,
    stdout,
    isNarrow: () => terminal.isNarrow,
    onExitNarrow: () => terminal.noteWindowResize(),
    onPcKey: () => terminal.notePcKey(),
    onOutput: (chunk) => {
      screen.push(chunk);
      scheduleScreenReady();
      try { ptyOutputHandler?.(chunk); } catch { /* ignore */ }
    },
  });
  mirrorRef = mirror;
  mirror.start();
  // 斜杠命令等只写 JSONL、不发 Stop 的场景：周期补读，避免命令块漏掉（E8 /model）
  const jsonlPoll = setInterval(() => { try { engine.readJsonlNow(); } catch { /* ignore */ } }, 1000);
  (jsonlPoll as unknown as { unref?: () => void }).unref?.();
  try { process.stdout.write(`\x1b]0;${adapter.shortLabel} · ${basename(args.cwd) || args.cwd}\x07`); } catch { /* ignore */ }
  link.connect();
  link.sendClaude(pty.pid);

  let finishing = false;
  let closeRequested = false;
  let resolveExited!: (code: number) => void;
  const exited = new Promise<number>((res) => { resolveExited = res; });

  const signalHandlers: Array<[string, () => void]> = [];
  const onSignal = () => requestClose();
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
    try {
      process.on(sig as never, onSignal);
      signalHandlers.push([sig, onSignal]);
    } catch { /* ignore */ }
  }

  function finish(code: number, reason: "exited" | "closed"): void {
    if (finishing) return;
    finishing = true;
    if (screenReadyTimer) { clearTimeout(screenReadyTimer); screenReadyTimer = null; }
    try { clearInterval(jsonlPoll); } catch { /* ignore */ }
    for (const [sig, fn] of signalHandlers) { try { process.removeListener(sig as never, fn as never); } catch { /* ignore */ } }
    phase = "ended";
    try { terminalRef?.dispose(); } catch { /* ignore */ }
    try { screenRef?.dispose(); } catch { /* ignore */ }
    try { decisions.dispose(); } catch { /* ignore */ }
    try { engine.dispose(); } catch { /* ignore */ }
    if (summaryTimer) { clearTimeout(summaryTimer); summaryTimer = null; }
    try { link.sendEnded(reason, reason === "exited" ? code : 0); } catch { /* ignore */ }
    try { mirror.stop(); } catch { /* ignore */ }
    try { hooks.stop(); } catch { /* ignore */ }
    try { prepared.cleanup(); } catch { /* ignore */ }
    // 给守护进程一点时间收到 host.ended 再断开
    setTimeout(() => { try { link.close(); } catch { /* ignore */ } }, 50);
    log("info", "session", "ended", { agent: adapter.kind, sessionId: args.hostId, reason, code });
    resolveExited(code);
  }

  function requestClose(): void {
    if (finishing || closeRequested) return;
    closeRequested = true;
    try { pty.kill(); } catch { /* ignore */ }
    // 子进程被结束时 pty onExit 触发 finish(0)；兜底定时器避免挂死
    setTimeout(() => finish(0, "closed"), 3000);
  }

  pty.onExit((code) => {
    if (closeRequested) finish(0, "closed");
    else finish(code, "exited");
  });

  log("info", "session", "started", { agent: adapter.kind, sessionId: args.hostId, claudePid: pty.pid });

  return {
    sessionId: args.hostId,
    claudePid: pty.pid,
    summary,
    state: () => engine.state,
    hookBase: hooks.base,
    writePcInput: (data: string) => mirror.handlePcInput(data),
    requestClose,
    setBrowserMsgHandler: (fn) => { browserMsgHandler = fn; },
    setSyncHandler: (fn) => { syncHandler = fn; },
    sendOut: (to, msg) => link.sendOut(to, msg),
    sendPush: (kind) => link.sendPush(kind),
    setPermissionHandler: (fn) => { permissionHandler = fn; },
    setPermissionAbortHandler: (fn) => { permissionAbortHandler = fn; },
    setHookEventHandler: (fn) => { hookEventHandler = fn; },
    onPtyOutput: (fn) => { ptyOutputHandler = fn; },
    phoneTexts: () => [...(inputHandler?.phoneTexts ?? [])],
    blockStore: () => blockStore,
    blockEngine: () => engine,
    pendingDecisionCount: () => (pendingCountProvider ? pendingCountProvider() : 0),
    setPendingDecisionCountProvider: (fn) => { pendingCountProvider = fn; },
    setDecisionSyncProvider: (fn) => { decisionSyncProvider = fn; },
    setDecisionRespondHandler: (fn) => { decisionRespondHandler = fn; },
    lastPcKeyAt: () => mirror.lastPcKeyAt,
    ptySize: () => mirror.windowSize,
    resizePty: (cols, rows) => pty.resize(cols, rows),
    screen: () => screen,
    terminal: () => terminal,
    exited,
  };
}

/** session 子命令入口：宿主自身出错才用非 0（配置错误为 2，在 main 中处理） */
export async function runSessionCommand(flags: Record<string, string | boolean>): Promise<number> {
  const parsed = parseSessionArgs(flags);
  if (!parsed) {
    console.error("usage: cdock session --host-id <uuid> --cwd <dir> --origin pc|phone [--continue]");
    return 2;
  }
  const host = await startSessionHost(parsed);
  return host.exited;
}
