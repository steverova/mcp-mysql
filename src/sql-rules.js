/**
 * SQL statement classification, shared by the server and the tests.
 *
 * The read/write decision and the "full table" guard must not be fooled by
 * string literals: an UPDATE whose only "where" is inside a string is still
 * a whole-table update, and a CTE must not hide the mutation.
 */
import { t } from "./i18n.js";
import { UserError } from "./errors.js";
import {
  maskLiterals,
  normalizeSql,
  splitStatements,
  stripComments,
} from "./sqltext.js";

const READ_FIRST = new Set(["select", "show", "describe", "desc", "explain"]);
const WRITE_FIRST = new Set([
  "insert",
  "update",
  "delete",
  "replace",
  "create",
  "alter",
  "drop",
  "truncate",
  "rename",
  "call",
]);

const SNEAKY_WRITE =
  /\b(into\s+(out|dump)file|for\s+update|lock\s+in\s+share\s+mode|\binsert\b|\bupdate\b|\bdelete\b|\breplace\b|\bcreate\b|\balter\b|\bdrop\b|\btruncate\b|\brename\b|\bgrant\b|\brevoke\b|\bcall\b|\bload\s+data\b)\b/i;

const ROUTINE_HEAD =
  /^create\s+(?:or\s+replace\s+)?(?:definer\s*=\s*(?:current_user(?:\(\))?|(?:`[^`]*`|'[^']*'|[\w$.-]+)@(?:`[^`]*`|'[^']*'|[\w$.-]+))\s+)?(procedure|function|trigger|event)\b/i;

/**
 * ¿Es UNA sola definición de rutina con cuerpo BEGIN ... END?
 *
 * El cuerpo necesita ";" internos, así que estas sentencias se eximen del
 * chequeo de "una sentencia por llamada". Se exige que empiece por
 * CREATE [DEFINER=...] PROCEDURE|FUNCTION|TRIGGER|EVENT, y que si tiene BEGIN
 * cierre con END y nada más después: un "... END; DROP TABLE x" no pasa.
 */
export function isRoutineDefinition(sql) {
  const cleaned = maskLiterals(stripComments(sql)).trim().replace(/;+\s*$/, "");
  const body = cleaned.replace(/;+\s*$/, "").trim();
  if (!ROUTINE_HEAD.test(body)) return false;
  if (!/\bbegin\b/i.test(body)) return !body.includes(";");
  return /(?:^|[\s;])end\s*(?:[A-Za-z_]\w*)?$/i.test(body);
}

/** Canonical form used for the confirmation hash and for display. */
export const normalizar = normalizeSql;

/** "read" | "write", o lanza UserError. */
export function classify(rawSql) {
  if (typeof rawSql !== "string" || !rawSql.trim()) {
    throw new UserError(t("mcp.sql.empty"));
  }

  const cleaned = stripComments(rawSql).trim();
  if (!cleaned) throw new UserError(t("mcp.sql.empty"));

  // Las rutinas almacenadas llevan ";" dentro del cuerpo BEGIN...END.
  const routineHead = ROUTINE_HEAD.test(maskLiterals(cleaned));
  if (routineHead) {
    if (!isRoutineDefinition(cleaned)) throw new UserError(t("mcp.sql.routineUnclosed"));
    return "write";
  }

  // Los ";" de dentro de un literal no cuentan como sentencias.
  const statements = splitStatements(cleaned);
  if (statements.length > 1) throw new UserError(t("mcp.sql.oneStatement"));

  const single = statements[0] || "";
  const first = (single.match(/^[a-z]+/i)?.[0] || "").toLowerCase();
  const masked = maskLiterals(single);

  if (READ_FIRST.has(first)) {
    if (first !== "show" && first !== "describe" && first !== "desc" && SNEAKY_WRITE.test(masked)) {
      throw new UserError(t("mcp.sql.sneakyWrite"));
    }
    return "read";
  }

  if (first === "with") {
    // Locking/file clauses are rejected even though they contain "update".
    if (/\bfor\s+update\b|\block\s+in\s+share\s+mode\b|\binto\s+(out|dump)file\b/i.test(masked)) {
      throw new UserError(t("mcp.sql.sneakyWrite"));
    }
    if (/\b(insert|update|delete|replace)\b/i.test(masked)) return "write";
    return "read";
  }

  // SET/USE son de sesión: se permiten por el canal de escritura (los dumps
  // los necesitan) pero nunca por query_read. Los cambios globales se rechazan.
  if (first === "set") {
    if (/\bset\s+(?:(?:@@)?(?:global|persist|persist_only)\b|password\b)/i.test(masked)) {
      throw new UserError(t("mcp.sql.sessionOnly"));
    }
    return "write";
  }
  if (first === "use") return "write";

  if (WRITE_FIRST.has(first)) return "write";

  throw new UserError(t("mcp.sql.notAllowed", { verbo: first || "?" }));
}

/**
 * ¿Un UPDATE/DELETE sin WHERE de nivel superior?
 *
 * Se ignoran los literales (un 'where' dentro de una cadena no cuenta) y las
 * subconsultas (un WHERE dentro de un CTE no protege al DELETE principal).
 * Para WITH ... DELETE el verbo se busca a profundidad 0, después del CTE.
 */
export function isUpdateWithoutWhere(sql) {
  const masked = maskLiterals(normalizeSql(sql));
  let depth = 0;
  let mutation = false;
  let where = false;

  for (let i = 0; i < masked.length; ) {
    const character = masked[i];
    if (character === "(") {
      depth++;
      i++;
      continue;
    }
    if (character === ")") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (/[A-Za-z_$]/.test(character)) {
      let j = i + 1;
      while (j < masked.length && /[A-Za-z0-9_$]/.test(masked[j])) j++;
      if (depth === 0) {
        const word = masked.slice(i, j).toLowerCase();
        if (word === "update" || word === "delete") mutation = true;
        else if (word === "where" && mutation) where = true;
      }
      i = j;
      continue;
    }
    i++;
  }

  return mutation && !where;
}
