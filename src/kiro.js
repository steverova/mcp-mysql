/**
 * Registers the server in Kiro (kiro-cli / Kiro IDE) without editing JSON by hand.
 *
 * Kiro reads `mcpServers.<name>` from ~/.kiro/settings/mcp.json (global) or
 * .kiro/settings/mcp.json (workspace). Tools that are not listed in
 * `autoApprove` make Kiro ask the user, so only the read-only and `propose_*`
 * tools are auto-approved; every confirm/credential tool keeps asking.
 *
 *   mysql-mcp kiro            global config
 *   mysql-mcp kiro --project  .kiro/settings/mcp.json of the current project
 *   mysql-mcp kiro --dry-run  show the changes only
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli, isEntryPoint } from "./cli-util.js";
import { t } from "./i18n.js";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const color = (code, text) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text);
const ok = (text) => color("32", text);
const dim = (text) => color("90", text);
const warning = (text) => color("33", text);

/** Tools Kiro may run without asking: read-only, or they only describe a change. */
export const AUTO_APPROVE = [
  "connection_info",
  "list_connections",
  "list_databases",
  "list_tables",
  "describe_table",
  "search_schema",
  "list_routines",
  "show_create",
  "export_schema",
  "explain_query",
  "validate_sql",
  "query_read",
  "propose_write",
  "propose_script",
];

/** Tools that must never be auto-approved: Kiro has to ask for each call. */
export const ALWAYS_ASK = [
  "confirm_write",
  "confirm_script",
  "confirm_connection",
  "use_connection",
  "save_connection",
  "remove_connection",
  "reset_credentials",
];

export function globalConfigPath() {
  if (process.env.MCP_MYSQL_KIRO_CONFIG) return process.env.MCP_MYSQL_KIRO_CONFIG;
  return path.join(os.homedir(), ".kiro", "settings", "mcp.json");
}

/** { command, args } used by Kiro to launch the server. */
export function serverCommand() {
  const executableName = path.basename(process.execPath).toLowerCase();
  const isRuntime = ["node", "node.exe", "bun", "bun.exe"].includes(executableName);
  const toSlashes = (filePath) => filePath.replace(/\\/g, "/");
  if (!isRuntime) return { command: toSlashes(process.execPath), args: ["start"] };
  return { command: "node", args: [toSlashes(path.join(RAIZ, "src", "index.js"))] };
}

function readConfig(file) {
  if (!fs.existsSync(file)) return { config: {}, existed: false };
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim();
  if (!text) return { config: {}, existed: true };
  try {
    return { config: JSON.parse(text), existed: true };
  } catch {
    throw new Error(t("kiro.invalidJson", { file }));
  }
}

const plainObject = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

/** Applies the registration to a config object. Idempotent. Returns what changed. */
export function applyRegistration(config, { command, args }) {
  const changes = [];
  config.mcpServers = plainObject(config.mcpServers);

  const current = plainObject(config.mcpServers.mysql);
  const next = { ...current, command, args, timeout: current.timeout ?? 120000 };
  // Never override a user's `disabled` flag or extra env; only the launch fields are ours.

  // Keep the user's own approvals, drop any tool that must always ask.
  const existing = Array.isArray(current.autoApprove) ? current.autoApprove : [];
  const kept = existing.filter((name) => !ALWAYS_ASK.includes(name));
  const merged = [...new Set([...kept, ...AUTO_APPROVE])];
  next.autoApprove = merged;

  if (JSON.stringify(current) !== JSON.stringify(next)) {
    config.mcpServers.mysql = next;
    changes.push(
      Object.keys(current).length === 0 ? t("kiro.added") : t("kiro.updated"),
    );
  }
  for (const name of existing.filter((n) => ALWAYS_ASK.includes(n))) {
    changes.push(t("kiro.askAgain", { key: name }));
  }
  return changes;
}

export async function runKiro(args = process.argv.slice(2)) {
  const project = args.includes("--project") || args.includes("--local");
  const dryRun = args.includes("--dry-run");
  const file = project
    ? path.join(process.cwd(), ".kiro", "settings", "mcp.json")
    : globalConfigPath();

  const { config, existed } = readConfig(file);
  const launch = serverCommand();
  const changes = applyRegistration(config, launch);

  console.log(dim(`${t("opencode.config")}: ${file}${existed ? "" : t("opencode.new")}`));
  console.log(dim(`${t("opencode.command")}: ${JSON.stringify([launch.command, ...launch.args])}`));

  if (!changes.length) {
    console.log(ok("\n" + t("opencode.already")));
    return;
  }

  if (dryRun) {
    console.log(warning("\n" + t("opencode.changes")));
    for (const change of changes) console.log(`  · ${change}`);
    return;
  }

  if (existed) {
    const backupPath = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    fs.copyFileSync(file, backupPath);
    console.log(dim(`${t("opencode.backup")}: ${backupPath}`));
  }

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, "utf8");

  console.log(ok("\n" + t("opencode.registered")));
  for (const change of changes) console.log(`  · ${change}`);
  console.log(dim("\n" + t("kiro.restart")));
}

if (isEntryPoint(import.meta.url)) {
  runCli(() => runKiro());
}
