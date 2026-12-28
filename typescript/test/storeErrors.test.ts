import { join } from "node:path";

import { expect, it } from "vitest";
import {
  type FactsInput,
  HydraDBStore,
  KuzuStore,
  SelfGraph,
  SQLiteStore,
  StoreError,
  ValidationError,
} from "../src/index.js";
import { checkedCypher } from "../src/runtime.js";
import { decodeEntity } from "../src/serde.js";
import { forEachStore, freshGraphs, tempDir } from "./helpers.js";

const dir = tempDir("sg-store-errors-");
const sqlite = process.getBuiltinModule?.("node:sqlite");

async function stored(g: SelfGraph, label: string, id: string): Promise<Record<string, unknown> | null> {
  return g.store.getNode(g.namespace, label, id);
}

async function document(g: SelfGraph, label: string, id: string): Promise<Record<string, unknown>> {
  const props = (await stored(g, label, id)) ?? {};
  return Object.fromEntries(Object.entries(props).filter(([key]) => !key.startsWith("_")));
}

async function corrupt(g: SelfGraph, label: string, id: string, key: string, text: string): Promise<void> {
  const props = await stored(g, label, id);
  expect(props).not.toBeNull();
  if (!(g.store instanceof HydraDBStore)) {
    await g.store.upsertNode(g.namespace, label, id, { ...props, [key]: text });
    return;
  }
  const query = `MATCH (n:${label}) WHERE n.ns = $ns AND n.sid = $id SET n.doc = $doc RETURN count(n) AS c`;
  const doc = JSON.stringify({ ...props, [key]: text });
  expect((await g.runCypher(query, { ns: g.namespace, id, doc })).rows).toEqual([{ c: 1 }]);
}

async function coded(run: () => Promise<unknown>, field: string, id: string, g: SelfGraph): Promise<void> {
  const caught = await run().then(
    () => undefined,
    (exc: unknown) => exc,
  );
  expect(caught).toBeInstanceOf(StoreError);
  const error = caught as StoreError;
  expect(error.code).toBe("invalid_stored_data");
  expect(error.field).toBe(field);
  expect(error.message).toContain(field);
  expect(error.message).toContain(id);
  expect(error.message).toContain(g.namespace);
}

await forEachStore("store errors", (spec) => {
  const open = freshGraphs(spec, "store_errors");
  it.runIf(spec.name === "kuzu").each(["x", "{}", "[]", "null", "missing_fields", "{", "numeric_type"])(
    "codes malformed stored document %s",
    async (doc) => {
      for (const edge of [false, true]) {
        const g = open();
        await g.entities.create("Ada", "Person");
        await g.entities.create("Bo", "Person");
        const rel = await g.relations.create("person:ada", "KNOWS", "person:bo");
        const id = edge ? rel.id : "person:ada";
        const query = edge
          ? "MATCH ()-[r:R]->() WHERE r.ns = $ns AND r.sid = $id SET r.doc = $doc"
          : "MATCH (n:N) WHERE n.ns = $ns AND n.id = $id SET n.doc = $doc";
        const stored =
          doc === "missing_fields"
            ? JSON.stringify({ id, ns: g.namespace })
            : doc === "numeric_type"
              ? JSON.stringify({ id, ns: g.namespace, type: 123, name: "Ada" })
              : doc;
        const kept = edge
          ? "MATCH ()-[r:R]->() WHERE r.ns = $ns AND r.sid = $id RETURN r.doc AS doc"
          : "MATCH (n:N) WHERE n.ns = $ns AND n.id = $id RETURN n.doc AS doc";
        const [intact] = (await g.runCypher(kept, { ns: g.namespace, id })).rows;
        await g.runCypher(query, {
          ns: g.namespace,
          id,
          doc: stored,
        });
        const reads = edge
          ? [() => g.relations.get(id), () => g.relations.list(), () => g.relations.versions(id)]
          : [() => g.entities.get(id), () => g.entities.list()];
        for (const read of reads) {
          await expect(read()).rejects.toBeInstanceOf(StoreError);
          await expect(read()).rejects.toMatchObject({
            code: "invalid_stored_data",
            field: "doc",
            message: expect.stringContaining(id),
          });
          await expect(read()).rejects.toMatchObject({ message: expect.stringContaining(g.namespace) });
        }
        expect((await checkedCypher(g, "MATCH (n:N) WHERE false RETURN n")).warnings).toEqual([]);
        await g.runCypher(query, { ns: g.namespace, id, doc: intact!.doc as string });
      }
    },
  );
  it.runIf(spec.name === "kuzu")("keeps stale key rows on a read-only store", async () => {
    const path = join(dir, "readonly-stale.kuzu");
    const g = new SelfGraph(new KuzuStore(path), { namespace: "sq" });
    await g.entities.create("Ann", "Person");
    await g.runCypher("MATCH (n:N) WHERE n.id = 'person:ann' DELETE n");
    await g.close();
    const store = new KuzuStore(path, { read_only: true });
    await store.initialize();
    expect(await store.entitiesMatching("sq", ["form:ann"])).toEqual([]);
    const ro = new SelfGraph(store, { namespace: "sq" });
    const exc = await checkedCypher(ro, "MATCH (p:Persn {name: 'ann'}) RETURN p").catch((e: unknown) => e);
    expect(exc).toBeInstanceOf(StoreError);
    expect(String(exc)).toContain("Persn");
    expect(String(exc)).not.toContain("refuses writes");
    await store.close();
  });
  it.runIf(spec.name === "sqlite")("codes a malformed doc in the notes name lookup", async () => {
    const path = join(dir, "notes-bad-doc.sqlite");
    const g = new SelfGraph(new SQLiteStore(path), { namespace: "sq" });
    await g.entities.create("Ada", "Person");
    const raw = new sqlite!.DatabaseSync(path);
    raw.exec("DROP INDEX IF EXISTS nodes_source_id");
    raw.exec("DROP INDEX IF EXISTS nodes_target_id");
    raw.prepare("UPDATE nodes SET doc = '{' WHERE id = 'person:ada'").run();
    raw.close();
    await expect(checkedCypher(g, "MATCH (p:Persn {name: 'ann'}) RETURN p")).rejects.toMatchObject({
      code: "invalid_stored_data",
      field: "doc",
    });
    await g.close();
  });
  it.runIf(["kuzu", "hydradb"].includes(spec.name))("codes certification surrogates without writing", async () => {
    const g = open();
    await g.entities.create("Ada", "Person");
    await g.entities.create("Bo", "Person");
    const rel = await g.relations.create("person:ada", "KNOWS", "person:bo");
    await expect(g.relations.certify(rel.id, { by: "a\ud83dlonely" })).rejects.toBeInstanceOf(ValidationError);
    await expect(g.relations.certify(rel.id, { by: "a\ud83dlonely" })).rejects.toMatchObject({
      code: "invalid_argument",
      field: "by",
      message: "by cannot contain unpaired surrogate characters",
    });
    expect((await g.relations.get(rel.id))!.certified_by).toBeNull();
    expect((await g.relations.certify(rel.id, { by: "Ada 😀" })).certified_by).toBe("Ada 😀");
  });
  it.each(['{"title": "v4"', "[]", "5"])(
    "codes malformed properties_json %s on read and write and keeps the document",
    async (text) => {
      const g = open();
      await g.entities.create("Ada", "Person");
      await g.entities.update("person:ada", { properties: { title: "v2" } });
      await corrupt(g, "Entity", "person:ada", "properties_json", text);
      const before = await document(g, "Entity", "person:ada");
      await coded(() => g.entities.get("person:ada"), "properties_json", "person:ada", g);
      await coded(
        () => g.entities.update("person:ada", { properties: { title: "v4" } }),
        "properties_json",
        "person:ada",
        g,
      );
      expect(await document(g, "Entity", "person:ada")).toEqual(before);
    },
  );
  it("fails the next write on malformed history_json before it erases the history", async () => {
    const g = open();
    await g.entities.create("Ada", "Person");
    await g.entities.update("person:ada", { properties: { title: "v1" } });
    await g.entities.update("person:ada", { properties: { title: "v2" } });
    await corrupt(g, "Entity", "person:ada", "history_json", '[{"properties": {"title": "v1"}, "until": ');
    const before = await document(g, "Entity", "person:ada");
    const facts = {
      entities: [{ id: "person:ada", type: "Person", name: "Ada", properties: { title: "v3" } }],
    };
    await coded(() => g.insert.facts(facts), "history_json", "person:ada", g);
    expect(await document(g, "Entity", "person:ada")).toEqual(before);
  });
  it("codes malformed history_json on an as_of read", async () => {
    const g = open();
    await g.entities.create("Ada", "Person");
    await g.entities.update("person:ada", { properties: { title: "v1" } });
    await corrupt(g, "Entity", "person:ada", "history_json", "{");
    await coded(() => g.retrieve("Ada", { as_of: new Date() }), "history_json", "person:ada", g);
  });
  it("codes malformed merge absorbed_json and keeps the document when unmerge fails", async () => {
    const g = open();
    const ada = await g.entities.create("Ada", "Person");
    const lovelace = await g.entities.create("Ada Lovelace", "Person");
    const merge = (await g.entities.merge(ada.id, lovelace.id)).merges[0]!;
    await corrupt(g, "EntityMerge", merge.id, "absorbed_json", "{oops");
    const before = await document(g, "EntityMerge", merge.id);
    await coded(() => g.entities.unmerge(merge.id), "absorbed_json", merge.id, g);
    expect(await document(g, "EntityMerge", merge.id)).toEqual(before);
  });
  it("codes an array-valued rewrite and keeps the merge and graph when unmerge fails", async () => {
    const g = open();
    const ada = await g.entities.create("Ada", "Person");
    const lovelace = await g.entities.create("Ada Lovelace", "Person");
    const bob = await g.entities.create("Bob", "Person");
    await g.relations.create(lovelace.id, "KNOWS", bob.id);
    const merge = (await g.entities.merge(ada.id, lovelace.id)).merges[0]!;
    const [entry] = await g.store.matchNodes(g.namespace, "EntityMergeEntry", {
      equals: { merge_id: merge.id, kind: "rewrite" },
    });
    expect(entry).toBeDefined();
    await corrupt(g, "EntityMergeEntry", entry!.id as string, "value_json", "[]");
    const beforeMerge = await document(g, "EntityMerge", merge.id);
    const beforeEntry = await document(g, "EntityMergeEntry", entry!.id as string);
    const beforeEntities = await g.entities.list({ limit: 100 });
    const beforeRelations = await g.relations.list({ include_invalidated: true, limit: 100 });
    await coded(() => g.entities.unmerge(merge.id), "value_json", entry!.id as string, g);
    expect(await document(g, "EntityMerge", merge.id)).toEqual(beforeMerge);
    expect(await document(g, "EntityMergeEntry", entry!.id as string)).toEqual(beforeEntry);
    expect(await g.entities.list({ limit: 100 })).toEqual(beforeEntities);
    expect(await g.relations.list({ include_invalidated: true, limit: 100 })).toEqual(beforeRelations);
  });
  it("codes malformed source replacements_json", async () => {
    const g = open();
    const inserted = await g.insert.text("Ada met Bob.", { source_id: "s1" });
    expect(inserted.source_version).not.toBeNull();
    await corrupt(g, "SourceVersion", inserted.source_version!, "replacements_json", "[");
    const before = await document(g, "SourceVersion", inserted.source_version!);
    await coded(() => g.retrieve("Ada", { as_of: new Date() }), "replacements_json", inserted.source_version!, g);
    expect(await document(g, "SourceVersion", inserted.source_version!)).toEqual(before);
  });
  it("does not retire facts when source removal finds corrupt replacement history", async () => {
    const g = open();
    const facts: FactsInput = {
      entities: [
        { type: "Person", name: "Ada" },
        { type: "Person", name: "Bob" },
        { type: "Tool", name: "Kuzu" },
        { type: "Practice", name: "Mocks" },
      ],
      relations: [{ from_entity: "person:ada", type: "KNOWS", to_entity: "person:bob" }],
      preferences: [
        {
          subject_entity: "person:ada",
          key: "practice",
          value_entity: "practice:mocks",
          stance: "disinterest",
        },
      ],
      decisions: [{ title: "Use Kuzu", outcome_entity: "tool:kuzu", status: "active" }],
    };
    const inserted = await g.insert.text("Ada knows Bob, avoids mocks, and chooses Kuzu.", { source_id: "s1", facts });
    expect(inserted.source_version).not.toBeNull();
    await corrupt(g, "SourceVersion", inserted.source_version!, "replacements_json", "[");
    const sourceBefore = await document(g, "SourceVersion", inserted.source_version!);
    const relationsBefore = await Promise.all(inserted.relations.map((r) => g.relations.versions(r.id)));
    const preferencesBefore = await Promise.all(inserted.preferences.map((p) => g.preferences.versions(p.id)));
    const decisionsBefore = await Promise.all(inserted.decisions.map((d) => g.decisions.get(d.id)));
    await coded(() => g.insert.sync({ s1: "" }), "replacements_json", inserted.source_version!, g);
    expect(await document(g, "SourceVersion", inserted.source_version!)).toEqual(sourceBefore);
    expect(await Promise.all(inserted.relations.map((r) => g.relations.versions(r.id)))).toEqual(relationsBefore);
    expect(await Promise.all(inserted.preferences.map((p) => g.preferences.versions(p.id)))).toEqual(preferencesBefore);
    expect(await Promise.all(inserted.decisions.map((d) => g.decisions.get(d.id)))).toEqual(decisionsBefore);
  });
  it("takes the default for an absent json field", async () => {
    const g = open();
    await g.entities.create("Ada", "Person");
    const props = await stored(g, "Entity", "person:ada");
    expect(props).not.toBeNull();
    const entity = decodeEntity(Object.fromEntries(Object.entries(props!).filter(([key]) => !key.endsWith("_json"))));
    expect(entity.external_ids).toEqual({});
    expect(entity.properties).toEqual({});
  });
  it.runIf(spec.name === "hydradb")("codes surrogates in the HydraDB size guard", async () => {
    const g = open();
    await expect(
      g.store.upsertNode(g.namespace, "Entity", "person:ada", { id: "person:ada", name: "a\ud83dlonely" }),
    ).rejects.toMatchObject({
      code: "invalid_argument",
      field: "name",
      message: "HydraDB write field 'name' cannot contain unpaired surrogate characters",
    });
  });
});
