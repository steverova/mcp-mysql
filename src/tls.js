/**
 * TLS options for mysql2.
 *
 * Verification is ON by default (unlike the old rejectUnauthorized:false).
 * Self-signed servers must opt out explicitly with MYSQL_SSL_VERIFY=false or
 * sslVerify:false in the connection, and can pin a CA with sslCa /
 * MYSQL_SSL_CA (PEM text or a path to a PEM file).
 */
import fs from "node:fs";
import { CONFIG } from "./config.js";

function readCa(value) {
  if (!value) return undefined;
  const text = String(value);
  try {
    if (fs.existsSync(text)) return fs.readFileSync(text, "utf8");
  } catch {
    // Not a readable path: treat it as PEM text.
  }
  return text;
}

export function sslOptions(creds = {}) {
  const options = {};
  const ca = readCa(creds.sslCa || process.env.MYSQL_SSL_CA);
  if (ca) options.ca = ca;

  const verify = creds.sslVerify === undefined ? CONFIG.sslVerify : creds.sslVerify !== false;
  if (!verify) options.rejectUnauthorized = false;

  return options;
}
