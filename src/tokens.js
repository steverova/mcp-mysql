/**
 * Single-use confirmation tokens.
 *
 * A token is bound to a hash of the statement/script and to the connection.
 * It expires after MYSQL_CONFIRM_TTL_SECONDS and can only be used once.
 */
import crypto from "node:crypto";
import { CONFIG } from "./config.js";
import { normalizeSql } from "./sqltext.js";

const MAX_PENDING = 100;

export const pendingTokens = new Map();

export const hashOf = (sql) =>
  crypto.createHash("sha256").update(normalizeSql(sql)).digest("hex");

export function purgeTokens(now = Date.now()) {
  for (const [token, item] of pendingTokens) {
    if (!Number.isFinite(item.expiraEn) || item.expiraEn <= now) pendingTokens.delete(token);
  }
}

/** Stores a pending confirmation and returns its token. */
export function mintToken(payload) {
  purgeTokens();
  while (pendingTokens.size >= MAX_PENDING) {
    const oldest = pendingTokens.keys().next().value;
    if (oldest === undefined) break;
    pendingTokens.delete(oldest);
  }
  const token = crypto.randomUUID();
  pendingTokens.set(token, { ...payload, expiraEn: Date.now() + CONFIG.confirmTtl * 1000 });
  return token;
}
