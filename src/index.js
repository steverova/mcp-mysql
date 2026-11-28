#!/usr/bin/env node
/**
 * MCP server for MySQL with multiple connections.
 *
 *  - Connections: named profiles with one active.
 *  - Reads: free (SELECT/SHOW/DESCRIBE/EXPLAIN) inside a READ ONLY transaction.
 *  - Writes: in TWO steps. `propose_write` validates and describes the impact
 *    without executing and returns a single-use token. `confirm_write` runs only
 *    if the token is valid, has not expired and matches the statement and the
 *    connection.
 *
 * There is also a UI barrier: OpenCode's `ask` permissions on the confirmation
 * and connection/credential tools (see `mysql-mcp opencode`).
 *
 * The process speaks MCP over stdio: NEVER write to stdout (use console.error).
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import mysql from "mysql2/promise";
import fs from "node:fs";
import paquete from "../package.json" with { type: "json" };
import { loadStore, storePath, upsertConnection } from "./store.js";
import { audit } from "./audit.js";
import { openForm } from "./webform.js";
import { isEntryPoint } from "./cli-util.js";
import { t } from "./i18n.js";
import { CONFIG, bool } from "./config.js";
import { UserError, errorHint, formatError } from "./errors.js";
import { createExecutor } from "./execution.js";
import { createIntrospection } from "./introspection.js";
import { sslOptions } from "./tls.js";
import { registerConnectionTools } from "./tools/connections.js";
import { registerSchemaTools } from "./tools/schema.js";
import { registerQueryTools } from "./tools/query.js";
import { registerWriteTools } from "./tools/writes.js";

// The tests import the classifier from this module.
export { classify, isRoutineDefinition, isUpdateWithoutWhere } from "./sql-rules.js";

/** ------------------------------------------------------------------ */
/** Connections                                                        */
/** ------------------------------------------------------------------ */

/** name -> { host, port, user, password, database, ssl } */
let connections = new Map();
let activeName = "";
let confirmed = false;
let confirmedFor = "";
let confirmedAt = 0;
// Once this window picks a connection, it stops following the shared default.
let sessionChose = false;
let activeFormOpen = false;

/** name -> { key, pool } */
const pools = new Map();

const describeConnection = (c) => {
  const where = c.socketPath ? `unix:${c.socketPath}` : `${c.host}:${Number(c.port) || 3306}`;
  return `${c.user}@${where}/${c.database || t("common.noDatabase")}`;
};

function profileFromEnv() {
  if (!process.env.MYSQL_USER) return null;
  return {
    host: process.env.MYSQL_HOST || "127.0.0.1",
    port: Number(process.env.MYSQL_PORT || 3306),
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD || "",
    database: process.env.MYSQL_DATABASE || undefined,
    socketPath: process.env.MYSQL_SOCKET || undefined,
    ssl: bool(process.env.MYSQL_SSL, false),
    sslCa: process.env.MYSQL_SSL_CA || undefined,
    sslVerify: bool(process.env.MYSQL_SSL_VERIFY, true),
  };
}

function reloadConnections() {
  const previousNames = new Set(connections.keys());
  const next = new Map();

  const desdeEnv = profileFromEnv();
  if (desdeEnv) next.set("env", desdeEnv);

  let savedStore = { active: "", connections: {} };
  try {
    savedStore = loadStore();
  } catch (error) {
    console.error("[mcp-mysql] could not read the store:", error.message);
  }

  for (const [name, creds] of Object.entries(savedStore.connections)) {
    // The environment profile cannot be overwritten from the store.
    if (!next.has(name)) next.set(name, creds);
  }

  connections = next;

  if (!sessionChose && savedStore.active && connections.has(savedStore.active)) activeName = savedStore.active;
  else if (!connections.has(activeName)) activeName = connections.has("env") ? "env" : [...connections.keys()][0] || "";

  for (const name of previousNames) {
    const creds = connections.get(name);
    const input = pools.get(name);
    if (!creds || (input && input.key !== JSON.stringify(creds))) {
      if (input) input.pool.end().catch(() => {});
      pools.delete(name);
    }
  }
}

function watchStore() {
  // The CLI writes the same file: external changes are reloaded without a restart.
  // Changes made by the MCP itself already update connections and confirmation.
  try {
    fs.watchFile(storePath(), { interval: 1000 }, (current, previous) => {
      if (current.mtimeMs === previous.mtimeMs) return;
      reloadConnections();
      if (confirmedFor !== activeName) setConfirmation(null);
      console.error(
        `[mcp-mysql] store reloaded externally -> active=${activeName || "-"} connections=${[...connections.keys()].join(",") || "(none)"}`,
      );
    });
  } catch (error) {
    console.error("[mcp-mysql] could not watch the store:", error.message);
  }
}

function resolveConnectionName(solicitado) {
  const name = (solicitado || "").trim() || activeName;
  if (name && connections.has(name)) return name;

  const available = [...connections.keys()].join(", ") || "(none)";
  if (solicitado) {
    throw new Error(t("mcp.conn.notFound", { name: solicitado, available: available }));
  }
  throw new Error(t("mcp.conn.none", { available: available }));
}

function getPool(solicitado) {
  const name = resolveConnectionName(solicitado);
  const creds = connections.get(name);
  const key = JSON.stringify(creds);

  const input = pools.get(name);
  if (input && input.key !== key) {
    input.pool.end().catch(() => {});
    pools.delete(name);
  }

  if (!pools.has(name)) {
    pools.set(name, {
      key,
      pool: mysql.createPool({
        // Unix socket takes precedence over host/port when configured.
        ...(creds.socketPath
          ? { socketPath: creds.socketPath }
          : { host: creds.host, port: Number(creds.port) || 3306 }),
        user: creds.user,
        password: creds.password,
        database: creds.database || undefined,
        ssl: creds.ssl && !creds.socketPath ? sslOptions(creds) : undefined,
        waitForConnections: true,
        connectionLimit: 4,
        maxIdle: 4,
        idleTimeout: 60000,
        connectTimeout: CONFIG.connectTimeout,
        multipleStatements: false,
        dateStrings: true,
        supportBigNumbers: true,
        bigNumberStrings: true,
        timezone: "Z",
      }),
    });
  }

  return pools.get(name).pool;
}

function closePool(name) {
  const input = pools.get(name);
  if (input) {
    input.pool.end().catch(() => {});
    pools.delete(name);
  }
}

let activeForm = null;

async function openConnectionForm({ prefill, name } = {}) {
  if (activeFormOpen) {
    return {
      open: false,
      message: t("mcp.form.open"),
      url: activeForm?.url || null,
    };
  }

  activeFormOpen = true;
  try {
    // Editing an existing connection prefills every field except the password;
    // the form keeps the stored password if the user leaves it blank.
    const existing = name && connections.has(name) ? connections.get(name) : null;
    const stored = existing
      ? {
          host: existing.host,
          port: existing.port,
          user: existing.user,
          database: existing.database,
          ssl: Boolean(existing.ssl),
          socketPath: existing.socketPath,
          hasPassword: Boolean(existing.password),
        }
      : {};

    const form = await openForm({
      prefill: { ...stored, ...(prefill || {}), ...(name ? { name } : {}) },
      connections: [...connections.keys()],
      onDone: (result) => {
        activeFormOpen = false;
        activeForm = null;
        if (result.ok) {
          activeName = result.name;
          setConfirmation(result.name);
          reloadConnections();
          audit("connection.saved", {
            name: result.name,
            target: describeConnection(result.credentials),
          });
          console.error(
            `[mcp-mysql] ${t("mcp.form.saved", { name: result.name, target: describeConnection(result.credentials) })}`,
          );
        } else if (result.expirado) {
          console.error(`[mcp-mysql] ${t("mcp.form.expired")}`);
        } else {
          console.error(`[mcp-mysql] ${t("mcp.form.closed")}`);
        }
      },
    });

    activeForm = form;
    console.error(`[mcp-mysql] ${t("mcp.form.at", { url: form.url })}`);
    return {
      open: true,
      url: form.url,
      browserOpened: form.browserOpened,
      message:
        t("mcp.form.message"),
    };
  } catch (caught) {
    activeFormOpen = false;
    throw caught;
  }
}

/**
 * Session gate: until the user confirms the active database, no
 * data operation runs. That way the agent cannot start
 * querying "the one that was left selected" without warning which it is.
 */
function setConfirmation(name) {
  confirmed = Boolean(name);
  confirmedFor = name || "";
  confirmedAt = name ? Date.now() : 0;
}

function requireConfirmation(connection) {
  if (!connections.size) return;

  const target = connection ? resolveConnectionName(connection) : activeName;
  if (!target) return;

  if (confirmed && confirmedFor === target) {
    // Sliding TTL: activity keeps the session alive, inactivity closes it.
    if (CONFIG.sessionTtl > 0 && Date.now() - confirmedAt > CONFIG.sessionTtl * 1000) {
      setConfirmation(null);
      throw new UserError(
        t("mcp.gate.expired", {
          name: target,
          minutes: Math.max(1, Math.round(CONFIG.sessionTtl / 60)),
        }) +
          "\n\n" +
          t("mcp.gate.body", { name: target }),
      );
    }
    confirmedAt = Date.now();
    return;
  }

  const creds = connections.get(target);
  throw new UserError(
    t("mcp.gate.title", { name: target, target: describeConnection(creds) }) +
      "\n\n" +
      t("mcp.gate.body", { name: target }),
  );
}

// Activates a connection (and optionally its database), verifying access.
async function activateConnection(requestedName, database) {
  const finalName = resolveConnectionName(requestedName);
  const creds = { ...connections.get(finalName) };

  if (database !== undefined) {
    creds.database = database.trim() || undefined;
    if (finalName !== "env") {
      try {
        // Persists the connection edit, but not the active selection: each window is independent.
        upsertConnection(finalName, creds, { activate: false });
      } catch (caught) {
        console.error("[mcp-mysql] could not persist the database:", caught.message);
      }
    }
    connections.set(finalName, creds);
    closePool(finalName);
  }

  // The selection lives in this process only; the file keeps the default for new windows.
  activeName = finalName;
  sessionChose = true;

  const data = connections.get(finalName);
  const result = {
    active: finalName,
    currentDatabase: data.database || null,
    target: describeConnection(data),
  };

  try {
    await getPool(finalName).query("SELECT 1");
    return { ...result, connected: true };
  } catch (error) {
    return { ...result, connected: false, error: formatError(error), hint: errorHint(error) };
  }
}

/** ------------------------------------------------------------------ */
// Tool context
/** ------------------------------------------------------------------ */

const { runRead, runWrite, estimateImpact, prepareOnly, explainOnly } = createExecutor({ getPool });
const { targetSchema, readCreate } = createIntrospection({
  getPool,
  getConnection: (name) => connections.get(name),
});

const ctx = {
  getConnections: () => connections,
  getActiveName: () => activeName,
  setActiveName: (name) => {
    activeName = name || "";
  },
  isConfirmed: () => confirmed,
  getConfirmedAt: () => confirmedAt,
  setConfirmation,
  getFormState: () => ({ open: activeFormOpen, url: activeForm?.url || null }),
  resolveConnectionName,
  describeConnection,
  getPool,
  closePool,
  closeAllPools: () => {
    for (const name of [...pools.keys()]) closePool(name);
  },
  openConnectionForm,
  reloadConnections,
  activateConnection,
  requireConfirmation,
  targetSchema,
  readCreate,
  runRead,
  runWrite,
  estimateImpact,
  prepareOnly,
  explainOnly,
};

const server = new McpServer(
  { name: "mysql", version: paquete.version },
  {
    instructions: t("mcp.instructions"),
  },
);

registerConnectionTools(server, ctx);
registerSchemaTools(server, ctx);
registerQueryTools(server, ctx);
registerWriteTools(server, ctx);

/** ------------------------------------------------------------------ */

export async function startServer() {
  reloadConnections();
  watchStore();

  const transporte = new StdioServerTransport();
  await server.connect(transporte);
  console.error(
    `[mcp-mysql] ready -> connections=${[...connections.keys()].join(",") || "(none)"} active=${activeName || "-"} writes=${CONFIG.writeEnabled ? "on" : "off"}`,
  );

  if (!connections.size && bool(process.env.MYSQL_PROMPT_ON_START, true)) {
    const result = await openConnectionForm();
    console.error("[mcp-mysql] no connections:", result.url || result.message);
  }
}

if (isEntryPoint(import.meta.url)) {
  await startServer();
}
