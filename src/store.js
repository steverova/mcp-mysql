/**
 * MySQL connection store - cross-platform, no native dependencies.
 *
 *   Windows: %APPDATA%\mcp-mysql\connections.json
 *   macOS/Linux: $XDG_CONFIG_HOME/mcp-mysql/connections.json (or ~/.config/...)
 *
 * Format:
 *   { version: 3, active: "local", connections: { local: {host,port,user,password,database,ssl} } }
 *
 * The file is created with user-only permissions (0600 on POSIX, ACL on Windows).
 * Like ~/.aws/credentials or ~/.npmrc: a local secret protected by the file
 * system, not real encryption. For maximum safety use environment variables or a
 * MySQL user with minimal privileges.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { t } from "./i18n.js";

const LOCK_TIMEOUT_MS = 2000;
const LOCK_STALE_MS = 10000;

/** Synchronous sleep without spawning a process (Node allows Atomics.wait). */
function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * Best-effort inter-process lock around read-modify-write operations.
 * The MCP server and the CLI share this file, so a lost update is a real
 * possibility without it. A stale lock older than 10 s is removed.
 */
function withStoreLock(task) {
  const file = storePath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const start = Date.now();
  let release = () => {};

  for (;;) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      release = () => {
        try {
          fs.unlinkSync(lock);
        } catch {
          // Someone else cleaned it up.
        }
      };
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(lock);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch {
        // The lock disappeared between open and stat: retry.
      }
      if (Date.now() - start > LOCK_TIMEOUT_MS) break; // proceed unlocked
      sleepSync(10);
    }
  }

  try {
    return task();
  } finally {
    release();
  }
}

const FORMATO = 3;

export function storePath() {
  if (process.env.MCP_MYSQL_STORE) return process.env.MCP_MYSQL_STORE;

  if (process.platform === "win32") {
    const base = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(base, "mcp-mysql", "connections.json");
  }

  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "mcp-mysql", "connections.json");
}

export const hasStoredConnections = () => fs.existsSync(storePath());

const emptyStore = () => ({ version: FORMATO, active: "", connections: {} });

function normalizar(data) {
  if (!data || typeof data !== "object") return emptyStore();

  // Compatibility: old formats with "profiles" or with loose credentials.
  const origin = data.connections || data.profiles || null;
  if (!origin) {
    if (data.user || data.host) {
      return { version: FORMATO, active: "default", connections: { default: data } };
    }
    return emptyStore();
  }

  const connections = {};
  for (const [name, creds] of Object.entries(origin)) {
    if (creds && typeof creds === "object") connections[name] = creds;
  }
  const active =
    data.active && connections[data.active] ? data.active : Object.keys(connections)[0] || "";

  return { version: FORMATO, active: active, connections: connections };
}

function restrictPermissions(file) {
  try {
    if (process.platform === "win32") {
      const user = process.env.USERNAME || os.userInfo().username;
      spawnSync("icacls", [file, "/inheritance:r", "/grant:r", `${user}:F`], {
        windowsHide: true,
        stdio: "ignore",
      });
    } else {
      fs.chmodSync(file, 0o600);
    }
  } catch {
    // Best effort: if it fails, the file still exists with default permissions.
  }
}

export function loadStore() {
  const file = storePath();
  if (!fs.existsSync(file)) return emptyStore();

  const content = fs.readFileSync(file, "utf8").trim();
  if (!content) return emptyStore();

  try {
    return normalizar(JSON.parse(content));
  } catch {
    throw new Error(t("store.corrupt", { file }));
  }
}

/**
 * Atomic write: a crash mid-write must not leave a truncated connections file.
 * The temporary file is written with 0600 and renamed over the target.
 */
export function saveStore(store) {
  const normalized = normalizar(store);
  const file = storePath();
  const temporary = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`;

  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(temporary, JSON.stringify(normalized, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    restrictPermissions(temporary);
    try {
      fs.renameSync(temporary, file);
    } catch {
      // Windows can refuse to replace an existing file in edge cases.
      fs.rmSync(file, { force: true });
      fs.renameSync(temporary, file);
    }
    restrictPermissions(file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }

  return normalized;
}

export function upsertConnection(name, creds, { activate = true } = {}) {
  return withStoreLock(() => {
    const store = loadStore();
    store.connections[name] = creds;
    if (activate || !store.active || !store.connections[store.active]) store.active = name;
    return saveStore(store);
  });
}

export function removeConnection(name) {
  return withStoreLock(() => {
    const store = loadStore();
    if (!store.connections[name]) return { deleted: false, store };

    delete store.connections[name];
    if (store.active === name) store.active = Object.keys(store.connections)[0] || "";
    return { deleted: true, store: saveStore(store) };
  });
}

export function setActiveConnection(name) {
  return withStoreLock(() => {
    const store = loadStore();
    if (!store.connections[name]) throw new Error(t("store.notFound", { name }));
    store.active = name;
    return saveStore(store);
  });
}

export function deleteStore() {
  return withStoreLock(() => {
    try {
      fs.unlinkSync(storePath());
      return true;
    } catch {
      return false;
    }
  });
}

export function validateName(name) {
  const trimmed = String(name || "").trim();
  if (!trimmed) return t("store.nameRequired");
  if (trimmed.length > 40) return t("store.nameTooLong");
  if (!/^[\w .-]+$/.test(trimmed)) {
    return t("store.nameInvalid");
  }
  return null;
}
