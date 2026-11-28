/**
 * Registers the server in OpenCode without editing JSON by hand.
 *
 * OpenCode V2 uses `mcp.servers.<name>` and an ordered `permissions` rule
 * array; V1 used `mcp.<name>` and a `permission` object. The shape is
 * detected from the existing file (or forced with --v1/--v2), the rest of the
 * configuration is preserved and a backup is written.
 *
 *   mysql-mcp opencode            global config
 *   mysql-mcp opencode --project  ./opencode.json of the current project
 *   mysql-mcp opencode --v1       force the legacy shape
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
const mal = (text) => color("31", text);
const warning = (text) => color("33", text);

// Path of the global opencode.json.
export function globalConfigPath() {
  if (process.env.MCP_MYSQL_OPENCODE_CONFIG) return process.env.MCP_MYSQL_OPENCODE_CONFIG;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "opencode", "opencode.json");
}

/**
 * The command OpenCode should use to launch the server:
 * as a compiled binary, the executable itself with "start";
 * on Node, node + src/index.js.
 */
export function serverCommand() {
  const executableName = path.basename(process.execPath).toLowerCase();
  const isRuntime = ["node", "node.exe", "bun", "bun.exe"].includes(executableName);
  const toSlashes = (filePath) => filePath.replace(/\\/g, "/");
  if (!isRuntime) return [toSlashes(process.execPath), "start"];
  return ["node", toSlashes(path.join(RAIZ, "src", "index.js"))];
}

function readConfig(file) {
  if (!fs.existsSync(file)) return { config: {}, existed: false };

  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "").trim();
  if (!text) return { config: {}, existed: true };

  try {
    return { config: JSON.parse(text), existed: true };
  } catch {
    throw new Error(t("opencode.invalidJson", { file }));
  }
}

const plainObject = (value) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

/** Permission actions that must ask the user before running. */
export const ASK_ACTIONS = [
  "mysql_confirm_write",
  "mysql_confirm_script",
  "mysql_confirm_connection",
  "mysql_use_connection",
  "mysql_save_connection",
  "mysql_remove_connection",
  "mysql_reset_credentials",
];

/** Detects the OpenCode config generation (2 = current). */
export function configVersion(config) {
  if (config?.mcp?.servers && typeof config.mcp.servers === "object") return 2;
  if (Array.isArray(config?.permissions)) return 2;
  if (config?.permission && typeof config.permission === "object") return 1;
  const directServers = Object.keys(plainObject(config?.mcp)).filter(
    (key) => key !== "servers" && key !== "timeout",
  );
  if (directServers.length) return 1;
  return 2;
}

/**
 * Applies the registration to a config object. Idempotent.
 * Returns what changed.
 */
export function applyRegistration(config, command, { version = configVersion(config) } = {}) {
  const changes = [];
  config.mcp = plainObject(config.mcp);

  if (version === 2) {
    // V2 does not read server names directly under mcp; leaving the legacy
    // entry would start the same server twice after a --v2 migration.
    if (config.mcp.mysql !== undefined) {
      delete config.mcp.mysql;
      changes.push(t("opencode.legacyRemoved"));
    }
    config.mcp.servers = plainObject(config.mcp.servers);
    const input = {
      type: "local",
      command: command,
      codemode: false,
      timeout: { startup: 15000, catalog: 15000, execution: 120000 },
    };

    const previous = JSON.stringify(config.mcp.servers.mysql);
    if (previous !== JSON.stringify(input)) {
      config.mcp.servers.mysql = input;
      changes.push(previous === undefined ? t("opencode.added") : t("opencode.updated"));
    }

    config.permissions = Array.isArray(config.permissions) ? config.permissions : [];
    for (const action of ASK_ACTIONS) {
      const rules = config.permissions.filter(
        (rule) => rule && rule.action === action && rule.resource === "*",
      );
      // Never weaken an explicit deny, and keep an existing ask.
      if (rules.some((rule) => rule.effect === "deny" || rule.effect === "ask")) continue;
      config.permissions.push({ action, resource: "*", effect: "ask" });
      changes.push(t("opencode.permission", { key: action }));
    }
    return changes;
  }

  // Legacy OpenCode V1 shape (deprecated but still accepted).
  if (config.mcp.servers && typeof config.mcp.servers === "object") {
    if (config.mcp.servers.mysql !== undefined) {
      delete config.mcp.servers.mysql;
      changes.push(t("opencode.legacyRemoved"));
    }
    if (Object.keys(config.mcp.servers).length === 0) delete config.mcp.servers;
  }
  const input = {
    type: "local",
    command: command,
    enabled: true,
    timeout: 120000,
  };
  const previous = JSON.stringify(config.mcp.mysql);
  if (previous !== JSON.stringify(input)) {
    config.mcp.mysql = input;
    changes.push(previous === undefined ? t("opencode.added") : t("opencode.updated"));
  }

  config.permission = plainObject(config.permission);
  for (const key of ASK_ACTIONS) {
    // Respect an explicit deny; otherwise make sure the tool asks.
    if (config.permission[key] === "deny" || config.permission[key] === "ask") continue;
    config.permission[key] = "ask";
    changes.push(t("opencode.permission", { key }));
  }

  return changes;
}

export async function runOpenCode(args = process.argv.slice(2)) {
  const project = args.includes("--project") || args.includes("--local");
  const dryRun = args.includes("--dry-run");
  const file = project ? path.join(process.cwd(), "opencode.json") : globalConfigPath();

  const { config, existed } = readConfig(file);
  const forced = args.includes("--v1") ? 1 : args.includes("--v2") ? 2 : null;
  const version = forced || configVersion(config);
  const changes = applyRegistration(config, serverCommand(), { version });
  const registered =
    version === 2 ? config.mcp.servers.mysql : config.mcp.mysql;

  console.log(dim(`${t("opencode.config")}: ${file}${existed ? "" : t("opencode.new")}`));
  console.log(dim(`${t("opencode.version")}: V${version}`));
  console.log(dim(`${t("opencode.command")}: ${JSON.stringify(registered.command)}`));

  const reloadHint = version === 2 ? t("opencode.liveReload") : t("opencode.restart");

  if (!changes.length) {
    console.log(ok("\n" + t("opencode.already")));
    console.log(dim(reloadHint));
    return;
  }

  if (dryRun) {
    console.log(warning("\n" + t("opencode.changes")));
    for (const cambio of changes) console.log(`  · ${cambio}`);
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
  for (const cambio of changes) console.log(`  · ${cambio}`);
  console.log(dim("\n" + reloadHint));
}

if (isEntryPoint(import.meta.url)) {
  runCli(() => runOpenCode());
}
