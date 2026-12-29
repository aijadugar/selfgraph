# Concepts

SelfGraph stores entities, relations between them, preferences, and decision
traces. A relation such as Ann `WORKS_AT` Acme connects two entities and can
keep several versions as the facts change. [Entity resolution](resolution.md)
can merge a new mention into an existing entity, for example when both share
an external id. The [glossary](naming.md) defines the basic words, such as
fact, namespace, passage, and version.

## Retrieval

A **seed** is an entity where retrieval starts. SelfGraph selects seeds by
matching a query to entities, or you can pass entity ids directly. It follows
relations from the seeds and assembles context from the results.

A **hub** is an entity with 50 or more current relations, such as a large
company or a tool everyone uses. A source is not an entity, so it is never a
hub. A path through a hub can connect otherwise unrelated entities, so
retrieval can flag or skip hubs.

## Time and changing facts

**Effective time** is when a fact takes effect. It comes from the fact's
`event_time`, or from when it was stored if you leave that field out. An
`event_time` still to come makes a **scheduled** fact: reads without `as_of`
answer as `as_of` now does, so it counts from that time on, and the fact it
displaces stays current until then.
**Known time** is when SelfGraph recorded a fact or a change to it. Use
`as_of` to choose the effective time and `known_at` to limit the read to
what the graph had recorded by then. A backdated correction can change the
answer for an earlier `as_of` date while leaving an earlier `known_at`
read unchanged. A `known_at` with no digits past the millisecond, such as a
JavaScript `Date` or its `toISOString()` text, covers that whole millisecond, so
a timestamp SelfGraph returned reads the same in any of those forms.

**Supersede** is a policy for conflicting relations. If a schema allows only
one employer per person, writing a newer employer retires the older relation
and retains it in history. The schema supplies the rule, so the write needs no
LLM.

When SelfGraph **settles** a constrained endpoint, it reevaluates which
relations should be current under the schema's limit. Deleting the newer
employer, for instance, can restore the previous one.

## Certification

A **certified** relation version is one a person verified. SelfGraph records
who certified it and when. Certification protects the version from automatic
retirement by supersede. A certified schema term is a reviewed definition.

## Human languages

The paths that need no LLM read text by rules, and some rules know only some
languages. An LLM extracts names in any language it reads; matching follows
these rules either way.

| Step | Works for | Limits |
|------|-----------|--------|
| Name extraction by the [regex pass](inserting.md#without-an-llm) | Scripts with capital letters, such as Latin, Greek, and Cyrillic | No names in Chinese, Japanese, Arabic, Hindi, or other scripts without capitals, with a `caseless_script` warning. The openers it drops, such as `However` or `Today`, and the weekday and month names it skips are English. |
| Word splitting | Words between spaces and punctuation | Chinese, Japanese, Korean, Thai, Lao, Khmer, and Burmese have no spaces: [search](retrieval.md#search) matches them by character pairs, and [`check_answerable`](trust.md#languages-without-spaces) splits them at stored names and question words. |
| Stop words | English | Words such as `the`, `where`, and `tell` are dropped from questions. Function words of other languages stay terms. |
| Plural folding | English endings only | `customers` matches `customer` and `addresses` matches `address`. A final `s` is dropped in any language, so `Hans` also matches `Han`, and other plurals, such as German `Häuser`, do not match their singular. |
| Accents | Latin letters | `cafe` matches `Café`. Other scripts keep their marks, so Cyrillic `мой` and `мои` differ. |
| Dates in [`check_answerable`](trust.md#how-a-question-becomes-terms) | English month and weekday names, and numbers | A month name in another language is an ordinary term. |

Continue with the [tutorial](tutorial/index.md). The reference describes
[retrieval](retrieval.md), [contradictions](schema.md#contradictions), and
[certification](trust.md#certification).
