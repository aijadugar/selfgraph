import { type Entity, type Extraction, type RetrievalResult, SelfGraph, SQLiteStore } from "@hydradb/selfgraph";

const facts: Extraction = {
  entities: [
    { id: "person:jane", type: "Person", name: "Jane Doe" },
    { id: "company:acme", type: "Company", name: "Acme" },
    { id: "company:beta", type: "Company", name: "Beta Corp" },
  ],
  relations: [
    { from_entity: "person:jane", type: "WORKS_AT", to_entity: "company:acme", properties: { title: "CEO" } },
    { from_entity: "company:acme", type: "ACQUIRED", to_entity: "company:beta" },
  ],
};

const graph = new SelfGraph(new SQLiteStore("quickstart.sqlite"));
try {
  await graph.insert.facts(facts);

  const jane: Entity | null = await graph.entities.get("person:jane");
  if (jane) console.log("entity:", jane.name, jane.type);

  console.log("companies:");
  for await (const company of graph.entities.iterate({ type: "Company" })) console.log(" -", company.name);

  const result: RetrievalResult = await graph.retrieve("who runs Acme and what did they acquire");
  console.log("\ncontext:");
  console.log(result.context);
} finally {
  await graph.close();
}
