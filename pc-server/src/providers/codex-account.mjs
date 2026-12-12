import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const UNKNOWN_ACCOUNT = Object.freeze({
  signedIn: false,
  name: "",
  email: "",
  label: "未登录或无法识别",
  accountId: "",
  userId: "",
  planType: "",
  lastRefresh: "",
  authFingerprint: "",
});

function jwtClaims(token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function hashAuthPayload(rawText) {
  if (!rawText) return "";
  return createHash("sha256").update(rawText).digest("hex").slice(0, 16);
}

export async function readCodexAccount(codexHome) {
  try {
    const rawText = await readFile(resolve(codexHome, "auth.json"), "utf8");
    const authFingerprint = hashAuthPayload(rawText);
    const auth = JSON.parse(rawText);
    const idClaims = jwtClaims(auth?.tokens?.id_token);
    const accessClaims = jwtClaims(auth?.tokens?.access_token);
    const authClaims = idClaims?.["https://api.openai.com/auth"]
      || accessClaims?.["https://api.openai.com/auth"]
      || null;
    const name = clean(idClaims?.name);
    const email = clean(idClaims?.email);
    const accountId = clean(auth?.tokens?.account_id) || clean(authClaims?.chatgpt_account_id);
    const userId = clean(authClaims?.chatgpt_user_id);
    const planType = clean(authClaims?.chatgpt_plan_type);
    const lastRefresh = clean(auth?.last_refresh);
    if (!name && !email) {
      return {
        ...UNKNOWN_ACCOUNT,
        accountId,
        userId,
        planType,
        lastRefresh,
        authFingerprint,
      };
    }
    return {
      signedIn: true,
      name,
      email,
      label: name && email && name.toLowerCase() !== email.toLowerCase()
        ? `${name} · ${email}`
        : (email || name),
      accountId,
      userId,
      planType,
      lastRefresh,
      authFingerprint,
    };
  } catch {
    return { ...UNKNOWN_ACCOUNT };
  }
}
