import { AsyncLocalStorage } from "node:async_hooks";

export type LogLevel = "debug" | "info" | "warning";
export interface LogFields {
  code: string | null;
  namespace: string | null;
}
export type Logger = (message: string, level: LogLevel, fields: LogFields) => void;

const consoleLogger: Logger = (message, level) => {
  if (level === "warning") console.warn(`selfgraph: ${message}`);
};

let current: Logger | null = consoleLogger;

export const logNamespace = new AsyncLocalStorage<string>();

/**
 * Route SelfGraph's diagnostics: a function receives every message, its level, and its fields, null silences them, undefined restores the default.
 *
 * The default prints warnings to stderr through console.warn with a "selfgraph:" prefix and drops info and debug messages.
 *
 * @param fn (Logger | null | undefined): the logger, null to silence, or undefined for the default.
 * @return (Logger | null): the logger it replaces, to restore later.
 */
export function setLogger(fn: Logger | null | undefined): Logger | null {
  const previous = current;
  current = fn === undefined ? consoleLogger : fn;
  return previous;
}

/**
 * Send one diagnostic to the current logger, with the namespace of the graph call it runs in.
 *
 * @param message (string): the message, without a prefix.
 * @param level (LogLevel): warning, info for progress, or debug.
 * @param code (string | null): the warning code the message is about, or null.
 */
export function log(message: string, level: LogLevel = "warning", code: string | null = null): void {
  current?.(message, level, { code, namespace: logNamespace.getStore() ?? null });
}
