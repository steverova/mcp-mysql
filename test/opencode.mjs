/**
 * Automatic OpenCode registration.
 *
 * V2 (current) uses mcp.servers.<name> and an ordered permissions rule array.
 * A V1 file is detected and keeps the legacy shape. The rest of the
 * configuration is preserved and the operation is idempotent.
 *
 *   npm run test:opencode
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN = path.join(RAIZ, "bin", "mysql-mcp.js");
const CONFIG = path.join(os.tmpdir(), "mcp-mysql-test", "opencode.json");

let failures = 0;
const check = (name, condition, detail = "") => {
  console.log(`${condition ? "OK   " : "FAIL"} ${name}${detail ? " -> " + detail : ""}`);
  if (!condition) failures++;
};

const run = (extra = []) =>
  spawnSync(process.execPath, [BIN, "opencode", ...extra], {
    encoding: "utf8",
    env: { ...process.env, MCP_MYSQL_LANG: "en", MCP_MYSQL_OPENCODE_CONFIG: CONFIG },
  });

const read = () => JSON.parse(fs.readFileSync(CONFIG, "utf8"));
const write = (config) => {
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(config, null, 2));
};

const { ASK_ACTIONS, configVersion } = await import("../src/opencode.js");
check("detects a V2 config", configVersion({ mcp: { servers: {} } }) === 2);
check("detects a V1 permission object", configVersion({ permission: {} }) === 1);
check("detects a V1 direct mcp server", configVersion({ mcp: { mysql: { type: "local", command: [] } } }) === 1);
check("a new file defaults to V2", configVersion({}) === 2);

// --- V2 from scratch, preserving unrelated settings -------------------------
fs.rmSync(CONFIG, { force: true });
fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
write({
  plugins: ["https://github.com/steverova/kiro-provider.git"],
  mcp: {
    servers: {
      "aws-mcp": { type: "local", command: ["uvx", "mcp-proxy-for-aws@latest"] },
    },
  },
  permissions: [
    { action: "shell", resource: "git status *", effect: "allow" },
    { action: "shell", resource: "git push *", effect: "deny" },
    { action: "mysql_remove_connection", resource: "*", effect: "deny" },
  ],
});

const firstRun = run();
check("first run succeeds", firstRun.status === 0, (firstRun.stderr || "").slice(0, 80));
check("reports the V2 format", /V2/.test(firstRun.stdout), firstRun.stdout.replace(/\s+/g, " ").slice(0, 80));

const config = read();
check("adds mcp.servers.mysql", config.mcp?.servers?.mysql?.type === "local");
check(
  "command is correct",
  JSON.stringify(config.mcp.servers.mysql.command) ===
    JSON.stringify(["node", path.join(RAIZ, "src", "index.js").replace(/\\/g, "/")]),
  JSON.stringify(config.mcp.servers.mysql.command),
);
check("exposes tools directly (codemode off)", config.mcp.servers.mysql.codemode === false);
check(
  "uses the V2 timeout object",
  config.mcp.servers.mysql.timeout?.startup === 15000 &&
    config.mcp.servers.mysql.timeout?.execution === 120000,
  JSON.stringify(config.mcp.servers.mysql.timeout),
);
check("does not write the deprecated enabled field", config.mcp.servers.mysql.enabled === undefined);
check("keeps aws-mcp", Boolean(config.mcp.servers["aws-mcp"]));
check("keeps plugins", Array.isArray(config.plugins) && config.plugins.length === 1);
check("keeps previous permission rules", config.permissions?.[0]?.action === "shell" && config.permissions?.[1]?.effect === "deny");
check("does not create the deprecated permission object", config.permission === undefined);

for (const action of ASK_ACTIONS) {
  if (action === "mysql_remove_connection") continue;
  check(
    `adds an ask rule for ${action}`,
    (config.permissions || []).some(
      (rule) => rule.action === action && rule.resource === "*" && rule.effect === "ask",
    ),
  );
}
check(
  "does not weaken an explicit deny",
  config.permissions.some(
    (rule) =>
      rule.action === "mysql_remove_connection" &&
      rule.resource === "*" &&
      rule.effect === "deny",
  ) &&
    !config.permissions.some(
      (rule) =>
        rule.action === "mysql_remove_connection" &&
        rule.resource === "*" &&
        rule.effect === "ask",
    ),
);

const backupFiles = fs.readdirSync(path.dirname(CONFIG)).filter((file) => file.startsWith("opencode.json.bak-"));
check("leaves a backup file", backupFiles.length >= 1, backupFiles[0] || "");

const secondRun = run();
check(
  "second run is idempotent",
  secondRun.status === 0 && secondRun.stdout.includes("Already registered"),
  secondRun.stdout.trim().split("\n").pop(),
);
check(
  "does not duplicate the ask rules",
  read().permissions.filter((rule) => rule.action === "mysql_confirm_write").length === 1,
);
check(
  "does not duplicate the backup",
  fs.readdirSync(path.dirname(CONFIG)).filter((file) => file.startsWith("opencode.json.bak-")).length ===
    backupFiles.length,
);

// --dry-run must not write.
fs.rmSync(CONFIG, { force: true });
const dry = run(["--dry-run"]);
check("--dry-run succeeds", dry.status === 0);
check("--dry-run does not create the file", !fs.existsSync(CONFIG));

// --- V1 detection ----------------------------------------------------------
write({
  mcp: { mysql: { type: "local", command: ["old"], enabled: true, timeout: 15000 } },
  permission: { shell: { "*": "ask", "git *": "allow" } },
});
const v1Run = run();
check("V1 run succeeds", v1Run.status === 0, (v1Run.stderr || "").slice(0, 60));
check("reports the V1 format", /V1/.test(v1Run.stdout));

const v1 = read();
check("keeps the legacy mcp.mysql entry", v1.mcp.mysql.type === "local" && v1.mcp.mysql.enabled === true);
check("adds the V1 confirm_script permission", v1.permission.mysql_confirm_script === "ask");
check("keeps the previous V1 permissions", v1.permission.shell?.["git *"] === "allow");
check("does not create mcp.servers in a V1 file", v1.mcp.servers === undefined);

// --v2 forces the new shape even if the file looked V1.
const forced = run(["--v2"]);
check("--v2 succeeds", forced.status === 0);
check("--v2 adds mcp.servers", read().mcp.servers?.mysql?.type === "local");
check("--v2 removes the legacy mcp.mysql entry", read().mcp.mysql === undefined);

console.log("");
if (failures) {
  console.error(`${failures} test(s) failed`);
  process.exit(1);
}
console.log("All tests passed");
