import { statSync } from "node:fs";
import { StoreError, selfgraphCommand } from "../errors.js";
import {
  type EnginePackage,
  errorDetail,
  type FileHold,
  type KuzuConnection,
  KuzuStore,
  type KuzuStoreOptions,
} from "./kuzu.js";

const LADYBUG_PACKAGE: EnginePackage = {
  store: "LadybugStore",
  engine: "LadybugDB",
  module: "@ladybugdb/core",
  minimum: [0, 23, 1],
  missing:
    "the '@ladybugdb/core' package is required for LadybugStore; npm install @ladybugdb/core, or rerun " +
    `${selfgraphCommand()} install`,
  upgrade: "npm install @ladybugdb/core@^0.23.1",
  checkpointsSafely: true,
};
const NO_JSON =
  "LadybugStore could not install the LadybugDB json extension, which LadybugDB downloads once per release on first use";
const ONLINE = "open the store once with network access, then it works offline";
const WRITTEN =
  "LadybugDB query failed: another process wrote this LadybugDB database after this process opened it read-only; close every store on it and open it again";

/**
 * Fingerprint a database file and its write-ahead log, which change whenever another process writes.
 *
 * @param path (string): the database file.
 * @return (string): the inode, size and modification time of each file, "-" for a missing one.
 */
function fileStamp(path: string): string {
  return [path, `${path}.wal`]
    .map((name) => {
      const st = statSync(name, { bigint: true, throwIfNoEntry: false });
      return st ? `${st.ino}:${st.size}:${st.mtimeNs}` : "-";
    })
    .join(" ");
}

/**
 * Guard a database file from before it opens, so a write made while it opens is caught too.
 *
 * @param path (string): the database file.
 * @return (FileHold): a guard whose check() throws StoreError with code store_locked once the file changed.
 */
function readOnlyFile(path: string): FileHold {
  const stamp = fileStamp(path);
  return {
    check() {
      if (fileStamp(path) !== stamp) throw new StoreError(WRITTEN, { code: "store_locked" });
    },
  };
}

/**
 * Run one statement and close its result.
 *
 * @param conn (KuzuConnection): the connection.
 * @param statement (string): the statement.
 * @return (Promise<void>): resolves once it ran.
 */
async function runOnce(conn: KuzuConnection, statement: string): Promise<void> {
  const res = await conn.query(statement);
  for (const r of Array.isArray(res) ? res : [res]) r.close?.();
}

export class LadybugStore extends KuzuStore {
  /**
   * An embedded, in-process LadybugDB graph over the same single-table schema as KuzuStore.
   *
   * @param path (string): the database file.
   * @param options (KuzuStoreOptions): LadybugDB database settings, applied when this process first opens the path;
   *     a second store on the path must not pass different values.
   */
  constructor(path = "selfgraph_ladybug", options: KuzuStoreOptions = {}) {
    super(path, options);
  }

  protected override get package(): EnginePackage {
    return LADYBUG_PACKAGE;
  }

  /**
   * Start guarding a database file about to open, since LadybugDB takes no lock for a read-only open.
   *
   * @param path (string): the database file.
   * @return (FileHold): the guard.
   */
  protected override hold(path: string): FileHold {
    return readOnlyFile(path);
  }

  /**
   * Load the json extension the store's queries need, installing it first when this release has not yet.
   *
   * @param conn (KuzuConnection): the connection.
   * @return (Promise<void>): resolves once loaded; throws StoreError with code missing_package when the install fails.
   */
  protected override async loadExtensions(conn: KuzuConnection): Promise<void> {
    try {
      await runOnce(conn, "LOAD json");
    } catch {
      try {
        await runOnce(conn, "INSTALL json");
        await runOnce(conn, "LOAD json");
      } catch (exc) {
        throw new StoreError(`${NO_JSON}: ${errorDetail(exc)}; ${ONLINE}`, { code: "missing_package", cause: exc });
      }
    }
  }
}
