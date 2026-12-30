import { expect, it } from "vitest";
import { forEachStore, freshGraphs } from "./helpers.js";

const PEOPLE = [
  { type: "Person", name: "Ann" },
  { type: "Company", name: "Acme" },
];
const AVOIDED = {
  subject_entity: "person:ann",
  key: "db",
  value_entity: "company:acme",
  stance: "disinterest" as const,
};

await forEachStore("start of a preference an erase brings back (#1978)", (store) => {
  const open = freshGraphs(store, "stance");

  for (const start of ["2010-01-01", null]) {
    for (const byHand of [false, true]) {
      it(`comes back from its own start, ${start ?? "undated"}, ${byHand ? "by hand" : "from a source"}`, async () => {
        const g = open();
        if (byHand) {
          await g.entities.create("Ann", "Person");
          await g.entities.create("Acme", "Company");
          await g.preferences.create("person:ann", "db", "company:acme", { stance: "disinterest", event_time: start });
        } else {
          const facts = { entities: PEOPLE, preferences: [{ ...AVOIDED, event_time: start }] };
          await g.insert.facts(facts, { source_id: "a" });
        }
        const [first] = (await g.preferences.list()).items;
        const event_time = start ? "2015-01-01" : "2090-01-01";
        const liked = { ...AVOIDED, stance: "preference" as const, event_time };
        await g.insert.facts({ entities: PEOPLE, preferences: [liked] }, { source_id: "b" });
        await g.sources.erase("b");

        const { items } = await g.preferences.list();
        expect(items.map((p) => [p.id, p.is_current, p.event_time])).toEqual([
          [first!.id, true, first!.event_time ?? first!.created_at],
        ]);
        for (const year of start ? [2020, 2025] : [2091]) {
          expect(await g.preferences.get(first!.id, { as_of: `${year}-01-01` })).not.toBeNull();
        }
      });
    }
  }
});
