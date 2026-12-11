export function redactLogText(value) {
  return String(value ?? "")
    .replace(/(?:\/|%2f|\\\/)connect(?:\/|%2f|\\\/)[^\s"'<>?#\\]+/gi, "/connect/[redacted]")
    .replace(/https?:\/\/[^/\s"'@]+@/gi, (match) => match.replace(/\/\/.*@/, "//[redacted]@"))
    .replace(/\b(?:set-cookie|cookie|authorization|proxy-authorization)\b["']?\s*[:=]\s*[^\r\n]+/gi, "[redacted header]")
    .replace(/\b(?:[a-z0-9_-]*token|client_secret|api[_-]?key|code_verifier)\b["']?\s*[:=]\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&#,;}\]"']+)/gi, "[redacted credential]")
    .replace(/\b(?:Bearer\s+|ya29[.])[-\w.~+/=]+/gi, "[redacted credential]")
    .replace(/[\w.!#$%&'*+/=?^{}\x60|~-]+(?:@|%40)[\w.-]+\.[a-z]{2,}/gi, "[redacted email]");
}
