/**
 * Automatic Kiro registration: mcpServers entry, autoApprove and idempotency.
 *   node test/kiro.mjs
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(RAIZ, "bin", "mysql-mcp.js");
const CONFIG = path.join(os.tmpdir(), "mcp-mysql-test", "kiro-mcp.json");

let failures = 0;
const check = (name, condition, detail = "") => {
  console.log(`${condition ? "OK   " : "FAIL"} ${name}${detail ? " -> " + detail : ""}`);
  if (!condition) failures++;
};
const run = (extra = []) =>
  spawnSync(process.execPath, [BIN, "kiro", ...extra], {
    encoding: "utf8",
    env: { ...process.env, MCP_MYSQL_LANG: "en", MCP_MYSQL_KIRO_CONFIG: CONFIG },
  });
const read = () => JSON.parse(fs.readFileSync(CONFIG, "utf8"));

const { AUTO_APPROVE, ALWAYS_ASK } = await import("../src/kiro.js");
check("lists do not overlap", !AUTO_APPROVE.some((n) => ALWAYS_ASK.includes(n)));

fs.rmSync(CONFIG, { force: true });
fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
fs.writeFileSync(
  CONFIG,
  JSON.stringify({
    mcpServers: { "aws-mcp": { command: "uvx", args: ["x"] }, mysql: { autoApprove: ["confirm_write", "custom_tool"], env: { A: "1" } } },
  }),
);

let r = run(["--dry-run"]);
check("dry-run succeeds", r.status === 0, r.stderr);
check("dry-run does not write", read().mcpServers.mysql.command === undefined);

r = run();
check("register succeeds", r.status === 0, r.stderr);
let cfg = read();
const m = cfg.mcpServers.mysql;
check("keeps other servers", cfg.mcpServers["aws-mcp"]?.command === "uvx");
check("sets command and args", m.command === "node" && m.args[0].endsWith("src/index.js"));
check("keeps user env", m.env?.A === "1");
check("keeps user autoApprove entries", m.autoApprove.includes("custom_tool"));
check("auto-approves read tools", AUTO_APPROVE.every((n) => m.autoApprove.includes(n)));
check("never auto-approves confirm/credential tools", ALWAYS_ASK.every((n) => !m.autoApprove.includes(n)));
check("creates a backup", fs.readdirSync(path.dirname(CONFIG)).some((f) => f.startsWith("kiro-mcp.json.bak-")));

r = run();
check("second run is a no-op", /Already registered/.test(r.stdout), r.stdout);

fs.rmSync(CONFIG, { force: true });
r = run();
check("creates a new file", r.status === 0 && read().mcpServers.mysql.timeout === 120000);

fs.writeFileSync(CONFIG, "{ nope");
r = run();
check("invalid JSON fails cleanly", r.status !== 0 && /not valid JSON/.test(r.stderr));

process.exit(failures ? 1 : 0);
