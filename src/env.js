/**
 * Loads the first available .env file.
 *
 * This module is imported for its side effect BEFORE config.js reads
 * process.env, so ES module evaluation order does the right thing:
 * env.js (loads the file) -> config.js (reads the values) -> the rest.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function loadFirstEnvFile() {
  for (const file of [
    path.join(ROOT_DIR, ".env"),
    path.join(process.cwd(), ".env"),
    path.join(path.dirname(process.execPath), ".env"),
  ]) {
    try {
      process.loadEnvFile(file);
      return file;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

/** Path of the .env file that was loaded, or null. */
export const ENV_FILE = loadFirstEnvFile();

// Keep the import "used" for tooling that tree-shakes side-effect modules.
export const envFileExists = () => Boolean(ENV_FILE && fs.existsSync(ENV_FILE));
