/**
 * Append-only JSONL audit log for writes and connection changes.
 *
 * Default path: audit.jsonl next to the connections file. Override with
 * MCP_MYSQL_AUDIT_LOG=/path/to/audit.jsonl; disable with "off".
 * Rotation keeps one backup (audit.jsonl.1) at MCP_MYSQL_AUDIT_MAX_BYTES.
 *
 * The log never contains passwords. Statements are stored as written, so a
 * literal can contain sensitive data: protect the file like the store.
 */
import fs from "node:fs";
import path from "node:path";
import { CONFIG } from "./config.js";
import { storePath } from "./store.js";

export function auditPath() {
  const configured = process.env.MCP_MYSQL_AUDIT_LOG;
  if (configured === "off" || configured === "false") return null;
  if (configured) return configured;
  return path.join(path.dirname(storePath()), "audit.jsonl");
}

/** Truncates a statement/value for the log. */
export function clipSql(value, max = 32768) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function rotate(file) {
  if (!CONFIG.auditMaxBytes) return;
  try {
    if (fs.statSync(file).size < CONFIG.auditMaxBytes) return;
    const backup = `${file}.1`;
    fs.rmSync(backup, { force: true });
    fs.renameSync(file, backup);
  } catch {
    // The file does not exist yet.
  }
}

export function audit(event, data = {}) {
  const file = auditPath();
  if (!file) return;

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    rotate(file);
    fs.appendFileSync(
      file,
      `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    if (process.platform !== "win32") fs.chmodSync(file, 0o600);
  } catch {
    // Auditing must never break a tool call.
  }
}
