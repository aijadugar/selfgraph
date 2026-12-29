import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import { KuzuStore, type LLMClient, LLMExtractor, relationId, Schema, SelfGraph } from "../src/index.js";
import { CEILINGS, LADDERS, LEVELS, PRESETS } from "../src/tiers.js";

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
const keys = (text: string): string[] => [...text.matchAll(/`([a-z][a-z_0-9]*)`/g)].map((match) => match[1]!);

function row(table: string, label: string): string[] {
  return table
    .split("\n")
    .find((line) => line.startsWith(`| ${label} |`))!
    .split("|")
    .slice(2, -1);
}

function glossary(): Record<string, string[]> {
  return Object.fromEntries(
    read("docs/naming.md")
      .split("\n")
      .filter((line) => line.startsWith("| "))
      .map((line) => line.split("|"))
      .map(([, concept, fields]) => [concept!.trim(), keys(fields!)]),
  );
}

function fields(object: object, names: string[]): Record<string, unknown> {
  return Object.fromEntries(
    names.map((name) => {
      expect(object).toHaveProperty(name);
      return [name, (object as Record<string, unknown>)[name]];
    }),
  );
}

it("checks documented names against schema, facts, and tiers", async () => {
  const names = glossary();
  const schemaDoc = read("docs/schema.md");
  const schema = JSON.parse(schemaDoc.split("```json\n")[1]!.split("```")[0]!);
  fields(schema.entities[0], [...names["Schema entity type"]!, ...names["Type aliases"]!]);
  fields(schema.entities.at(-1), names["Ontology synonyms"]!);
  const relation = schema.relations[0];
  fields(relation, [...names["Schema relation type"]!, ...names["Schema relation endpoints"]!]);
  for (const endpoint of names["Schema relation endpoints"]!) {
    fields(relation[endpoint], names["Allowed endpoint types"]!);
  }
  for (const concept of ["Type aliases", "Ontology synonyms"]) expect(schemaDoc).toContain(`**${concept}.**`);

  const inserting = read("docs/inserting.md");
  expect(inserting).toContain("(entity aliases)");
  const factsSection = inserting.split("## From facts")[1]!;
  const facts = JSON.parse(factsSection.split("```json\n")[1]!.split("```")[0]!);
  const entity = facts.entities[0];
  const edge = facts.relations[0];
  const entityKeys = [...names["Entity type and name"]!, ...names["Entity aliases"]!];
  const edgeKeys = names["Relation type and entity IDs"]!;
  const wire = Schema.parse(schema);
  fields(wire.relations[0]!, Object.keys(relation));
  const { from, ...rest } = relation;
  expect(Schema.parse({ ...schema, relations: [{ ...rest, from_: from }] })).toEqual(wire);

  const graph = new SelfGraph(new KuzuStore(":memory:"));
  try {
    await graph.insert.facts(facts);
    expect(fields((await graph.entities.get(entity.id))!, entityKeys)).toEqual(fields(entity, entityKeys));
    const edgeId = relationId(edge[edgeKeys[0]!], edge[edgeKeys[1]!], edge[edgeKeys[2]!]);
    expect(fields((await graph.relations.get(edgeId))!, edgeKeys)).toEqual(fields(edge, edgeKeys));
    expect(graph.tiers.resolution).toBe(PRESETS[graph.tiers.level as keyof typeof PRESETS].resolution);
  } finally {
    await graph.close();
  }

  const doc = read("docs/tiers.md");
  const [ladders, presets] = doc.split("## What each level picks");
  const labels = {
    extraction: "Extraction",
    resolution: "Resolution",
    contradiction: "Contradictions",
    seeds: "Retrieval seeds",
    traversal: "Traversal",
    rerank: "Reranking",
  } as const;
  for (const [capability, label] of Object.entries(labels)) {
    const match = ladders!.match(new RegExp(`^\\| (?:\\[${label}\\]\\([^)]+\\)|${label}) \\| ([^|]+)`, "m"));
    expect(keys(match![1]!)).toEqual(names[label]);
    expect(names[label]).toEqual(LADDERS[capability as keyof typeof LADDERS]);
  }
  expect(keys(row(presets!, "Capability").join(" "))).toEqual(names.Level);
  expect(names.Level).toEqual(LEVELS);
  const defaults = LEVELS.map((level) => PRESETS[level].resolution);
  expect(keys(row(presets!, "Resolution").join(" "))).toEqual(defaults);
  const ceilings = doc.split("## Cost cap")[1]!;
  for (const level of LEVELS) {
    const label = `\`${level}\`${level === "max" ? " (default)" : ""}`;
    expect(keys(row(ceilings, label)[1]!)).toEqual([CEILINGS[level].resolution]);
  }
});

interface OutputShape {
  properties: Record<string, { items: OutputShape }>;
}

it("checks extraction prompt names against output fields", async () => {
  const names = glossary();
  const entityKeys = [...names["Entity type and name"]!, ...names["Entity aliases"]!];
  const edgeKeys = names["Extracted relation or decision step"]!;
  const seen = new Map<string, { prompt: string; item: OutputShape }>();
  const capture: LLMClient = {
    async generate<T>({ system, user, output }: { system: string; user: string; output: z.ZodType<T> }): Promise<T> {
      const shape = z.toJSONSchema(output, { io: "input" }) as unknown as OutputShape;
      const [kind, field] = Object.entries(shape.properties)[0]!;
      seen.set(kind, { prompt: system + user, item: field.items });
      return output.parse({ [kind]: [] });
    },
  };
  await new LLMExtractor(capture).extract({ text: "Jane works at Acme.", media_type: "text/plain", metadata: {} });
  const entities = seen.get("entities")!;
  expect(keys(entities.prompt).sort()).toEqual(entityKeys.sort());
  expect(Object.keys(entities.item.properties).sort()).toEqual(entityKeys);
  const relations = seen.get("relations")!;
  expect(keys(relations.prompt)).toEqual(edgeKeys);
  fields(relations.item.properties, edgeKeys);
  const decisions = seen.get("decisions")!;
  expect(keys(decisions.prompt.match(/\(([^()]*)\) step triples/)![1]!)).toEqual(edgeKeys);
  expect(Object.keys(decisions.item.properties.steps!.items.properties)).toEqual(edgeKeys);
  const inserting = read("docs/inserting.md");
  expect(keys(inserting.split("\n").find((line) => line.startsWith("The relation pass"))!)).toEqual(edgeKeys);
});
