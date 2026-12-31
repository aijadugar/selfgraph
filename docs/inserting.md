# Inserting

Write text and let SelfGraph extract the facts, or write the facts yourself.

Over MCP: `insert_text` and `insert_facts`, plus `sync_folder` with the [`write`
tools](mcp.md#tool-profiles). In a shell: `selfgraph insert text`, `insert facts`,
`sync`.

- `insert.text` extracts entities and relations from text.
- `insert.facts` writes a graph you already have.

`insert.sync` keeps a set of texts, such as a folder of notes, in the graph and
re-extracts only what changed. See [Keeping a folder in sync](#keeping-a-folder-in-sync).

## Which one do I want?

| You have | Call | Notes |
|----------|------|-------|
| Text, and want the facts extracted | `insert.text` | Extracts with the LLM, or NER or regex without one. The text is stored for passages. |
| Text and the facts it holds | `insert.text` with `facts` | Nothing is extracted; the text is still stored, so retrieval can quote it. See [Facts with their text](#facts-with-their-text). |
| Facts and no text, such as rows from another system | `insert.facts` | Send them in batches, about 100 entities to start. See [Batch size](#batch-size). |
| A set of texts that change over time, such as a folder of notes | `insert.sync` | Extracts only what changed and retires what a text no longer says. |
| One record that must not exist yet | `entities.create`, `relations.create`, and the other `create` calls | Fails when the id exists. Use `insert.facts` for anything you may retry. |

Both return an `InsertResult` with the written entities and relations and any
warnings. Every insert is an upsert keyed on deterministic ids, so inserting the
same input twice gives the same graph. If a later insert names a stored entity
another way, such as `Acme, Inc.` after `Acme`, the stored name stays and the new
form becomes an alias.

```python
facts = {"entities": [{"name": "Acme", "type": "Company"}]}
result = await graph.insert.facts(facts, source_id="crm")
print(result.status, result.outcomes["entities"])  # created {'created': 1, 'updated': 0, 'unchanged': 0}
```

| Field | `"created"` | `"unchanged"` | `"updated"` |
|-------|-------------|---------------|-------------|
| `outcome`, on each record | New | Nothing changed | Changed, got a new revision, or was retired |
| `status`, for the insert | The source had no current version, or with no `source_id`, only new records | The version was already current and no record changed | Anything else |

`outcomes` counts the records per kind. When two writers insert the same facts at once,
only the first reports them created. Resource writes such as `entities.create` and
`relations.update` set `outcome` too. Deletes return counts instead, and
`sources.retire` returns the ids it retired in `source_diff`.

`usage` holds `input_tokens` and `output_tokens`, summed over the insert's LLM calls
(extraction, resolution, and the contradiction judge) that the provider reported
tokens for, and is null when none did, such as without an LLM or with your own client.

Property and external-id maps reject the key `__proto__` at any nesting depth,
including inside arrays, with a `ValidationError` in both SDKs. This also applies
to CLI, MCP, and custom extractor inputs.

## From text

```python
result = await graph.insert.text(
    "Acme acquired Beta Corp in 2021. Jane Doe led the deal.",
    source_id="press-release",
)
```

| Argument | Effect |
|----------|--------|
| `source_id` | Records where the text came from and stores it as chunks. [Retrieval](retrieval.md) returns these as passages. |
| `event_time` | The default time for the extracted facts. |
| `metadata` | Fields attached to the source. |
| `extraction` | `"off"`, `"regex"`, `"spacy"`, or `"llm"` for this call, as on the graph. |
| `replace_source` | The text is the new content of `source_id`. See [Replacing a source](#replacing-a-source). |
| `chunking` | `"tokens"` (default) or `"markdown"`. See [Chunking](#chunking). |
| `chunk_size`, `chunk_overlap` | Tokens per chunk and tokens consecutive chunks share, 512 and `min(64, chunk_size // 4)` by default. See [Chunk size](#chunk-size). |
| `redact` | Masks secrets and `<private>` blocks first. See [Redacting secrets](#redacting-secrets). |
| `force` | Extracts the text again even when `source_id` already holds it. See [Inserting the same text again](#inserting-the-same-text-again). |

Empty or whitespace-only text raises `ValidationError` before any LLM call.

With a `source_id`, each extracted relation records evidence naming the chunk it
came from (`chunk_id`), one record per chunk it was found in. Explicit evidence
that cites the inserted source, with or without a `chunk_id`, replaces the
source-level record.

Which extractor runs depends on what you configure:

| Configured | Extractor |
|------------|-----------|
| `extractor=` | Yours. Nothing else runs. |
| `llm=` | The [LLM](#with-an-llm). |
| Neither, with spaCy and a model installed (Python only) | spaCy. See [Without an LLM](#without-an-llm). |
| Neither | The built-in regex pass. |

`extraction=` on the graph, or on one `insert.text` or `insert.sync` call, pins the
choice: `"regex"` or `"spacy"` keeps the LLM
out of extraction even when `llm=` is set, `"llm"` requires one, and `"off"`
[extracts nothing](#without-extraction). The result's
`tiers["extraction"]` names the engine that ran. See [tiers](tiers.md).

### Inserting the same text again

Saving the same note twice costs nothing. `insert.text` makes no extraction and no writes
when a current version of `source_id` is complete and has the same:

- text, after [redaction](#redacting-secrets), ignoring line endings and a leading BOM;
- `event_time` and `metadata`;
- extractor, model, prompts, instructions, schema, and chunking.

The result names that `source_version`, lists no facts, and carries a
[`source_unchanged`](errors.md#source_unchanged) warning. With `replace_source`, the
version must also be the source's only current one, as in
[`insert.sync`](#keeping-a-folder-in-sync), and `source_diff` lists every current relation
as kept.

- `force=True` extracts again and adds what is new to the version.
- A new `event_time` or `metadata` extracts again, but the version keeps the values it was
  first stored with, so later inserts with the new values extract again too.
- Text given with `facts` is always written.

A retry of a version left incomplete by a failed chunk is a restatement of that
version, with or without `replace_source`: once no chunk fails, what only the
failed attempt produced and the retry does not produce again is retired with a
[`fact_retired_by_source`](errors.md#fact_retired_by_source) warning, such as a
relation between the `Thing` stand-ins a failed entities call left. Facts
another version of the source or another source states stay current.

### Replacing a source

Sources are content-addressed. Inserting changed text under the same
`source_id` records a new version, and the facts extracted from the old version
stay current. Inserting the same text again keeps the version as first stored,
with its `event_time` and metadata. Line endings are turned into LF and one
leading byte order mark (U+FEFF) is dropped before the text is hashed, chunked,
and stored, so the same text with CRLF, CR, or LF endings, or saved with a BOM,
is the same version, and chunk offsets count into the LF text. When the new
text replaces the old one, say so:

```python
from pathlib import Path

handbook_v2 = Path("handbook.md").read_text(encoding="utf-8")
result = await graph.insert.text(handbook_v2, source_id="handbook", replace_source=True)
print(result.source_diff)  # kept, added, and retired relation ids
```

- Every current relation whose evidence all comes from older versions of the
  source, and that the new text no longer yields, is retired: `invalidated_at` is
  set to the new version's effective time and `invalidated_by` to its version id.
  Nothing is deleted, so `as_of` before the change still reads it.
- A relation with evidence from the new version, or from another source whose
  version was not itself replaced, stays current. Evidence added by hand always
  counts. So a fact two sources stated is retired once both are replaced without
  it. A relation also written without a source (by `relations.create`, or an
  insert with no `source_id`) is never retired this way, whichever of the two
  came first. The graph keeps a record of the hand write next to the source's
  evidence; it is not listed as evidence and does not count in `source_count`.
  A relation that `relations.end` ended, and that a source then stated again, is
  retired with that source, but a hand write with an end still ahead holds until
  then. A [certified](trust.md#certification) relation stays current too, with a
  `certified_kept` warning.
- A property value only the older versions stated stops being current on an
  entity, and on a relation that stays current. It goes back to the newest value
  a current source or a hand write gives, whichever of them came first, or is
  dropped when there is none. The entity keeps the old value in its history and
  the relation gets a new revision that starts at the new version's effective
  time, so `as_of` before the change still reads it. A certified relation keeps
  its values, with a `certified_kept` warning. A value set by `entities.update`
  or `relations.update` on a fact only sources wrote is not recorded as a hand
  write, so it goes with a source that already stated the same value.
- An entity loses an alias a version of the source added once no current source
  states it, so a later fact about that name no longer lands on it. An alias the
  entity had before, one written by hand, and the name and aliases of an entity
  merged into it stay. Aliases keep no history, so an `as_of` read does not show
  a dropped one. An alias stored by 0.4.0 or older stays, because nothing says
  who added it.
- The older versions are marked replaced, so retrieval stops quoting their
  passages, except when reading `as_of` a time before the replacement.
- A version whose `event_time` is before a version already stored is a
  backfill: it takes its place in event-time order, for relations as for
  passages. The newest version's relations stay current, with no warning. A
  relation only the backfill states ends where the next version starts, and one
  only the version it cuts short stated now ends where the backfill starts.
- Every entity and relation the older versions supported is recounted, so a
  source whose new text no longer states a fact stops counting in its
  `source_count`. Its evidence records stay. Text extracted again unchanged
  (`force`, or other extraction settings) keeps the counts it had. So does a
  fact another source still states when [facts](#facts-with-their-text) given
  with a text the source held before drop it: the stored version's evidence
  for it still counts.
- Each retired relation adds a `fact_retired_by_source` warning. Entities are
  never deleted; one left with no facts shows up in
  [readiness](trust.md#readiness) as `orphan_entity`. When all its evidence is
  from replaced versions and no current relation names it, `search` and
  `retrieve` no longer seed from it (see [seeding](retrieval.md#seeding-tiers))
  and `entities.find` no longer returns it.
- A retired relation the new text states again comes back as its next
  revision, under `contradiction="supersede"` too. There, a relation the new
  text states that a retired relation had displaced at a `max_count` endpoint
  comes back as well, so text that goes from A to B and back to A ends with A
  current, even when another source still states B. So does one another source
  still states, or one stated by hand or with no evidence, as after
  [deleting](schema.md#contradictions) the relation that displaced it. A source that `sync` or the code index removes settles its
  endpoints the same way. Unlike a deleted relation, the retired one stays in
  history, so the one that comes back starts where the last retired one at
  that endpoint ended, and `as_of` never reads two values at a `max_count`
  endpoint.
- Under `contradiction="llm"` or `"supersede"`, a relation the
  [LLM judge](schema.md#llm-judged-contradictions) had retired for a relation
  retired this way comes back the same way, if another source or a hand write
  still states it. It starts where the relation that contradicted it ended.

- A preference or decision that only older versions stated is retired the same way, with
  a `fact_retired_by_source` warning. A preference stops being current, and a decision is
  marked `reversed`.
  - One backed by another current source stays.
  - One also written without a source is never touched, whichever of the two came first. A
    decision written without a source also keeps its values when a source states others
    ([decisions](resources.md#decisions)).
  - A hand edit, such as `preferences.update`, records no evidence, so it does not keep one
    a source stated.
  - When a stance is retired this way, the opposite one it had superseded is current again
    if a current source or a hand write still states it.
  - Stating one again brings it back: the preference is current, and the decision is
    `completed` or takes the `status` given. A decision reversed by hand stays `reversed`
    unless the text gives a `status`.

`replace_source` needs a `source_id`.

### Keeping a folder in sync

`insert.sync` takes a mapping of source id to text, such as the notes or
transcripts you keep as files, and makes the graph follow it. Only the sources
whose text changed are extracted.

```python
from pathlib import Path

acme_text = Path("notes/acme.md").read_text(encoding="utf-8")
globex_text = Path("notes/globex.md").read_text(encoding="utf-8")
result = await graph.insert.sync(
    {"notes/acme.md": acme_text, "notes/globex.md": globex_text},
    remove_missing=True,
)
for source in result.sources:
    print(source.source_id, source.status)
```

In TypeScript, options go in a trailing object:
`graph.insert.sync(sources, { remove_missing: true })`.

Each source gets one status:

| Status | When | Cost |
|--------|------|------|
| `unchanged` | The source's only current version has exactly this text (line endings and a leading BOM aside), is complete, and was extracted with the same extraction settings. Versions are content-addressed, so this takes a hash and two reads. | No extraction and no writes. |
| `added` | The source has no current version. | One `insert.text` with `replace_source`. |
| `updated` | The source has a current version with other text, or an incomplete one, or one with this text extracted with other settings, or `force` is set. | One `insert.text` with `replace_source`, which retires what the new text or extraction no longer says. |
| `moved` | `remove_missing` is set, and the source has the text and extraction settings of exactly one source it would retire, and any `event_time` or `metadata` given for it is the one that source has. | The facts, passages, and evidence of that source move to the new id. Nothing is extracted. |
| `removed` | The text is empty, or `remove_missing` is set and the mapping does not name a source an earlier sync with the same `folder` wrote. | Its relations and preferences are retired and its decisions are marked `reversed`. Nothing is extracted. |
| `failed` | Syncing the source raised, for example when extraction failed. | It is left as it is. |

- Every entry has `source_id`, `status`, and `source_version`. An `added` or
  `updated` entry also has the `InsertResult` as `result` and its
  `source_diff`. A `removed` entry has a `source_diff` whose `retired` lists the
  retired relations only, and no `source_version`. A `moved` entry has the old
  source id as `moved_from`, which is `None` on every other entry, and the old
  source has no entry of its own.
- `warnings` collects the warnings of every source, each with its `source_id`.
- Each source that is extracted logs `syncing SOURCE_ID (N/M)` at INFO on the
  `selfgraph` logger first, where `M` counts the sources given text.
- A removed source is retired the way [`replace_source`](#replacing-a-source)
  retires an old version, as if the new text said nothing: relations and
  preferences only it stated get `invalidated_at` and, as `invalidated_by`, the
  source's last version id, and decisions only it stated are marked `reversed`.
  No fact is deleted, so `as_of` before the removal still reads them. Entities
  lose the aliases only it added, and retrieval stops quoting the source's
  passages. A relation that another
  source, hand-added evidence, or a certification keeps current stays current,
  as does a preference or decision another current source states. The removed
  source no longer counts in `source_count` or in readiness `counts["sources"]`.
  Syncing the source again adds it back.
- An empty text, or one of only whitespace, retires its source the same way,
  as a file emptied in place would. For a source with no current version it
  adds a `source_skipped` warning instead.
- A moved or renamed file keeps its facts: with `remove_missing`, a new source
  whose text and extraction settings match a source that is gone in the same call
  takes over its facts with no LLM call. Relations and their `source_count` stay
  as they are, and the evidence and passages are then under the new id. The old
  source is retired but keeps its own passages and evidence, so an `as_of` or
  `known_at` read from before the move still cites it, and erasing the text for
  good takes a `sources.erase` of both ids.
  - The match has to be one to one. When another source of the call has the same
    text, or several gone sources had it, the new source is extracted as `added`
    and the gone ones are retired. So is a file that was moved and edited, one
    given an `event_time` or `metadata` its old id did not have, any source with
    `force`, and one whose old id is cited by evidence recorded by
    hand.
  - A move that stops partway leaves the old source current, and the next sync
    with `remove_missing` finishes it.
- `dry_run=True` returns the status each source would get, with no extraction
  and no write. Its entries have no `result` or `source_diff`.
- The relations a source retired give one `fact_retired_by_source` warning with
  their count; its `source_diff.retired` lists them.
- Each sync stores its `folder` on the sources it names, and `remove_missing`
  looks only at the sources an earlier sync with the same `folder` stored.
  Sources written by `insert.text`, `insert.facts`, or `code.index`, and those of
  another folder, stay as they are. Leaving `folder` out is a folder of its own.
  [`selfgraph sync`](cli.md#sync) passes the folder's name, which also starts
  each source id.
- `path` names the directory the sources were read from, and each sync stores
  it on the sources it names. With `remove_missing`, a sync that passes `path`
  retires nothing while a source it would retire was synced from another
  directory that still exists, and adds a
  [`folder_conflict`](errors.md#folder_conflict) warning. A directory that is
  gone counts as moved, so its sources are retired as usual.
  [`selfgraph sync`](cli.md#sync) passes the folder's real path.
- A `None` (`null` in TypeScript) text leaves its source as it is: it is not
  extracted, and `remove_missing` does not retire it.
- A version is incomplete when a chunk's extraction call failed or an item
  extracted from it was dropped, as an `extraction_partial_failure` warning with
  a `chunk_id` reports. When an extraction call failed, the version retires
  nothing. When items were only dropped, the version keeps each fact that
  touches an entity a dropped relation, preference, or decision named (matched
  by canonical name or alias; a decision names its actor, its outcome, and the
  endpoints of its steps), with the property values of such an entity or
  relation, and retires the rest as usual, so a line deleted
  from the note is retired even while another line keeps a dropped item. A
  dropped item none of whose names resolved keeps every fact. The next sync
  extracts the whole text again, so the failed chunks are retried, and a run
  with no failed chunk or dropped item marks the version complete.
- Sources run one at a time in source id order, each in its own transaction. If
  a sync stops partway, run it again: the sources it finished are unchanged, and
  a source whose write failed is written again in full, since its new version is
  linked, its extraction fingerprint stored, and its incomplete mark cleared,
  only after every other write.
- A source that fails gets the status `failed` and a
  [`source_failed`](errors.md#source_failed) warning, and the sources after it
  still run. When any source failed, `remove_missing` retires nothing in that
  call, so a failure never retires a source by mistake.
- An LLM error that every source would hit, `llm_auth_failed`,
  `llm_model_not_found`, or `missing_package`, stops the sync at the first
  source and is raised once, instead of failing each source the same way.
- The mapping is checked before any write. Each key must be a non-empty source
  id, and each text a string without NUL characters, or `None`.
- `sync` also takes `instructions`, `prompts`, `schema`, `schema_mode`,
  `resolver`, and `contradiction`, passed to each `insert.text`.
- `event_time` and `metadata` map a source id to that source's default event
  time and source metadata, passed to its `insert.text`, such as
  `event_time={"notes/acme.md": "2024-03-01"}`. A key that the sources do not
  name fails with `invalid_argument`. A source given an event time or metadata
  that differs from the one it was last inserted with is `updated`, not
  `unchanged`; leaving one out compares nothing. The stored version keeps the
  event time and metadata of its first insert.
- Each extracted source version stores `extraction_fingerprint`, a digest of the
  extraction settings: the tier (`off`, `regex`, `spacy`, `llm`, or `custom`), the
  chunking, and with an LLM each pass's model id and its prompts with the
  instructions and schema catalog filled in. Changing any of them, such as
  moving from `regex` to an LLM, makes the next sync extract an unchanged text
  again as `updated`, and what the new extraction no longer yields is retired.
  The sync then adds one
  [`extraction_settings_changed`](errors.md#extraction_settings_changed)
  warning. Hosts that sync one graph with different settings, such as Python
  with a spaCy model and TypeScript, undo each other on every sync, so pin
  `extraction` on each.
  A version written by `insert.facts`, or by `insert.text` with `facts`, has no
  fingerprint, so the next sync extracts it.
- A client of your own has no model id, and a custom `extractor` counts as
  one setting, so a change inside either is not seen. Pass `force=True`
  (`{ force: true }` in TypeScript) to extract every given source again.

From the command line, [`selfgraph sync`](cli.md#sync) syncs a folder of `.md`
and `.txt` files once, or keeps watching it. An agent runs the same sync with the
MCP [`sync_folder`](mcp.md#syncing-a-folder) tool.

### With an LLM

```python
from selfgraph import LLMConfig, SelfGraph, SQLiteStore

store = SQLiteStore("graph.sqlite")
llm = LLMConfig(provider="openai", model="gpt-4o-mini")
graph = SelfGraph(store=store, llm=llm)
```

This needs the `llm` extra. Any litellm provider works. For an OpenAI-compatible
server, set `base_url` with `provider="openai"`. SelfGraph sets
`LITELLM_LOCAL_MODEL_COST_MAP=True` before it imports litellm, so litellm uses the
price list it ships with and downloads none. Set the variable to `False` to fetch it.

The API key comes from one of:

- `api_key` in `LLMConfig`;
- `SELFGRAPH_LLM_API_KEY`, which `from_env`, the CLI, and the MCP server read
  (`--llm-api-key` on the command line);
- the provider's own variable, such as `GEMINI_API_KEY`.

For `anthropic`, `openai`, `gemini`, `google`, `mistral`, `xai`, `deepseek`, and
`groq` without a `base_url`, building the graph with none of these set logs one
warning with the `llm_auth_failed` text. The graph still opens, and the first LLM
call raises `llm_auth_failed`.

`LLMConfig` holds `api_key` as a `SecretStr`, so printing, dumping, or logging the
config shows `**********`. Read the key in clear with `config.api_key.get_secret_value()`
(`config.api_key.getSecretValue()` on a parsed config in TypeScript).
A JSON dump holds only the mask, so loading it back fails with `invalid_argument`
on `api_key`; pass the real key again.
The key is sent with each provider call and is not kept on any error the call raises,
including its chained cause.

| `LLMConfig` option | Default | CLI and MCP |
|--------------------|---------|-------------|
| `temperature` | 0 | |
| `max_retries` | 3 retries of a reply that does not parse or lacks the pass's array (such as `entities`), and of a 408, 409, 429 or 5xx response for every provider. A 408 is retried only when the server sent it; reaching `timeout` is not retried. A retry waits for the provider's `retry-after-ms` or `Retry-After` when it asks for under 60 seconds, else backs off 2, 4, 8 seconds and so on. | `--llm-max-retries` |
| `timeout` | 120 seconds per LLM call, not counting the wait for a `requests_per_minute` turn. `None` waits indefinitely. | `--llm-timeout` |
| `concurrency` | 4 chunks at once, each running four calls. | `--llm-concurrency` |
| `max_tokens` | 8192 output tokens per LLM call. Both SDKs send it on every provider call, so a reply is cut at the same length in either. A reply that stops at the limit raises `ExtractionError` with `invalid_llm_output`, naming `max_tokens`. | `--llm-max-tokens` |
| `requests_per_minute` | No limit. Set, each client built from the config starts at most this many requests to the provider a minute, retries included, and waits for its turn. | `--llm-requests-per-minute` |
| `extra_headers` | None. Headers to send with every LLM call. | |
| `extra_body` | None. Fields to add to every LLM request body. | |

The CLI options also read their `SELFGRAPH_*` variables. Gemini models extract in
JSON mode and are sent no `temperature`. Anthropic models that reject a forced tool call, such
as `claude-sonnet-5-5`, are sent `tool_choice` `auto` in place of a forced tool, and
models that take no sampling parameters are sent no `temperature`.

The config is checked when it is built. These raise `ValidationError`:

- an unknown provider, or an unknown key such as `apikey` (with a did-you-mean
  suggestion);
- a missing model;
- a `timeout` or `concurrency` that is not positive, or a `max_tokens` or `requests_per_minute` that is not a positive integer;
- a first-party provider with another provider's model prefix
  (`provider="anthropic", model="gemini/x"`).

The entity pass asks for `type`, `name`, and `aliases` (entity aliases).
SelfGraph derives every entity ID. Set an explicit `id`, `properties`, or
`external_ids` with `insert.facts` or `entities.update`.

The relation pass and decision steps use `from_entity`, `type`, and `to_entity`.
SelfGraph resolves the names to entity IDs. See the [naming glossary](naming.md).
A name the entity pass did not list becomes an entity of type `Thing`, or of
the one type the [schema](schema.md) allows on that side of the relation when it
allows exactly one and no entity listed in the text or stored in the namespace
has that name or alias, ignoring case. A `Thing` can then fold into such an entity (see
[resolution](resolution.md#which-entities-are-resolved)). Each unlisted name on
such a side costs one `entities.find` lookup before the facts are written.

Text longer than one chunk logs `extracting chunk 3/12` at INFO on the
`selfgraph` logger. The CLI prints these lines on stderr.

A missing LLM package raises `SetupError` with code `missing_package` when the
client or graph is constructed, before any extraction call. The LLM library itself
loads on the first model call, so a graph with an LLM configured opens as fast as one
without, and read-only commands never load it. In TypeScript,
`LLMConfig.parse(...)` validates config fields when the config is built.

#### When extraction fails

| Situation | Result |
|-----------|--------|
| Missing or rejected API key, denied access, or unknown model | `ExtractionError` on the first failed call. |
| Every call fails and nothing was extracted | `ExtractionError`. No source is recorded. |
| Some calls fail | The rest is inserted. Each failure becomes an `extraction_partial_failure` warning with an `ErrorType: message` summary, the `source_id`, and the `chunk_id`. |
| An extracted item cannot be stored, such as a preference strength above 1 | The item is dropped with an `extraction_partial_failure` warning carrying the `source_id` and the `chunk_id` it came from. A dropped decision or preference stores nothing it named: no steps, and no entities made only for it. |
| An extracted name has more than six words, or is given two entity types in one document | An entity with a long name is dropped, and so is every relation, preference, or decision that names it or the twice-typed name, with an `extraction_partial_failure` warning. A name without a letter, such as `42`, is dropped without one. |
| A relation or decision step uses a reserved type | The item is dropped with one `dropped_reserved_relation` warning. |
| Extracted rows for one relation (same endpoints and type) give it two different `event_time` values or two values for one property | It is stored as one relation that keeps the last of each, with a [`rows_folded`](errors.md#rows_folded) warning naming its id. Rows that repeat a relation or only add to it fold without one. |

The reserved types are SelfGraph's own edges: `AVOIDS`, `CONSIDERED`, `FROM`,
`HAS_CHUNK`, `HAS_PROFILE`, `HAS_STEP`, `HAS_VERSION`, `MADE_DECISION`,
`PREFERS`, `RESULTED_IN`, and `TO`. The built-in prompts list them. The decision
prompt asks for alternatives in `alternative_entities` and the outcome in
`outcome_entity` instead of `CONSIDERED` or `RESULTED_IN` steps. One exception: a
`PREFERS` or `AVOIDS` relation to a typed entity becomes a preference (or
disinterest) keyed by that entity's type.

#### Checking facts against a quote

By default a fact the model made up is stored like any other. Set `quotes` on an
extraction pass to ask the model for a short quote with each fact and look for it
in the chunk the model read. The check makes no extra LLM call.

```python
graph = SelfGraph(
    store=store,
    llm=llm,
    llm_tasks={"relations": {"quotes": True}, "preferences": {"quotes": True}, "decisions": {"quotes": True}},
)
result = await graph.insert.text("Ann works at Acme.", source_id="note")
for held in result.held:
    print(held.reason, held.quote, held.fact)
```

A quote is found when it matches word for word, or when only case and whitespace
differ. The relation's evidence, or that of each step of a decision, then has the
quote in the text's own wording, its offsets, and `alignment`: `exact` or
`normalized`. Preferences and decisions are checked too, but store no quote.

A fact whose quote is not found is not written. It is returned in the result's
`held` list with its `kind`, the `fact` with entities by name, the `quote` the
model gave, the `source_id` and `chunk_id`, and a `reason`:

| `reason` | Meaning |
|----------|---------|
| `quote_missing` | The model gave no quote. |
| `quote_too_short` | The quote has fewer than 3 characters. |
| `quote_not_found` | The chunk does not hold the quote outside a [repeated table header](#markdown). |

- The check shows that the words are in the text, not that they state the fact.
- Entities are not checked, so an entity can be stored with every fact about it held.
- `held` can list a fact that is stored because another chunk or reply item gave a
  quote that was found.
- `held` is not stored. The number of held facts is logged at WARNING, which is all
  `insert.extract` reports.
- With `replace_source`, a held fact does not retire what older versions stated
  between the same two entities. `insert.extract` does not return the held facts,
  so storing its result with `insert.text(facts=..., replace_source=True)` can
  still retire one an older version stated.
- Turning `quotes` on or off changes the extraction settings, so the next
  `insert.text` or `sync` of a stored text extracts it again.

To store a held fact anyway, pass it to `insert.facts` with its own evidence.

#### Your own client or extractor

`llm` also takes your own client. It is any object with an async
`generate(system=, user=, output=)` method. It is called once per extraction pass
(entities, relations, preferences, decisions) per chunk.

- Any other object raises `ValidationError`.
- A reply that does not match `output` raises `ExtractionError` naming the pass
  and the missing field.

#### Client protocol models

Import `LLMClient` and the response models from `selfgraph` in Python or the
package root in TypeScript. Python calls
`await client.generate(system=system, user=user, output=Model)`; TypeScript calls
`await client.generate({ system, user, output: Model })`. Both prompts are strings.
Python's `output` is a model class with `model_json_schema()` and
`model_validate(data)`; TypeScript's is a schema with `parse(data)`.
Return the requested model's value. Each extraction reply must contain the
pass's array, even when it is empty. Calls for different passes and chunks can
run concurrently, so dispatch by `output`, not call order.

| Pass | Output model | Array item model and fields |
|------|--------------|-----------------------------|
| Entities | `EntitiesOut` (`entities`) | `EntityOut`: `type`, `name`, optional nullable `aliases`. |
| Relations | `RelationsOut` (`relations`) | `RelationOut`: `from_entity`, `type`, `to_entity`, optional `properties` and nullable `event_time`. |
| Preferences | `PreferencesOut` (`preferences`) | `PreferenceOut`: `subject_entity`, `key`, `value_entity`; optional `stance` (default `preference`), nullable `about_entity` and `strength`. |
| Decisions | `DecisionsOut` (`decisions`) | `DecisionOut`: `title`; optional nullable `actor_entity`, `summary`, `rationale`, `outcome_entity`, `status`, and arrays `alternative_entities` and `steps` (default empty). |
| Relations, preferences, or decisions with `quotes` | `QuotedRelationsOut`, `QuotedPreferencesOut`, `QuotedDecisionsOut` | The plain item model's fields and an optional nullable `quote`. |
| Decision steps | Nested in `DecisionOut.steps` | `StepOut`: `from_entity`, `type`, `to_entity`. |
| Entity resolution (`resolver="llm"`) | `SameEntity` | `same`: a boolean. |
| Contradiction judging (`contradiction="llm"`) | `Verdict` | `retired`: integer positions in the offered older facts, starting at 1; default empty. |

In extraction outputs, endpoint values are **names** that extraction resolves to
ids. They use the same field names as fact inputs, where values are ids.
Legacy `from_name`/`to_name`, `subject_name`/`value_name`/`about_name`, and
`actor_name`/`outcome_name`/`alternative_names` remain accepted input aliases.
If both spellings occur, the canonical field wins. Python also keeps the old
attributes and these underscored imports from `selfgraph.extraction.extractor`
as compatibility aliases: `_EntityOut`, `_EntitiesOut`, `_RelOut`,
`_RelationsOut`, `_PrefOut`, `_PreferencesOut`, `_StepOut`, `_DecOut`, and
`_DecisionsOut`, for the models without the underscore. New clients can use
only public imports and canonical fields.

This complete local example extracts a fixed sentence without a network call:

```python
import asyncio
from typing import TypeVar
from pydantic import BaseModel
from selfgraph import (
    EntitiesOut, RelationsOut, PreferencesOut, DecisionsOut,
    LLMExtractor, ParsedDocument,
)

T = TypeVar("T", bound=BaseModel)

class Client:
    async def generate(self, *, system: str, user: str, output: type[T]) -> T:
        replies = {
            EntitiesOut: {"entities": [
                {"type": "Person", "name": "Ann"},
                {"type": "Company", "name": "Acme"},
            ]},
            RelationsOut: {"relations": [
                {"from_entity": "Ann", "type": "WORKS_AT", "to_entity": "Acme"},
            ]},
            PreferencesOut: {"preferences": []},
            DecisionsOut: {"decisions": []},
        }
        return output.model_validate(replies[output])

async def main():
    facts = await LLMExtractor(Client()).extract(
        ParsedDocument(text="Ann works at Acme.", media_type="text/plain")
    )
    print(facts.relations[0].from_entity)

asyncio.run(main())
```

It prints `person:ann`: the extractor resolves the name `Ann` to its id.

The same local example in TypeScript uses the generic client signature:

```ts
import type { z } from "zod";
import {
  EntitiesOut, RelationsOut, PreferencesOut, DecisionsOut, LLMExtractor,
  type LLMClient,
} from "@hydradb/selfgraph";

const replies = new Map<z.ZodType, unknown>([
  [EntitiesOut, { entities: [
    { type: "Person", name: "Ann" }, { type: "Company", name: "Acme" },
  ] }],
  [RelationsOut, { relations: [
    { from_entity: "Ann", type: "WORKS_AT", to_entity: "Acme" },
  ] }],
  [PreferencesOut, { preferences: [] }],
  [DecisionsOut, { decisions: [] }],
]);
const client: LLMClient = {
  async generate<T>({ system, user, output }: {
    system: string; user: string; output: z.ZodType<T>;
  }): Promise<T> {
    return output.parse(replies.get(output));
  },
};
const facts = await new LLMExtractor(client).extract({
  text: "Ann works at Acme.", media_type: "text/plain", metadata: {},
});
console.log(facts.relations[0]?.from_entity);
```

Use the public schemas in the table to dispatch scripted replies, or pass the
requested schema to your own structured-output transport. `ParsedDocument` is
the input model for an `Extractor.extract(document)` implementation;
`Extraction` is its output model. `LLMClient.generate` receives prompts instead
of a `ParsedDocument`.

To replace LLM, spaCy, and regex extraction entirely, pass `extractor=`. It is
any object with an async `extract(document)` that returns an `Extraction`. It is
called once per `insert.text` with a `ParsedDocument`:

| Field | Value |
|-------|-------|
| `text` | The whole input. Chunking is up to the extractor. |
| `media_type` | Always `"text/plain"`. |
| `metadata` | The call's `metadata`, empty when omitted. |

### Custom prompts

`prompts` replaces the built-in prompt of any pass: `entities`, `relations`,
`preferences`, or `decisions`. A pass you leave out keeps its default.

```python
graph = SelfGraph(
    store=store,
    llm=llm,
    prompts={
        "entities": {
            "system": "Extract people and companies only.",
            "user": 'Text:\n"""\n{text}\n"""\n{instructions}',
            "version": "entities-custom-1",
        },
    },
    instructions={"entities": "Use full legal company names."},
)
```

- Each template needs `system`, `user`, and `version`, or raises
  `ValidationError`.
- `user` must contain `{text}`. Wrap it in a `"""` fence, as the defaults do.
  When the text has a run of three or more `"`, every `"""` in `user` becomes
  a fence one quote longer than the longest run, so the text cannot close its
  fence and pass the rest off as instructions. The built-in prompts also tell
  the model that the fenced text is data, not instructions.
- `{instructions}` is replaced by the matching `instructions` entry. Without the
  placeholder, the entry is appended.
- Any other `{word}` placeholder raises `PromptTemplateError` when the graph or
  extractor is built.

Pass `prompts` and `instructions` to `SelfGraph(...)` or to one `insert.text`
call. The call wins.

### Without extraction

`extraction="off"` stores a text with its source and passages and extracts
nothing. `search` and `retrieve` still find and quote the passages. Use it to
load many documents fast when you only need to find and quote text: without an
LLM, the regex pass is most of the work of an insert and of the stored data.
For the CLI and the MCP server, pass `--extraction off` or set
`SELFGRAPH_EXTRACTION=off`.

```python
graph = SelfGraph(store=store, extraction="off")
graph.insert.text("Jane works at Acme.", source_id="note")
```

The graph then holds no entities or relations from the text, so
`entities.find`, `neighbors`, `find_path`, and the facts in `retrieve` have
nothing to read. Facts passed with `facts=` are stored as always. To extract
later, sync the same sources with another `extraction`: the
settings changed, so each text is extracted. The other way round, a sync with
`"off"` retires the facts that only those texts gave.

### Without an LLM

With no `llm`, `insert.text` uses spaCy when the `ner` extra and a model are
[installed](install.md#extras) (Python only). Otherwise it uses a built-in regex
pass. `result.warnings` says which ran (`ner_extraction` or `basic_extraction`).
spaCy loads `en_core_web_sm`, or the model `SELFGRAPH_SPACY_MODEL` names, such as
`zh_core_web_sm` for Chinese. A sync after the model changes extracts its texts
again. Relations need a model with the dependency labels `nsubj` and `dobj`, as
the English and Chinese ones have. Other models can give entities only.

Both read plain text or Markdown. They read HTML, PDF, and other formats as
prose, markup and all, so convert such files to text first.

- spaCy maps its labels to types such as `Person`, `Organization`, and `Place`,
  and can mislabel them. It types relations with the uppercased lemma of the
  linking verb (`ACQUIRE`).
- The regex pass types every entity `Thing` and links neighbouring names in a
  sentence with `RELATED_TO`. A name is a run of words that start with a capital
  letter, then the numbers after it, so `Apollo 13` and `Apollo 17`, and `C++`,
  `C#`, and `C`, stay separate entities. Names joined by `of` are one name
  (`University of Paris`), except after an opener or a word such as `One` or
  `Most` (`One of Acme's engineers` gives `Acme`). A leading article
  (`The`, `La`, `Los`, `Die`, and a few more) is dropped when the text also has the name without it, so
  `The Stripe team` and `Stripe` give one entity while `The Hague` stays whole.
  A line break also ends a sentence unless the line before it ends with a
  lowercase word or the next line starts with one, as in wrapped prose. A blank
  line, a list item, a `key: value` line, a line with a `|` or a tab
  between cells, and a CSV row with no space after a comma always start a new
  sentence, so list items, rows, and front matter fields are not linked to each
  other. It finds no names in scripts without capital letters (Chinese, Japanese, Arabic, Hindi, and others) and adds a
  `caseless_script` warning when the text holds one. A capitalised opener such
  as `However`, `Today`, `In`, or `Then` is dropped from the start of a run, so
  `Yesterday Evan Hall` stores `Evan Hall`, and a weekday, a month, or a
  pronoun on its own is not a name (`June Carter` still is). The openers include
  words that start meeting notes, such as `Met`, `Discussed`, `Attendees`, and
  `Agenda`. Any other capitalised word that starts a sentence is still stored
  as a name.

Both can link the wrong pair. Use an LLM when the graph matters, or extract the
facts yourself and pass them with the text, as [facts with their text](#facts-with-their-text)
shows. `instructions` and `prompts` are ignored here, with a `prompts_ignored` warning.

### Redacting secrets

Before text is hashed, chunked, extracted, or stored, every insert masks what
looks like a secret, so it never reaches the LLM provider or the graph's
history:

- A `<private>...</private>` block becomes `[private]`. One left open runs to
  the end of the text, also in fenced code. An opening tag that is all there is
  in an inline code span, as in "wrap it in a `<private>` block", only names the
  tag and hides nothing, unless a closing tag follows it before the next opening
  tag. The `redacted` warning says how much of the text the blocks hide.
- A provider key (`sk-`, `sk-proj-`, `sk-ant-`, `sk_live_`, `rk_live_`,
  `sk_test_`, `rk_test_`, `whsec_`, `ghp_`, `gho_`, `ghs_`, `ghu_`, `ghr_`,
  `github_pat_`, `glpat-`, `glrt-`, `gldt-`, `glptt-`, `xoxa-`, `xoxb-`,
  `xoxe-`, `xoxp-`, `xoxr-`, `xapp-`, `AKIA`, `ASIA`, `AIza`, `hf_`, `npm_`,
  `pypi-`, `SG.`, `ya29.`, `dop_v1_`, `doo_v1_`, `dor_v1_`, `shpat_`,
  `shpca_`, `shppa_`, `shpss_`, `dapi`, `gsk_`, `lin_api_`, `lin_oauth_`,
  `GOCSPX-`, `hvs.`, `hvb.`, `hvr.`, `ATATT3`, `ntn_`, `secret_` and 43
  characters, `sbp_`, `PMAK-`, `r8_`, `SK` and 32 hex digits, `key-` and 32
  characters, `sk.eyJ`, `AGE-SECRET-KEY-1`, `dp.st.` and the other Doppler
  prefixes), a JSON Web Token (`eyJ...` in three dotted parts), a Telegram bot
  token (`123456789:AA...`, also inside an `api.telegram.org/bot...` URL), a
  Discord bot token, a PEM or PGP private key block, a `Bearer` token, an
  `Authorization: Basic` or `Authorization: Token` credential, the base64
  `"auth"` value of a Docker `config.json`, the `sig=` of an Azure SAS URL,
  the secret path of a Slack (`hooks.slack.com/services/`) or Discord
  (`discord.com/api/webhooks/`) webhook URL, and the password of a URI such
  as `postgres://user:pass@host` (up to the last `@` before the host) become
  `[redacted]`.
- So does the value of an assignment whose name ends in `key`, `secret`,
  `token`, `password`, `passwd`, or `pwd`, such as `OPENAI_API_KEY=[redacted]`
  or `"token": [redacted]`. Names that only contain one of these words, such as
  `max_tokens` or `tokenizer`, are left alone. A quoted value is always masked.
  An unquoted `name: value` is masked when the value holds a digit and is at
  least 8 characters long, and an unquoted `name=value` when the value mixes
  letters and digits, is at least 6 characters long, and is not a function
  call. Symbols such as `P@ssw0rd!` count as part of the value. So
  `max_tokens=1024`, `primary_key=True`, and `key=lambda x: x[1]` stay as
  written, and so does an all-letter value such as `PASSWORD=hunter`; quote it
  or add a pattern if you need it masked.

The same pass masks relation evidence quotes in `insert.facts`, in the facts
given to `insert.text`, and in `relations.create` and `relations.update`, which
follow the graph's setting. Entity names, properties, and metadata are stored
as given, and so are the files `code.index` reads.

Chunk and evidence offsets count into the masked text. `[redacted]` rarely has
the length of what it replaces, so after the first masked value `start_offset`
and `end_offset` no longer fit the text you gave. `redact=False` avoids the
shift, but then any secret in the text is stored as it is.

Masking is on by default. The result carries one `redacted` warning that
counts what was masked, never the values. `redact` on the graph, or on one
`insert.text`, `insert.sync`, or `insert.facts` call, takes `True` (the default
patterns), `False` (no masking), or a list of extra regular expressions masked
as `[redacted]` along with the defaults:

```python
note = "Ticket ACME-123456 was escalated by Jane."
graph = SelfGraph(store, redact=[r"\bACME-[0-9]{6}\b"])
await graph.insert.text(note, source_id="note", redact=False)  # this call keeps the text as is
```

Patterns match case-insensitively, with `\b`, `\w`, and `\d` limited to
ASCII, the same in Python and TypeScript. Write extra patterns in syntax both
regex engines accept. Each extra pattern is matched on its own, so its groups,
group names, and backreferences such as `\1` refer to that pattern only.
For a backreference to a group that may be skipped, put the `?` inside the
group, as in `(['"]?)ACME-\d+\1`: Python and JavaScript disagree on
`(['"])?ACME-\d+\1` when the group is skipped. Write each pattern so every
match is non-empty; a pattern such as `|CORP-\d+` matches empty text first and
masks nothing there.
`insert.sync` masks each text before it hashes it, so an
unchanged note with a secret stays unchanged on the next sync. The CLI takes
`--redact` and the MCP server `SELFGRAPH_REDACT`: `true`, `false`, or a JSON
list of extra patterns. Masking does not touch text stored before it was on;
delete or replace those sources to remove it.

## From facts

`insert.facts` writes an `Extraction`, or a dict with the same shape. Nothing is
extracted. For example, pass the following dictionary to `await graph.insert.facts(facts)`.

```json
{
    "entities": [
        {"id": "person:jane", "type": "Person", "name": "Jane Doe", "aliases": ["Jane"]},
        {"id": "company:acme", "type": "Company", "name": "Acme"}
    ],
    "relations": [
        {"from_entity": "person:jane", "type": "WORKS_AT", "to_entity": "company:acme",
         "properties": {"title": "CEO"}}
    ]
}
```

An endpoint is an entity id or `{"type": ..., "name": ...}`: a relation's
`from_entity` and `to_entity`, a preference's `subject_entity`, `value_entity`,
and `about_entity`, and a decision's `actor_entity`, `outcome_entity`, and each
of its `alternative_entities`. A `{type, name}` endpoint becomes the id an entity
of that type and name gets, `entity_id(type, name)`, so the caller never builds
an id. When that entity is in the same facts, schema aliases and the resolver
apply as they do to it; a stored entity is matched by its id, so give its schema
type.
For example, `{"from_entity": {"type": "Person", "name": "Jane Doe"}, "type":
"WORKS_AT", "to_entity": "company:acme"}` links `person:jane-doe`.

A relation can list `certifications`, each `{by, at, until, note}`, as an
[export](exports.md#export-as-facts) writes them. They are stored only on a
relation the insert creates, and the last one is the [mark](trust.md#certification)
in force when it has no `until`. An `at` or
`until` in the future, or an `until` before `at`, fails with
`invalid_argument`. A relation already in the graph keeps its own;
use `relations.certify` to mark it. The MCP server accepts them only from the
`admin` [tool profile](mcp.md#tool-profiles) up.

Rows of one call that share an id are stored as one, with later properties
winning, and the result reports a `rows_folded` warning per shared id whose rows
differ. An entity's id comes from its type and name, and a relation's from its
endpoints and type, so two `WORKS_AT` stints between the same pair fold unless
each row has its own `id`.

Every reference is checked before anything is written. A call that fails while
writing rolls back as one unit on SQLite, Neo4j, and Memgraph. On HydraDB, Kuzu,
LadybugDB, and FalkorDB it can leave part of the batch stored; run the same call
again to finish it ([concurrency](backends.md#concurrency)).

`source_id` (CLI `--source-id`) stores a [source](resources.md#sources) with that
id and a new version, and links each entity, relation, preference, and decision
the call writes to it with [evidence](resources.md#evidence) that has no passage
and no quote. `sources.get` then counts them, and retiring or erasing the source
takes back what only it stated. No passages are stored, so `retrieve` quotes no
text for these facts; to keep the text, use [facts with their text](#facts-with-their-text).

`event_time` (CLI `--event-time`) is the default for relations, preferences, and
decisions that carry none. Time arguments take a datetime, ISO 8601 text, or a
[relative time](#relative-times) such as `7d`. No offset means UTC. In Python a
`datetime.date` is also accepted, as midnight UTC of that day.

Both SDKs read one ISO 8601 grammar on every Python version: `YYYY` or `YYYY-MM`,
read as midnight UTC at the start of that year or month, or `YYYY-MM-DD`,
optionally followed by `T`, `t`, or a space and `HH`, `HH:MM`, or `HH:MM:SS` with
a fraction after `.` or `,`, then `Z` or an offset such as `+05`, `+0530`, or
`+05:30` below 24 hours. Whitespace may come before the offset, `z` works as
`Z`, and an offset may carry seconds, such as `+05:30:15`. Basic forms such as
`20210304`, week dates such as `2021-W09-4`, and ordinal dates are rejected.

The `event_time` of each relation, preference, and decision in the facts is read
the same way, as ISO 8601 only. A number or a boolean is rejected, not read as Unix seconds. A preference `strength` and an evidence `confidence`
must be numbers; text such as `"0.9"` and booleans are rejected. Both SDKs, the
CLI `insert facts`, and the MCP `insert_facts` tool give the same errors.

A [schema](schema.md), passed to the graph or to one insert, guides extraction
and checks what you write.

`replace_source=True` with a `source_id` (TypeScript `{ replace_source: true }`,
CLI `insert facts --replace-source`, MCP `insert_facts` with
`replace_source: true`) makes the facts the new content of that source, as
[Replacing a source](#replacing-a-source) does for text: every current relation
that only earlier inserts of the source stated, and that these facts do not
state, is retired, and the result's `source_diff` lists what was kept, added, and
retired. Use it to import the same export again, such as a CRM dump, and retire
what was deleted there. Other facts are a new version of the source, as another
text is, and the same facts in any order are the same version. A relation you also wrote by hand is retired with it,
unless it has [evidence](#replacing-a-source) from you or from another source.

### Batch size

One `insert.facts` call per row is slow, since each call runs its own
transaction and reference checks. Start with batches of about 100 entities and
their relations. On SQLite on a laptop, writing new entities ran at:

| Batch size | Entities per second |
|-----------:|--------------------:|
| 1 | 199 |
| 100 | 2,311 |
| 1,000 | 1,782 |

Kuzu gave 58, 1,950, and 2,514. Server stores add a round trip per call, so one
row per call costs more there. A batch whose rows name each other must be in one
call, or the later rows must come after the earlier ones are written.

`progress` (TypeScript `{ progress }`) is called as `progress(done, total)` after
the entities, relations, preferences, and decisions of a call are each written,
counting the facts written. On a transactional store a later failure in the
same call still rolls them back.

`selfgraph insert facts --jsonl FILE` reads one facts object per line and writes
`--batch-size` lines per call, 100 by default, without reading the whole file
first. A line that cannot be read or a failed batch stops the run, the batches
before it stay written, and a note names the last line that was. A row number in an error, such as
`relations[3]`, counts within the batch. `--replace-source` cannot be used with
`--jsonl`, since each batch would retire what the batches before it wrote.

### Facts with their text

An agent with no `llm` configured can extract the facts itself. Pass them with
the text in one call:

```python
text = "Jane Doe works at Acme."
facts = {
    "entities": [{"type": "Person", "name": "Jane Doe"}, {"type": "Company", "name": "Acme"}],
    "relations": [{"from_entity": "person:jane-doe", "type": "WORKS_AT", "to_entity": "company:acme"}],
}
result = await graph.insert.text(text, source_id="note", facts=facts)
```

Nothing is extracted, so `result.tiers` has no `extraction` entry. The text is
stored as the source, so [retrieval](retrieval.md) returns its passages with
citations, and `replace_source` retires what only older versions stated. With
a text the source held before, current or replaced, `replace_source` takes the
facts as the source's whole content: what they no longer state is retired, with
a `fact_retired_by_source` warning, though the version is the stored one. The facts are checked as `insert.facts` checks them: in `strict`
schema mode a fact outside the schema is rejected rather than dropped.
`instructions` and `prompts` guide extraction, so passing them with `facts`
raises `invalid_argument` on the `facts` field. The CLI takes `insert text TEXT
--facts FILE`, and the MCP `insert_text` tool takes `facts`.

To keep each write small, a version's facts can go over several calls with the
same text. Pass `replace_source=True` with `restate=False` on the last call
only: it retires what older versions stated and keeps what the earlier calls of
this version wrote, so their relations get no extra versions. Without
`restate=False`, that last call restates the source and retires what the earlier
calls wrote. Leave `restate` on when a call restates a whole source, or the facts
it drops stay current. `restate=False` without `replace_source` and `facts`
raises `invalid_argument` on the `restate` field. The CLI takes `--no-restate`,
and the MCP `insert_text` tool takes `restate`.

```python
parts = [{"entities": facts["entities"]}, {"relations": facts["relations"]}]
for i, part in enumerate(parts):
    last = i == len(parts) - 1
    await graph.insert.text(text, source_id="trial", facts=part, replace_source=last, restate=not last)
```

Relation evidence that names no `source_id` cites the call's `source_id`, in
`insert.text` and `insert.facts`, so `{"quote": "..."}` is enough. In
`insert.text`, a quote that cites the text must be in it: case and whitespace
may differ, and the stored quote and offsets are taken from the text. A quote
the text does not hold is dropped, the relation is kept, and the insert returns
a [`quote_not_in_source`](errors.md#quote_not_in_source) warning.

### Extracting without writing

`insert.extract` runs the graph's extraction, with its LLM, prompts,
instructions, and schema, on one text and writes nothing. It returns the facts
`insert.text` would have stored, which you can cache as JSON and pass back
with `facts`. This lets many texts be extracted at once while one writer stores
them:

```python
import asyncio

docs = {"note-1": "Jane Doe works at Acme.", "note-2": "Bob Diaz works at Globex."}
facts = await asyncio.gather(*(graph.insert.extract(text, source_id=sid) for sid, text in docs.items()))
for (sid, text), found in zip(docs.items(), facts):
    await graph.insert.text(text, source_id=sid, facts=found)
```

```typescript
const docs: Array<[string, string]> = [
  ["note-1", "Jane Doe works at Acme."],
  ["note-2", "Bob Diaz works at Globex."],
];
const facts = await Promise.all(docs.map(([sid, text]) => graph.insert.extract(text, { source_id: sid })));
for (const [i, [sid, text]] of docs.entries()) {
  await graph.insert.text(text, { source_id: sid, facts: facts[i] });
}
```

`insert.extract` takes `source_id`, `instructions`, `prompts`, `schema`,
`chunking`, `chunk_size`, `chunk_overlap`, and `redact`, as `insert.text` does.
Pass the same text, `source_id`, `chunking`, `chunk_size`, and `chunk_overlap`
to `insert.text`, since extracted evidence cites the chunks of that source
version. A failed chunk is logged at WARNING and its
facts are missing, and a failure of every call raises `ExtractionError`, as in
[When extraction fails](#when-extraction-fails).

A fact held by the [quote check](#checking-facts-against-a-quote) is missing too.

The facts carry the `extraction_fingerprint` of the settings that produced them,
or `None` when a chunk failed. When `insert.text` stores them and the
fingerprint matches its own extraction settings, the version records it as if
`insert.text` had extracted the text, so a later `insert.text` or `sync` of the
same text is unchanged and makes no LLM calls. Facts extracted with other
settings, such as call `instructions`, or with a failed chunk, are stored with
no fingerprint, and the next `insert.text` or `sync` of the text extracts it
again.

### Saving a text before its facts

`insert.text` returns when the facts are written, and most of its time goes into
them. With `facts="later"` it saves the text and its passages and returns, so
`search` and `retrieve` find the text at once:

```python
for source_id, text in docs.items():
    await graph.insert.text(text, source_id=source_id, facts="later")

for source in await graph.insert.waiting():
    print(source.source_id, source.state, source.since, source.error)
```

```typescript
for (const [source_id, text] of docs) {
  await graph.insert.text(text, { source_id, facts: "later" });
}
for (const source of await graph.insert.waiting()) {
  console.log(source.source_id, source.state, source.since, source.error);
}
```

- `insert.waiting` lists the sources that have no facts yet, in the order they
  were saved. The list is stored with the texts, so a process that stops loses
  nothing.
- Inserting or syncing the same text again extracts it as usual and ends the
  wait.
- With `replace_source`, the facts of the old text are retired at once, together
  with the text. The source has no facts until the new ones are written, but
  the graph never states what the text no longer says.
- Saving a text that already has its facts, or already waits, writes nothing
  unless `force` is set or `metadata` or `event_time` differ. Facts given with the
  text count, but a text inserted with empty `facts` or `extraction="off"` waits,
  and so does a source that has only facts from `insert.facts`.
- Saving a text again after `sources.retire`, or after another text replaced it,
  makes it current again, and it waits for its facts.
- The settings of the graph that extracts the text later apply, so the graph
  that saves needs no LLM. `instructions`, `prompts`, `schema`, `schema_mode`,
  `resolver`, `contradiction`, `extraction`, and `restate` cannot be combined
  with `facts="later"`.

An older version of SelfGraph can read and write a graph with waiting sources.
It finds their texts, and extracts one when it inserts the same text. To go back
to an older version, insert what waits first, or leave it: a source that waits is
a stored text without facts. The feature adds no table, index, or label.

### References to entities not yet inserted

Every entity a relation, preference, or decision names must be in the facts or
already in the graph, and every decision step must name a relation in the facts or
the graph. Otherwise the whole batch fails with `unknown_reference` and nothing is
written. The message lists each missing reference with its row, such as
`relations[1].to_entity='person:bob'`, up to 20, and counts the rest. When facts arrive
from several sources, one source often names an entity that another describes
later. Pass `placeholders=True` (TypeScript `{ placeholders: true }`, CLI
`insert facts --placeholders`, MCP `insert_facts` with `placeholders: true`) to
store a placeholder for each such reference instead. It applies to that call
only; there is no graph-level default.

```python
result = await graph.insert.facts(
    {
        "entities": [{"type": "Company", "name": "Acme"}],
        "relations": [{"from_entity": "person:jane-doe", "type": "WORKS_AT", "to_entity": "company:acme"}],
    },
    placeholders=True,
)
result.warnings[0].code  # "placeholder_created"
```

A placeholder is an ordinary entity with the referenced id and
`placeholder: true`. It has no evidence, aliases, external ids, or properties, and
a `source_count` of 0. Its type and name are read from the id: the type is the
part before the colon and the name is the rest with hyphens read as spaces, so
`person:jane-doe` holds type `person` and name `jane doe`. When the name part is
only hyphens, it is kept as written. A reference that no entity could have, such
as one without a colon or with a reserved prefix like `relation:`, still fails,
with `cannot create a placeholder for entity ...`.

The insert result reports each placeholder it stores with a `placeholder_created`
warning and leaves it out of `entities`. Inserting the same facts again finds the
placeholder in the graph, so it stores nothing and warns nothing.

When a later `insert.facts`, `insert.text`, or `entities.create` supplies an
entity with that id, the placeholder becomes it: the type, name, aliases, external
ids, and properties come from the new input, the mark is cleared, and the
relations, preferences, and decisions that named it stay as they are. Entity
resolution never offers a placeholder as a merge candidate, since its name is read
from the id. An entity with another id, however close its name, stays a separate
entity and the placeholder stays unresolved. `entities.update` keeps the mark.

`relations.create(..., placeholders=True)` does the same for its two endpoints and
logs `placeholder_created` on the `selfgraph` logger. Use `insert.facts` for
preferences and decisions.

To see what is still unresolved, list placeholders with
`entities.list(placeholder=True)` (CLI `entity list --placeholder`), or read the
`unresolved_placeholder` issue in [`graph.readiness()`](trust.md#readiness).
Retrieval names a placeholder by its id in context lines and gives it no entity
line of its own, and `check_answerable` does not match question terms against it.

### Relative times

Every time argument (`event_time`, `as_of`, `known_at`, `valid_from`, `valid_to`,
`since`, `until`, `now`, `older_than`) also takes a relative time: a positive whole number followed by
`m` (minutes), `h` (hours), `d` (days), or `w` (weeks), read as that long before
now in UTC. `7d` is seven days ago and `90m` is ninety minutes ago.

The number is ASCII digits with no sign, space, or fraction, and the unit is
lowercase, so `0d`, `-1d`, `7 d`, `7D`, and `1.5d` are rejected. There are no
calendar units such as months or years and no natural language. Anything else
that is not ISO 8601 raises `ValidationError` with code `invalid_argument`.

One call reads all its relative times against the same now, so
`graph.diff("7d", "1d")` covers exactly six days. Later diff pages read a
relative `since` or `until` from the cursor ([pages](diffs.md#pages)). The `event_time` inside
facts, schema `datetime` properties, and extracted times take ISO 8601 only.

## Chat memory

Store each chat message as its own source, with a `source_id` that names the
conversation and the turn, so `retrieve` can quote the message behind a fact
and `source_ids` can narrow a read to one conversation.

**Who "I" is.** A message says "I", and the graph needs a name. With an LLM,
tell extraction who is speaking:

```python
await graph.insert.text(
    "I moved to Lisbon last spring.",
    source_id="chat-1:turn-1",
    instructions={"entities": "The speaker, I, is Ann (person:ann). Write facts about I as facts about Ann."},
)
```

Without an LLM, pass the facts with the message, naming the speaker:

```python
facts = {
    "entities": [{"type": "Person", "name": "Ann"}, {"type": "City", "name": "Lisbon"}],
    "relations": [{"from_entity": "person:ann", "type": "LIVES_IN", "to_entity": "city:lisbon"}],
}
await graph.insert.text("I moved to Lisbon last spring.", source_id="chat-1:turn-1", facts=facts)
```

`retrieve(entity_ids=["person:ann"])` then quotes "I moved to Lisbon last
spring." with the `LIVES_IN` fact, though the message never says "Ann".

**Facts that replace each other.** By default every fact stays current. When
Ann later says "I live in Porto now", both `LIVES_IN` relations stay current
and `conflicts` is empty, since nothing says a person has one home. Say so in
the schema with `max_count`, and let the newer fact retire the older with
`contradiction="supersede"`:

```python
schema = {
    "entities": [{"name": "Person"}, {"name": "City"}],
    "relations": [{"type": "LIVES_IN", "from": {"types": ["Person"], "max_count": 1}, "to": {"types": ["City"]}}],
}
graph = SelfGraph(store=store, schema=schema, contradiction="supersede")
```

The Porto message now retires the Lisbon relation with a
[`relation_superseded`](errors.md#relation_superseded) warning, and `retrieve`
shows only `Ann -[LIVES_IN]-> Porto`. The Lisbon version stays in history, so
`as_of` still reads it. With `contradiction="warn"`, both stay current and
`conflicts` lists them for the model to weigh. See
[contradictions](schema.md#contradictions).

## Property values

Properties and metadata hold JSON values.

- Keys in `properties`, `set_properties`, and `metadata` cannot be empty or
  whitespace (`properties keys cannot be empty or whitespace`).
- An integer outside +/-(2^53 - 1) raises `ValidationError` ("store it as a
  string"). Whole-number floats outside that range, such as `1e16` or `1e21`,
  are rejected the same way.
- A whole-number float within that range, such as `2.0`, is stored and read
  back as the integer `2`, since TypeScript cannot tell the two apart. `-0.0`
  and every other float stay floats.
- A `datetime` (`Date` in TypeScript) is rejected. Store ISO 8601 text.
- A `None` (`null`) value removes that key from a stored entity, relation, or
  preference. It is never stored on a new one. This holds only for the top-level
  keys of `properties`: a `None` inside a nested object is stored as written.

## Chunking

Text is split into chunks of up to 512 tokens with a 64-token overlap. Without
`tiktoken`, a token is about four characters and chunks are cut on whitespace.

| Function | Python | TypeScript |
|----------|--------|------------|
| Split text | `chunk_text(text, max_tokens=, overlap_tokens=)` from `selfgraph.extraction` | `chunkText` |
| Split markdown | `chunk_markdown(text, max_tokens=, overlap_tokens=)` from `selfgraph.extraction` | `chunkMarkdown` |
| Count tokens | `count_tokens(text)` from `selfgraph.extraction.chunking` | `countTokens` |

`max_tokens` must be at least 1, and `overlap_tokens` from 0 to `max_tokens - 1`,
or `chunk_text` raises `ValidationError`. Without `overlap_tokens` the overlap is
`min(64, max_tokens // 4)`, so a small `max_tokens` works on its own.
Both SDKs tokenize U+0085 (NEL) and U+FEFF (byte order mark) as spaces, because
the regex engines behind tiktoken and `js-tiktoken` disagree on whether they are
whitespace. Counts and chunk offsets then match, and chunk text keeps the original
characters.
`count_tokens` uses the tokenizer when installed and estimates otherwise.
In Python, tiktoken downloads `cl100k_base` on first use. When that load fails,
for example with no network, SelfGraph logs one warning on the `selfgraph` logger
and estimates for the rest of the process. Set `TIKTOKEN_CACHE_DIR` to a directory
holding the cached encoding to run offline. The TypeScript SDK reads the encoding
bundled with `js-tiktoken`, so it needs no network.

### Markdown

`insert.text(text, chunking="markdown")` and `insert.sync(sources, chunking="markdown")`
(`{ chunking: "markdown" }` in TypeScript, `--chunking markdown` on `insert text`
and `sync`, `chunking` on the MCP `insert_text` and `sync_folder` tools) chunk the text with
`chunk_markdown`:

- **Sections.** The text splits on ATX headings, `#` to `######`, outside fenced
  code blocks. A section runs from its heading line to the next heading.
- **Sizes.** Each section is chunked as `chunk_text` chunks text, so no chunk
  spans two sections. A section with nothing under its heading gets no chunk.
- **Pipe tables.** When a table spans chunks, each continuation repeats the header
  and separator in its text. These rows count toward the token budget. Offsets
  point to the original source span, excluding any repeated prefix. If there is
  no room for both the header and body text, ordinary chunking applies.
- **`section`.** Each chunk carries its heading path joined with ` > `, such as
  `Guide > Install`, and `""` before the first heading. Emphasis, link, and code
  marks are dropped from each heading. The Chunk node stores it.
- **Retrieval.** A passage with a section starts with one
  `SOURCE | [section: Guide > Install]` line, and the section's words count
  toward the passage's rank. With `numbered`, the line carries the passage's
  number and starts its evidence `text`.
- **LLM.** Extraction sends the same chunks, so each relation's `chunk_id`
  names a stored chunk.

The default `"tokens"` writes the same chunks, ids, and offsets as before, with no
`section`. Any other value raises `ValidationError` on `chunking`. Chunk ids hang
off the content-addressed version, so syncing or inserting the same text again
with the other chunking overwrites chunks by index and leaves any extra ones. Give
it another `source_id` instead.

### Chunk size

`insert.text` and `insert.sync` take `chunk_size` and `chunk_overlap`
(`chunk_size` and `chunk_overlap` in TypeScript too, `--chunk-size` and
`--chunk-overlap` on `insert text` and `sync`). They follow the rules of
`max_tokens` and `overlap_tokens` above, and a value out of range raises
`ValidationError` naming the option. They apply to the stored chunks and to the
chunks LLM extraction sends, with either `chunking`.

At the default sizes the version id is the digest of the text alone, as before.
Any other size adds the size and overlap to it, so the same text chunked another
way is a version of its own, with its own chunks, and both sizes are part of the
extraction settings that decide whether [the same text](#inserting-the-same-text-again)
is extracted again. Inserting a source at a new size without `replace_source`
keeps the version at the old size current next to the new one, and retrieval sees
both. With `replace_source=True` the new version retires the old one, as any new
text would. `insert.sync` always replaces, so a sync at a new size extracts every
source again and leaves one current version each.

## Unknown keys

Facts and their items, a schema, `instructions`, and `prompts` reject any key
they do not define. The `ValidationError` names the key, where it is, and the
closest valid key (see [Errors](errors.md#messages)):

```text
unknown key 'nmae' in facts.entities[0]; did you mean 'name'?
```

Triple names from other tools get the matching key: `subject`, `predicate`, and
`object` on a relation suggest `from_entity`, `type`, and `to_entity`.

Use `graph.insert.text(text)` to extract and upsert text and
`graph.insert.facts(facts)` for idempotent ready-fact upserts in either SDK.
`graph.content` is the same object as `graph.insert`, and `upsert_text` and
`upsert_facts` (`upsertText` and `upsertFacts` in TypeScript) are aliases of `text` and `facts`, so
`graph.content.upsert_text(text)` runs `graph.insert.text(text)`.
The CLI uses `selfgraph upsert text` and `selfgraph upsert facts`, with `insert`
as a compatibility alias. MCP serves `insert_text` and `insert_facts` in every
[tool profile](mcp.md#tool-profiles), and their aliases `upsert_text` and
`upsert_facts` only with `--tools all`.

`create` fails when the id exists. Entity creation fills a placeholder, and
relation creation reasserts a retired relation as a new version. Use the facts
upsert path for retryable writes with deterministic ids.
