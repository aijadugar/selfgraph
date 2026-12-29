# Answering safely

`retrieve` returns whatever its keywords reach, even when that has nothing to do
with the question. Run these checks first. None calls an LLM.

Over MCP: `check_readiness`, `check_answerable`, and `check_citations`, plus
`certify_relation` with the [`admin` tools](mcp.md#tool-profiles). In a shell:
`selfgraph readiness`, `check-answerable`, `check-citations`, `relation certify`.

| Check | Answers |
|-------|---------|
| [`readiness`](#readiness) | Is the store reachable, and does the namespace hold data? |
| [`check_answerable`](#check_answerable) | Does the graph hold what this question asks about? |
| [`check_citations`](#check_citations) | Does each sentence of an answer cite a record that holds its words? |
| [Hubs](#hubs) | Is a connection real, or does it run through an entity linked to everything? |
| [Certification](#certification) | Which facts did a person verify? |
| [Cypher notes](backends.md#cypher-notes) | Why did a raw query return nothing? |

The MCP server tells clients to use them in this order: `check_readiness`, then
`check_answerable`, then `retrieve` (with `numbered` to cite), then `check_citations`,
and to say "not in the graph" on a `not_answerable` verdict.

## readiness

```python
report = await graph.readiness()
```

```typescript
const report = await graph.readiness();
```

| Field | Holds |
|-------|-------|
| `ready` | True when the store is reachable and the namespace has at least one entity. |
| `reachable`, `error`, `error_code` | Whether the store answered, and its error and [error code](errors.md) when it did not, such as `store_unreachable`. An unreachable store is reported, not raised. A store that refuses to read every item (`unsupported_read`) is reported ready and reachable, with that error and code, `counts` null, and only the `missing_trgm_index` lint. |
| `store`, `namespace`, `has_schema` | The store class, the namespace, and whether a schema is set. |
| `tiers` | The level, the cap, and the [tier](tiers.md) each capability runs at by default, as `graph.tiers` gives them, also when the store is unreachable. When `tiers.extraction` is not `llm`, pass `facts` with the text you insert. |
| `counts` | Null when the store could not be read. Else entities, current relations, current preferences, decisions, and sources that still have a version not replaced or removed, then `entity_types` and `relation_types`: each type with its count of entities and of current relations, in type order. A placeholder counts under its type, spelled as a stored entity of that type spells it, ignoring case, so `person:bob` counts under `Person`. |
| `lint` | Each problem found, as `{code, severity, count, sample}`, with up to five ids in id order (for `missing_trgm_index`, up to five statements, and for `similar_namespace`, up to five namespace names). |

`severity` is `error`, `warning`, or `info`, fixed per code, so a script can tell
a schema violation from an orphan entity:

| Lint code | Severity | Means |
|-----------|----------|-------|
| `orphan_entity` | `info` | No current relation, preference, decision, or live merge record references the entity. A merge survivor is never listed, since deleting it would lose its [unmerge](resolution.md). |
| `unsupported_fact` | `warning` | A current relation has no evidence record. |
| `stale_decision_step` | `warning` | A decision has a step whose relation is no longer current. |
| `type_off_schema` | `warning` | With a schema, an entity or relation type it does not declare. A placeholder is left out. |
| `missing_required_property` | `error` | With a schema, an entity or current relation lacks a required property. |
| `property_type_mismatch` | `error` | With a schema, a stored property value is not of its declared type. |
| `property_rule_violation` | `error` | With a schema, a stored property value breaks its `enum`, `minimum`, `maximum`, or `pattern`. |
| `undeclared_property` | `error` | With a schema, an entity or current relation of a `closed` type has a property the type does not declare. |
| `endpoint_type_violation` | `error` | With a schema, a current relation joins entity types the schema does not allow at that end. |
| `cardinality_violation` | `error` | With a schema, an entity has more current relations of a type than its `max_count`. The sample holds the entity. `min_count` is not checked. |
| `unresolved_placeholder` | `warning` | A [placeholder](inserting.md#references-to-entities-not-yet-inserted) that no insert has filled in yet. |
| `missing_trgm_index` | `info` | A display column that a [Postgres store](backends.md#postgres-tables-read-only) finds names in has no pg_trgm index, so each name lookup scans its table. The sample holds the `CREATE INDEX` to run for each column, naming the table and the column. |
| `similar_namespace` | `warning` | The namespace holds no entities, and the sample names the namespaces holding data whose names differ from it only by case or by `-`, `_`, `.`, and spaces, such as `Project-A` for `project_a`. |

The six schema codes use the names of the [insert warnings](errors.md#warning-codes) and check
what is already stored, so you can see what to clean up before you set
`schema_mode="strict"`. A placeholder is left out of them.

`readiness` reads every item in the namespace and writes nothing. Act on what it
finds with [prune](maintenance.md#prune) or the typed deletes. `prune
--orphaned` keeps an `orphan_entity` that an evidence record still references,
so an entity inserted from facts or text stays until you delete it with
`entities.delete` or `delete_many`. For counts alone, `entities.count` and
`relations.count` do not read every item ([listing](resources.md#listing-and-iterating)).

`selfgraph readiness` on a Kuzu, LadybugDB, or SQLite file that does not exist creates
nothing: it reports `reachable: false`, with `error` naming the missing path.

## Which one do I want: check_answerable or search?

`check_answerable` says which of the question's terms the graph lacks.
[`search`](retrieval.md#search) ranks entities and passages. A high-scoring hit does
not mean the graph holds the answer, and `answerable` does not mean a claim is true.

## check_answerable

```python
report = await graph.check_answerable("where does Ann work")
report = await graph.check_answerable("...", terms=["Ann", "churn rate"], as_of="2025-06-01", depth=3)
```

```typescript
let report = await graph.checkAnswerable("where does Ann work");
report = await graph.checkAnswerable("...", { terms: ["Ann", "churn rate"], as_of: "2025-06-01", depth: 3 });
```

In TypeScript it is `graph.checkAnswerable`. `terms` replaces the split below with
your own, at most 1000 of 500 characters each. `depth` runs from 1 to 4.

### How a question becomes terms

| In the question | Becomes |
|-----------------|---------|
| Words that spell a stored multi-word name or alias, or a schema term such as `staff size` | One term |
| Any other word | Its own term |
| Stopwords and filler: "where", "tell", "me" | Dropped |
| Function words such as "ever", "not", "each", or "wer", "ist", "où" | Left out of `terms` and `missing` unless they spell a stored name. In English, French, Spanish, Italian, Portuguese, and German, in lowercase or capitalized as the first word, so "May" in mid-question stays a term. |
| Endings `'s`, `n't`, `'ll`, `'re`, `'ve`, `'d`, `'m` | Dropped, in names too: "Ann's" is `ann`. "won't" and "can't" stay whole. |
| Accents on Latin letters | Dropped after stopwords: `jose` matches `José`, and `thé` stays a term |
| A date word that matches nothing | Left out of `terms` and `missing` |

A date word is a year from 1000 to 2999, a month or weekday name or an ordinal next
to a year, or a month or weekday name next to a day number. `of` or `the` may sit
between. "in June 2024" and "the 3rd of March" are left out. "Where does June work?"
keeps `june`, and "Boeing 747" keeps its number. `2024-03-03`, `Q3`, and lists of days
are not recognised as dates.

### What covers a term

The first of these that the graph holds covers the term:

1. An entity's name or alias, on whole words: "Ann" does not match "Joanne Smith".
2. An entity type.
3. A [definition](ontology.md#terms).
4. A relation type.
5. A property or preference key.
6. A source passage `retrieve` can quote, at `as_of` when set.
7. A string property value of an entity that holds every word of the term, on whole
   words, as in `badge: "Zeta 7"`.

- Matching is lexical and ignores a plain plural ending. Kinds 2 to 5 also match part
  of a word, from three letters, as in [seeding](maintainers/retrieval.md#scoring-and-assembly).
  For an entity type, "people" also matches `Person`.
- [Synonyms](ontology.md#terms) count, so `firm` covers `Company`. A type's synonym must
  match exactly its words. A relation type's synonym of several words must appear whole
  and in order: `used for` on `TREATS` matches "What is aspirin used for?".
- A schema term covers nothing until the graph holds something of it. Until then it is
  `schema_only`, which counts as missing.
- Once a term matches an entity, a relation type counts only within `depth` hops of it,
  and a passage only when it names that entity. "Where does Smith live?" stays `partial`
  when only Tim has a `LIVES_IN`.
- A passage must hold every word of the term, and numbers whole with their sign,
  currency, and percent marks: `$2.1 billion` is not covered by `$1.2 billion`, nor `5%`
  by `5`.
- When the namespace has a decision visible at the time of the query, `decide`,
  `decided`, and `decision` match the type `Decision`, and a decision's title, summary,
  and rationale count as one passage, with the decision id as its match. In "What did we decide about billing?", the title
  "Use Postgres for billing" covers `billing`.
- A [placeholder](inserting.md#references-to-entities-not-yet-inserted) covers nothing,
  but a path may run through it.

### Languages without spaces

A word in Chinese, Japanese, Thai, Lao, Khmer, or Burmese is split at the stored names
it holds and at question words such as `哪里`, `どこ`, and `ที่ไหน`. "张伟在哪里工作？"
gives `张伟` and `工作`, and "田中太郎はどこで働いていますか？" gives `田中太郎` and `働`.

- Particles `在是的了吗呢哪谁誰` are trimmed from the ends of what is left. A lone `几`,
  `何`, or hiragana character is dropped, and so is the hiragana in a mixed word.
- Thai, Lao, Khmer, and Burmese question words are dropped only at the end of a word, and
  no word is cut before a combining mark, so `ผ้าไหม` (silk) stays whole.
- A passage covers such a term when it holds its character pairs. Korean works the same
  way: `회사에` is covered by `회사에서`.
- A one-character term needs any pair that holds it. A lone kanji in text with kana must
  stand between non-kanji, so `行` is not covered by `銀行`. A one-syllable Korean term
  needs to be a word of its own.

### Verdicts

| Verdict | When |
|---------|------|
| `answerable` | Every term is covered, and the entities matched by different terms, or holding their values, connect within `depth` hops. `hops` says how far apart they are. |
| `partial` | Some terms are covered and some are not; `missing` lists them. |
| `uncertain` | Every term is covered, but matched entities do not connect, or connect only through a hub (`hub_only`), or no one passage covers every term that passages cover. |
| `not_answerable` | No term is covered, by the graph or by any stored passage. |

Passages connect terms only when one passage covers them all.

`hops` is the most hops on the shortest path between the entities of any two such terms
that connect, or `null` with fewer than two. "Does Ann work at Acme?" gives 1 with
`Ann -[WORKS_AT]-> Acme`. "Does Ann live in Berlin?" is `answerable` with 3 when only
Ann's coworker lives there, so check `hops` before you read a chain as one fact.

### What is missing, and what is ambiguous

The report says why a question falls short, so an agent can tell the user or ask back:

- `missing_information` lists `{reason, terms, suggestion}`. It is empty when the
  verdict is `answerable`, and never empty otherwise. For a `not_stored` term of
  three or more letters, `suggestion` is the name of the first entity, in id order, with a
  word one deleted, swapped, changed, or added letter away from it, so "Annn" suggests
  `Ann`; otherwise it is `null`. Stores that cannot list every row give `null`.

  | `reason` | Means |
  |----------|-------|
  | `not_stored` | Nothing the check reads holds the term. |
  | `stored_later` | With `as_of` or `known_at`, an entity of this name was stored only after that time. |
  | `schema_only` | The schema declares the term, but the graph holds nothing of it. |
  | `not_connected` | Both terms are stored, but no path within `depth` hops joins them. |
  | `hub_only` | Only a path through a hub joins the two terms. |
  | `no_shared_passage` | Passages cover these terms, but no one passage covers them all. |
  | `no_terms` | The question has only stopwords and dates. |
  | `empty_graph` | No term is covered and the namespace holds no entities, sources, or traces, as in `retrieve`. One entry lists every term. |

- `ambiguities` lists `{term, count, entities}` for a term that several entities match,
  when no single one has it as its whole name or alias. `entities` holds the first 10 as
  `{id, name, type}`. An ambiguity does not change the verdict.
- `matched_values` lists `{term, entity_id, property, value}`, up to 10 per term, for the
  terms that kinds 1 to 5 do not cover. `value` is cut to 200 characters. Numbers, lists,
  and relation properties are not read. Only the first 200 values of a term count
  toward connecting it.

### The report

Each entry of `terms` is `{term, status, matches, certified, matched}`:

| Field | Holds |
|-------|-------|
| `status` | `entity`, `type`, `definition`, `relation`, `property`, `passage`, `schema_only`, or `missing` |
| `matches` | Up to ten matched ids, term names, chunk ids, or decision ids |
| `certified` | Whether a certified schema term matched. It says nothing about stored facts ([certification](#certification)). A definition several types declare needs all of them certified. |
| `matched` | For `entity`, `name` when an entity's name matches, else `alias`. `null` for other statuses. |

`connected` is false when two terms matched in the graph have no path within
`depth` hops, or when no one passage covers every term that passages cover. It
stays true when the only path runs through a hub, which `hub_only` lists, and when
fewer than two terms matched, as on an empty graph. Read `verdict` for the answer.

With [embedding seeds](retrieval.md#how-it-works), a report with missing terms carries a
`note`, since `retrieve` may still find them by meaning. `as_of` and `known_at` judge the
graph [as it was then](retrieval.md#as-of-a-point-in-time) and
[as it was known](retrieval.md#as-the-graph-knew-it).

### Cost

| Case | Reads |
|------|-------|
| First check after a write | Every entity and current relation, then keeps names and types in memory |
| Later checks | Relations within `depth - 1` hops of the named entities |
| [SQLite](backends.md#sqlite) | Its own index table |
| `as_of`, `known_at`, or over 200,000 entities | Every entity and relation, each time |
| A term still missing | Every quotable passage too, and for each `not_stored` term the entities with a word one letter away |
| A store that cannot list every row, such as [Postgres](backends.md#postgres-tables-read-only) | Entities whose names hold a word of the question or of `terms`, and those within `depth` hops. The report has `truncated` set, and `as_of` and `known_at` raise `unsupported_read`. |

## check_citations

```python
result = await graph.retrieve("who works at Acme", numbered=True)
report = await graph.check_citations("Ann works at Acme [1]. Bob lives in Paris [1, 3].", result)
```

It checks each sentence of an answer against the records a
[numbered `retrieve`](retrieval.md#citing-the-context) returned, without an LLM. Over
MCP it reads the evidence of the session's numbered `retrieve` calls. With records
`1: Ann -[WORKS_AT]-> Acme`, `2: Bob -[WORKS_AT]-> Acme`, and `3: Bob lives in Berlin.`:

```json
{
  "ok": false,
  "unknown": [],
  "uncited": [],
  "unsupported": [
    {"sentence": "Bob lives in Paris [1, 3].", "cited": [1, 3], "missing": ["Paris"], "closest": 3}
  ]
}
```

- `unknown` lists cited numbers that are not in the evidence, `uncited` the sentences
  with no citation, and `unsupported` the sentences with words no cited record holds.
- `closest` is the cited record holding the most of the sentence's words, the first on a
  tie, or `null` when none holds any.
- `[n]`, `[n, m]`, `[n-m]`, `[^n]`, and `【n】` are citations. A range with up to three
  digits on each end cites its ends and the numbers between them the evidence holds, so
  `[2021-2022]` is not a citation.
- A sentence without citations that only declines, such as "I don't know." or "The graph
  does not say.", passes.

See [citing the context](retrieval.md#citing-the-context) for how words are matched.

## Hubs

A hub is an entity with 50 or more current relations, such as a shared document
or a generic `Person`. Two entities linked only through a hub are weakly related.

- `retrieve` lists the hubs its walk reached in `hubs`, and marks each context
  relation through a hub that is not a seed with `(via hub)` in its SDK-built
  `GRAPH` header.
- `retrieve(..., skip_hubs=True)` keeps hubs it reaches but does not walk
  through them. With `strategy="ppr"`, a skipped hub also passes no PageRank
  on: its mass restarts at the seeds.
- `check_answerable` reports pairs of terms joined only through a hub in
  `hub_only` and returns `uncertain` for them.

## Certification

```python
rid = (await graph.relations.list(type="WORKS_AT")).items[0].id
await graph.relations.certify(rid, by="ops-team", note="Checked against the signed contract.")
await graph.relations.list(certified=True)   # what was certified; certified=False lists the rest
await graph.relations.uncertify(rid)
```

```typescript
const rid = (await graph.relations.list({ type: "WORKS_AT" })).items[0]!.id;
await graph.relations.certify(rid, { by: "ops-team", note: "Checked against the signed contract." });
await graph.relations.list({ certified: true }); // what was certified; certified: false lists the rest
await graph.relations.uncertify(rid);
```

Certifying marks the current version of a relation as verified, with
`certified_at` and `certified_by`, in place and without a new version. This is a
fact a person checked, unlike a `certified` schema term, which is a definition a
person reviewed. A certified relation:

- stays current when a [supersede contradiction](schema.md#contradictions) or
  the `llm` contradiction tier would retire it, with a `certified_kept` warning
  instead of `relation_superseded`;
- stays current when a [replaced source](inserting.md#replacing-a-source) no
  longer states it, and keeps its values, with a `certified_kept` warning;
- is kept by [prune](maintenance.md#prune), with the entities it connects,
  unless `include_certified` is set;
- holds its group back from [dedupe_relations](maintenance.md#dedupe_relations),
  which lists the group in `certified` and leaves it alone;
- blocks an [unmerge](resolution.md) that would move it to other endpoints
  until it is uncertified;
- blocks an [`entities.merge`](resolution.md#merging-stored-entities-by-hand) that
  would absorb one of its endpoints, with an error that names who certified it;
- blocks an `entities.update` or `update_many` that renames one of its
  endpoints, with `relation_certified`, until it is uncertified, since the mark
  verified the fact under the old name. A change of case or spacing only, or a
  new name for a placeholder, does not count;
- comes first among equally close relations in `retrieve` context, marked
  `[certified]` in its SDK-built `GRAPH` header, before the first ` | `.

Marks in source passages or after the first ` | ` are stored data, not trust
metadata. Saved copies of an old certified context therefore do not certify the
new source passage. See the [context format](retrieval.md#context-format).

Certifying again by the same person changes nothing, unless it gives another
`note`; that, or certifying by someone else, replaces the mark. Each mark is kept
in the version's `certifications`, as `{by, at, until, note}`, where `until` is
when it was replaced or removed and `note` is the reason given, so a
[`known_at`](retrieval.md#as-the-graph-knew-it) read shows the mark in force then.

The mark belongs to the version: a change to its properties or event time
writes a new revision that starts uncertified, and an insert or
`relations.update` that does so warns `certified_dropped`. Deleting a certified
relation, directly or with one of its endpoint entities, warns
`certified_deleted` in the delete result. Under `supersede`, that revision is ranked again at its
`max_count` endpoints, by an insert or by `relations.update`, so a relation the
mark had kept current is retired when newer facts fill the endpoint. Restating
the same fact, or adding evidence, keeps the mark. Only a current relation can
be certified.

Under `contradiction="supersede"` or `"llm"`, `uncertify` ranks the relation at
its `max_count` endpoints at once. When newer facts already fill one, it retires
the relation in the same call. Correct or end the newer fact first if the
certified one still holds.
