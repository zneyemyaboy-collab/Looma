#!/usr/bin/env node
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write("1.0.0\n");
  process.exit(0);
}
if (args[0] === "login" || (args[0] === "auth" && args[1] === "login")) {
  process.stdout.write("Open https://accounts.google.com/o/oauth2/v2/auth?client_id=mock-acp to finish login\n");
  process.exit(0);
}

const unsupportedLoad = process.env.MOCK_ACP_UNSUPPORTED_LOAD === "1";
const agentName = process.env.MOCK_ACP_AGENT_NAME || "mock-acp";
const sessions = new Map();
const pendingClientReplies = new Map();
let nextOutId = 1000;
let seq = 0;

function writeMsg(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendClientRequest(method, params) {
  const id = `cli-req-${nextOutId++}`;
  return new Promise((resolve, reject) => {
    pendingClientReplies.set(String(id), { resolve, reject });
    writeMsg({ jsonrpc: "2.0", id, method, params });
  });
}

function emitUpdate(sessionId, update) {
  writeMsg({
    jsonrpc: "2.0",
    method: "session/update",
    params: { sessionId, update },
  });
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.id !== undefined && msg.id !== null && !msg.method) {
    const entry = pendingClientReplies.get(String(msg.id));
    if (entry) {
      pendingClientReplies.delete(String(msg.id));
      if (msg.error) entry.reject(new Error(msg.error.message || "client error"));
      else entry.resolve(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    writeMsg({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: !unsupportedLoad },
        agentInfo: { name: agentName, version: "1.0.0" },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    seq += 1;
    const sessionId = `acp-sess-${seq}`;
    sessions.set(sessionId, { cwd: msg.params?.cwd || process.cwd(), model: "mock-fast" });
    writeMsg({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        models: {
          currentModelId: "mock-fast",
          availableModels: [
            { modelId: "mock-fast", name: "Mock Fast" },
            { modelId: "mock-pro", name: "Mock Pro" },
          ],
        },
      },
    });
    return;
  }

  if (msg.method === "session/load") {
    const sid = msg.params?.sessionId;
    if (unsupportedLoad) {
      writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: "Method not found: session/load" },
      });
      return;
    }
    if (!sessions.has(sid)) {
      sessions.set(sid, { cwd: msg.params?.cwd || process.cwd(), model: "mock-fast" });
    }
    writeMsg({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } });
    return;
  }

  if (msg.method === "session/set_config_option" || msg.method === "session/set_model") {
    const sess = sessions.get(msg.params?.sessionId);
    if (sess) sess.model = msg.params?.value || msg.params?.modelId || sess.model;
    writeMsg({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    const sid = msg.params?.sessionId;
    const sess = sessions.get(sid);
    if (sess?.cancel) sess.cancel();
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params?.sessionId;
    const promptBlocks = Array.isArray(msg.params?.prompt) ? msg.params.prompt : [];
    const promptText = promptBlocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    const activePrompt = promptText.includes("当前请求：")
      ? promptText.split("当前请求：").pop()
      : promptText;
    const sess = sessions.get(sid) || { cwd: process.cwd(), model: "mock-fast" };
    sessions.set(sid, sess);

    try {
      emitUpdate(sid, {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "正在思考并分析请求…" },
      });

      if (activePrompt.includes("[MOCK_ACP_ASK_PERMISSION]")) {
        const permRes = await sendClientRequest("session/request_permission", {
          sessionId: sid,
          toolCall: { toolCallId: "tc-perm-1", title: "运行受保护操作", kind: "execute" },
          options: [
            { optionId: "allow_once", name: "允许一次", kind: "allow_once" },
            { optionId: "reject_once", name: "拒绝", kind: "reject_once" },
          ],
        });
        const optId = permRes?.outcome?.optionId || "cancelled";
        emitUpdate(sid, {
          sessionUpdate: "tool_call",
          toolCallId: "tc-perm-1",
          title: "受保护操作",
          kind: "execute",
          status: optId.includes("allow") ? "completed" : "failed",
        });
        emitUpdate(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `权限选择结果：${optId}` },
        });
        writeMsg({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }

      if (activePrompt.includes("[MOCK_ACP_FS_READ:")) {
        const match = activePrompt.match(/\[MOCK_ACP_FS_READ:([^\]]+)\]/);
        const fileRes = await sendClientRequest("fs/read_text_file", {
          sessionId: sid,
          path: match?.[1] || "",
        });
        emitUpdate(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `读取内容：${String(fileRes?.content || "").trim()}` },
        });
        writeMsg({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }

      if (activePrompt.includes("[MOCK_ACP_TERMINAL]")) {
        const termCreated = await sendClientRequest("terminal/create", {
          sessionId: sid,
          command: process.execPath,
          args: ["-e", "console.log('mock-term-output')"],
          cwd: sess.cwd,
        });
        await sendClientRequest("terminal/wait_for_exit", {
          sessionId: sid,
          terminalId: termCreated.terminalId,
        });
        const out = await sendClientRequest("terminal/output", {
          sessionId: sid,
          terminalId: termCreated.terminalId,
        });
        await sendClientRequest("terminal/release", {
          sessionId: sid,
          terminalId: termCreated.terminalId,
        });
        emitUpdate(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `终端输出：${String(out?.output || "").trim()}` },
        });
        writeMsg({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
        return;
      }

      if (activePrompt.includes("[MOCK_ACP_SLOW]")) {
        emitUpdate(sid, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "慢任务开始…" },
        });
        await new Promise((resolveSlow) => {
          const timer = setTimeout(() => {
            sess.cancel = null;
            resolveSlow("timeout");
          }, 10_000);
          sess.cancel = () => {
            clearTimeout(timer);
            sess.cancel = null;
            resolveSlow("cancelled");
          };
        }).then((outcome) => {
          writeMsg({
            jsonrpc: "2.0",
            id: msg.id,
            result: { stopReason: outcome === "cancelled" ? "cancelled" : "end_turn" },
          });
        });
        return;
      }

      emitUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "tc-read-1",
        title: "检查工作区",
        kind: "read",
        status: "completed",
      });
      emitUpdate(sid, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `[${agentName}:${sess.model}] 已处理：${promptText.slice(0, 180)}` },
      });
      writeMsg({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    } catch (error) {
      writeMsg({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32000, message: error.message || "mock error" },
      });
    }
  }
});
