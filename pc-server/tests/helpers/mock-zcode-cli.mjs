#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "login") {
  process.stdout.write("请打开浏览器完成 Z.AI 授权：https://z.ai/oauth/authorize?client_id=mock-zcode&state=demo123\n");
  process.exit(0);
}
if (!args.includes("app-server")) {
  throw new Error("Mock ZCode 仅支持 app-server 或 login");
}

const dataBase = process.env.ZCODE_DATA_BASE_DIR || process.env.HOME || process.cwd();
const traceDir = resolve(dataBase, ".zcode-mock");
mkdirSync(traceDir, { recursive: true });
const traceFile = resolve(traceDir, "mock-trace.jsonl");
const storeFile = resolve(traceDir, "mock-sessions.json");

let sessions = {};
try {
  sessions = JSON.parse(readFileSync(storeFile, "utf8"));
} catch {}

const trace = (entry) => {
  appendFileSync(traceFile, `${JSON.stringify(entry)}\n`, "utf8");
};

trace({
  args,
  cwd: process.cwd(),
  builtinCfg: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE || "",
  personalCfg: process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || "",
});

const send = (payload) => process.stdout.write(`${JSON.stringify(payload)}\n`);
const reply = (id, result) => send({ id, result });
const notify = (method, params) => send({ method, params });

let nextServerReqId = 1;
const pendingServerReqs = new Map();

function askClient(method, params) {
  const id = `server-${nextServerReqId++}`;
  trace({ outboundMethod: method, id, params });
  return new Promise((resolveReq, rejectReq) => {
    const timer = setTimeout(() => {
      pendingServerReqs.delete(id);
      rejectReq(new Error(`Server request timeout: ${method}`));
    }, 3000);
    pendingServerReqs.set(id, { resolve: resolveReq, reject: rejectReq, timer });
    send({ id, method, params });
  });
}

function saveSessions() {
  writeFileSync(storeFile, JSON.stringify(sessions), "utf8");
}

const AVAILABLE_MODELS = [
  {
    ref: { providerId: "zai", modelId: "GLM-5.3" },
    label: "GLM-5.3",
    providerLabel: "Z.ai Coding Plan",
    contextWindow: 1000000,
    reasoning: {
      levels: [{ value: "low", label: "low" }, { value: "high", label: "high" }, { value: "max", label: "max" }],
      defaultLevel: "high",
    },
  },
  {
    ref: { providerId: "zai", modelId: "GLM-5.3-Flash" },
    label: "GLM-5.3-Flash",
    providerLabel: "Z.ai Coding Plan",
    contextWindow: 1000000,
    reasoning: {
      levels: [{ value: "low", label: "low" }, { value: "high", label: "high" }],
      defaultLevel: "high",
    },
  },
];

function buildSnapshot(session) {
  return {
    protocol: { name: "zcode", version: "1" },
    session: {
      sessionId: session.sessionId,
      title: session.title || "",
      mode: session.mode || "edit",
      model: session.model || { providerId: "zai", modelId: "GLM-5.3" },
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      workspace: session.workspace,
    },
    settings: {
      mode: { current: session.mode || "edit" },
      model: { available: AVAILABLE_MODELS },
    },
    projection: {
      sessionId: session.sessionId,
      mode: session.mode || "edit",
      status: "idle",
      pendingPermissions: [],
    },
    runtime: { eventSeq: session.seq || 0, stateRevision: session.rev || 0 },
    messages: session.messages || [],
    todos: [],
    todoGroups: [],
  };
}

const activeTurns = new Map();

setTimeout(() => {
  notify("startup/storageState", { phase: "checking", sequence: 1 });
  notify("startup/storageState", { phase: "ready", sequence: 2 });
}, 15);

createInterface({ input: process.stdin }).on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  trace(msg);

  // Response to server-to-client request
  if (msg.id !== undefined && !msg.method) {
    const waiter = pendingServerReqs.get(String(msg.id));
    if (!waiter) return;
    pendingServerReqs.delete(String(msg.id));
    clearTimeout(waiter.timer);
    if (msg.error) waiter.reject(new Error(msg.error.message || "Client error"));
    else waiter.resolve(msg.result);
    return;
  }

  const method = String(msg.method || "");
  const p = msg.params || {};

  try {
    if (method === "runtime/capabilities") {
      return reply(msg.id, { independentPlanState: true });
    }

    if (method === "session/list") {
      const list = Object.values(sessions).map((s) => ({
        sessionId: s.sessionId,
        title: s.title || "",
        mode: s.mode || "edit",
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        workspace: s.workspace,
      }));
      return reply(msg.id, { sessions: list });
    }

    if (method === "session/create") {
      const sessionId = `sess_${randomUUID()}`;
      const now = Date.now();
      const prefs = await askClient("session/requestRuntimePreferences", {
        sessionId,
        scope: "runtime-materialization",
      });
      if (prefs?.askUserQuestionAutoResolutionEnabled !== false) {
        throw new Error("askUserQuestionAutoResolutionEnabled must be false");
      }
      sessions[sessionId] = {
        sessionId,
        title: "",
        mode: p.mode || "edit",
        model: p.model || { providerId: "zai", modelId: "GLM-5.3" },
        thoughtLevel: p.thoughtLevel || "high",
        workspace: p.workspace,
        createdAt: now,
        updatedAt: now,
        seq: 0,
        rev: 1,
        messages: [],
      };
      saveSessions();
      return reply(msg.id, buildSnapshot(sessions[sessionId]));
    }

    if (method === "session/resume") {
      const s = sessions[p.sessionId];
      if (!s) throw new Error(`Session not found: ${p.sessionId}`);
      await askClient("session/requestRuntimePreferences", {
        sessionId: s.sessionId,
        scope: "user-execution",
      });
      return reply(msg.id, buildSnapshot(s));
    }

    if (method === "session/subscribe") {
      const s = sessions[p.sessionId];
      if (!s) throw new Error(`Session not found: ${p.sessionId}`);
      return reply(msg.id, { eventSeq: s.seq || 0, events: [], sessionId: s.sessionId });
    }

    if (method === "session/setMode") {
      const s = sessions[p.sessionId];
      if (s) {
        s.mode = p.mode;
        saveSessions();
      }
      return reply(msg.id, { response: "", snapshot: s ? buildSnapshot(s) : {} });
    }

    if (method === "session/setModel") {
      const s = sessions[p.sessionId];
      if (s) {
        s.model = p.model;
        saveSessions();
      }
      return reply(msg.id, { response: "", snapshot: s ? buildSnapshot(s) : {} });
    }

    if (method === "session/setThoughtLevel") {
      const s = sessions[p.sessionId];
      if (s) {
        s.thoughtLevel = p.thoughtLevel;
        saveSessions();
      }
      return reply(msg.id, { response: "", snapshot: s ? buildSnapshot(s) : {} });
    }

    if (method === "session/stop") {
      const active = activeTurns.get(p.sessionId);
      if (active) {
        active.cancelled = true;
        clearTimeout(active.timer);
        activeTurns.delete(p.sessionId);
        notify("session/event", {
          sessionId: p.sessionId,
          turnId: active.turnId,
          seq: ++sessions[p.sessionId].seq,
          type: "turn.completed",
          payload: { response: "", tokenCount: 0, toolCallCount: 0, duration: 0.05, resultType: "cancelled" },
          timestamp: Date.now(),
        });
      }
      return reply(msg.id, {});
    }

    if (method === "session/close") {
      return reply(msg.id, { closed: true });
    }

    if (method === "session/send") {
      const s = sessions[p.sessionId];
      if (!s) throw new Error(`Session not found: ${p.sessionId}`);
      const turnId = `turn_${randomUUID()}`;
      const text = String(p.content || "");
      const userMsgId = `msg_u_${randomUUID()}`;
      s.messages.push({
        info: { messageId: userMsgId, role: "user", time: { created: Date.now() }, model: p.modelSelection || s.model },
        parts: [{ type: "text", text }],
      });
      s.rev += 1;
      saveSessions();

      reply(msg.id, { sessionId: s.sessionId, accepted: true, stateRevision: s.rev });

      const emitEvent = (type, payload) => {
        s.seq += 1;
        notify("session/event", {
          sessionId: s.sessionId,
          turnId,
          seq: s.seq,
          type,
          payload,
          timestamp: Date.now(),
        });
      };

      emitEvent("turn.started", {});

      if (text === "wait") {
        const timer = setTimeout(() => {
          activeTurns.delete(s.sessionId);
          emitEvent("turn.completed", {
            response: "等待结束",
            tokenCount: 5,
            toolCallCount: 0,
            duration: 1,
            resultType: "success",
          });
        }, 5000);
        activeTurns.set(s.sessionId, { turnId, cancelled: false, timer });
        return;
      }

      if (text === "headers") {
        const hdrResp = await askClient("interaction/requestProviderRuntimeHeaders", {
          requestId: `${s.sessionId}:hdr`,
          sessionId: s.sessionId,
          turnId,
          workspace: s.workspace,
          modelSelection: s.model,
          providerId: s.model.providerId,
          reason: "model-request",
        });
        if (hdrResp?.headersApplied) {
          throw new Error("Expected headersApplied=false when unauthenticated");
        }
        emitEvent("turn.failed", {
          error: { type: "AuthError", message: hdrResp?.errorMessage || "Auth failed" },
          turnPhase: "model_request",
        });
        notify("state.updated", { sessionId: s.sessionId, reason: "prompt_failed", revision: ++s.rev, patch: {} });
        return;
      }

      if (text === "approval") {
        const permResp = await askClient("interaction/requestPermission", {
          requestId: `perm-${randomUUID()}`,
          sessionId: s.sessionId,
          turnId,
          toolCallId: "call-perm-1",
          toolName: "Bash",
          input: { command: "echo ok" },
          reason: "Run bash command",
          riskLevel: "medium",
          options: [
            { optionId: "allow_once", kind: "allow_once", name: "Allow once", response: { decision: "allow", reason: "Approved once" } },
            { optionId: "deny", kind: "deny", name: "Deny", response: { decision: "deny", reason: "Denied" } },
          ],
        });
        trace({ permissionResponse: permResp });
        if (permResp?.decision !== "allow") {
          emitEvent("turn.failed", { error: { type: "Denied", message: "用户拒绝授权" }, turnPhase: "tool" });
          return;
        }
      }

      if (text === "question") {
        const qResp = await askClient("interaction/requestUserInput", {
          requestId: `ask-${randomUUID()}`,
          sessionId: s.sessionId,
          turnId,
          toolCallId: "call-ask-1",
          toolName: "AskUserQuestion",
          prompt: "请选择运行环境",
          questions: [{
            header: "环境",
            question: "选择目标环境",
            multiSelect: false,
            options: [
              { label: "测试环境", description: "staging", value: "staging" },
              { label: "生产环境", description: "prod", value: "prod" },
            ],
          }],
          schema: { toolName: "AskUserQuestion" },
        });
        trace({ userInputResponse: qResp });
        if (qResp?.action !== "accept" || qResp?.content?.answers?.["选择目标环境"] !== "staging") {
          throw new Error(`Invalid AskUserQuestion response: ${JSON.stringify(qResp)}`);
        }
      }

      const replyText = text.includes('viewBox="0 0 800 500"')
        ? '```svg\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><rect x="340" y="190" width="120" height="120" fill="#2dd4bf"><animateTransform attributeName="transform" type="rotate" from="0 400 250" to="360 400 250" dur="5s" repeatCount="indefinite"/></rect></svg>\n```'
        : `完成：${text}`;

      emitEvent("model.streaming", { kind: "reasoning_delta", delta: "正在思考ZCode请求" });
      emitEvent("tool.updated", { kind: "started", toolCallId: "call-1", toolName: "Read", input: { file_path: "README.md" } });
      emitEvent("tool.updated", { kind: "result", toolCallId: "call-1", toolName: "Read", result: { success: true, output: "ok" } });
      emitEvent("model.streaming", { kind: "text_delta", delta: replyText });

      s.messages.push({
        info: { messageId: `msg_a_${randomUUID()}`, role: "assistant", time: { created: Date.now(), completed: Date.now() }, model: p.modelSelection || s.model },
        parts: [
          { type: "reasoning", text: "正在思考ZCode请求" },
          { type: "tool", callId: "call-1", tool: "Read", state: { status: "completed", input: { file_path: "README.md" }, output: "ok" } },
          { type: "text", text: replyText },
        ],
      });
      s.updatedAt = Date.now();
      saveSessions();

      setTimeout(() => {
        emitEvent("turn.completed", {
          response: replyText,
          tokenCount: 42,
          usage: { inputTokens: 20, outputTokens: 22 },
          toolCallCount: 1,
          duration: 0.08,
          resultType: "success",
        });
        notify("state.updated", {
          sessionId: s.sessionId,
          reason: "prompt_completed",
          revision: ++s.rev,
          patch: { status: "idle" },
        });
      }, 30);
      return;
    }

    throw new Error(`Unsupported mock method: ${method}`);
  } catch (err) {
    send({ id: msg.id, error: { code: -32000, message: err.message } });
  }
});
