/**
 * Schema introspection helpers: information_schema queries, DDL extraction and
 * EXPLAIN hints.
 */
import { t } from "./i18n.js";
import { UserError } from "./errors.js";
import { quoteIdentifier } from "./sqltext.js";

export const SYSTEM_SCHEMAS = new Set([
  "mysql",
  "information_schema",
  "performance_schema",
  "sys",
]);

export const SYSTEM_SCHEMA_LIST = "'mysql','information_schema','performance_schema','sys'";

/** Escapa un término para usarlo dentro de un LIKE con parámetros. */
export const likeTerm = (term) => `%${String(term).replace(/[\\%_]/g, (c) => "\\" + c)}%`;

/**
 * Lee las claves candidatas de una fila de SHOW CREATE ... y devuelve el DDL.
 * MySQL nombra la columna distinto en cada objeto.
 */
export function pickDdl(row) {
  if (!row) return null;
  const key = Object.keys(row).find((name) => /^(create|sql original)/i.test(name));
  return key ? row[key] : null;
}

/** Convierte el resultado de un EXPLAIN tradicional en avisos legibles. */
export function explainHints(rows) {
  if (!Array.isArray(rows)) return [];
  const hints = [];
  for (const row of rows) {
    const table = row.table ?? "?";
    const access = String(row.type ?? "").toLowerCase();
    const extra = String(row.Extra ?? "");
    const estimated = Number(row.rows ?? 0);

    if (access === "all") hints.push(t("mcp.explain.fullScan", { table }));
    else if (access === "index") hints.push(t("mcp.explain.indexScan", { table }));
    if (!row.key && ["all", "index", "range", "ref_or_null"].includes(access)) {
      hints.push(t("mcp.explain.noKey", { table }));
    }
    if (/using filesort/i.test(extra)) hints.push(t("mcp.explain.filesort", { table }));
    if (/using temporary/i.test(extra)) hints.push(t("mcp.explain.temporary", { table }));
    if (estimated > 10000) hints.push(t("mcp.explain.manyRows", { table, rows: estimated }));
    if (/using join buffer/i.test(extra)) hints.push(t("mcp.explain.joinBuffer", { table }));
  }
  return hints;
}

const SHOW_CREATE = {
  table: "TABLE",
  view: "VIEW",
  procedure: "PROCEDURE",
  function: "FUNCTION",
  trigger: "TRIGGER",
  event: "EVENT",
};

export function createIntrospection({ getPool, getConnection }) {
  /** Esquema destino: el pedido o el de la conexión. */
  function targetSchema(name, schema) {
    const target = schema || getConnection(name)?.database;
    if (!target) throw new UserError(t("mcp.noSchema"));
    return target;
  }

  /** SHOW CREATE de un objeto del esquema, con el tipo validado por lista blanca. */
  async function readCreate(name, type, schema, objectName) {
    const keyword = SHOW_CREATE[type];
    if (!keyword) {
      throw new UserError(t("mcp.showCreate.badType", { types: Object.keys(SHOW_CREATE).join(", ") }));
    }
    const [rows] = await getPool(name).query(
      `SHOW CREATE ${keyword} ${quoteIdentifier(schema)}.${quoteIdentifier(objectName)}`,
    );
    const ddl = pickDdl(rows?.[0]);
    if (!ddl) throw new UserError(t("mcp.showCreate.missing", { type, name: objectName, schema }));
    return ddl;
  }

  return { targetSchema, readCreate };
}
