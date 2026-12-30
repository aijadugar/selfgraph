import { describe, expect, it } from "vitest";
import { type PassageIndex, PassageRows } from "../src/protocols.js";
import { bestRows, indexedScores, passageWords } from "../src/retrieval.js";
import { stem } from "../src/terms.js";

const WORDS = "invoice retry policy owner mara acme office error ledger quota budget".split(" ");

/** Make a repeatable source of random numbers. @param seed (number): the seed. @return (() => number): the next one, from 0 to 1. */
function random(seed: number): () => number {
  let state = seed * 2654435761 + 1;
  return () => {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 1) >>> 0;
    return ((state ^ (state >>> 13)) >>> 0) / 2 ** 32;
  };
}

describe("dropping passages early", () => {
  it.each(Array.from({ length: 8 }, (_, i) => i + 1))("never changes the best ones, seed %i", async (seed) => {
    const next = random(seed);
    const below = (n: number): number => Math.floor(next() * n);
    const word = (): string => {
      const at = Math.floor(-Math.log2(next() || 1) * 2);
      return below(3) ? WORDS[at % WORDS.length]! : ["filler", "padding"][below(2)]!;
    };
    const texts: Array<[string, string]> = [];
    for (let i = 0; i < 400; i++) {
      const text = Array.from({ length: 2 + below(39) }, word).join(" ");
      for (let n = [1, 1, 1, 2, 4][below(5)]!; n > 0; n--)
        texts.push([["", "invoice", "Retry policy"][below(3)]!, text]);
    }
    const rows = new PassageRows();
    const all: PassageIndex[1] = new Map();
    const orders = new Map<number, Uint32Array>();
    for (const [no, [section, text]] of texts.entries()) {
      const [length, counts, order, [identity, quoted, body]] = passageWords(section, text);
      const id = `c${String((no * 7919) % 10007).padStart(5, "0")}`;
      rows.set(no, { no, id, version: "v", identity: identity!, quoted: quoted!, body: body!, length });
      orders.set(no, order);
      for (const [first, [t, n]] of [...counts].entries()) {
        if (!all.has(t)) all.set(t, new Map());
        all.get(t)!.set(no, [first, n]);
      }
    }
    const source = { passageOrders: async (nos: readonly number[]) => new Map(nos.map((no) => [no, orders.get(no)!])) };
    let [scored, every] = [0, 0];
    for (let q = 0; q < 20; q++) {
      const query = Array.from({ length: 1 + below(5) }, () => stem(WORDS[below(WORDS.length)]!));
      const terms = new Set(query);
      const pairs = query.slice(1).flatMap((t, i): Array<[string, string]> => (t === query[i] ? [] : [[query[i]!, t]]));
      const index: PassageIndex = [rows, new Map([...all].filter(([t]) => terms.has(t)))];
      for (const k of [1, 3, 10, 40, 5000]) {
        const best = async (bound: number | null): Promise<[unknown, number]> => {
          const [scores] = await indexedScores(source, index, terms, pairs, (row) => row.identity, null, bound);
          return [bestRows(index, scores, k).map((no) => [no, scores.get(no)]), scores.size];
        };
        const [[full, count], [kept, fewer]] = [await best(null), await best(k)];
        expect(kept).toEqual(full);
        if (k < 40) [scored, every] = [scored + fewer, every + count];
      }
    }
    expect(scored).toBeLessThan(every / 2);
  });
});
