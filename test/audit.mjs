/**
 * Audit log: JSONL, 0600 permissions, rotation and opt-out.
 *
 *   npm run test:audit
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DIR = path.join(os.tmpdir(), "mcp-mysql-test");
const FILE = path.join(DIR, "audit.jsonl");
const STORE = path.join(DIR, "audit-store.json");

fs.mkdirSync(DIR, { recursive: true });
for (const file of [FILE, `${FILE}.1`, STORE]) fs.rmSync(file, { force: true });

process.env.MCP_MYSQL_AUDIT_LOG = FILE;
process.env.MCP_MYSQL_AUDIT_MAX_BYTES = "1";
process.env.MCP_MYSQL_STORE = STORE;
process.env.MCP_MYSQL_LANG = "en";

const { audit, auditPath, clipSql } = await import("../src/audit.js");

let failures = 0;
const check = (name, condition, detail = "") => {
  console.log(`${condition ? "OK   " : "FAIL"} ${name}${detail ? " -> " + detail : ""}`);
  if (!condition) failures++;
};

check("the path honours the environment", auditPath() === FILE, String(auditPath()));

audit("test.event", { connection: "local", sql: "SELECT 1" });
const lines = fs.readFileSync(FILE, "utf8").trim().split("\n");
const entry = JSON.parse(lines[0]);
check(
  "writes one JSON line with timestamp and fields",
  lines.length === 1 &&
    entry.event === "test.event" &&
    entry.connection === "local" &&
    entry.sql === "SELECT 1" &&
    typeof entry.ts === "string",
  lines[0],
);

const mode = fs.statSync(FILE).mode & 0o777;
check(
  "creates the file with 0600 permissions",
  process.platform === "win32" || (mode & 0o077) === 0,
  mode.toString(8),
);

audit("test.second", {});
const rotated = fs.existsSync(`${FILE}.1`) ? JSON.parse(fs.readFileSync(`${FILE}.1`, "utf8").trim()) : null;
check("rotates at the configured size", rotated?.event === "test.event", rotated?.event || "no backup");

check(
  "clipSql truncates long statements",
  clipSql("x".repeat(50), 10) === "xxxxxxxxxx...",
  clipSql("x".repeat(50), 10),
);

process.env.MCP_MYSQL_AUDIT_LOG = "off";
const before = fs.existsSync(FILE) ? fs.statSync(FILE).size : 0;
audit("test.disabled", {});
const after = fs.existsSync(FILE) ? fs.statSync(FILE).size : 0;
check("off disables the log", auditPath() === null && before === after);

process.env.MCP_MYSQL_AUDIT_LOG = FILE;
fs.rmSync(FILE, { force: true });
fs.rmSync(`${FILE}.1`, { force: true });

console.log(failures === 0 ? "\nAll audit tests passed." : `\n${failures} failure(s).`);
process.exit(failures === 0 ? 0 : 1);
