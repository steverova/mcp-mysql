import { z } from "zod";
import { CONFIG } from "../config.js";
import { UserError } from "../errors.js";
import { t } from "../i18n.js";
import { explainHints } from "../introspection.js";
import { classify, normalizar } from "../sql-rules.js";
import { wrap } from "../tool-utils.js";
import { text } from "../values.js";

export function registerQueryTools(server, ctx) {

server.registerTool(
  "explain_query",
  {
    title: t("mcp.tool.explain_query.title"),
    description: t("mcp.tool.explain_query.description"),
    inputSchema: {
      sql: z.string().describe(t("mcp.param.sqlRead")),
      analyze: z.boolean().optional().describe(t("mcp.param.analyze")),
      format: z.enum(["traditional", "json", "tree"]).optional().describe(t("mcp.param.explainFormat")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ sql, analyze, format, connection }) => {
    if (classify(sql) !== "read") {
      throw new UserError(t("mcp.explain.readOnly"));
    }
    if (analyze && !/^select\b/i.test(normalizar(sql))) {
      throw new UserError(t("mcp.explain.analyzeSelect"));
    }
    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);

    const statement = normalizar(sql);
    const prefix = analyze
      ? "EXPLAIN ANALYZE "
      : format === "json"
        ? "EXPLAIN FORMAT=JSON "
        : format === "tree"
          ? "EXPLAIN FORMAT=TREE "
          : "EXPLAIN ";

    const result = await ctx.runRead(prefix + statement, name, 500);
    // Hints come from the traditional plan columns. FORMAT=JSON/TREE and
    // ANALYZE return one text row, so there is nothing to interpret there.
    const traditional = !analyze && (!format || format === "traditional");
    return text({
      connection: name,
      statement,
      mode: analyze ? "analyze" : `explain${format && format !== "traditional" ? ":" + format : ""}`,
      hints: traditional ? explainHints(result.data) : [],
      ...(traditional ? {} : { hintsNote: t("mcp.explain.noHints") }),
      ...result,
    });
  }),
);

server.registerTool(
  "validate_sql",
  {
    title: t("mcp.tool.validate_sql.title"),
    description: t("mcp.tool.validate_sql.description"),
    inputSchema: {
      sql: z.string().describe(t("mcp.param.sqlValidate")),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ sql, connection }) => {
    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    const kind = classify(sql); // lanza si la sentencia no está permitida
    const statement = normalizar(sql);
    const base = {
      connection: name,
      kind,
      statement,
      executableWith: kind === "read" ? "query_read" : "propose_write",
    };

    const check = await ctx.prepareOnly(statement, name);

    if (!check.ok) {
      if (check.code === "ER_UNSUPPORTED_PS") {
        return text({ ...base, valid: null, serverCheck: false, note: t("mcp.validate.notPreparable") });
      }
      return text({
        ...base,
        valid: false,
        serverCheck: true,
        error: check.error,
        ...(check.hint ? { hint: check.hint } : {}),
      });
    }

    const answer = { ...base, valid: true, serverCheck: true };

    if (/^(select|with|update|delete|insert|replace)\b/i.test(statement)) {
      // El plan no ejecuta nada: solo describe cómo lo haría el optimizador.
      const plan = await ctx.explainOnly(statement, name, 200);
      answer.hints = explainHints(plan.data);
      answer.plan = plan.data;
      answer.planColumns = plan.columns;
      answer.note = t("mcp.validate.ok");
    } else {
      answer.note = t("mcp.validate.ddlNote");
    }

    if (kind === "write") answer.warning = t("mcp.validate.writeNotRun");
    return text(answer);
  }),
);

server.registerTool(
  "query_read",
  {
    title: t("mcp.tool.query_read.title"),
    description:
      t("mcp.tool.query_read.description"),
    inputSchema: {
      sql: z.string().describe(t("mcp.param.sqlRead")),
      max_rows: z.number().int().positive().optional().describe(t("mcp.param.maxRows", { max: CONFIG.maxRows })),
      connection: z.string().optional().describe(t("mcp.param.connection")),
    },
  },
  wrap(async ({ sql, max_rows, connection }) => {
    if (classify(sql) !== "read") {
      throw new UserError(
        t("mcp.readOnlyChannel"),
      );
    }
    ctx.requireConfirmation(connection);
    const name = ctx.resolveConnectionName(connection);
    const limit = Math.min(max_rows || CONFIG.maxRows, 5000);
    const result = await ctx.runRead(sql, name, limit);
    return text({ connection: name, ...result });
  }),
);
}
