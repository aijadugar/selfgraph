import { expect, it } from "vitest";
import { countTokens } from "../src/chunking.js";
import { cutPassage } from "../src/retrieval.js";
import { stem, stemParts } from "../src/terms.js";

const ROOM = "The team met in the large room and wrote down the plans for the next quarter. ";

it("counts only the sentences near a query word", () => {
  let counted = 0;
  const count = (text: string): number => {
    counted += 1;
    return countTokens(text);
  };
  const text = `${ROOM.repeat(40)}The billing service keeps invoices. ${ROOM.repeat(40)}`;
  const [quote, start, end] = cutPassage({ text }, new Map([["invoice", 1]]), count)!;
  expect(quote).toContain("keeps invoices");
  expect(text.slice(start, end)).toBe(quote);
  expect(counted).toBeLessThan(20);
});

it("starts the extract at the earliest sentence that still reaches the query words", () => {
  const text = `${ROOM.repeat(12)}Short one. Invoices here. ${ROOM.repeat(12)}`;
  const [quote] = cutPassage({ text }, new Map([["invoice", 1]]), (t) => t.split(" ").length)!;
  expect(quote.startsWith("The team met")).toBe(true);
  expect(quote.endsWith("Invoices here.")).toBe(true);
  const [first] = cutPassage({ text }, new Map([["absent", 1]]), (t) => t.split(" ").length)!;
  expect(text.startsWith(first)).toBe(true);
});

it("finds a part of the stem in every word", () => {
  const words = "people mice analyses viruses companies boxes batches classes class bus is y s cookies indices quizzes";
  for (const word of words.split(" ")) {
    expect(
      stemParts(stem(word)).some((part) => word.includes(part)),
      word,
    ).toBe(true);
  }
});
