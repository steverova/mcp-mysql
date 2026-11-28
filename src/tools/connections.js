import { z } from "zod";
import { audit, auditPath } from "../audit.js";
import { CONFIG } from "../config.js";
import { UserError, errorHint, formatError } from "../errors.js";
import { t } from "../i18n.js";
import {
  deleteStore,
  hasStoredConnections,
  removeConnection,
  storePath,
  validateName,
} from "../store.js";
import { wrap } from "../tool-utils.js";
import { sanitize, text } from "../values.js";

export function registerConnectionTools(server, ctx) {

server.registerTool(
  "connection_info",
  {
    title: t("mcp.tool.connection_info.title"),
    description:
      t("mcp.tool.connection_info.description"),
    inputSchema: {
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ connection }) => {
    const status = {
      active: ctx.getActiveName() || null,
      currentDatabase: ctx.getActiveName() && ctx.getConnections().has(ctx.getActiveName()) ? ctx.getConnections().get(ctx.getActiveName()).database || null : null,
      confirmedInSession: ctx.isConfirmed(),
      confirmedAt: ctx.getConfirmedAt() ? new Date(ctx.getConfirmedAt()).toISOString() : null,
      requiresConfirmation: ctx.getConnections().size > 0 && !ctx.isConfirmed(),
      available: [...ctx.getConnections().keys()],
      storeInfo: {
        file: storePath(),
        exists: hasStoredConnections(),
        formOpen: ctx.getFormState().open,
        formUrl: ctx.getFormState().url,
        auditFile: auditPath(),
        auditEnabled: Boolean(auditPath()),
      },
      limits: {
        maxRows: CONFIG.maxRows,
        writeEnabled: CONFIG.writeEnabled,
        tokenTtlSeconds: CONFIG.confirmTtl,
        queryTimeoutMs: CONFIG.queryTimeout,
        writeTimeoutMs: CONFIG.writeTimeout,
        sessionTtlSeconds: CONFIG.sessionTtl,
        sslVerify: CONFIG.sslVerify,
      },
    };

    if (!ctx.getConnections().size) {
      return text({
        connected: false,
        ...status,
        help: t("mcp.noConnectionsHelp"),
      });
    }

    let name;
    try {
      name = ctx.resolveConnectionName(connection);
    } catch (error) {
      return text({ connected: false, ...status, error: error.message });
    }

    const creds = ctx.getConnections().get(name);
    const target = ctx.describeConnection(creds);

    try {
      const [rows] = await ctx.getPool(name).query(
        "SELECT VERSION() AS version, DATABASE() AS currentDatabase, CURRENT_USER() AS dbUser, @@hostname AS host, @@port AS port",
      );
      return text({
        connected: true,
        connection: name,
        target,
        serverInfo: sanitize(rows[0]) || {},
        ...status,
      });
    } catch (error) {
      return text({
        connected: false,
        connection: name,
        target,
        error: formatError(error),
        hint: errorHint(error),
        ...status,
      });
    }
  }),
);

server.registerTool(
  "list_connections",
  {
    title: t("mcp.tool.list_connections.title"),
    description: t("mcp.tool.list_connections.description"),
    inputSchema: {},
  },
  wrap(async () => {
    const available = [...ctx.getConnections().entries()].map(([name, creds]) => ({
      name,
      target: ctx.describeConnection(creds),
      database: creds.database || null,
      ssl: Boolean(creds.ssl),
      socket: creds.socketPath || null,
      active: name === ctx.getActiveName(),
      origin: name === "env" ? t("mcp.origin.env") : t("mcp.origin.store"),
    }));

    return text({
      total: available.length,
      active: ctx.getActiveName() || null,
      connections: available,
      ...(available.length === 0 ? { nextStep: t("mcp.noConnectionsHelp") } : {}),
    });
  }),
);

server.registerTool(
  "save_connection",
  {
    title: t("mcp.tool.save_connection.title"),
    description:
      t("mcp.tool.save_connection.description"),
    inputSchema: {
      name: z.string().optional().describe(t("mcp.param.saveName")),
      host: z.string().optional().describe(t("mcp.param.hostSave")),
      port: z.number().int().optional().describe(t("mcp.param.portSave")),
      user: z.string().optional().describe(t("mcp.param.userSave")),
      database: z.string().optional().describe(t("mcp.param.databaseSave")),
      ssl: z.boolean().optional().describe(t("mcp.param.sslSave")),
      socket_path: z.string().optional().describe(t("mcp.param.socket")),
    },
  },
  wrap(async ({ name, host, port, user, database, ssl, socket_path }) => {
    if (name) {
      const problem = validateName(name);
      if (problem) throw new UserError(problem);
    }

    const prefill = {};
    if (host !== undefined) prefill.host = host;
    if (port !== undefined) prefill.port = port;
    if (user !== undefined) prefill.user = user;
    if (database !== undefined) prefill.database = database;
    if (ssl !== undefined) prefill.ssl = ssl;
    if (socket_path !== undefined) prefill.socketPath = socket_path;

    const result = await ctx.openConnectionForm({ prefill, name });
    return text({
      ...result,
      savedIn: storePath(),
      nota: t("mcp.saveHint"),
    });
  }),
);

server.registerTool(
  "use_connection",
  {
    title: t("mcp.tool.use_connection.title"),
    description:
      t("mcp.tool.use_connection.description"),
    inputSchema: {
      name: z.string().describe(t("mcp.param.useName")),
      database: z.string().optional().describe(t("mcp.param.databaseUse")),
    },
  },
  wrap(async ({ name, database }) => {
    const result = await ctx.activateConnection(name, database);
    // Switching connections does NOT open the data session: the agent must
    // ask the user and call confirm_connection. Otherwise the gate is trivial
    // for an autonomous agent to bypass.
    ctx.setConfirmation(null);
    audit("connection.use", {
      name,
      database: database ?? null,
      connected: result.connected,
    });
    return text({
      ...result,
      confirmedInSession: false,
      message: result.connected
        ? t("mcp.activeNeedsConfirm", { name: result.active, target: result.target })
        : t("mcp.activeNoConn", { name: result.active }),
    });
  }),
);

server.registerTool(
  "confirm_connection",
  {
    title: t("mcp.tool.confirm_connection.title"),
    description:
      t("mcp.tool.confirm_connection.description"),
    inputSchema: {
      connection: z.string().optional().describe(t("mcp.param.connection")),
      database: z.string().optional().describe(t("mcp.param.databaseUse")),
    },
  },
  wrap(async ({ connection, database }) => {
    if (!ctx.getConnections().size) {
      throw new UserError(
        t("mcp.noConnections"),
      );
    }

    const result = await ctx.activateConnection(connection, database);
    ctx.setConfirmation(result.active);
    audit("connection.confirm", {
      name: result.active,
      database: result.currentDatabase,
    });

    return text({
      confirmed: true,
      ...result,
      message: result.connected
        ? t("mcp.confirmed", { name: result.active, base: result.currentDatabase || t("common.noDatabase") })
        : t("mcp.confirmedNoConn", { name: result.active }),
    });
  }),
);

server.registerTool(
  "remove_connection",
  {
    title: t("mcp.tool.remove_connection.title"),
    description:
      t("mcp.tool.remove_connection.description"),
    inputSchema: {
      name: z.string().describe(t("mcp.param.removeName")),
    },
  },
  wrap(async ({ name }) => {
    if (name === "env") {
      throw new UserError(
        t("mcp.envCannotRemove"),
      );
    }
    const existed = ctx.getConnections().has(name);
    if (!existed) {
      throw new UserError(t("mcp.removeMissing", { name, available: [...ctx.getConnections().keys()].join(", ") || t("common.none") }));
    }

    ctx.closePool(name);
    removeConnection(name);
    ctx.getConnections().delete(name);
    if (!ctx.getConnections().has(ctx.getActiveName())) {
      ctx.setActiveName(ctx.getConnections().has("env") ? "env" : [...ctx.getConnections().keys()][0] || "");
    }
    ctx.setConfirmation(null);
    audit("connection.remove", {
      name,
      remaining: [...ctx.getConnections().keys()],
    });

    return text({
      deleted: name,
      active: ctx.getActiveName() || null,
      remaining: [...ctx.getConnections().keys()],
      ...(ctx.getConnections().size ? { nota: t("mcp.removeNote") } : {}),
    });
  }),
);

server.registerTool(
  "reset_credentials",
  {
    title: t("mcp.tool.reset_credentials.title"),
    description: t("mcp.tool.reset_credentials.description"),
    inputSchema: {},
  },
  wrap(async () => {
    ctx.closeAllPools();
    const borrado = deleteStore();
    ctx.reloadConnections();
    ctx.setConfirmation(null);
    audit("credentials.reset", { fileDeleted: borrado });

    return text({
      fileDeleted: borrado,
      file: storePath(),
      active: ctx.getActiveName() || null,
      remaining: [...ctx.getConnections().keys()],
      nextStep: ctx.getConnections().size
        ? t("mcp.resetEnvLeft")
        : t("mcp.resetEmpty"),
    });
  }),
);
}
