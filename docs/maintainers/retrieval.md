# Retrieval internals

Scoring, ordering, and cost details for maintaining retrieval across the SDKs.
See the [retrieval reference](../retrieval.md#how-it-works) for API behavior.

## Scoring and assembly

1. **Seed.** The query is split into Unicode words, NFC-normalized and
   casefolded, with stopwords and possessive or contraction endings dropped,
   then the combining accents U+0300 to U+036F on Latin letters dropped, so
   `cafe` matches `Café` while `thé` is not the stopword `the`, and Cyrillic `й`
   and `ё` stay distinct from `и` and `е`. A run of
   Chinese, Japanese, or Korean characters becomes its overlapping character
   pairs, so `火箭` matches inside `他们生产火箭`; a lone character stays whole.
   Entity and passage text split the same way. `check_answerable` drops the same
   accents but keeps such runs whole, and entity resolution and `entities.find`
   keep accents.
   Every entity is scored with BM25 plus a grep boost: a term that is a substring of the entity's text adds to its score.
   BM25 uses `k1=0.5` and `b=0.65` for entities, and `k1=1.6` and `b=0.8` for
   passages, where a word that comes back says more about the topic. It rounds
   every score to nine decimal places so
   Python and TypeScript select and report identical values, and ignores a plain
   plural ending, the same way `check_answerable` does, so
   `engineers` seeds an `Engineer` and `payments` seeds `Payment API`. A final
   `s` always reads as a plural, so `Hans` also matches `Han`. ASCII
   terms need three or more characters for the boost; other scripts count at any
   length. The score is divided by the log of the entity's distinct sources, so a
   generic entity does not crowd out a specific one. Ties go to the higher
   [decay](../maintenance.md#decay) `relevance`, then the lower id. A one-character
   word, stopwords included, also seeds an entity whose whole name equals it,
   ignoring case. Unless the read is `as_of` a time, a scored entity whose
   evidence all comes from replaced source versions and that no current
   relation names is dropped. The top `k` entities become seeds. When fewer
   than `k` seed, a preference whose key, or a decision whose title, summary, or
   rationale holds a query stem adds its subject and value, or its actor,
   outcome, and alternatives, scored by the stems it holds, until `k` seed. A stem
   that more than `k` of these records hold is too common and is not counted while
   another stem matches a record, and at most `k` less the entity seeds records
   are used. Such a decision is also
   collected, even when it names no entity. When the query spells no seed's name
   or alias, and no seed matches a query word outside them, the relation types
   it names then seed both ends of their relations, one relation of each type in
   turn by id, up to 10 entities and `k` in all. A type is named when the query
   holds every word of it or of an alias (or, from the `synonyms` tier, of a
   synonym) and the graph stores a relation of it. With no other seed, a type
   whose name holds every query word counts too, so `owner` finds
   `HAS_BILLING_OWNER`. When the query holds words outside the types it names
   (`where`, `whom`, and `whose` aside) and no seed matches them, it seeds only
   if it writes one of those types as stored, case and underscores included, so
   `who owns payments` seeds nothing with no payments entity while
   `What WORKS_AT relationships are recorded?` still seeds. Beside other seeds they are weak and break no ties in the
   context.
2. **Traverse.** Current relations are walked in BFS or DFS order up to `depth`
   hops. This collects up to `max_nodes` entities and the relations among them.
   An entity's relations whose type shares a stem with a query word are
   queued first, so a hub's other relations never crowd them out of
   `max_nodes`.
   With `ppr`, BFS collects up to four times `max_nodes` candidates (at most
   5000). Personalized PageRank then ranks them, restarting at the seeds in
   proportion to their scores and weighting edges by their sources. The top
   `max_nodes` are kept.
3. **Assemble.** Passages, relations, preferences, decisions, and entities are
   written nearest or highest-ranked first. A decision is as near as the
   nearest of its actor, outcome, alternatives, and step endpoints, ties going
   to those not reversed, then to the lower id. With a query, every quotable
   chunk of the namespace is scored, as `search` scores passages: a chunk ranks
   by BM25 over its text and section, ignoring a plain plural ending and
   splitting code words, then by the chunk id. The filler words of a question,
   such as `i`, `my`, and `find`, count a quarter of their weight in a passage
   score. With `entity_ids`, only the
   names, ties going to the source of the nearest one. Passages that share the same section and text count
   once in the corpus; the same text under a different section counts separately.
   A passage score also adds a phrase bonus: for each pair of query words next
   to each other in the query that are also next to each other in the passage,
   in the same order and with stopwords skipped, it adds the mean BM25 weight of
   the two words. Pairs stay inside one sentence or line, and the section and
   the text are read apart. A camelCase word counts as its parts where it
   stands, so `apiKey rotation` holds `api key` and `key rotation`. A pair counts once, however often the passage repeats it. So a
   short passage that holds the query as a phrase ranks above a long one that
   repeats the words apart. Entity seeding and the `lexical` rerank tier do not
   add this bonus.
   A query's camelCase words also count as their parts for passage scores, as
   `search` reads them.
   With a query, the best 40 passages are considered.
   The first three of these stay first. Then the names in the best eight (runs
   of capitalized words, as extraction without an LLM reads them, at most 30 per
   passage) are looked up in the other chunks. A name that 2 to 60 chunks hold
   links them, a rarer one more strongly, the score of the passage it starts
   from counts half, and two linked chunks come for each one of
   the rest of the ranking. So an answer spread over two sources is found even
   when the second shares no word with the query. A name made only of query
   words links nothing, and text without capital letters has no links.
   The three best stay first even when they share a source. After them, a
   source's first passage goes before any source's second. At most `max_passages`
   (40) are kept. They take 60% of the budget, and what the graph records leave of the other
   40%, counted again in the rendered format when that is over the budget. A
   `RELATED_TO` relation with no properties, certification, or conflict only
   repeats that a text names two things together, so it leaves its space to the
   passages and comes after the other relations, preferences, and decisions, and
   with `rerank` after the entities too. An entity line with only a name and type
   leaves its space as well, unless `rerank` orders the records.
   A superseded chunk, whose facts were all retired by the time read, is taken
   only when too few others are left; another copy of its text that is not
   superseded stands for it. After the
   rerank tier and diversity, superseded chunks move behind the other passages
   and reversed decisions behind the others at the same distance, and neither
   counts as a repeat that moves another record down.
   With a query, a passage of more than 100 tokens that comes after the first
   30% of the budget is cut to its best run of whole sentences: up to 80 tokens,
   or one longer sentence, with the most weight of distinct query stems, the
   first run on a tie. Its offsets are counted back from the end of the chunk,
   as a chunk that continues a table starts with a header row its offsets leave
   out.
   The context never exceeds `budget_tokens`.
   The first relation, preference, decision, or entity line that does not fit
   ends the context, so a farther line never takes the place of a nearer one.
   When even the first line does not fit, it is cut to the longest prefix that
   fits. The budget trims only the context. The subgraph is bounded by
   `max_nodes`, which also caps the decisions collected only through an
   entity. Among relations equally close to the query (the same nearer
   and farther end distance), those of the best-ranked seed come first, then
   certified ones, then sourced ones, then those whose type shares a stem with
   a query word, then the newest.

**Cost.** Seeding scores every entity, with no cap. The first query reads every
entity once and keeps each one's folded text, token count, and stem counts on the
graph object (the seed index), so later queries score from memory without reading
or tokenizing entities. Every write through the SDK stores a new random token in one
of 16 `WriteGeneration` nodes of the namespace, picked at random so concurrent
writers rarely touch the same node, in the write's transaction (Kuzu keeps them in
a `WriteGeneration` table as `UUID`s, since an update of one row makes it rewrite
every document of the node table, and it never frees a replaced string); an auto-commit store
(SQLite, Kuzu, FalkorDB, HydraDB) also stores one before the write, so a write cut
off partway still changes the tokens. Each query reads those nodes: a change, from
this process or another one, rebuilds the index. A namespace with no token (written
only before this version, or dropped) is not indexed. `drop_namespace` deletes the
tokens. A write through this graph object, or a raw `run_cypher` call, also
drops it. The scores, corpus statistics (document count, average length, and
document frequencies over every entity, or every entity `types` keeps), and
rounding are the same as a full scan's. An `as_of` read, a store with
`seed_candidates`, and a namespace of more than 200,000 entities skip the index:
they read entities in id-ordered pages twice per query, once for the BM25 corpus
statistics and once to score, and keep only the best `k` in memory. A raw Cypher
write from another process does not change the token, so a graph that already holds
the index keeps it until the next SDK write. Scoring from the index still grows
linearly with the graph, but costs far less than reading and tokenizing it.
With a query, passages read every quotable source version and its chunks once, a
page of versions at a time, and score them from their word counts, so that cost
grows linearly with the stored text. `SQLiteStore` reads the query's words and
the linked names' words from its word index instead, without `as_of` or
`source_ids`. With `entity_ids`, the chunks of every source behind the collected
entities and facts are read, a batch of source versions per query. The evidence
of the best `max_passages` passages, and every version of the facts it backs that
the walk did not collect, are read to find the superseded ones; more passages are
judged only while too few are current.

**Seeding limits.**

- It does not fold diacritics: `Zoe` misses `Zoë`.
- A query of only stopwords finds no seeds.
- Any query word of three or more letters that is a substring of a name seeds it:
  `Dan works` seeds `Carol Danvers`.
- Relation types do not seed when other matches already fill `k`, on a store with
  `seed_candidates`, or in a namespace with no seed index, where listing the types
  would read every relation. Elsewhere the types are listed once and kept until the
  next write. An `as_of` read lists those of every relation version, then drops each
  type the query names that has no relation at that time.
