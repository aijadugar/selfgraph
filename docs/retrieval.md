# Retrieval

`retrieve` answers a query with context from the graph, ready to pass to a model.
[Seeding](concepts.md#retrieval) is lexical by default; a caller-supplied `embedder=` adds an optional embeddings seed tier.

Over MCP: `retrieve`, `search`, `neighbors`, `find_path`, `graph_diff`. In a shell:
`selfgraph retrieve`, `search`, `neighbors`, `path`, `diff`. For what changed
between two times, see [changes between known times](diffs.md); to export, back
up, or drop a namespace, see [export and backup](exports.md).

```python
result = await graph.retrieve("who runs Acme and what did they acquire")
print(result.context)
```

| Field | Holds |
|-------|-------|
| `reason` | `None` (`null` in TypeScript) when any record reached the context, whatever the format; otherwise `empty_graph`, `no_terms`, `stored_later`, `no_seeds_matched`, or `no_visible_context` (TypeScript type `RetrievalReason`; `SearchReason` for `search`). |
| `query`, `strategy` | The query and strategy used. |
| `tiers` | The [tier](tiers.md#which-tier-ran) that ran for each step, as `{seeds, traversal, rerank}`, such as `{"seeds": "bm25", "traversal": "bfs", "rerank": "off"}`. |
| `seeds` | The seed entities as `{id, score, matched, entity}`, best first. `matched` lists the query words the entity holds, empty for a seed found another way. With `explain=True`, each also has `parts`; see [score parts](#score-parts). |
| `subgraph` | The collected `entities`, `relations`, `preferences`, and `decisions`. A decision is collected when the walk keeps one of its step relations or reaches its actor, outcome, or an alternative entity, at most `max_nodes` of them through entities alone. Decisions come nearest first, by the closest of their actor, outcome, alternatives, and step endpoints, then by id. |
| `context` | The rendered source passages and graph records. Defaults to the prompt format. |
| `context_records` | The ordered, complete context records as `{kind, id, text, labels, n, source_id, source_version, source_ids, metadata, start_offset, end_offset, score}`. Passage IDs are chunk IDs and `n` is null when unnumbered. `score` is the [rerank](#reranking) score when a rerank tier ran, else null. See [citing the context](#citing-the-context) for the source fields. |
| `hubs` | The ids of the hubs the walk reached, as strings: entities with 50 or more current relations. |
| `conflicts` | Each endpoint of a collected relation that holds more relations of a type than the schema's `max_count` allows, as `{endpoint, side, type, relations}`, with every such relation id, collected or not, and each subject of collected preferences whose key holds more than one value with the same stance. See [conflicting facts](#conflicting-facts). |
| `evidence` | Only with `numbered`: each numbered record as `{n, kind, id, text, labels, source_id, source_version, source_ids, metadata, start_offset, end_offset}`. See [citing the context](#citing-the-context). |
| `truncated` | Only when true: a store cut one of the walk's reads short at an engine limit, so the subgraph and context are partial. See [optional store primitives](backends.md#optional-store-primitives). |
| `similar` | Only with `reason="empty_graph"` and a match: the namespaces holding data whose names differ from this one only by case or by `-`, `_`, `.`, and spaces, in name order. |
| `context_tokens` | The tokens in `context`, counted as `budget_tokens` counts them. |
| `omitted_records` | The collected records the budget left out of `context`: passages, relations, preferences, decisions, and entities. |
| `max_nodes_reached` | Only when true: `max_nodes` stopped the walk with more entities to reach. Raise `max_nodes` or `depth` limits to see them. |

Passages come only from `insert.text` calls made with a `source_id`. A graph
built with `insert.facts` returns relation and entity lines but no passages.
Before answering, an agent can ask whether the graph holds the answer at all with
[`check_answerable`](trust.md#check_answerable).

From the CLI, run `selfgraph retrieve QUERY`. With `--context-only`, stdout holds
just the context. Unless you pass `--quiet`, stderr lists each passage's source ID
by citation number or, without numbering, by passage position starting at 1.
The MCP tool is `retrieve`. To walk from an entity you already know
instead of a query, see [Navigating the graph](#navigating-the-graph).

An empty namespace returns `reason="empty_graph"`, and `similar` names any
namespace holding data that differs from it only by case or separators, such as
`Project-A` for `project_a`. Reads and writes still match the name exactly. A
populated namespace whose
entities did not match the query returns `reason="no_seeds_matched"`. A query of
only stopwords and question words, such as `where is it`, returns
`reason="no_terms"`. With `as_of` or `known_at`, a query that matches only what was
stored after that time returns `reason="stored_later"`.
`no_visible_context` means seeds were selected but no context survived the read's
visibility and context limits. `search` also returns a nullable `reason`: it uses
`empty_graph` for an empty namespace, `no_terms` for a query with no word to search
for, and `no_matches` when its filters or query match no hits. A namespace with
only sources or decisions is populated.

## Entity references in result items

Use `item.entity` on `RetrievalSeed`, `SearchHit`, `Neighbor`, `EntityMatch`, and
`PathStep`. Seeds returned by `retrieve` carry the full entity. A manually
constructed id-only seed may leave `entity` as `None` (`null` in TypeScript).
`SearchHit.entity` is present for entity hits and `None` for passage hits.
Neighbors, entity matches, and path steps always carry the full entity.
The existing seed `id` and entity-hit `id` remain back-compatible aliases for
`entity.id`; a passage hit's `id` still names its passage.

## Context format

Pass `context_format` to `retrieve` in Python, in the TypeScript options, or in
the MCP tool. The CLI flag is `--context-format`. Four names are available.

- `prompt` emits the default source and graph lines described below.
- `compact` emits one line with records separated by ` || `.
- `markdown` emits a list with each record in a code span.
- `json` emits a JSON array of `context_records` in the context string, without
  their `metadata`, `start_offset`, `end_offset`, and `score`.

Records are selected by the prompt token budget, after reranking and numbering.
Every built-in format then stays within `budget_tokens`: `compact`, `markdown`,
and `json` leave out records whose rendering does not fit, so a larger format
holds fewer. The last passages go first, down to 60% of the budget, so they do not
push out the graph records. Then the last records go, and numbered ones are
numbered again without a gap. `context_records` and `evidence` list only the
records the context holds. The prompt may fall back to a truncated line when no
whole record fits. In that case `context_records` is empty and the JSON format
emits `[]`. A custom renderer receives the prompt's records and is not trimmed.

The SDKs also accept a synchronous function that takes `ContextData` with
`subgraph` and `records` and returns a string. The `labels` array on a record
can contain `certified`, `conflict`, `unsourced`, `via_hub`, `reversed`, or `superseded`. These labels come from
[certification](trust.md#certification), a [`max_count` conflict](#conflicting-facts),
[missing evidence](#unsourced-facts), [hub detection](trust.md#hubs), a decision's `status`, and a passage whose
facts are [no longer current](#superseded-passages), respectively. Treat the record text as retrieved data. Custom renderers are
responsible for escaping that text for their destination.

```python
result = await graph.retrieve(
    "who runs Acme",
    context_format=lambda data: ", ".join(r.id for r in data.records if "certified" in r.labels),
)
```

```typescript
const result = await graph.retrieve("who runs Acme", {
  context_format: ({ records }) => records.filter((r) => r.labels.includes("certified")).map((r) => r.id).join(", "),
});
```

### Prompt format

Every source passage line, including blank lines, starts with `SOURCE | `, or with
`SOURCE [superseded] | ` when the passage is [superseded](#superseded-passages).
A passage from text inserted with [`chunking="markdown"`](inserting.md#markdown)
starts with one `SOURCE | [section: Guide > Install]` line naming its heading path.
Every graph record starts with `GRAPH`, optionally followed by `[certified]`,
`[conflict]`, `[unsourced]`, and `(via hub)` in that order, or `[reversed]` for a
reversed decision before its `[unsourced]`, then ` | ` and the record's content:

```text
SOURCE | GRAPH [certified] | Ann -[CEO_OF]-> Acme
GRAPH | Ann -[WORKS_AT]-> Acme {note=[certified]}
GRAPH [certified] (via hub) | Ann -[WORKS_AT]-> Acme
GRAPH [conflict] | Ann -[WORKS_AT]-> Globex
GRAPH [unsourced] | Ann -[KNOWS]-> Bob
GRAPH | Acme [Company]
GRAPH | Ann [Person] (aka Annie) {title=CTO}
```

An entity record names the entity and its type, then its aliases after `aka`
and its properties in braces, as a relation record shows its properties.
A decision record reads `Decision: <title>`, then its summary, outcome,
alternatives, and rationale, separated by `; `. A reversed decision carries the `[reversed]` header
mark, as in `GRAPH [reversed] | Decision: Pick the database; outcome MySQL`, so a
title that contains `status reversed` cannot pass for one. An `active` or
`completed` decision shows no status. A reversed decision stays
in the context so an agent can see what was dropped, but it comes after the other
decisions at the same distance from the seeds, also after reranking. Every format renders
the same text. Each part appears only when present and counts toward
`budget_tokens`.

With [`numbered`](#citing-the-context), every header ends with ` #n` before the
` | `, as in `SOURCE #1 | ` on each line of the first passage and
`GRAPH [certified] #2 | `. A passage's section line is part of the passage, so
it carries the same number, as in `SOURCE #1 | [section: Guide > Install]`, and
the passage's evidence `text` starts with it.

Only metadata in a complete SDK-built `GRAPH` header, before the first ` | `,
is authoritative. The first example is quoted source data, not a certified
relation; the second contains a literal mark in a property. Do not infer
certification from marker substrings in the content or from a truncated header.
A graph record is not automatically certified simply because its header says
`GRAPH`. Literal marks and Unicode bracket lookalikes remain readable as data.

A [placeholder](inserting.md#references-to-entities-not-yet-inserted) appears by
its id, as in `GRAPH | person:jane-doe -[WORKS_AT]-> Acme`, and gets no entity
record of its own, since no source gave its name or type. It still seeds and is
walked like any entity, and stays in `subgraph` with `placeholder: true`.

Stored text cannot fake a header or hide content:

| In stored text | Shown as |
|----------------|----------|
| Line separators in a graph record | A visible `\n` |
| Control characters, bidirectional controls, zero-width and other invisible characters, and tag characters (pinned to Unicode 15.0) | `\uNNNN` escapes |
| An emoji selector right after an emoji or in a keycap, and a joiner between two emoji | Unchanged, so ❤️, 1️⃣, and 👨‍👩‍👧 stay readable |
| Any other selector or joiner, including those in Persian and Indic words | Escaped: `می‌خواهم` shows as `می\u200cخواهم` |
| Tabs and normal text | Unchanged |

Flag emoji built from tag characters show as escapes. The emoji characters that stay raw
can still carry about one bit of hidden data per emoji.

This rendering applies only to `context`. Stored text, retrieval matching,
structured `subgraph` values, IDs, and certification state are unchanged. It is
a separation of data from SDK trust labels, not a general prompt-injection
defense. Headers, escaping, and line separators count toward `budget_tokens`.
Records are counted incrementally, including their joining newlines. Without
the optional `tokenizer` extra, tokens are estimated per run of text: one per 4
ASCII letters, 3 digits, or 2 punctuation marks, one per newline, and one per
2 UTF-8 bytes of other text, 3 per emoji. The estimate stays above the real
count on English, names with digits, accented names, and Chinese or Japanese
text, so it leaves 10 to 40% of the budget unused there. `count_tokens` keeps
its plain length estimate for chunking. A tiny budget may return only an
incomplete prefix, which carries no metadata.

A property value longer than 200 characters is cut to its first 200 in its
context line and ends in `...`, so one long value cannot fill the budget and
push out the facts behind it. `subgraph` keeps the whole value.

### Superseded passages

A passage is superseded when it backs at least one relation or preference and
none of them is current any more, such as `Ann lives in Hamburg.` after a newer
fact [retired](schema.md#contradictions) that relation. It comes after every
other passage, also after reranking, and takes one of the `max_passages` places
only when another passage does not need it. It carries the `superseded` label and
the `SOURCE [superseded] | ` header. With `as_of` or `known_at`, a passage is
judged by the facts that held then.

When several chunks hold the same text, the passage is superseded only when all of
them are, and a current one stands for it. A passage that also backs a decision is not marked. Evidence that names no chunk
marks a passage only when its source is a single chunk.

### Conflicting facts

Under [`contradiction="warn"`](schema.md#contradictions), a relation past a `max_count` is
stored and the older one stays current, so the graph holds two answers. At
read time, `retrieve` checks every endpoint of a collected relation that a
`max_count` constrains. When more relations of that type are valid there than
the cap allows, each of them gets the `conflict` label (`[conflict]` in the
header), and `conflicts` lists the endpoint with all of their ids, including
ones the walk or the budget left out:

```text
GRAPH [conflict] | Ann -[WORKS_AT]-> Globex
GRAPH [conflict] | Ann -[WORKS_AT]-> Acme
```

```json
[
  {
    "endpoint": "person:ann",
    "side": "from",
    "type": "WORKS_AT",
    "relations": ["relation:a4b698967fceb2c72cc81f83", "relation:e67c4dd3e99c5d9097f4be29"]
  }
]
```

Current preferences of one subject and key with the same stance but different
values conflict too. Over a range of time, only values in effect at the same
time conflict, so a value that replaced another does not. Each gets the `conflict` label and shows when it took
effect, the newest first, and `conflicts` lists the subject on the `from` side
with the stance edge and key as the type, such as `PREFERS:package_manager`:

```text
GRAPH [conflict] | Ana prefers bun (package_manager, since 2026-12-01)
GRAPH [conflict] | Ana prefers pnpm (package_manager, since 2026-11-01)
```

A preference with an `about_entity` names it after the key, such as
`Ana prefers bun (package_manager, about Atlas)`.

`conflicts` is sorted by endpoint, type, then side, and each `relations` list
by id. Nothing is stored, so a later `supersede` write, a delete, or a source
withdrawal that brings the endpoint back within its cap clears the mark. With
`as_of`, the relations valid then are counted. Relations no `max_count` covers
are never marked. Under `supersede` a certified relation kept past the cap is
marked.

### Unsourced facts

A relation, preference, or decision with no evidence gets the `unsourced` label
(`[unsourced]` in the header), so an agent can tell a claim that is still
unproven from one its sources support. It is the test the `unsupported_fact`
lint in [readiness](trust.md#readiness) uses, and it follows the rule
`source_ids` follows: only evidence whose source version is current at `as_of`
counts, and with `known_at`, only evidence recorded by then. A record marked
`unsourced` has empty `source_ids`. Among records that are otherwise equally
close, sourced ones come first:

```text
GRAPH | heap dump -[SUPPORTS]-> cache leak
GRAPH [unsourced] | gc pauses -[SUPPORTS]-> cache leak
```

## Parameters

```python
query = "who runs Acme"
await graph.retrieve(
    query,               # or None with entity_ids
    entity_ids=None,     # start from these entities instead of a query
    strategy=None,       # "bfs" or "dfs" from the seeds, or "ppr" for PageRank ranking; default by level
    depth=3,             # hops from each seed
    k=20,                # seed entities
    max_nodes=200,       # entities to collect
    budget_tokens=3000,  # most tokens in the context
    as_of=None,          # read the graph at this time
    known_at=None,       # read only what the graph held at this time
    seeds=None,          # "bm25", "synonyms", or "embeddings"; default by level
    skip_hubs=False,     # do not walk through hubs other than the seeds
    numbered=False,      # True, or the first number, to number the records for citing
    number_passages_only=False,  # with numbered, number only the source passages
    rerank=None,         # "off", "lexical", or "embeddings"; default by level
    diversity=0.0,       # 0 to 1: move records that repeat a higher one down
    explain=False,       # give each seed the parts of its score
    max_passages=40,     # source passages to quote, 0 for graph records only
    types=None,          # keep only entities of these types
    relation_types=None, # walk and keep only these relation types
    source_ids=None,     # keep only what these sources support
)
```

Pick `strategy` by the shape of the question:

- `bfs` takes the entities nearest the seeds first. Use it for questions about
  the seeds and what sits right next to them. It is the default at the `light`
  and `balanced` levels.
- `dfs` follows each path to `depth` before its siblings, so `max_nodes` fills
  along chains rather than with near neighbours. Use it for chains such as
  dependencies, reporting lines, or a sequence of events.
- `ppr` walks up to four times `max_nodes` entities (at most 5000) breadth
  first, then keeps the `max_nodes` that PageRank from the seeds ranks highest.
  Use it when a query names several entities, or the seeds sit next to hubs,
  and the best context is what links them rather than what is nearest. It is
  the default at the `max` level.

`query` and `entity_ids` are mutually exclusive. Supply exactly one.
Passing both or neither raises `ValidationError`, as does an empty `query`
(`query cannot be empty`), a negative `depth` or `max_passages`, a `k`, `max_nodes`,
or `budget_tokens` below 1, a whole-number `numbered` below 1 (`numbered=0`), a
`diversity` outside 0 to 1, or an empty `types`, `relation_types`, or `source_ids`.

"Default by level" is the value in [what each level picks](tiers.md#what-each-level-picks)
for the graph's level.

`budget_tokens` counts `cl100k_base` tokens when the `tokenizer` extra
(tiktoken) is installed, and a stricter estimate otherwise. TypeScript
uses js-tiktoken the same way, and `setTokenizer(encoder)` there sets another
counter. Python has no such call: it always uses `cl100k_base` or the estimate.

- `max_passages` caps the source passages, which come before the graph records
  and take at most 60% of the budget.
- `types` keeps the entities of those types, with their schema subtypes and
  aliases, and the relations among them. The walk still passes through other
  entities, so two people who work at one company are both kept with
  `types=["Person"]`, without the relations through the company. The
  `entity_ids` you pass are always kept. The query still starts from entities of
  any type, so `retrieve("Acme", types=["Person"])` gives the people Acme links to.
- `relation_types` walks and keeps only relations of those types, a schema
  alias matching its type. Preferences and decisions are not relations and are
  kept.
- `source_ids` keeps the passages of those sources, and the relations,
  preferences, decisions, and entities whose evidence comes from one of them,
  with the entities those relations, preferences, and decisions name. A fact with no
  evidence, such as one written with `relations.create`, is left out.

CLI: `--max-passages`, `--type`, `--relation-type`, `--source-id` (the last
three repeatable). MCP: `retrieve` with the same names.

## Choosing the settings

The defaults suit a question about a few entities in a small graph. Change one
setting at a time and read `context_tokens`, `omitted_records`, and
`max_nodes_reached` to see what it did.

- `k`: lower it, to 5 or so, when the question names one thing and unrelated
  entities that share a word with it crowd the context. Raise it when the
  question names many things, or `seeds` misses one you expected.
- `budget_tokens`: raise it when `omitted_records` is high and the answer is
  missing; lower it when the model gets lost in a long context or costs too
  much. A budget does not change what is collected, only what is shown.
- `rerank="lexical"`: turn it on when a tight budget cuts the records that
  hold the query's words in favor of nearer ones. It reorders by word match
  instead of graph distance, so it helps keyword questions and can hurt
  questions about how things connect.
- `diversity`: set it to 0.5 to 0.7 when several passages or records say the
  same thing and push out the one that differs, such as notes repeated across
  chat turns. Leave it at 0 for a single source.
- `max_nodes` and `depth`: raise them when `max_nodes_reached` is true and the
  answer is further out; lower `depth` to 1 for facts about one entity only.
- `max_passages`: set 0 to answer from graph facts alone, or raise it when the
  answer is in text no fact holds.

## Which one do I want: neighbors or retrieve from entity ids?

Use `graph.neighbors` to inspect a known entity's surroundings, with direction
and relation-type filters, distances, and the relations walked. Use
`graph.retrieve(entity_ids=[...])` to start from one or more known entities and
build token-budgeted answer context, including passages, preferences, and
decisions. The TypeScript form is `graph.retrieve(null, { entity_ids: [...] })`.

## From entity ids

When you already hold entity ids, from `entities.find` or an earlier result,
pass them as `entity_ids` instead of a query to get the same budgeted context
around them:

```python
await graph.retrieve(entity_ids=["service:auth"], depth=2, budget_tokens=1500)
```

```ts
await graph.retrieve(null, { entity_ids: ["service:auth"], depth: 2, budget_tokens: 1500 });
```

- Each visible entity seeds at score 1, in the order given. `k` does not cut them.
  With `as_of` or `known_at`, the same visibility rules apply as for a query.
  If all the given entities were stored later and none are visible, the result
  is empty with `reason="stored_later"`.
- Ids are canonicalized as `neighbors` does, so `Service:Auth` is
  `service:auth`; a repeated id seeds once.
- A missing id raises `NotFoundError`, and an empty list raises
  `ValidationError`.
- `result.query` is `""` and `result.tiers["seeds"]` is `entity_ids`.
- Passages rank by the names and aliases of the given entities, in place of
  query words. A passage behind a reached entity that names none of them, such
  as a chat turn that says "I", still comes after those that do, so the text
  behind a returned fact is quoted.
- `strategy`, `depth`, `max_nodes`, `skip_hubs`, `as_of`, `known_at`, the
  context format, and its trust marks work as they do for a query.

CLI: `selfgraph retrieve --entity ID` (repeatable). MCP: `retrieve` with
`entity_ids`.

## Extracts

With a query, passages are quoted whole until they fill 30% of `budget_tokens`.
Each later passage of more than about 100 tokens is cut to an extract, so more
sources fit: the run of whole sentences, up to about 80 tokens, that holds the
most weight of the query's words. A longer sentence is kept whole. A line break
ends a sentence, unless a line of 40 characters or more goes on with a
lowercase letter, a bracket, or inline code.

- In `context`, `context_records`, and `evidence`, the `text` of an extract is
  only what is quoted, and `start_offset` and `end_offset` point to it. The `id`
  still names the whole chunk.
- An extract keeps its `[section: ...]` line. When the passage has no section
  and starts with a `# Title` line, the title is used as one.
- In a table split over several chunks, the offsets leave out the header row
  that each later chunk repeats.
- A reranker and [`diversity`](#diversity) read the whole passages. The cut
  comes after them.
- With `entity_ids`, and in `search`, passages are always whole.

## Citing the context

`numbered=True` gives each record in `context` a number in its header, from 1,
in context order, and lists them in `result.evidence` as
`{n, kind, id, text, labels, source_id, source_version, source_ids, metadata, start_offset, end_offset}`:

| Field | Holds |
|-------|-------|
| `kind` | `passage`, `relation`, `preference`, `decision`, or `entity`. |
| `id` | The chunk id of a passage, else the record's id. |
| `text` | The record's content as stored, without its header or escaping. A later passage is an [extract](#extracts) of its chunk. |
| `source_ids` | The sources behind the record, sorted: a passage's source; for a relation, preference, decision, or entity, the sources of its evidence that is current at the read time. Empty for a record with no evidence. |
| `source_id` | The first of `source_ids`, or `None` (`null` in TypeScript) when there is none. |
| `source_version` | The source version a passage was quoted from; `None` for other records. |
| `labels` | The record's [trust labels](#context-format), as in `context_records`. |
| `metadata` | The `metadata` of the source version a passage was quoted from; `None` for other records. |
| `start_offset`, `end_offset` | Where the passage starts and ends in the source text, as stored; `None` for other records. They count into the text after [secrets are masked](inserting.md#redacting-secrets), so they may not fit the text you inserted. For a whole passage they cover the stored chunk: `text` drops its surrounding whitespace and puts a `section` line above it when it has one. For an [extract](#extracts) they cover only the sentences it quotes. |

Only records that fit the budget are numbered. A whole number such as
`numbered=7` starts the numbering there, to continue it across calls. Without
`numbered`, the context is unchanged and the result has no `evidence`. Add
`number_passages_only=True` to number only the source passages, for an answer that
must cite source text: the graph lines stay unnumbered and `evidence` lists the
passages alone.

Ask the model to cite records as `[n]`, `[n, m]`, or `[n-m]`, then check its answer:

```python
result = await graph.retrieve("who runs Acme", numbered=True)
answer = "Jane Doe runs Acme [1]."
report = await graph.check_citations(answer, result)  # or check_citations(answer, result)
```

`check_citations(answer, evidence)` takes the result, its JSON, or its
`evidence` list, calls no LLM, and returns:

| Field | Holds |
|-------|-------|
| `ok` | True when the answer has words and the other three lists are empty. |
| `unknown` | Cited numbers that are not in the evidence, sorted. |
| `uncited` | Sentences with no citation. A sentence with a negation and no other words than common ones and words such as `graph`, `context`, `information`, or `say`, as in "I don't know." or "The graph does not say.", declines to answer and is not listed. |
| `unsupported` | Sentences citing a record in the evidence with a term that none of their cited records hold, as `{sentence, cited, missing, closest}`, where `closest` is the cited record holding the most of the sentence's terms (the first on a tie), or `None` when none holds any. A sentence whose cited numbers are all unknown is left out. |

- Evidence with no numbered records, such as the result of a retrieve without
  `numbered`, raises a `ValidationError` on `evidence`, and so does evidence
  with two records under one number.
- `[n]`, `[n, m]`, `[^n]`, and `【n】` are citations. A range `[n-m]` or `[n–m]`
  with up to three digits on each end cites `n`, `m`, and the numbers between
  them that the evidence holds, so `[2021-2022]` is no citation.
- Sentences end at a line break, or after `.`, `!`, or `?` and any markers
  that follow it and then a space. A line of only markers is no sentence.
- The terms checked are every word other than common ones such as `the`,
  `is`, or `she`, in any case. They match the cited texts as words, ignoring
  case, a plain plural ending, and endings such as `'s` or `n't`, so
  `stored in mysql [1]` fails against a record that says Postgres, and so
  does a paraphrase: `Ann leads Acme [1]` fails against `Ann -[CEO_OF]-> Acme`,
  while `Ann is the CEO of Acme [1]` and `Ann is Acme's CEO [1]` pass.
  English discourse markers and plain prepositions such as `however`,
  `therefore`, `under`, or `within` count as common words in lowercase, or
  capitalized as the first word, so the name `Indeed` in mid-sentence is
  still checked.
- A number with `.` or `,` between digits is one term, such as `3.5`, `1,250`,
  or `250,1`, and must appear whole, so `5.3%` fails against a record that says
  `3.5%`, and so does a lone `3`.
- A number keeps its sign, currency mark, and percent mark. A `-` or `−` right
  before a digit or currency mark, and not after a letter or digit, is a sign,
  so `5-7C`, `2021-03-05`, and `COVID-19` have none. The sign must match the
  record's, so `-5C` and `5C` fail against each other. A currency mark or `%`
  in the answer must be in the record, but the answer may leave out the
  record's mark, so `2.1M` passes against `$2.1M` while `$1.2M` fails against
  `€1.2M` and `5%` against `5`. `%` matches `percent`, `$` and `US$` match
  `USD`, `€` matches `EUR`, and `£` matches `GBP`, written right before or
  after the number, with or without one space between, so `€ 25` reads as
  `€25`; other currency marks match only themselves. A sign written
  only as a word is not read: `loss of $2.1M` fails against `-$2.1M`.
- An entity record holds only a name and type. When every cited record is an
  entity record, only the cited one holding the most checked words supports
  the sentence, whatever the citation order, so `Ann is in Acme [1, 2]` citing
  the `Ann` and `Acme` entity records reports `Acme` missing. Cite the relation
  or passage that links them.
- It checks words, not meaning: `Ann is not the CEO of Acme [1]` passes
  against `Ann -[CEO_OF]-> Acme`. Abbreviations such as `Dr.` end a sentence.

TypeScript uses `graph.checkCitations(answer, result)` and `checkCitations`.

## Seeding tiers

| Tier | Seeds from |
|------|------------|
| `bm25` | Lexical scoring only. See [scoring and assembly](maintainers/retrieval.md#scoring-and-assembly) for details. |
| `synonyms` (default) | `bm25`, after adding the name of each schema entity type the query names by alias or synonym. A query for `employers` then seeds `Company` entities, and entities of its subtypes, such as `Startup` when `Startup` has `Company` as its parent. A definition's name adds its entity type and its subtypes. |
| `embeddings` | `synonyms`, fused with a ranking by your embedder. Needs `embedder=`. |

`result.tiers["seeds"]` names the tier that ran. With no schema, `synonyms` has
nothing to add and reports `bm25`.

In `retrieve`, when a seed matches a word of the query, the seeds that match
only on a number standing alone in a string property are left out, so
`revenue in 2024` does not seed a person whose phone is `555 2024`. `2024` on
its own still seeds that person, and `search` keeps them all.

Every tier leaves out an entity whose evidence all comes from replaced source
versions and that no current relation names, such as a function of a deleted
file. An entity with no evidence, such as one created by hand, still seeds.
The check runs on the best ranked entities first and widens only until `k`
remain, so its cost follows `k`, not the number of matching entities.
Reading `as_of` a time keeps such entities, and `entity_ids` still seeds them
if they are visible at the requested time.

**Embeddings.** Pass any object with an async `embed(texts)` that returns one
vector per text. SelfGraph ships no embedder. It stores each entity's vector in
the graph so a new process does not embed the graph again.

```python
from selfgraph import SelfGraph, SQLiteStore

store = SQLiteStore("graph.sqlite")


class MyEmbedder:
    async def embed(self, texts: list[str]) -> list[list[float]]:
        ...

graph = SelfGraph(store=store, embedder=MyEmbedder(), seeds="embeddings")
```

- Each entity's vector is stored in an `EntityEmbedding` node with a digest of
  the embedder's `model` name (when it has a string `model` attribute) and the
  entity's text. It is reused, by any process, until either changes, so an edit
  re-embeds only the edited entities. Each graph caches vectors in memory under
  a 64 MiB budget that accounts for vector width. It reloads evicted vectors
  from the store. Deleting an entity deletes its stored vector.
- A stored vector whose length differs from the query vector is embedded again.
  Give a custom embedder a `model` attribute so that switching to another model
  of the same length re-embeds the graph.
- A store that refuses the write, such as the read-only `PgHydraDBStore`, keeps
  vectors only while they fit in the memory cache.
- Every entity is scored by cosine similarity to the query, and the top `k`
  join the BM25 seeds by reciprocal rank fusion.
- The first query embeds every entity without a stored vector. Every query
  still scores every entity by brute force, so cost grows with the graph.
- Every vector must have the same length as the query vector. A mismatch raises
  `ValidationError` (`embedding vectors must have the same dimensions`) and
  stores nothing.

## Reranking

`rerank` reorders the context records by how well each matches the query,
before `budget_tokens` cuts them, so the best records survive a tight budget.

| Tier | Scores each record by |
|------|-----------------------|
| `off` (default) | Nothing. Records keep the nearest first order, with the best seed's entity record first when it has aliases or properties. |
| `lexical` | BM25 of the query against the record's text, ignoring a plain plural ending. An entity record is scored without its `[Type]` label. |
| `embeddings` | Cosine similarity of the query and the record, by your `embedder=`. With a query it also helps to choose the passages. |

```python
class MyReranker:
    async def score(self, query: str, texts: list[str]) -> list[float]:
        return [float(query.lower() in text.lower()) for text in texts]

graph = SelfGraph(store=store, reranker=MyReranker())  # tiers["rerank"] is "custom"
await graph.retrieve("where does Ann live", rerank="lexical")
```

- Passages stay before graph records and keep their 60% share, plus what the
  facts do not need of the rest. Passages are
  reordered among themselves, and relations, preferences, decisions, and
  entities among themselves. Ties keep their current order.
- `subgraph` and `seeds` do not change. `result.tiers["rerank"]` names the tier.
- A passage that repeats the text of an earlier one under another section comes
  after the other passages, so a repeated line cannot push them out.
- With `numbered=True`, records are numbered after reranking, so the numbers
  and `evidence` follow the reranked order.
- With `entity_ids`, the names and aliases of those entities are the query.
- `embeddings` embeds the query, every candidate passage, and every graph
  record, in batches of 64, on each call. Nothing is cached. The candidates are
  the passages that share words with the query or a name with one of the best,
  up to about 100.
- With `embeddings` and a query, the three passages that match the words best
  stay first. Reciprocal rank fusion of the word order and the similarity
  orders the others, before the cut to `max_passages`. So a passage that says the
  same in other words can take the place of a weaker one, and the `score` of
  passages does not fall down the list. [`diversity`](#diversity) can still move
  the first three.
- A `reranker=` object has an async `score(query, texts)` that returns one
  finite number per text, higher first. The graph then reranks with it unless
  `rerank=` names a tier.

### Diversity

Several notes that say the same thing can fill a tight budget and push out the
one that says something else. `diversity` moves a record that repeats the words
of a higher one down, before `budget_tokens` cuts the context:

```python
await graph.retrieve("Ann Paris office", rerank="lexical", diversity=0.7, budget_tokens=500)
```

- Records are picked one at a time by maximal marginal relevance:
  `(1 - diversity) * relevance - diversity * overlap`. `relevance` is the
  `rerank` score, scaled to 0 to 1 over the passages and over the graph records
  separately; with `rerank="off"`,
  and for the passages that `rerank="embeddings"` chose for a query, it falls
  evenly down the current order.
  `overlap` is the share of words a record has in common with the closest record
  already picked.
- `0` (default) changes nothing, and `1` goes by overlap alone. The first record
  of each group stays first.
- It works with every `rerank` tier, makes no LLM or embedder call of its own,
  and gives the same order on every run.
- Conflicting facts often share most of their words, so one side can move down
  and be cut. `result.conflicts` still lists both.
- It reorders the records already collected and fetches no others. The first 200
  passages and the first 200 graph records are picked this way; any after them
  keep their order.

CLI: `selfgraph retrieve --diversity 0.7`. MCP: `retrieve` with `diversity`.

## Which one do I want: identity lookup or ranked search?

Use `graph.entities.find` when you have a name, alias, or external id and want
its identity matches. Name matching ignores case; `fuzzy=True` also allows
similar names. Use `graph.search` for ranked relevance to a phrase such as
`who leads payments`. Search hits cover entities and source passages only;
relations, preferences, and decisions are not search hit kinds. A search with
no hits does not mean the graph holds nothing on the topic, so call `retrieve`
to find a decision or preference.

## Which one do I want: search or retrieve?

Use `graph.search` to inspect ranked entity and passage hits and their scores.
Use `graph.retrieve` to seed a graph walk and assemble budgeted context with
relations, preferences, decisions, entities, and source passages for an answer.
Search stops at the hits; retrieve follows connections from its seeds. For
passages that lead from one to the next, use `search` with `kinds=["passage"]`.

## Search

`search` ranks the entities and passages that match a query and stops there,
with no walk and no context. Use `entities.find` to resolve a name or external
id, `search` to find ids and passages from a few words, and `retrieve` for
context to answer from.

```python
found = await graph.search("charge card", types=["Function"], k=5)
found.hits[0].id  # "function:src/billing.py:charge_card"
```

| Field | Holds |
|-------|-------|
| `hits` | Each hit as `{kind, id, score, matched, entity, passage}`, best first, then by id. `kind` is `entity` or `passage`, and the other of `entity` and `passage` is null. `matched` lists the query words the hit holds. With `explain=True`, each also has `parts`; see [score parts](#score-parts). A passage raised by a [linked name](#linked-passages) has `via`, as `{id, name}`. |
| `tiers` | `seeds` and `rerank`, the tiers that ran. |

- Entities come from the [seeding tiers](#seeding-tiers), with their seed
  score. `types` keeps only those types and their schema subtypes, ignoring
  case, a schema alias matching its type. `types` does not filter passages, so
  pass `kinds=["entity"]` (`--kind entity`) for entities only. `kinds` takes `entity`, `passage`, or both (the default).
  `source_ids` keeps only the passages of those sources and the entities with
  evidence from one of them.
- Passages are the chunks of every source version `retrieve` could quote,
  scored by BM25 against the chunk text. A passage that holds two query words
  next to each other, in the query's order, gets a bonus for each such pair, so
  a short note with the exact phrase ranks above long notes that use the words
  apart. A text in several versions is listed
  once. Its `id` is the chunk id, and `passage` holds `source_id`,
  `source_version`, and `text`.
- Matching ignores letter case and accents on Latin letters, so `cafe` finds
  `Café`, and folds text with NFKC like entity ids, so `Hydra` finds
  full-width `Ｈｙｄｒａ`; other scripts keep their marks, so Cyrillic `мой` and `мои` differ. Chinese,
  Japanese, Korean, Thai, Lao, Khmer, and Burmese text is matched by overlapping
  character pairs, combining marks counted as characters, so `火箭` and `ธนาคาร`
  find a passage that holds them inside a longer run. A query of one such
  character, such as `猫`, finds a passage that holds it. Tokens are computed when a
  query runs and never stored, so nothing needs reindexing.
- A plain plural ending is ignored, so `rockets` finds a passage that says
  `rocket`. A passage matches whole words only, while an entity also matches a
  query word that is part of its name, so `versicherung` finds the entity
  `Krankenversicherung` but not a passage that says it.
- An Arabic query word also matches the same word with and without the article
  `ال`, so `المدرسة` finds `مدرسة` and the other way round. The article is also
  taken off a query word after `و`, `ف`, `ب`, or `ك`, and from `لل`.
- A query of symbols only, such as `🚀🔥`, finds an entity with exactly that name.
- Matching is code aware: a query word with an inner case change also counts
  as its parts, so `chargeCard` finds `charge_card`, and `charge card` finds
  `chargeCard` as a substring. Passages and the `lexical` rerank split both
  sides. A code entity's `signature` and `path` are string properties, so they
  match too. `retrieve` does not split, so its seeds are unchanged.
- `search` has no cursor. Pass a larger `k` to get more hits.
- Each kind recalls up to `k` hits, which merge by score before the first `k`
  are kept. With `rerank` off, entity and passage scores are on their own
  scales; a [rerank](#reranking) tier rescores every hit on one.
- Placeholders are found like any entity, a deleted entity never. `as_of` and
  `known_at` read as in `retrieve`. An empty `query`, `types`, `kinds`, or `source_ids`, an
  unknown kind, or a `k` below 1 raises `ValidationError`.

**Cost.** Entities cost what seeding costs. On `SQLiteStore`, passages come from
a [word index](backends.md#sqlite) in the file. On other stores, and with
`as_of`, they read every chunk of the quotable source versions once, a page of
versions at a time, and keep only the chunks that share a word with the query.
Each chunk's words are then counted once per process and kept in memory by its
section and text, up to 40,000 chunks, so later `search` and `retrieve` calls
reuse them instead of splitting every chunk again. An edited chunk has new text
and is counted afresh.

CLI: `selfgraph search QUERY` ([flags](cli.md#search)). MCP: `search`.

### Linked passages

With `kinds=["passage"]`, a rare name in one of the best three passages raises
the other passages that hold it. So a question that needs two texts finds both:

```python
found = await graph.search("Who made the film Night Harbor?", kinds=["passage"])
found.hits[0].passage.text  # "The film Night Harbor was directed by Ilse Brandt."
found.hits[1].passage.text  # "Ilse Brandt grew up near the coast."
found.hits[1].via  # id of the first passage, name "Ilse Brandt"
```

- A name counts when 2 to 60 passages hold it, and counts more the fewer do.
- A link only raises a score. Every other passage keeps the score it has
  without links, and may move down the list.
- A raised passage can hold no word of the query, so `matched` can be empty.
  `via` says why the passage is there: the name, and the `id` of the passage it
  was reached from. To keep only passages that hold a query word, skip hits with
  an empty `matched`.
- A threshold on `score` lets more passages through than the query words alone
  would. To judge a passage by the query words alone, pass `explain=True` and
  use `words + phrase`.
- Links apply only when `kinds` is `["passage"]`. Next to entities, passages rank
  by the query alone.

### Score parts

`explain=True` on `retrieve` or `search` gives each seed or hit a `parts` object
that splits its score. Without it, results have no `parts`.

```python
found = await graph.search("charge card", explain=True)
found.hits[0].parts  # words, substring, phrase, link, embedding, rerank
```

| Part | Holds |
|------|-------|
| `words` | The BM25 word match. For an entity it is divided, like the score, by the log of its source count. |
| `substring` | For an entity, the boost for query words found inside its text and for a short query word equal to its whole name, divided the same way. `0` for a passage. |
| `phrase` | For a passage, the bonus for query words next to each other. `0` for an entity. |
| `link` | For a passage, what a [linked name](#linked-passages) adds, `0` without one. Null for an entity. |
| `embedding` | The embedder similarity, when `seeds="embeddings"` ranked the entity. |
| `rerank` | In `search`, the score the rerank tier gave the hit, which is then its `score`. |

A part is null when that ranking did not score the item. Without embeddings or
rerank, `words + substring + phrase + link` is the score, to 8 decimals. With
`seeds="embeddings"`, an entity's score fuses its place in the two rankings, so
the parts do not add up to it. A seed from `entity_ids`, or one added from a
matching preference or decision, has every part null.

## As of a point in time

`as_of` reads the graph as it was valid at time T. It takes a datetime (or, in
Python, a `date` as midnight UTC), ISO 8601 text (no offset means UTC, and `2021`
or `2021-06` is the start of that year or month; CLI `--as-of`), or a
[relative time](inserting.md#relative-times) such as `7d`. A record's effective time is its
`event_time` if set, else its `created_at`.

`relations.list` takes `as_of` and `known_at` too (CLI `relation list --as-of`,
MCP `list_relations`), so listing the relations of one entity at a past date
needs no walk. A list cursor carries both times, so pass the same ones on every
page. `relations.iterate` takes them as well and reads every page at that time.

```python
await graph.relations.list(from_entity="person:ann", as_of="2025-06-01")
```

| Record | Visible at T when |
|--------|-------------------|
| Relations and preferences | Among the versions with an effective time at or before T, the highest revision wins. It is valid unless the first invalidation recorded on it, or a later revision, happened at or before T. With no version by T, it is left out. |
| Preferences (also) | Left out when the subject or value entity no longer exists. |
| Decisions | The trace's effective time is at or before T, and every entity it names is visible at T. Its status is the one stored at T, from `status_history`. |
| Entities | First stored by T, or named by a relation, preference, or decision valid at T. |
| Entity properties | The properties stored at T. A property change takes effect when it is written, so it has no `event_time`. |
| Passages | Their source version's effective time (the insert's `event_time`, else when it was stored) is at or before T, and no [replacing version](inserting.md#replacing-a-source) took effect by T. |

What follows from these rules:

- A later write overrides earlier ones from its effective time on, even when
  backdated before them.
- An update without a new `event_time` keeps the old effective time. An `as_of`
  at that time already shows the new values. Pass `event_time` to start them
  later.
- An update with `event_time` adds a version that starts then, and the old one
  still answers until then. When the old start was simply wrong, use
  `relations.correct(id, event_time=...)` instead (see
  [Correcting a start time](resources.md#correcting-a-start-time)).
- A fact inserted today with a 2020 `event_time` shows, with its entities, from
  2020 on.

`entities.get`, `relations.get`, `preferences.get`, and `decisions.get` take
`as_of` and `known_at` too (TypeScript `get(id, { as_of, known_at })`, CLI
`--as-of` and `--known-at`, MCP `as_of` and `known_at`) and read one record by
these rules: an entity comes back with the properties stored then, and each
returns `None` (`null`) when `retrieve` would not show it then.

```python
await graph.entities.get("person:ann", as_of="2020-01-01")   # None: stored later
rid = (await graph.relations.list(from_entity="person:ann")).items[0].id
await graph.relations.get(rid, known_at="2024-06-01")        # the version the graph held then
```

### Scheduled facts

A relation, preference, or decision whose `event_time` is still to come is
scheduled. Reads without `as_of` or `known_at` show each relation, preference,
and decision as `as_of` now does: `retrieve`, `search`, `neighbors`,
`find_path`, `check_answerable`, `code.impact`, `relations.get` and `list`,
`preferences.get` and `list`, and the readiness counts. A scheduled relation is
left out until its time, and the relation it displaces is read as valid until
then, with its stored `is_current: false` and future `invalidated_at` showing
when it ends. `relations.versions` returns both. Writes rank facts by effective
time as before (see [Ranking and retirement](schema.md#ranking-and-retirement)).

Writes act on what reads show. `relations.update`, `update_many`, `certify`, and
`preferences.update` accept a version whose retirement is still ahead, and the
new revision keeps that retirement, so the scheduled fact still takes over at
its time. A scheduled version stays writable too: an update or certification of
it applies from its time on, and `get` returns `None` until then. When one id
has a version valid now and a scheduled revision, as after inserting the same
relation again with a later `event_time`, an update or certification without
`event_time` changes both, and returns the version valid now. `entities.merge`,
and a merge during insert, carry the relation and preference that a scheduled
fact displaces, with their scheduled end.

`export_facts` and `export_obsidian` write the stored timeline, not the graph as
of now: a scheduled relation is exported and the relation it displaces is not,
so inserting the export schedules the relation again.

Each write records the ids of the versions still pending on a per-namespace
schedule, by the UTC day they settle. The schedule node holds the months ahead
and up to 32 ids; further ids go to small per-month nodes of 32 ids each, so a
write stores a bounded amount however many facts or days are scheduled. A read
without `as_of` reads the current versions as usual and swaps in only the ids
whose day has not passed, so it costs about what it does without a schedule,
plus one read per scheduled id and one more read once more than 32 are
scheduled. Once the month of the last scheduled day has passed the schedule is
ignored, and the next write deletes the nodes of passed months. The `namespaces` counts are store counts of
current versions and include a scheduled relation.

## As the graph knew it

`as_of` answers what was true at a time, using everything stored since. A
correction learned today and backdated to last week changes what `as_of` last
week returns. `known_at` answers what the graph held at a time instead, so you
can see what an agent would have read then:

```python
await graph.retrieve("where does Ann work", as_of="2025-06-01")                         # Globex, the correction
await graph.retrieve("where does Ann work", as_of="2025-06-01", known_at="2025-06-10")  # Acme, before the correction
await graph.retrieve("where does Ann work", known_at="2025-06-10")                      # the same, as_of defaults to known_at
```

`known_at` must not be more than a minute ahead of now, as for the `now` of
`maintenance.decay`; a later one fails with `invalid_argument` and field
`known_at`, since nothing is known after now and `as_of`, which defaults to it,
would read scheduled facts as current.

With `known_at`, the `as_of` rules apply only to what was written by then:

| Record | Counts when |
|--------|-------------|
| Relation and preference versions | Their `created_at` is at or before `known_at`. |
| A retirement | Its `invalidated_known_at`, when the retirement was written, is at or before `known_at`. A retirement written later is not applied, and the version reads as current. |
| A certification | The one in force at `known_at`, from the relation's `certifications`; one made later reads as uncertified, and one removed later as still certified. |
| A start time correction | The `event_time` in force at `known_at`, from the version's `corrections`; a correction made later is not applied. |
| `source_count` | Counts the sources whose evidence was recorded by `known_at`, from a version not [replaced](inserting.md#replacing-a-source) as known then. |
| Entities and decisions | Their `created_at` is at or before `known_at`. |
| A decision's status | The status stored at `known_at`, or at `as_of` when that is earlier, from `status_history`. A decision reversed later reads with its earlier status and no `[reversed]` mark. |
| Entity properties | The properties stored at `known_at`, or at `as_of` when that is earlier. |
| Passages | Their source version was stored by `known_at`, and a [replacement](inserting.md#replacing-a-source) counts only while it was in force then. A passage reached through an entity also needs the evidence linking it to the entity to be recorded by then. |

`check_answerable` takes `known_at` too. Changes that keep no record are not
undone: a merge or unmerge, a decay score, a decision update other than its
status, or an entity's changed name, aliases, or external ids read as they are
now. A deleted entity or relation is gone at every `known_at`, while a relation
the delete restored still reads as retired before the delete. If B superseded A
and B is deleted, a `known_at` read from while B was current shows neither.

For an indexed codebase, `retrieve`, `neighbors`, and `code.impact` also take
`at_commit`, a git commit SHA that sets `known_at` to when the graph held that
commit's code. See [Reading at a commit](code.md#reading-at-a-commit).

## Over a range of event time

`valid_from` and `valid_to` read the graph over a range of event time instead of
at one point: "what held at some time in Q3 2024", or with `valid_mode="starts"`,
"what took effect in Q3 2024". `relations.list`, `search`, `retrieve`, and
`neighbors` take them (CLI `--valid-from`, `--valid-to`, `--valid-mode`, and
the same MCP arguments), in the same forms as `as_of`. `valid_from` is
inclusive, `valid_to` exclusive, and either bound alone leaves the other side
open.

```python
await graph.relations.list(valid_from="2024-07-01", valid_to="2024-10-01")                       # held at some time in Q3
await graph.relations.list(valid_from="2024-07-01", valid_to="2024-10-01", valid_mode="starts")  # took effect in Q3
```

| Record | Matches when |
|--------|--------------|
| Relations and preferences (`overlaps`, the default) | A version is valid, by the `as_of` rules, at some time in the range: from its effective time to the first invalidation recorded on it or a later revision, or open while still valid. The last such version in the range is returned, one per id. |
| Relations and preferences (`starts`) | A version took effect in the range: its effective time is in it, and it is the version valid at that time. The last one is returned. |
| Entities, entity properties, decisions, and passages | Read as `as_of` at `valid_to`, or at `known_at` or now when the range has no end. An entity is also visible when named by a matched relation, preference, or decision. |

`known_at` works with a range, so "what did the graph hold on 2024-10-15 about
Q3" is one call. `at_commit` sets `known_at`, so it works with a range too.
Passing `as_of` with a range, `valid_from` at or after `valid_to`, or
`valid_mode="starts"` without a range raises `ValidationError`.
Paging `relations.list` with a range reads every version of the matching
relations, as `as_of` does. A range already lists versions retired inside it, so
`include_invalidated` adds nothing retired before the range. A `relations.list`
cursor carries the range as given, so pass the same range on every page.
[Changes between known times](diffs.md) stays on known time.

## How it works

1. **Seed.** Score entities against the query and take the top `k`, or start
   from the supplied entity ids. A query also scores every source passage, so
   a fact held only in passage text is quoted even when no entity names it,
   and a preference key or a decision's title, summary, or rationale that holds
   a query word seeds the entities that record names. Such a decision is
   collected too. When no seed matches a word outside it, a relation type the
   query names (`works at` for `WORKS_AT`), by the type or a schema alias, or by a
   schema synonym from the `synonyms` tier up, seeds the entities at both ends
   of its relations. A query with other words that match nothing, such as
   `who owns payments` with no payments entity, gets these seeds only when it
   writes the type as stored (`What WORKS_AT relationships are recorded?`). These take only seed places left free, at most 10. Beside
   other seeds they are walked last, as weak ones are.
2. **Traverse.** Follow relations up to `depth` hops with BFS, DFS, or
   PageRank ranking. Return up to `max_nodes` entities in the subgraph. An
   entity's relations whose type a query word names (`use` names `USES`) are
   followed first, so a hub's other relations never push them out. When the
   query spells a seed's name or alias, the other matched entities that score
   below the best are weak (except with embedding seeds). When it spells none,
   the entities matched only on their own type (`function` in `which function
   charges a card`) are weak if another one holds a query word in its name or
   content. Weak entities stay in `seeds` but are walked last, into the room
   `max_nodes` leaves, and the relations, preferences, and decisions only they
   reach come after all the others in the context. PageRank ranking gives them
   almost no restart weight.
3. **Assemble.** Order source passages by relevance, superseded ones last, and
   graph records by distance from the seeds or by rank. Passages that share a
   rare name with one of the most relevant are quoted too. The three best come
   first; after them, each source is quoted once before any is quoted again. A text
   that several sections repeat is quoted under the best of them, and the repeats
   come last.
   Later passages are quoted as [extracts](#extracts).
   Among equally close relations, those of the best-ranked seed come
   first, then certified ones, then sourced ones, then those whose type a
   query word names, then the newest. The token
   budget trims the context text only. The first graph record that does
   not fit ends the context, with a prefix returned if even the first
   line is too long.

See [retrieval internals](maintainers/retrieval.md) for lexical matching,
scoring constants, SDK parity rules, and per-query costs.

## Navigating the graph

`retrieve` starts from a text query, or from [entity ids](#from-entity-ids).
When you already hold an entity id, two reads walk the graph from it directly,
with no seeding and no context text.

```python
near = await graph.neighbors("company:acme", depth=2)                # what Acme is linked to
impact = await graph.neighbors("service:auth", direction="in")      # what points at the auth service
path = await graph.find_path("person:ann", "company:globex")         # how Ann and Globex connect
```

**`neighbors(entity_id, *, depth=1, direction="both", types=None, limit=100, as_of=None, known_at=None)`**
lists the entities within `depth` hops (1 to 4).

`types` filters the relations the walk follows. For a `Company` connected to
a `Filing` by `FILED`, use `direction="out", types=["FILED"]` from the
company. `types=["Filing"]` would look for a relation named `Filing`.
To select neighbors by entity type, filter the returned entries on
`entity.type` after the walk has applied `limit`.

| Field | Holds |
|-------|-------|
| `start` | The entity the walk started from. |
| `neighbors` | Each entity reached, as `{entity, distance}`, ordered by distance, then id. |
| `relations` | The relations walked between the start and the entities listed, in id order. |
| `truncated` | True when more entities were reachable than `limit`. The list then holds the nearest `limit` of them. |

**`find_path(from_id, to_id, *, max_depth=4, direction="both", types=None, as_of=None, known_at=None)`**
returns one shortest path of at most `max_depth` hops (1 to 4).

| Field | Holds |
|-------|-------|
| `start`, `end` | The two entities. |
| `found` | Whether a path was found within `max_depth`. |
| `steps` | Each hop in order, as `{relation, direction, entity}`. `direction` is `out` when the hop follows the relation from its `from_entity`, `in` when it goes against it. `entity` is the entity the hop reaches. Empty when nothing was found, or when the two ids are the same entity. |

Both reads share these rules:

- `direction` is `out` (follow relations from the entity to what it points at),
  `in` (from what points at it, for impact questions), or `both`, the default,
  because extracted relations point whichever way the text put them: Ann and Bob
  who both work at Acme connect only by walking one relation against its
  direction. Pass `out` for a chain that must follow the relations, such as
  dependencies.
- `types` limits the relation types followed. With a schema, a type or alias
  follows the type and every alias of it, including relations stored under a
  type that later became an alias.
- Only current relations are walked. With `as_of` or `known_at`, the walk reads
  each relation as the version valid then, as `retrieve` does (see
  [As of a point in time](#as-of-a-point-in-time)).
- A deleted entity is never reached, so a walk never passes through one.
- A store can cut a read short at an engine limit (see
  [optional store primitives](backends.md#optional-store-primitives)). The
  `neighbors`, `find_path`, and `retrieve` result then has `truncated` set to
  true, so the answer is known to be partial.
- A start or end entity that does not exist raises `NotFoundError`. A `depth`
  or `max_depth` outside 1 to 4, an unknown `direction`, an empty `types` list,
  or a `limit` below 1 raises `ValidationError`.
- Among shortest paths of the same length, `find_path` takes the lowest entity
  id at each step, then the lowest relation id, so both SDKs return the same
  path.

**Cost.** `neighbors` reads the adjacency of one level per batched query, and
stops once it has reached more than `limit` entities. `find_path` searches from
both ends at once, a whole level per query, and grows the smaller side, so a
path of four hops reads at most four levels.

To draw a walk, `neighbors_mermaid(result)` and `neighbors_dot(result)`
(TypeScript `neighborsMermaid`, `neighborsDot`) render a neighbors or a path
result as Mermaid or Graphviz DOT text, the same in both SDKs. Any other value,
such as a `retrieve` result, raises `ValidationError`:

```python
from selfgraph import neighbors_dot, neighbors_mermaid

print(neighbors_mermaid(await graph.neighbors("company:acme", depth=2)))
print(neighbors_dot(await graph.find_path("person:ann", "company:globex")))
```

From the CLI, run `selfgraph neighbors ID` and `selfgraph path FROM TO`, with
`--format mermaid` or `--format dot` for a diagram (see
[CLI](cli.md#neighbors-and-path)). The MCP tools are `neighbors` and
`find_path`.

## Query plans

`graph.query` takes a typed plan instead of a Cypher string. The same plan runs on
every store except Postgres, SQLite included, and reads only the graph's namespace.
It is checked before it runs and has no way to write.

```python
result = await graph.query({
    "nodes": [{"var": "p", "type": "Person"}, {"var": "c", "type": "Company"}],
    "relations": [{"var": "w", "type": "WORKS_AT", "from_node": "p", "to_node": "c"}],
    "where": [{"field": "c.name", "op": "starts_with", "value": "Ac"}],
    "select": ["p.id", "p.name", "c.name"],
    "order_by": [{"field": "p.name"}],
    "limit": 20,
})
result.rows    # [{"p.id": "person:ann", "p.name": "Ann", "c.name": "Acme"}]
result.query   # the statement the store ran, in its own dialect
result.params  # the values bound to it
```

- A plan reads one node, or one relation between two different nodes. A relation is
  read in its current version, even one whose `event_time` is still ahead.
- A node has the fields `id`, `type`, `name`, `created_at`, and `updated_at`. A
  relation has `id`, `type`, and `created_at`.
- `op` is `eq` (the default), `ne`, `lt`, `lte`, `gt`, `gte`, `in` (with a list), or
  `starts_with`. Every filter must hold. A time is ISO 8601 text or relative (`7d`).
  A prefix keeps its case and spaces: ids are stored in lower case (`person:ann`).
- `limit` is 1 to 1000, 50 by default. Ties, and a plan with no `order_by`, come in id
  order. A result with `limit` rows may have left some out.
- An optional `type` also matches by schema alias. An entity type the schema does not
  declare matches only in the letter case it is stored in.

A mistake in the plan raises [`unbound_variable`](errors.md#unbound_variable),
[`unsupported_plan`](errors.md#unsupported_plan), or `invalid_argument`.

## Raw Cypher

For queries the typed API does not cover, run Cypher directly. This counts the
entities in the graph's namespace on an in-memory Kuzu store, and prints
`[{'n': 1}]`:

```python
import asyncio

from selfgraph import KuzuStore, SelfGraph


async def main() -> None:
    async with SelfGraph(store=KuzuStore(":memory:")) as graph:
        await graph.entities.create("Acme", "Company")
        result = await graph.run_cypher(
            "MATCH (n:N) WHERE n.ns = $ns AND n.label = 'Entity' RETURN count(n) AS n",
            {"ns": graph.namespace},
        )
        print(result.rows)


asyncio.run(main())
```

`run_cypher` speaks the store's dialect and sees its physical layout, so the
query differs per backend: Neo4j, Memgraph, and FalkorDB match `(n:Entity)`.
See [Raw Cypher in Backends](backends.md#raw-cypher).
