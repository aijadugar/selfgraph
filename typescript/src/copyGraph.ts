import { SelfGraph } from "./client.js";
import { ValidationError } from "./errors.js";
import { comparePy, pyRepr } from "./internal/py.js";
import { L_SCHEMA, L_TOMBSTONE } from "./labels.js";
import type { GraphStore } from "./protocols.js";
import type { Reporting } from "./runtime.js";
import { holdsRows, ImportReceipt, migrationReceipt, withSourceEvidence } from "./snapshot.js";

/**
 * Write a note on stderr, skipping a stderr that cannot be written so the command still ends as it would.
 *
 * @param text (string): the note, without its "note:" label.
 */
export function writeNote(text: string): void {
  try {
    process.stderr.write(`note: ${text}\n`);
  } catch {}
}

/** Run one call on a namespace of a store through a graph closed after it, leaving the store open. */
async function inNamespace<T>(
  store: GraphStore,
  namespace: string,
  options: Reporting,
  call: (g: SelfGraph) => Promise<T>,
): Promise<T> {
  const g = new SelfGraph(store, { ...options, namespace });
  try {
    return await call(g);
  } finally {
    await g.close();
  }
}

/**
 * Copy every namespace of one store, history included, into another that holds none, through snapshots.
 *
 * @param source (GraphStore): the store to read.
 * @param target (GraphStore): the store to write; only unchanged imported rows are removed on failure or SIGINT.
 * @param to (string): the target's path or URI, for the error when it already holds data.
 * @param hint (string): how to proceed when the target already holds data.
 * @param only (string | undefined): the one namespace to copy, else every one.
 * @param shared (boolean): refuse only the copied namespaces the target holds, not every one it holds.
 * @param options (Reporting): the telemetry settings for the graphs that read and write.
 * @param stoppable (boolean): undo the copy and end the process on SIGINT, for the CLI; a library call leaves signals to the application.
 * @return (Promise<Record<string, unknown>[]>): the nodes and edges written, and the entities and relations held, per namespace.
 */
export async function copyGraph(
  source: GraphStore,
  target: GraphStore,
  to: string,
  hint: string,
  only?: string,
  shared = false,
  options: Reporting = {},
  stoppable = true,
): Promise<Record<string, unknown>[]> {
  const reader = new SelfGraph(source, options);
  const writer = new SelfGraph(target, options);
  let signal: NodeJS.Signals | undefined;
  const stop = (got: NodeJS.Signals) => {
    signal = got;
    process.off("SIGINT", stop);
  };
  const written = new Map<string, ImportReceipt>();
  try {
    await reader.initialize();
    let names = (await reader.namespaces()).map((info) => info.namespace);
    names = [...new Set([...names, ...(await source.countNodesByNs(L_SCHEMA)).keys()])].sort(comparePy);
    let deleted = [...(await source.countNodesByNs(L_TOMBSTONE)).keys()].filter((ns) => !names.includes(ns));
    if (only !== undefined) {
      if (!names.includes(only) && !deleted.includes(only)) {
        const listed = names.map((ns) => pyRepr(ns)).join(", ") || "none";
        throw new ValidationError(`the graph to migrate has no namespace ${pyRepr(only)}; it holds ${listed}`, {
          field: "namespace",
        });
      }
      names = names.filter((ns) => ns === only);
      deleted = deleted.filter((ns) => ns === only);
    }
    for (const ns of deleted.sort(comparePy)) {
      writeNote(`namespace ${pyRepr(ns)} holds only deletion records, so migrate skips it`);
    }
    const held = new Set(
      (await writer.namespaces()).map((info) => info.namespace).filter((ns) => !shared || names.includes(ns)),
    );
    const schemas = await target.countNodesByNs(L_SCHEMA);
    for (const ns of names) if (schemas.has(ns) || (await holdsRows(target, ns))) held.add(ns);
    if (held.size) {
      const listed = [...held]
        .sort(comparePy)
        .map((ns) => pyRepr(ns))
        .join(", ");
      throw new ValidationError(`cannot migrate into ${pyRepr(to)}: it already holds data in ${listed}; ${hint}`, {
        field: "to",
      });
    }
    const undo = async () => {
      for (const [ns, receipt] of written) {
        if (receipt.nodes.size) await target.transaction((tx) => receipt.undo(tx, ns)).catch(() => {});
      }
    };
    const copied: Record<string, unknown>[] = [];
    if (stoppable) process.on("SIGINT", stop);
    try {
      for (const ns of names) {
        if (signal) break;
        const rows = withSourceEvidence(
          await inNamespace(source, ns, options, (g) => g.exportSnapshot({ allow_inconsistent: true })),
        );
        const receipt = new ImportReceipt();
        written.set(ns, receipt);
        const counts = await migrationReceipt.run(receipt, () =>
          inNamespace(target, ns, options, (g) => g.importSnapshot(rows)),
        );
        copied.push({ namespace: ns, ...counts });
      }
      const heldNow = new Map((await writer.namespaces()).map((info) => [info.namespace, info]));
      for (const entry of copied) {
        const info = heldNow.get(entry.namespace as string);
        Object.assign(entry, { entities: info?.entities ?? 0, relations: info?.relations ?? 0 });
      }
    } catch (exc) {
      process.off("SIGINT", stop);
      await undo();
      throw exc;
    }
    process.off("SIGINT", stop);
    if (signal) {
      await undo();
      process.kill(process.pid, signal);
      await new Promise(() => {});
    }
    return copied;
  } finally {
    await reader.close().finally(() => writer.close());
  }
}
