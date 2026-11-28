/**
 * Shared error types and messages.
 */
import { t } from "./i18n.js";

export class UserError extends Error {}

export function formatError(error) {
  if (error instanceof UserError) return error.message;
  const code = error?.code ? error.code + ": " : "";
  return code + (error?.sqlMessage || error?.message || String(error));
}

const HINTS = {
  ECONNREFUSED: "mcp.hint.refused",
  ETIMEDOUT: "mcp.hint.timeout",
  ENOTFOUND: "mcp.hint.dns",
  EHOSTUNREACH: "mcp.hint.unreachable",
  ER_ACCESS_DENIED_ERROR: "mcp.hint.denied",
  ER_BAD_DB_ERROR: "mcp.hint.badDb",
  ER_NOT_SUPPORTED_AUTH_MODE: "mcp.hint.authMode",
};

/** Codes for which a connection hint is useful. */
export const NETWORK_CODES = new Set(Object.keys(HINTS));

export function errorHint(error) {
  return t(HINTS[error?.code] || "mcp.hint.generic");
}

/** True when MySQL interrupted a query because of MAX_EXECUTION_TIME. */
export const isQueryTimeout = (error) =>
  error?.errno === 3024 || error?.code === "ER_QUERY_TIMEOUT" || error?.code === "PROTOCOL_SEQUENCE_TIMEOUT";
