import { z } from "zod";
import { UserError } from "../errors.js";
import { t } from "../i18n.js";
import {
  SYSTEM_SCHEMAS,
  SYSTEM_SCHEMA_LIST,
  likeTerm,
} from "../introspection.js";
import { quoteIdentifier } from "../sqltext.js";
import { wrap } from "../tool-utils.js";
import { sanitize, text } from "../values.js";

export function registerSchemaTools(server, ctx) {

server.registerTool(
  "list_tables",
  {
    title: t("mcp.tool.list_tables.title"),
    description:
      t("mcp.tool.list_tables.description"),
    inputSchema: {
      schema: z.string().optional().describe(t("mcp.param.schema")),
      type: z.enum(["all", "table", "view"]).optional().describe(t("mcp.param.tableType")),
      limit: z.number().int().positive().max(1000).optional().describe(t("mcp.param.limitTables")),
      offset: z.number().int().min(0).optional().describe(t("mcp.param.offset")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ schema, type, limit, offset, connection }) => {
    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    const target = schema || ctx.getConnections().get(name).database;

    const params = [];
    const where = [];
    if (target) {
      where.push("table_schema = ?");
      params.push(target);
    } else {
      // No schema selected: list the user schemas only.
      where.push(`table_schema NOT IN (${SYSTEM_SCHEMA_LIST})`);
    }
    if (type === "table") where.push("table_type = 'BASE TABLE'");
    else if (type === "view") where.push("table_type = 'VIEW'");
    const whereSql = where.join(" AND ");

    const pageLimit = limit || 200;
    const pageOffset = offset || 0;
    const pool = ctx.getPool(name);

    const [[countRow]] = await pool.query(
      `SELECT COUNT(*) AS total FROM information_schema.tables WHERE ${whereSql}`,
      params,
    );
    const total = Number(countRow?.total ?? 0);

    const [rows] = await pool.query(
      `SELECT table_schema AS dbSchema, table_name AS dbTable, table_type AS dbType,
              engine AS engine, table_rows AS approxRows
         FROM information_schema.tables
        WHERE ${whereSql}
        ORDER BY table_schema, table_name
        LIMIT ? OFFSET ?`,
      [...params, pageLimit, pageOffset],
    );

    const hasMore = pageOffset + rows.length < total;
    return text({
      connection: name,
      schema: target || t("mcp.allSchemas"),
      type: type || "all",
      total,
      returned: rows.length,
      limit: pageLimit,
      offset: pageOffset,
      hasMore,
      nextOffset: hasMore ? pageOffset + rows.length : null,
      tables: sanitize(rows),
    });
  }),
);

server.registerTool(
  "describe_table",
  {
    title: t("mcp.tool.describe_table.title"),
    description: t("mcp.tool.describe_table.description"),
    inputSchema: {
      table: z.string().describe(t("mcp.param.table")),
      schema: z.string().optional().describe(t("mcp.param.schema")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ table, schema, connection }) => {
    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    const target = schema || ctx.getConnections().get(name).database;
    if (!target) {
      throw new UserError(t("mcp.noSchema"));
    }

    const [columns] = await ctx.getPool(name).query(
      `SELECT column_name AS dbColumn, column_type AS dbType, is_nullable AS nullable,
              column_default AS defaultValue, column_key AS dbKey, extra AS extra
         FROM information_schema.columns
        WHERE table_schema = ? AND table_name = ?
        ORDER BY ordinal_position`,
      [target, table],
    );
    if (!columns.length) throw new UserError(t("mcp.tableMissing", { schema: target, table: table }));

    const [indexes] = await ctx.getPool(name).query(
      `SELECT index_name AS dbIndex, non_unique AS notUnique, seq_in_index AS position,
              column_name AS dbColumn, index_type AS dbType
         FROM information_schema.statistics
        WHERE table_schema = ? AND table_name = ?
        ORDER BY index_name, seq_in_index`,
      [target, table],
    );

    const [foreignKeys] = await ctx.getPool(name).query(
      `SELECT constraint_name AS dbConstraint, column_name AS dbColumn,
              referenced_table_schema AS referencedSchema,
              referenced_table_name AS referencedTable,
              referenced_column_name AS referencedColumn
         FROM information_schema.key_column_usage
        WHERE table_schema = ? AND table_name = ? AND referenced_table_name IS NOT NULL
        ORDER BY constraint_name`,
      [target, table],
    );

    return text({
      connection: name,
      table: `${target}.${table}`,
      columns: sanitize(columns),
      indexes: sanitize(indexes),
      foreignKeys: sanitize(foreignKeys),
    });
  }),
);

server.registerTool(
  "list_databases",
  {
    title: t("mcp.tool.list_databases.title"),
    description: t("mcp.tool.list_databases.description"),
    inputSchema: {
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ connection }) => {
    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    const [rows] = await ctx.getPool(name).query(
      `SELECT schema_name AS dbName, default_character_set_name AS charSet,
              default_collation_name AS collation
         FROM information_schema.schemata
        ORDER BY schema_name`,
    );
    return text({
      connection: name,
      total: rows.length,
      current: ctx.getConnections().get(name)?.database || null,
      databases: sanitize(rows).map((row) => ({ ...row, system: SYSTEM_SCHEMAS.has(row.dbName) })),
    });
  }),
);

server.registerTool(
  "search_schema",
  {
    title: t("mcp.tool.search_schema.title"),
    description: t("mcp.tool.search_schema.description"),
    inputSchema: {
      term: z.string().min(1).describe(t("mcp.param.term")),
      schema: z.string().optional().describe(t("mcp.param.schema")),
      include_system: z.boolean().optional().describe(t("mcp.param.includeSystem")),
      limit: z.number().int().positive().max(500).optional().describe(t("mcp.param.limit")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ term, schema, include_system, limit, connection }) => {
    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    // LOWER() makes the search case-insensitive regardless of the
    // information_schema collation (system tables are upper-case).
    const pattern = likeTerm(term).toLowerCase();
    const max = limit || 50;
    const tableFilter = schema ? " AND table_schema = ?" : "";
    const routineFilter = schema ? " AND routine_schema = ?" : "";
    const triggerFilter = schema ? " AND trigger_schema = ?" : "";
    const systemTables = schema || include_system ? "" : ` AND table_schema NOT IN (${SYSTEM_SCHEMA_LIST})`;
    const systemRoutines = schema || include_system ? "" : ` AND routine_schema NOT IN (${SYSTEM_SCHEMA_LIST})`;
    const systemTriggers = schema || include_system ? "" : ` AND trigger_schema NOT IN (${SYSTEM_SCHEMA_LIST})`;
    const args = schema ? [pattern, schema] : [pattern];
    const pool = ctx.getPool(name);

    const [tables] = await pool.query(
      `SELECT table_schema AS dbSchema, table_name AS name, table_type AS kind
         FROM information_schema.tables
        WHERE LOWER(table_name) LIKE ?${tableFilter}${systemTables}
        ORDER BY table_schema, table_name
        LIMIT ${max}`,
      args,
    );

    const [columns] = await pool.query(
      `SELECT table_schema AS dbSchema, table_name AS dbTable, column_name AS name, column_type AS dbType
         FROM information_schema.columns
        WHERE LOWER(column_name) LIKE ?${tableFilter}${systemTables}
        ORDER BY table_schema, table_name, ordinal_position
        LIMIT ${max}`,
      args,
    );

    const [routines] = await pool.query(
      `SELECT routine_schema AS dbSchema, routine_name AS name, routine_type AS kind
         FROM information_schema.routines
        WHERE LOWER(routine_name) LIKE ?${routineFilter}${systemRoutines}
        ORDER BY routine_schema, routine_name
        LIMIT ${max}`,
      args,
    );

    const [triggers] = await pool.query(
      `SELECT trigger_schema AS dbSchema, trigger_name AS name, event_object_table AS dbTable,
              action_timing AS timing, event_manipulation AS eventName
         FROM information_schema.triggers
        WHERE LOWER(trigger_name) LIKE ?${triggerFilter}${systemTriggers}
        ORDER BY trigger_schema, trigger_name
        LIMIT ${max}`,
      args,
    );

    return text({
      connection: name,
      term,
      schema: schema || t("mcp.allSchemas"),
      includeSystem: Boolean(include_system),
      total: tables.length + columns.length + routines.length + triggers.length,
      tables: sanitize(tables),
      columns: sanitize(columns),
      routines: sanitize(routines),
      triggers: sanitize(triggers),
    });
  }),
);

server.registerTool(
  "list_routines",
  {
    title: t("mcp.tool.list_routines.title"),
    description: t("mcp.tool.list_routines.description"),
    inputSchema: {
      type: z
        .enum(["all", "procedure", "function", "trigger", "event"])
        .optional()
        .describe(t("mcp.param.routineType")),
      schema: z.string().optional().describe(t("mcp.param.schema")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ type, schema, connection }) => {
    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    const kind = type || "all";
    const pool = ctx.getPool(name);
    const model = schema || ctx.getConnections().get(name)?.database || undefined;
    const result = { connection: name, type: kind, schema: model || t("mcp.allSchemas") };

    if (kind === "all" || kind === "procedure" || kind === "function") {
      const filter = model ? " AND routine_schema = ?" : "";
      const args = model ? [model] : [];
      const typeFilter =
        kind === "procedure" ? " AND routine_type = 'PROCEDURE'" : kind === "function" ? " AND routine_type = 'FUNCTION'" : "";
      const [rows] = await pool.query(
        `SELECT routine_schema AS dbSchema, routine_name AS name, routine_type AS kind,
                definer, created, last_altered AS lastAltered, security_type AS securityType,
                is_deterministic AS isDeterministic, sql_data_access AS dataAccess,
                routine_comment AS routineComment
           FROM information_schema.routines
          WHERE routine_schema NOT IN ('mysql','information_schema','performance_schema','sys')${filter}${typeFilter}
          ORDER BY routine_schema, routine_type, routine_name`,
        args,
      );
      result.routines = sanitize(rows);
      result.routinesTotal = rows.length;
    }

    if (kind === "all" || kind === "trigger") {
      const filter = model ? " AND trigger_schema = ?" : "";
      const args = model ? [model] : [];
      const [rows] = await pool.query(
        `SELECT trigger_schema AS dbSchema, trigger_name AS name, event_object_table AS dbTable,
                action_timing AS timing, event_manipulation AS eventName, definer, created
           FROM information_schema.triggers
          WHERE trigger_schema NOT IN ('mysql','information_schema','performance_schema','sys')${filter}
          ORDER BY trigger_schema, trigger_name`,
        args,
      );
      result.triggers = sanitize(rows);
      result.triggersTotal = rows.length;
    }

    if (kind === "all" || kind === "event") {
      const filter = model ? " AND event_schema = ?" : "";
      const args = model ? [model] : [];
      const [rows] = await pool.query(
        `SELECT event_schema AS dbSchema, event_name AS name, status, event_type AS kind,
                interval_value AS everyValue, interval_field AS everyField, definer,
                last_executed AS lastExecuted
           FROM information_schema.events
          WHERE event_schema NOT IN ('mysql','information_schema','performance_schema','sys')${filter}
          ORDER BY event_schema, event_name`,
        args,
      );
      result.events = sanitize(rows);
      result.eventsTotal = rows.length;
    }

    return text(result);
  }),
);

server.registerTool(
  "show_create",
  {
    title: t("mcp.tool.show_create.title"),
    description: t("mcp.tool.show_create.description"),
    inputSchema: {
      type: z
        .enum(["table", "view", "procedure", "function", "trigger", "event"])
        .describe(t("mcp.param.objectType")),
      name: z.string().min(1).describe(t("mcp.param.objectName")),
      schema: z.string().optional().describe(t("mcp.param.schema")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ type, name: objectName, schema, connection }) => {
    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    const target = ctx.targetSchema(name, schema);
    const ddl = await ctx.readCreate(name, type, target, objectName);
    return text({
      connection: name,
      [`${type}`]: `${target}.${objectName}`,
      ddl,
      runnable: /begin/i.test(ddl) ? t("mcp.showCreate.runnableNote") : t("mcp.showCreate.directNote"),
    });
  }),
);

server.registerTool(
  "export_schema",
  {
    title: t("mcp.tool.export_schema.title"),
    description: t("mcp.tool.export_schema.description"),
    inputSchema: {
      schema: z.string().optional().describe(t("mcp.param.schema")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ schema, connection }) => {
    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    const target = ctx.targetSchema(name, schema);
    const pool = ctx.getPool(name);
    const MAX_OBJECTS = 500;

    const [tables] = await pool.query(
      `SELECT table_name AS name, table_type AS kind
         FROM information_schema.tables
        WHERE table_schema = ?
        ORDER BY table_type, table_name`,
      [target],
    );
    const [routines] = await pool.query(
      `SELECT routine_name AS name, routine_type AS kind
         FROM information_schema.routines
        WHERE routine_schema = ?
        ORDER BY routine_type, routine_name`,
      [target],
    );
    const [triggers] = await pool.query(
      `SELECT trigger_name AS name FROM information_schema.triggers WHERE trigger_schema = ? ORDER BY trigger_name`,
      [target],
    );
    const [events] = await pool.query(
      `SELECT event_name AS name FROM information_schema.events WHERE event_schema = ? ORDER BY event_name`,
      [target],
    );

    const objects =
      tables.length + routines.length + triggers.length + events.length;
    const truncated = objects > MAX_OBJECTS;
    const sliced = {
      tables: tables.slice(0, MAX_OBJECTS),
      routines: routines.slice(0, MAX_OBJECTS),
      triggers: triggers.slice(0, MAX_OBJECTS),
      events: events.slice(0, MAX_OBJECTS),
    };

    const baseTables = sliced.tables.filter((item) => item.kind !== "VIEW");
    const views = sliced.tables.filter((item) => item.kind === "VIEW");

    const parts = [
      `-- ${target}`,
      "SET FOREIGN_KEY_CHECKS = 0;",
      `CREATE DATABASE IF NOT EXISTS ${quoteIdentifier(target)};`,
      `USE ${quoteIdentifier(target)};`,
      "",
    ];

    // Views first (they depend on tables), then the tables they read.
    for (const item of views) parts.push(`DROP VIEW IF EXISTS ${quoteIdentifier(item.name)};`);
    for (const item of baseTables) parts.push(`DROP TABLE IF EXISTS ${quoteIdentifier(item.name)};`);
    parts.push("");

    // Dependency order: tables -> routines -> views -> triggers -> events.
    // A view may call a stored function, so routines must exist first.
    for (const item of baseTables) {
      const ddl = await ctx.readCreate(name, "table", target, item.name);
      parts.push(`${ddl};`, "");
    }
    for (const item of sliced.routines) {
      const ddl = await ctx.readCreate(name, item.kind === "FUNCTION" ? "function" : "procedure", target, item.name);
      parts.push("DELIMITER ;;", `${ddl};;`, "DELIMITER ;", "");
    }
    for (const item of views) {
      const ddl = await ctx.readCreate(name, "view", target, item.name);
      parts.push(`${ddl};`, "");
    }
    for (const item of sliced.triggers) {
      const ddl = await ctx.readCreate(name, "trigger", target, item.name);
      parts.push("DELIMITER ;;", `${ddl};;`, "DELIMITER ;", "");
    }
    for (const item of sliced.events) {
      const ddl = await ctx.readCreate(name, "event", target, item.name);
      parts.push("DELIMITER ;;", `${ddl};;`, "DELIMITER ;", "");
    }
    parts.push("SET FOREIGN_KEY_CHECKS = 1;");

    return text({
      connection: name,
      schema: target,
      objects: {
        tables: baseTables.length,
        views: views.length,
        routines: sliced.routines.length,
        triggers: sliced.triggers.length,
        events: sliced.events.length,
      },
      truncated,
      ...(truncated ? { warning: t("mcp.exportSchema.truncated", { max: MAX_OBJECTS }) } : {}),
      runnableWith: "propose_script + confirm_script",
      ddl: parts.join("\n"),
    });
  }),
);
}
