/**
 * Shared wrapper for MCP tool handlers: converts any thrown error into an
 * MCP error response and logs the stack to stderr.
 */
import { formatError } from "./errors.js";
import { fail } from "./values.js";

export function wrap(fn) {
  return async (args) => {
    try {
      return await fn(args || {});
    } catch (error) {
      console.error("[mcp-mysql]", error?.stack || error);
      return fail(formatError(error));
    }
  };
}
