import type { ContextEvidence } from "../models.js";

type HeldRecord = Pick<ContextEvidence, "kind" | "id" | "text">;

export class SessionEvidence {
  readonly records: HeldRecord[] = [];
  private readonly kept = new Map<string, Map<string, HeldRecord>>();

  /**
   * Hold a numbered retrieve's records in number order, sharing one copy of a record already held.
   *
   * @param evidence (readonly ContextEvidence[]): the records, numbered on from the last one held.
   */
  hold(evidence: readonly ContextEvidence[]): void {
    for (const { kind, id, text } of evidence) {
      const key = `${kind}:${id}`;
      const texts = this.kept.get(key) ?? new Map<string, HeldRecord>();
      const record = texts.get(text) ?? { kind, id, text };
      this.kept.set(key, texts.set(text, record));
      this.records.push(record);
    }
  }

  /** Drop every record, so the next number is 1. */
  clear(): void {
    this.records.length = 0;
    this.kept.clear();
  }
}
