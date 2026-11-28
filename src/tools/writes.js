import { z } from "zod";
import { audit, clipSql } from "../audit.js";
import { CONFIG } from "../config.js";
import { UserError, formatError } from "../errors.js";
import { t } from "../i18n.js";
import { classify, isUpdateWithoutWhere, normalizar } from "../sql-rules.js";
import { splitScript } from "../sqltext.js";
import { hashOf, mintToken, pendingTokens, purgeTokens } from "../tokens.js";
import { wrap } from "../tool-utils.js";
import { text } from "../values.js";

export function registerWriteTools(server, ctx) {

server.registerTool(
  "propose_script",
  {
    title: t("mcp.tool.propose_script.title"),
    description: t("mcp.tool.propose_script.description"),
    inputSchema: {
      script: z.string().describe(t("mcp.param.script")),
      reason: z.string().optional().describe(t("mcp.param.reason")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ script, reason, connection }) => {
    if (!CONFIG.writeEnabled) throw new UserError(t("mcp.writeDisabled"));

    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    const statements = splitScript(script);
    if (!statements.length) throw new UserError(t("mcp.script.empty"));
    if (statements.length > CONFIG.maxScriptStatements) {
      throw new UserError(t("mcp.script.tooMany", { max: CONFIG.maxScriptStatements, total: statements.length }));
    }

    const plan = statements.map((statement, index) => {
      const kind = classify(statement); // lanza con el error de clasificación
      if (kind !== "write") {
        throw new UserError(
          t("mcp.script.notWrite", { index: index + 1, statement: normalizar(statement).slice(0, 120) }),
        );
      }
      const normalized = normalizar(statement);
      return {
        index: index + 1,
        statement: normalized,
        fullTable: isUpdateWithoutWhere(statement),
        destructive: /^(drop|truncate)\b/i.test(normalized),
        call: /^call\b/i.test(normalized),
        transactional: /^(insert|update|delete|replace)\b/i.test(normalized),
        session: /^(set|use)\b/i.test(normalized),
      };
    });

    // All-DML scripts run inside one transaction and roll back on the first
    // error. DDL/SET/USE scripts cannot be transactional (implicit commits).
    const transactional = plan.length > 1 && plan.every((item) => item.transactional && !item.session);

    const token = mintToken({
      hash: hashOf(script),
      statement: plan.map((item) => item.statement).join(";\n"),
      connection: name,
      reason: reason || null,
      statements: plan.length,
      fullTable: plan.some((item) => item.fullTable),
      transactional,
    });

    audit("script.proposed", {
      connection: name,
      statements: plan.length,
      transactional,
      fullTable: plan.some((item) => item.fullTable),
      reason: reason || null,
      sql: clipSql(plan.map((item) => item.statement).join(";\n")),
    });

    const warnings = [transactional ? t("mcp.script.transactional") : t("mcp.script.noRollback")];
    if (plan.some((item) => item.fullTable)) warnings.push(t("mcp.warn.fullTable"));
    if (plan.some((item) => item.destructive)) warnings.push(t("mcp.warn.destructive"));
    if (plan.some((item) => item.call)) warnings.push(t("mcp.warn.call"));

    return text({
      status: t("mcp.state.pending"),
      connection: name,
      target: ctx.describeConnection(ctx.getConnections().get(name)),
      statements: plan.length,
      transactional,
      plan,
      reason: reason || null,
      warnings,
      token,
      validForSeconds: CONFIG.confirmTtl,
      nextStep: t("mcp.script.nextShow"),
    });
  }),
);

server.registerTool(
  "confirm_script",
  {
    title: t("mcp.tool.confirm_script.title"),
    description: t("mcp.tool.confirm_script.description"),
    inputSchema: {
      script: z.string().describe(t("mcp.param.scriptConfirm")),
      token: z.string().describe(t("mcp.param.token")),
      allow_full_table: z.boolean().optional().describe(t("mcp.param.allowFullTable")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ script, token, allow_full_table, connection }) => {
    if (!CONFIG.writeEnabled) throw new UserError(t("mcp.writeDisabled"));

    purgeTokens();
    const pendingToken = pendingTokens.get(token);
    if (!pendingToken) throw new UserError(t("mcp.tokenInvalid"));
    if (pendingToken.hash !== hashOf(script)) throw new UserError(t("mcp.statementMismatch"));
    if (connection && connection !== pendingToken.connection) {
      throw new UserError(
        t("mcp.connectionMismatch", { propuesta: pendingToken.connection, pedida: connection }),
      );
    }
    if (pendingToken.fullTable && allow_full_table !== true) {
      throw new UserError(t("mcp.fullTable"));
    }

    pendingTokens.delete(token);
    const statements = splitScript(script);
    // A script that changes session state (SET/USE) or creates temporary
    // tables must not leave that state behind in a pooled connection.
    const discardConnection = statements.some((statement) =>
      /^(set|use)\b|^create\s+temporary\b/i.test(normalizar(statement)),
    );
    const results = [];
    let failedAt = null;
    let rolledBack = false;

    // One connection for the whole script: session state (SET, USE, temporary
    // tables) is only meaningful if every statement sees the same session.
    const conn = await ctx.getPool(pendingToken.connection).getConnection();
    try {
      if (pendingToken.transactional) await conn.query("START TRANSACTION");

      for (const [index, statement] of statements.entries()) {
        try {
          const result = await ctx.runWrite(statement, pendingToken.connection, conn);
          results.push({ index: index + 1, statement: normalizar(statement), ok: true, result });
        } catch (error) {
          const message = formatError(error);
          results.push({ index: index + 1, statement: normalizar(statement), ok: false, error: message });
          failedAt = index + 1;
          break;
        }
      }

      if (pendingToken.transactional) {
        if (failedAt) {
          await conn.query("ROLLBACK").catch(() => {});
          rolledBack = true;
        } else {
          await conn.query("COMMIT");
        }
      }
    } finally {
      try {
        if (discardConnection) conn.destroy();
        else conn.release();
      } catch {
        // The connection may have been destroyed by a watchdog.
      }
    }

    const executed = results.filter((item) => item.ok).length;
    const failed = results.find((item) => !item.ok);
    audit(failedAt ? "script.failed" : "script.executed", {
      connection: pendingToken.connection,
      statements: statements.length,
      executed,
      failedAt,
      rolledBack,
      transactional: Boolean(pendingToken.transactional),
      error: failed?.error || null,
      sql: clipSql(statements.map(normalizar).join(";\n")),
    });

    return text({
      status: failedAt ? t("mcp.script.failedStatus") : t("mcp.state.executed"),
      connection: pendingToken.connection,
      target: ctx.describeConnection(ctx.getConnections().get(pendingToken.connection) || {}),
      statements: statements.length,
      transactional: Boolean(pendingToken.transactional),
      rolledBack,
      executed,
      failedAt,
      results,
      token_consumido: true,
    });
  }),
);

server.registerTool(
  "propose_write",
  {
    title: t("mcp.tool.propose_write.title"),
    description:
      t("mcp.tool.propose_write.description"),
    inputSchema: {
      sql: z.string().describe(t("mcp.param.sqlWrite")),
      reason: z.string().optional().describe(t("mcp.param.reason")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ sql, reason, connection }) => {
    if (!CONFIG.writeEnabled) {
      throw new UserError(t("mcp.writeDisabled"));
    }
    if (classify(sql) !== "write") {
      throw new UserError(t("mcp.writeIsRead"));
    }

    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    const statement = normalizar(sql);
    const impact = await ctx.estimateImpact(statement, name);
    const fullTable = isUpdateWithoutWhere(statement);

    const token = mintToken({
      hash: hashOf(statement),
      statement,
      connection: name,
      reason: reason || null,
      fullTable,
    });

    audit("write.proposed", {
      connection: name,
      target: ctx.describeConnection(ctx.getConnections().get(name)),
      sql: clipSql(statement),
      reason: reason || null,
      fullTable,
    });

    const warnings = [];
    if (fullTable) {
      warnings.push(
        t("mcp.warn.fullTable"),
      );
    }
    if (/^(drop|truncate)\b/i.test(statement)) {
      warnings.push(t("mcp.warn.destructive"));
    }
    if (/^call\b/i.test(statement)) {
      warnings.push(t("mcp.warn.call"));
    }

    return text({
      status: t("mcp.state.pending"),
      connection: name,
      target: ctx.describeConnection(ctx.getConnections().get(name)),
      statement,
      reason: reason || null,
      impact,
      warnings,
      token,
      validForSeconds: CONFIG.confirmTtl,
      nextStep:
        t("mcp.nextShow"),
    });
  }),
);

server.registerTool(
  "confirm_write",
  {
    title: t("mcp.tool.confirm_write.title"),
    description:
      t("mcp.tool.confirm_write.description"),
    inputSchema: {
      sql: z.string().describe(t("mcp.param.sqlConfirm")),
      token: z.string().describe(t("mcp.param.token")),
      allow_full_table: z
        .boolean()
        .optional()
        .describe(t("mcp.param.allowFullTable")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ sql, token, allow_full_table, connection }) => {
    if (!CONFIG.writeEnabled) {
      throw new UserError(t("mcp.writeDisabled"));
    }
    if (classify(sql) !== "write") throw new UserError(t("mcp.writeIsWrite"));

    purgeTokens();
    const pendingToken = pendingTokens.get(token);
    if (!pendingToken) {
      throw new UserError(
        t("mcp.tokenInvalid"),
      );
    }
    if (pendingToken.hash !== hashOf(sql)) {
      throw new UserError(t("mcp.statementMismatch"));
    }
    if (connection && connection !== pendingToken.connection) {
      throw new UserError(
        t("mcp.connectionMismatch", { propuesta: pendingToken.connection, pedida: connection }),
      );
    }
    const fullTable = pendingToken.fullTable ?? isUpdateWithoutWhere(sql);
    if (fullTable && allow_full_table !== true) {
      throw new UserError(
        t("mcp.fullTable"),
      );
    }

    pendingTokens.delete(token);
    const discard = /^(set|use)\b/i.test(normalizar(sql));
    let result;
    try {
      result = await ctx.runWrite(sql, pendingToken.connection, undefined, { discard });
    } catch (error) {
      audit("write.failed", {
        connection: pendingToken.connection,
        sql: clipSql(normalizar(sql)),
        error: formatError(error),
      });
      throw error;
    }

    audit("write.executed", {
      connection: pendingToken.connection,
      sql: clipSql(normalizar(sql)),
      affected: result?.affected ?? null,
      changed: result?.changed ?? null,
      insertId: result?.insertId ?? null,
      reason: pendingToken.reason,
    });

    return text({
      status: t("mcp.state.executed"),
      connection: pendingToken.connection,
      target: ctx.describeConnection(ctx.getConnections().get(pendingToken.connection) || {}),
      statement: normalizar(sql),
      result,
      token_consumido: true,
    });
  }),
);

/** ------------------------------------------------------------------ */
}
