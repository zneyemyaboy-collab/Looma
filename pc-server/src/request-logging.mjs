import { redactLogText } from "./log-redaction.mjs";

export function logRequestError(context, error, {
  now = Date.now,
  write = (line) => process.stderr.write(line),
} = {}) {
  const finishedAt = now();
  const entry = {
    timestamp: new Date(finishedAt).toISOString(),
    level: "error",
    event: "request_failed",
    requestId: context.requestId,
    method: context.method,
    path: redactLogText(context.path),
    threadId: redactLogText(context.threadId) || null,
    provider: redactLogText(context.provider) || null,
    profileId: redactLogText(context.profileId) || null,
    status: Number(error?.status) || 500,
    durationMs: Math.max(0, finishedAt - context.startedAt),
    error: {
      name: redactLogText(error?.name) || "Error",
      code: redactLogText(error?.code) || null,
      message: redactLogText(error?.message) || "Agent Control 请求失败",
      stack: redactLogText(error?.stack) || null,
    },
  };
  write(`${JSON.stringify(entry)}\n`);
  return entry;
}
