/**
 * Query execution: reads with a hard row cap and a watchdog, writes, impact
 * estimation and validation without execution.
 *
 * runRead sets sql_select_limit so MySQL never buffers an unbounded result
 * set in this process, and MAX_EXECUTION_TIME plus a client-side watchdog so a
 * runaway query cannot hang the MCP server.
 */
import { CONFIG } from "./config.js";
import { t } from "./i18n.js";
import { NETWORK_CODES, UserError, errorHint, formatError, isQueryTimeout } from "./errors.js";
import { normalizeSql } from "./sqltext.js";
import { sanitize } from "./values.js";

const startedAt = () => process.hrtime.bigint();
const elapsedMs = (start) => Math.round(Number(process.hrtime.bigint() - start) / 1e5) / 10;

/** Destroys the underlying connection if a query exceeds the watchdog. */
function guard(conn, milliseconds, onTimeout) {
  if (!milliseconds) return { clear: () => {}, timedOut: () => false };
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    try {
      conn.destroy();
    } catch {
      // Already closed.
    }
    onTimeout?.();
  }, milliseconds);
  timer.unref?.();
  return {
    clear: () => clearTimeout(timer),
    timedOut: () => fired,
  };
}

export function createExecutor({ getPool }) {
  async function runRead(sql, connection, limit) {
    const conn = await getPool(connection).getConnection();
    const start = startedAt();
    const watchdog = guard(conn, CONFIG.queryTimeout);

    try {
      await conn.query("START TRANSACTION READ ONLY");
      // MySQL caps SELECT output at this many rows: no unbounded buffering.
      await conn.query("SET SESSION sql_select_limit = ?", [limit + 1]);
      if (CONFIG.queryTimeout > 0) {
        await conn.query("SET SESSION max_execution_time = ?", [CONFIG.queryTimeout]).catch(() => {
          // MariaDB and old MySQL use a different variable name.
        });
      }

      let result;
      try {
        const [rows, fields] = await conn.query(sql);
        result = { rows, fields };
      } finally {
        await conn.query("ROLLBACK").catch(() => {});
      }

      const durationMs = elapsedMs(start);
      const { rows, fields } = result;
      if (!Array.isArray(rows)) return { type: "result", durationMs, ...sanitize(rows) };

      const columns = (fields || []).map((field) => field.name);
      const truncated = rows.length > limit;
      const limitedRows = sanitize(rows.slice(0, limit));

      return {
        rows: limitedRows.length,
        columns,
        truncated,
        durationMs,
        ...(truncated ? { warning: t("mcp.rowsLimited", { limit }) } : {}),
        data: limitedRows,
      };
    } catch (error) {
      if (watchdog.timedOut() || isQueryTimeout(error)) {
        throw new UserError(
          t("mcp.queryTimeout", {
            seconds: Math.max(1, Math.round(CONFIG.queryTimeout / 1000)),
          }),
        );
      }
      throw error;
    } finally {
      watchdog.clear();
      await conn.query("SET SESSION sql_select_limit = DEFAULT").catch(() => {});
      try {
        conn.release();
      } catch {
        // The watchdog may have destroyed it already.
      }
    }
  }

  async function estimateImpact(sql, connection) {
    const type = (normalizeSql(sql).match(/^[a-z]+/i)?.[0] || "").toLowerCase();
    if (type === "call") {
      return { estimacion: t("mcp.estimate.notApplicable"), nota: t("mcp.estimate.call") };
    }
    if (!["update", "delete", "insert", "replace", "set", "use"].includes(type)) {
      return { estimacion: t("mcp.estimate.notApplicable"), nota: t("mcp.estimate.ddl") };
    }
    if (type === "set" || type === "use") {
      return { estimacion: t("mcp.estimate.notApplicable"), nota: t("mcp.estimate.session") };
    }
    try {
      const [rows] = await getPool(connection).query("EXPLAIN " + normalizeSql(sql));
      if (!Array.isArray(rows)) return { estimacion: t("mcp.estimate.unknown") };
      const estimatedRows = rows.reduce((total, row) => total + Number(row.rows || 0), 0);
      return {
        estimacion: t("mcp.estimate.rows", { rows: estimatedRows }),
        acceso: rows.map((row) => `${row.table || "?"} [${row.type || "?"}]${row.key ? " key=" + row.key : ""}`),
      };
    } catch (error) {
      return { estimacion: t("mcp.estimate.unknown"), nota: formatError(error) };
    }
  }

  async function runWrite(sql, connection, conn, { discard = false } = {}) {
    const own = !conn;
    const target = conn || (await getPool(connection).getConnection());
    const start = startedAt();
    const watchdog = guard(target, CONFIG.writeTimeout);
    try {
      const [result] = await target.query(sql);
      if (Array.isArray(result)) {
        return { type: t("mcp.type.rows"), rows: sanitize(result.slice(0, CONFIG.maxRows)) };
      }
      return {
        affected: result?.affectedRows ?? null,
        changed: result?.changedRows ?? null,
        insertId: result?.insertId ?? null,
        warnings: result?.warningStatus ?? 0,
        info: result?.info || null,
        durationMs: elapsedMs(start),
      };
    } catch (error) {
      if (watchdog.timedOut()) {
        throw new UserError(
          t("mcp.queryTimeout", {
            seconds: Math.max(1, Math.round(CONFIG.writeTimeout / 1000)),
          }),
        );
      }
      throw error;
    } finally {
      watchdog.clear();
      if (own) {
        try {
          // Session statements (SET/USE) must not leak into the pool.
          if (discard) target.destroy();
          else target.release();
        } catch {
          // Already released/destroyed.
        }
      }
    }
  }

  /**
   * Valida una sentencia SIN ejecutarla: SET @var + PREPARE + DEALLOCATE.
   * Las rutinas no son "preparables" (ER_UNSUPPORTED_PS).
   */
  async function prepareOnly(sql, connection) {
    const conn = await getPool(connection).getConnection();
    const name = `mcp_validate_${process.pid}_${Date.now()}`;
    let prepared = false;
    try {
      await conn.query("SET @mcp_validate_sql = ?", [sql]);
      await conn.query(`PREPARE ${name} FROM @mcp_validate_sql`);
      prepared = true;
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        code: error?.code || null,
        error: formatError(error),
        hint: NETWORK_CODES.has(error?.code) ? errorHint(error) : null,
      };
    } finally {
      if (prepared) await conn.query(`DEALLOCATE PREPARE ${name}`).catch(() => {});
      await conn.query("SET @mcp_validate_sql = NULL").catch(() => {});
      conn.release();
    }
  }

  async function explainOnly(sql, connection, limit = 200) {
    const [rows, fields] = await getPool(connection).query("EXPLAIN " + sql);
    return {
      columns: (fields || []).map((field) => field.name),
      data: Array.isArray(rows) ? sanitize(rows.slice(0, limit)) : [],
    };
  }

  return { runRead, runWrite, estimateImpact, prepareOnly, explainOnly };
}
