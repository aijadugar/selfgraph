import { AsyncLocalStorage } from "node:async_hooks";

import type { InsertWarning } from "../models.js";
import { log } from "./log.js";

export const activeWriteWarnings = new AsyncLocalStorage<InsertWarning[]>();

export const activeStores = new AsyncLocalStorage<Map<object, { started: boolean }>>();

export const activeWrites = new AsyncLocalStorage<ReadonlyMap<object, Promise<void>>>();

export const activeClosing = new AsyncLocalStorage<ReadonlySet<object>>();

export const activeGenTrack = new AsyncLocalStorage<[string | null, boolean, boolean, object]>();

/** Log and collect write warnings. @param warnings (readonly InsertWarning[]): warnings. @return (void): nothing. */
export function warnSchema(warnings: readonly InsertWarning[]): void {
  activeWriteWarnings.getStore()?.push(...warnings);
  for (const w of warnings) log(`schema warning [${w.code}]: ${w.message}`, "warning", w.code);
}
