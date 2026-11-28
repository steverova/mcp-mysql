/**
 * Environment configuration with validation.
 *
 * A typo in a numeric variable used to produce NaN and, for example, a
 * confirmation token that never expired. Every number is validated here and
 * falls back to its default with a warning on stderr.
 */
import "./env.js";

export const bool = (value, fallback) => {
  if (value === undefined || value === null || value === "") return fallback;
  return /^(1|true|yes|on)$/i.test(String(value).trim());
};

/** Parses an integer environment value; NaN/Infinity fall back to the default. */
export function envInt(value, fallback, min = 0) {
  if (value === undefined || value === null || String(value).trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    console.error(`[mcp-mysql] invalid number "${value}"; using ${fallback}`);
    return fallback;
  }
  return Math.max(min, Math.trunc(parsed));
}

export const CONFIG = {
  maxRows: envInt(process.env.MYSQL_MAX_ROWS, 200, 1),
  writeEnabled: bool(process.env.MYSQL_WRITE_ENABLED, true),
  confirmTtl: envInt(process.env.MYSQL_CONFIRM_TTL_SECONDS, 300, 10),
  connectTimeout: envInt(process.env.MYSQL_CONNECT_TIMEOUT_MS, 10000, 1000),
  maxScriptStatements: envInt(process.env.MYSQL_MAX_SCRIPT_STATEMENTS, 100, 1),
  /** 0 disables the read watchdog and MAX_EXECUTION_TIME. */
  queryTimeout: envInt(process.env.MYSQL_QUERY_TIMEOUT_MS, 30000, 0),
  /** 0 disables the write watchdog. */
  writeTimeout: envInt(process.env.MYSQL_WRITE_TIMEOUT_MS, 0, 0),
  /** TLS certificate verification is on unless MYSQL_SSL_VERIFY=false. */
  sslVerify: bool(process.env.MYSQL_SSL_VERIFY, true),
  /** Sliding session confirmation TTL; 0 disables expiry. */
  sessionTtl: envInt(process.env.MCP_MYSQL_SESSION_TTL_SECONDS, 1800, 0),
  /** Rotate the audit log at this size; 0 disables rotation. */
  auditMaxBytes: envInt(process.env.MCP_MYSQL_AUDIT_MAX_BYTES, 5 * 1024 * 1024, 0),
};
