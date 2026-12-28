# Agent benchmark

This benchmark asks whether SelfGraph helps an agent answer questions. It runs
the same model on the same questions under three conditions:

| Condition | Tools |
|-----------|-------|
| `baseline` | `list_documents` (100 per page, with `total` and `next_offset`), `read_document`, and `search_documents` (plain text or regex search over lines). |
| `graph` | The same document tools, plus every read-only tool of the SelfGraph MCP server, over the hand-written gold graph `data/facts.json`. |
| `extracted` | The same tools as `graph`, over a graph SelfGraph extracts from the documents itself with an LLM. |

`graph` is the gold-graph upper bound: its facts were written by hand with every
conflict already resolved, so it shows what the graph tools are worth when the
graph is perfect, not what SelfGraph builds. `extracted` is the realistic
condition: it measures SelfGraph's own ingestion and the tools together. The gap
between the two is the cost of extraction errors.

Every question runs `--repeats` times (3 by default) under each condition. The
benchmark reports accuracy with a 95% interval, accuracy per question kind, a
paired comparison with `baseline`, wall time, tokens, cost, and tool calls.

The graph tools come from the MCP server itself (`src/selfgraph/mcp/server.py`):
the benchmark builds it in process with `build_server()`, keeps every tool
annotated read-only, and calls them through the server, so arguments are checked
and errors come back as an MCP client sees them. A read-only tool added to the
server shows up here with no change to the benchmark. Write tools are left out
so an agent cannot change the graph between questions. Tools named in
`STATEFUL_TOOLS` in `harness.py` (`use_namespace`) are left out too, even when
annotated read-only, since they change what later calls read. The `graph` and
`extracted` prompts add the server's own instructions to the shared system
prompt.

## Running it

```bash
pip install -e ".[llm,kuzu,mcp]"
export <PROVIDER>_API_KEY=...
python benchmarks/agent/run.py --model provider/model --judge provider/other-model --audit 30
```

That is the recommended full run: all three conditions, 3 repeats, the default
200 distractor documents, a judge from another model family, and 30 runs to
grade by hand. Run it with `--estimate` first.

| Flag | Default | Effect |
|------|---------|--------|
| `--model` | required | The agent model, in litellm form (`provider/model`). |
| `--judge` | `--model` | The judge model, in the same form. Use a different model; see Scoring. |
| `--conditions` | `baseline,graph,extracted` | Which conditions to run. |
| `--questions N` | all | Run the first N questions. |
| `--repeats N` | 3 | Run every question N times per condition. |
| `--distractors N` | 200 | Add N generated documents about other companies; 0 gives the original 31. |
| `--audit N` | off | Write N judged runs, drawn at random, to grade by hand. |
| `--price IN,OUT` | litellm's cost data | USD per million input and output tokens for `--model`. |
| `--judge-price IN,OUT` | `--price` for the same model, else litellm's cost data | The same for `--judge`. |
| `--extract-model` | `--model` | The model SelfGraph extracts the `extracted` graph with, in the same form. |
| `--extract-price IN,OUT` | `--price` for the same model, else litellm's cost data | The same for `--extract-model`. |
| `--estimate` | off | Print the cost estimate and stop, with no model call. |
| `--results` | `benchmarks/agent/results` | Where the JSON goes. |

The run stops before any model call if litellm, Kuzu, or the MCP package is
missing, or if litellm finds no API key for the agent or judge model. It is
not run in CI, since it needs a paid model.

Each graph is a fresh embedded Kuzu database in a temporary folder with
`data/schema.json` and `contradiction="supersede"`, so a later team or account
change retires the earlier one. The `graph` condition fills it from
`data/facts.json` with `insert_facts`. The `extracted` condition sends each
document, oldest first, to the server's `upsert_text` with `source_id` set to
the document id and `event_time` to its `Date:` line, using `--extract-model`.
Documents go one at a time so a later fact supersedes an earlier one in date
order.

The MCP server holds one graph per process (`configure` and `close` act on a
module-wide graph), so the conditions run in phases: `extracted` first
(extract, ask, close), so an extraction failure stops the run before any agent
call, then the others in `--conditions` order, `graph` as build, ask, close.
The results file still lists runs in `--conditions` order. Questions within a
phase still run concurrently. Wall time is comparable between conditions, but
the phases do not share a rate limit window.

### Extraction fidelity

After extraction the benchmark compares the extracted graph with
`data/facts.json`. An extracted entity matches a gold one when a normalized name
or alias of one equals a normalized name or alias of the other. Entity recall
is the share of gold entities matched. Relations compare as (from, type, to)
triples mapped through those matches, retired relations included: precision is
the share of distinct extracted triples that are gold, and recall the share of
gold triples extracted. A triple with an endpoint that matches no gold entity
counts against precision. The report also gives extraction seconds and the
number of insert warnings. SelfGraph does not return LLM token usage from
`upsert_text`, so extraction tokens and cost are not measured; the cost
estimate below has an `extract` row instead.

## Cost estimate

Every run first prints an estimate per condition and for the judge, then starts.
Use `--estimate` to see it without running. The estimate counts about four
characters per token over the system prompt, the tool specs, the questions, and
the average document, and assumes five model calls per run, each resending
the conversation so far. It grows linearly with `--repeats`. The `extract` row
assumes four LLM calls per document (entities, relations, preferences, and
decisions), each with about 1,000 tokens of prompt and schema plus the document,
and 300 output tokens.

Distractors raise the cost. Extraction grows linearly with the documents: the
default 231 documents cost about seven times the 31 of `--distractors 0`. The
agent rows of the estimate barely move, since they assume an average document,
but real runs cost more: list pages and search hits fill up toward the tool
output limit, and an agent takes more steps to find the right documents. Expect
the agent conditions to cost noticeably more than the estimate with
distractors on, and compare runs only at the same `--distractors`. Treat it as an order of magnitude. Prices come from
`--price` and `--judge-price`, or from litellm's own cost data for the model;
a row with no price shows `n/a`.

## Scoring

Each answer is graded by the judge model with a fixed rubric (`JUDGE_PROMPT` in
`scoring.py`): `correct`, `partial`, or `wrong` against the gold answer. For a
question the documents cannot answer, an answer is correct only if it says it
could not find the information. A run that times out, hits the step limit, or
fails gives no answer and counts as `wrong`. A judge reply with no valid verdict
counts as `unscored`. Accuracy is `correct / runs`.

The runs of one question are not independent samples of the benchmark, so the
95% interval comes from a bootstrap that resamples questions, not runs: it draws
the questions with replacement 2,000 times with a fixed seed and takes the 2.5th
and 97.5th percentiles of the accuracy. With about 40 questions the interval is
wide; read a gap between conditions as real only when the paired interval below
leaves out zero.

The paired comparison scores each question by its mean over its runs (correct
1, partial 0.5, wrong 0) and counts the questions where a condition does better,
worse, or the same as `baseline`. The accuracy difference is the mean of the
per question differences in accuracy, with a bootstrap interval over the same
paired questions.

### Judge choice and audit

The judge defaults to the agent model, which then grades its own answers. The
run allows it but prints a warning, since a model can favour answers in its own
style. Pass `--judge` with a model from a different provider or family.

`--audit N` writes `<timestamp>-audit.md` next to the results JSON with N runs
the judge graded, drawn with a fixed seed: the question, the gold answer, the
answer, the judge verdict and reason, and an empty human verdict column. Fill in
the human column by the rubric, then report the agreement as the share of rows
where the human and the judge give the same verdict, with the count (for example
`27 of 30, 90%`), and list every row where they differ. 30 rows is a reasonable
minimum; agreement below about 85% means the accuracy numbers need a better
judge or rubric before anyone reads them.

## Output

The run prints a markdown table of totals per condition with the accuracy
interval, a table of accuracy per question kind, the paired comparison with
`baseline`, and one line each for the judge's usage and each graph build, with
the fidelity scores for the extracted one. It writes
`results/<timestamp>.json` with the options, the gold graph build (`graph`:
counts, warnings, seconds, tool names), the extracted graph build (`extracted`:
the same plus `fidelity`), one record per run (attempt number, answer,
verdict, judge reason, wall seconds, model calls, tokens, cost, failure, and
every tool call with its arguments, status, and seconds), the totals per
condition (`summary`, with `accuracy_ci` and `kinds`), and the paired comparison
(`paired`). Cost covers the calls with a known
price; the table marks it `(partial)` when some call had none. Judge tokens and
cost are reported apart from the conditions.

## Dataset

Everything in `data/` describes Velloran, a fictional company, and
`distractors.py` invents other fictional companies. Any resemblance to a real
company or person is unintended.

| File | Content |
|------|---------|
| `docs/*.md` | 31 short documents: meeting notes, emails, wiki pages, and chat logs from January to August 2025. Each starts with a `# Title` and a `Date:` line. |
| `facts.json` | The gold graph as `insert.facts` input: 38 entities, 89 relations, and 4 decisions, each relation tied to its document and dated when it took effect. |
| `schema.json` | Entity and relation types; `max_count` marks the relations that change over time. |
| `questions.json` | 38 questions with gold answers. |

The documents include facts that change (a person moves team, a team gets a new
lead, an account changes hands, a decision is reversed), sources that disagree
(an email names the wrong owner of a system, a renewal date is corrected), and
aliases (`AGW`, `the bus`, `Tomek`).

The questions cover seven kinds: `lookup`, `multi_hop` (2 to 4 hops),
`connection`, `impact` (what depends on or is affected by something),
`temporal`, `aggregation`, and `unanswerable`.

The 31 documents total about 11 KB, small enough that the baseline agent can
read every one, so on their own they cannot show a graph helping with
retrieval. `distractors.py` adds more: a seeded generator (the same output for
the same seed and count) writes documents about other fictional companies in the
same group, ten per company, in the same formats and date range: an org chart, a
service catalog, a project kickoff, account notes, two incident reports, a team
chat where someone changes team, an account handover, a new team lead, and a
project pilot. It writes their gold facts with them, so some facts change over
time just as Velloran's do. The default 200 documents add about 62 KB, 20
companies, about 460 entities, and 1,100 relations, more than an agent can read
within its 12 steps.

Distractors reach every condition the same way: their text goes into the
document tools and into the `extracted` graph's extraction, and their facts into
the `graph` gold facts (and so into the fidelity scores). Each title names its
company, and with distractors on, the system prompt adds that a question is
about Velloran unless it names another company, so a question such as "List
every incident" keeps its gold answer.

The generator keeps the questions' gold answers intact. No distractor name
shares or nearly shares a word with a Velloran name or alias, no distractor
document mentions any Velloran name or alias, and no distractor fact touches a
Velloran entity. Distractor text never mentions revenue, employees, a Mobile
team, a programming language, or an `INC-` incident (incident ids use a company
prefix, such as `KEL-442`), so the unanswerable questions stay unanswerable.
`tests/test_agent_benchmark.py` checks each of these.

To add a question, add `{"id", "kind", "question", "answer"}` to
`data/questions.json`, with every fact a correct answer must contain in
`answer`. If it needs a fact the documents do not state, add it to a document
(or a new one with a `Date:` line) and the same fact to `facts.json`, then run
`pytest tests/test_agent_benchmark.py`.

## Results

| Field | Value |
|-------|-------|
| Date | 2026-12-06 |
| SelfGraph version | 0.2.2 |
| Model | `openrouter/anthropic/claude-haiku-5.5` |
| Judge | `openrouter/openai/gpt-5.4-mini` |
| Repeats | 3 |
| Distractors | 200 (231 documents) |
| Judge and human agreement | not audited yet |

| Condition | Runs | Accuracy | 95% CI | Correct | Partial | Wrong | Mean s | p95 s | Input tokens | Output tokens | Cost (USD) | Tool calls |
|-----------|------|----------|--------|---------|---------|-------|--------|-------|--------------|---------------|------------|------------|
| `baseline` | 114 | 0.95 | [0.88, 1.00] | 108 | 4 | 2 | 7.45 | 14.38 | 1812834 | 130286 | 0.2464 | 757 |
| `graph` | 114 | 0.97 | [0.93, 1.00] | 111 | 2 | 1 | 8.28 | 15.01 | 7345455 | 145926 | 0.8075 | 873 |
| `extracted` | 114 | 0.93 | [0.86, 0.98] | 106 | 7 | 1 | 9.03 | 17.91 | 7923596 | 154342 | 0.8695 | 907 |

| Extraction | Value |
|------------|-------|
| Extract model | `openrouter/anthropic/claude-haiku-5.5` |
| Seconds | 452.92 |
| Warnings | 609 |
| Entity recall | 1.00 |
| Relation precision | 0.84 |
| Relation recall | 0.90 |

| Kind | `baseline` | `graph` | `extracted` |
|------|------------|---------|-------------|
| lookup | 1.00 | 1.00 | 1.00 |
| multi_hop | 1.00 | 1.00 | 1.00 |
| connection | 0.93 | 0.93 | 0.93 |
| impact | 0.67 | 0.87 | 0.60 |
| temporal | 1.00 | 1.00 | 1.00 |
| aggregation | 1.00 | 1.00 | 0.93 |
| unanswerable | 1.00 | 1.00 | 1.00 |

| Versus `baseline` | Questions | Better | Worse | Tied | Accuracy difference | 95% CI |
|-------------------|-----------|--------|-------|------|---------------------|--------|
| `graph` | 38 | 3 | 1 | 34 | 0.03 | [-0.02, 0.09] |
| `extracted` | 38 | 2 | 3 | 33 | -0.02 | [-0.06, 0.03] |

`graph` and `extracted` used about four times the input tokens of `baseline`
(7.3 and 7.9 million against 1.8 million). Most of that is the graph tool
definitions, which go with every model call. The 29 read-only tools of this run
take about 6,900 tokens as JSON (counted with tiktoken `cl100k_base`, so only
close to the model's own count). A run makes one model call per round of tool
calls plus one for the answer, so `graph` made at most 987 calls (873 tool calls
and 114 answers). At that count the definitions add up to about 6.8 million
tokens, more than the 5.5 million difference, so they can explain most or all
of it.
