from __future__ import annotations

from collections.abc import Iterable
from functools import cache
from typing import Any, cast

from pydantic import BaseModel, Field, TypeAdapter, create_model

from ..models import (
    DecisionTrace,
    Entity,
    EntityMatch,
    EvidenceRecord,
    InsertResult,
    MergeRecord,
    Page,
    Preference,
    Relation,
)

_TIME = "ISO 8601 or relative such as 7d"
_RECORDS = {
    "entity": "Entity id, such as person:ann.",
    "relation": "Relation id, starting with relation:.",
    "preference": "Preference id, starting with preference:.",
    "decision": "Decision id.",
}
OPTIONS: dict[str, str] = {
    "about_entity": "Id of an entity the preference is about.",
    "absorbed_id": "Id of the entity to fold into the survivor.",
    "action": "What to do with the property: rename it, drop it, or default it where it is missing.",
    "actor": "Who made the merge, kept on its record.",
    "actor_entity": "Id of the entity that made the decision.",
    "aliases": "Other names of the entity.",
    "alternative_entities": "Ids of the options considered and not chosen.",
    "answer": "The answer text, with its [n] citations.",
    "as_of": f"Read the graph as it stood at this time, {_TIME}.",
    "at": f"When it stopped being true, {_TIME}; default now.",
    "at_commit": "Read the code graph as indexed at this git commit SHA, or a unique prefix of it.",
    "budget_tokens": "Most tokens of context to return.",
    "by": "Who verified the relation.",
    "certified": "true lists only certified relations, false only those not certified; default both.",
    "changes": "Instead of entity_id: unified diff text, or each path's changed [start, end] line ranges.",
    "chunking": "How to split the text: tokens, or markdown to split on headings and keep each chunk's section.",
    "clear": "Names of the fields to clear.",
    "context_format": "How the context text is laid out.",
    "contradiction": "What to do when a relation breaks a schema max_count; default the server's.",
    "counts": "true returns {draft, counts}, with how many items hold each type and property.",
    "cursor": "next_cursor of the previous page; omit it for the first page.",
    "depth": "Most hops to walk from the start.",
    "direction": "out follows relations the way they point, in against it, both either way.",
    "directory": "Folder to sync, inside the server's working directory.",
    "diversity": "0 to 1: higher moves records that repeat a higher one further down.",
    "dry_run": "true returns what would change and writes nothing; false applies it.",
    "entity": "Keep only the changes that involve this entity id.",
    "entity_id": "Id of the entity to start from.",
    "entity_ids": "Instead of query: ids of the entities to start from.",
    "event_time": f"When it became true, {_TIME}.",
    "evidence": "Records that support it: {source_id, chunk_id?, quote?, start_offset?, end_offset?, confidence?}.",
    "explain": "Give each seed or hit the parts of its score.",
    "extend": "Return only what the active schema does not declare yet.",
    "external_id": "Instead of name: one {system: id} pair to match exactly.",
    "external_ids": "Ids of the entity in other systems, by system.",
    "facts": "Facts read from the text, stored with it instead of extracting.",
    "force": "Extract again even when the text and settings are unchanged.",
    "format": "Shape of the result.",
    "from_entity": "Id of the entity the relation starts at.",
    "from_id": "Id of the entity the path starts at.",
    "from_key": "Property key to rename, for action rename.",
    "full_result": "Return every full record instead of ids and counts.",
    "fuzzy": "Also match similar names, scored by similarity.",
    "globs": "Patterns of the files to sync; default **/*.md and **/*.txt.",
    "half_life_days": "Days after which the recency score halves.",
    "ids": "Ids of the records to delete; ids not stored are skipped.",
    "include_certified": "Also remove certified relations and the entities they connect.",
    "include_invalidated": "Also list relations a contradiction retired.",
    "include_subgraph": "Also return every collected record, which budget_tokens does not bound.",
    "instructions": "Extraction instructions by kind: entities, relations, preferences, decisions.",
    "k": "Most seed entities to start from.",
    "key": "What the preference is about, such as editor.",
    "kind": "Whether the type is an entity type or a relation type.",
    "kinds": "Kinds of hit to return; default both.",
    "known_at": f"Read only what the graph held at this time, {_TIME}.",
    "languages": "Language ids to index; default every supported one.",
    "limit": "Most items on one page.",
    "max_comparisons": "Most name pairs to compare before the call fails; null for no bound.",
    "max_delete": "Fail and remove nothing when the plan lists more entities and relations than this.",
    "max_depth": "Most hops to follow.",
    "max_nodes": "Most entities to collect.",
    "max_passages": "Most source passages to quote; 0 for graph records only.",
    "merge_id": "Id of the merge record, from entity_merges.",
    "metadata": "JSON object to store on the source.",
    "min_count": "Leave out types and properties seen on fewer items than this.",
    "min_relevance": "Remove items whose maintenance_decay score is below this.",
    "mode": "retire keeps the history; erase deletes it for good.",
    "name": "Name of the entity.",
    "namespace": "Namespace to switch to; one with no data starts a new graph.",
    "new": "Type name to change to.",
    "newest_first": "Order the versions from newest to oldest.",
    "note": "Why the entities are merged, kept on the merge record.",
    "now": f"Time to score against, {_TIME}; default the current time.",
    "number_passages_only": "With numbered, number only the source passages, for an answer that cites source text.",
    "numbered": "Number each context record so an answer can cite it as [n].",
    "old": "Type name to change, ignoring case.",
    "older_than": f"Remove items last touched before this time, {_TIME}.",
    "orphaned": "Match only entities that nothing references.",
    "outcome_entity": "Id of the entity the decision chose.",
    "params": "Values for the $parameters in the query.",
    "paths": "Directories inside the server's working directory, or git URLs when the server allows them.",
    "placeholder": "true lists only placeholders, false only the rest.",
    "placeholders": "Store a placeholder for an entity a fact names that does not exist, instead of failing.",
    "prompts": "Extraction prompt templates by kind, as in instructions.",
    "properties": "JSON properties to store on the record.",
    "query": "Text to search the graph for.",
    "question": "The question to check.",
    "rationale": "Why the decision was made.",
    "ref": "Branch, tag, or commit to fetch for a git URL in paths.",
    "relation_types": "Relation types to match.",
    "remove_aliases": "Aliases to drop.",
    "remove_missing": "Retire what an earlier run stored for files this run no longer finds.",
    "remove_properties": "Property keys to drop.",
    "replace_source": "Treat the text as the new content of source_id and retire what only its older versions stated.",
    "rerank": "How to reorder results by relevance; default the server's level.",
    "resolver": "How to match new entities to stored ones; default the server's.",
    "restate": "With replace_source and facts, false when this call adds facts to a version already started.",
    "retired_before": f"Also drop relation versions retired before this time, {_TIME}.",
    "revision": "Version number to correct; default the current one.",
    "schema": "SelfGraph schema object to use instead of the server's.",
    "schema_mode": "How strictly to check facts against the schema; default the server's.",
    "scip": "SCIP index files inside the server's working directory, built for the project beforehand.",
    "seeds": "How to find the seed entities; default the server's level.",
    "set_properties": "Properties to add or change.",
    "since": f"Start of the window, not included, {_TIME}.",
    "skip_hubs": "Do not walk through entities with 50 or more relations.",
    "source_id": "Id of the source, such as a path or URL.",
    "source_ids": "Keep only the passages of these sources and what they support; default all.",
    "stance": "Whether the subject prefers the value or is not interested in it.",
    "status": "State of the decision.",
    "steps": "Ids of existing relations that led to the outcome, in order.",
    "strategy": "How to walk from the seeds; default the server's level.",
    "strength": "How strong the preference is, from 0 to 1.",
    "subject_entity": "Id of the entity that holds the preference.",
    "summary": "Short account of the decision.",
    "survivor_id": "Id of the entity to keep.",
    "tables": "Table metadata to draft from.",
    "terms": "Key phrases of the question to check; default read from the question.",
    "text": "The text to store and extract facts from.",
    "threshold": "Lowest name similarity that counts as a duplicate.",
    "timeline": "Return the changes as one list in time order.",
    "title": "Short title of the decision.",
    "to_entity": "Id of the entity the relation points at.",
    "to_id": "Id of the entity the path ends at.",
    "to_key": "New property key, for action rename.",
    "type": "Entity type, such as Person.",
    "types": "Relation types to follow; default all.",
    "until": f"End of the window, included, {_TIME}; default now.",
    "updates": "One object per record: its id and the fields of the single update tool.",
    "valid_from": f"Start of an event-time range to read, included, {_TIME}.",
    "valid_mode": "overlaps keeps versions valid at some time in the range; starts only those that took effect in it.",
    "valid_to": f"End of an event-time range to read, not included, {_TIME}.",
    "value": "JSON value to fill in, for action default.",
    "value_entity": "Id of the entity preferred or not.",
}
_DEFAULT_TIME = {"event_time": f"When facts with no event_time became true, {_TIME}."}
_NEW_VERSION_TIME = {"event_time": f"When the new version became true, {_TIME}; omit it to keep the current time."}
TOOL_OPTIONS: dict[str, dict[str, str]] = {
    "certify_relation": {"note": "Why the relation was verified, kept with the certification."},
    "check_answerable": {"depth": "Most hops between matched entities that still count as connected."},
    "code_endpoints": {"limit": "Most endpoints to return."},
    "code_impact": {
        "direction": "in lists what reaches the entity, out what it reaches.",
        "limit": "Most entities to return.",
        "max_depth": "Most hops to follow; default until nothing new is reached.",
        "tests": "true lists only what is in test code.",
        "types": "Relation types to follow; default CALLS, CONSTRUCTS, and REFERENCES. MAY_CALL holds possible calls.",
    },
    "code_unused": {
        "limit": "Most functions to return.",
        "skip_exported": "true leaves out what code outside its file or package can use, and a program's main.",
        "skip_handlers": "true leaves out route handlers.",
        "skip_tests": "true leaves out test code.",
    },
    "correct_relation": {"event_time": f"When the version really took effect, {_TIME}."},
    "create_decision": {"event_time": f"When the decision was made, {_TIME}."},
    "create_relation": {"type": "Relation type, such as WORKS_AT."},
    "draft_schema_from_tables": {"name": "Name of the schema."},
    "end_relation": {"evidence": "Records that say it ended, shaped as in create_relation."},
    "find_entities": {"limit": "Most matches to return.", "name": "Name or alias to look up, ignoring case."},
    "forget_source": {"dry_run": "With mode erase, return what would be deleted and write nothing."},
    "sync_folder": {"dry_run": "List the sources that would be added, updated, moved, and removed, and write nothing."},
    "graph_diff": {"limit": "Most changes on one page."},
    "insert_facts": _DEFAULT_TIME
    | {
        "replace_source": "Treat the facts as the new content of source_id and retire what only its earlier inserts "
        "stated.",
        "source_id": "Source that evidence without a source_id cites.",
    },
    "insert_text": _DEFAULT_TIME | {"source_id": "Id to store the text under; default a digest of the text."},
    "list_entities": {"name": "Exact current name to match, case included."},
    "list_preferences": {"key": "Preference key to match."},
    "list_relations": {"type": "Relation type to match."},
    "maintenance_decay": {"full_result": "Return every score instead of the 50 lowest of each list and counts."},
    "maintenance_duplicate_entities": {
        "limit": "Most groups to return.",
        "type": "Entity type to scan; types it may merge with are included.",
    },
    "maintenance_migrate_attributes": {
        "key": "Property key to drop or fill in, for action drop or default.",
        "type": "Entity type whose properties to change.",
    },
    "maintenance_prune": {"types": "Entity types to match."},
    "neighbors": {"limit": "Most entities to return."},
    "retype_entity": {"type": "New entity type."},
    "run_cypher": {"limit": "Most rows to return.", "query": "Cypher statement that only reads."},
    "retrieve": {
        "relation_types": "Relation types to walk and keep; default all.",
        "types": "Entity types to keep, and the relations among them; default all.",
    },
    "search": {
        "k": "Most hits to return.",
        "types": "Entity types to return; default all. Passages stay; set kinds to entity for entities only.",
    },
    "update_decision": {"event_time": f"When the decision was made, {_TIME}."},
    "update_entity": {"type": "The entity's type with a new case or spacing; use retype_entity for another type."},
    "update_preference": _NEW_VERSION_TIME,
    "update_relation": _NEW_VERSION_TIME,
}


def tool_options(tool: str, names: Iterable[str]) -> dict[str, str]:
    """The description of each option of a tool.

    @param tool (str): the tool name.
    @param names (Iterable[str]): the tool's option names.
    @return (dict[str, str]): the description of each option, without the ones that have none.
    """
    tool = tool.replace("upsert_", "insert_")
    record = next((text for noun, text in _RECORDS.items() if noun in tool), None)
    if record and tool.startswith("create_"):
        record = "Id to store the record under; omit it to derive one."
    texts = {**OPTIONS, **({"id": record} if record else {}), **TOOL_OPTIONS.get(tool, {})}
    if tool == "insert_facts":
        del texts["facts"]
    return {name: texts[name] for name in names if name in texts}


class SourceDiffCounts(BaseModel):
    kept: int = Field(description="How many relations source_diff.kept held before the cut.")
    added: int = Field(description="How many relations source_diff.added held before the cut.")
    retired: int = Field(description="How many relations source_diff.retired held before the cut.")


class InsertCounts(BaseModel):
    entities: int = Field(description="How many entities the insert wrote.")
    relations: int = Field(description="How many relation versions the insert wrote.")
    preferences: int = Field(description="How many preference versions the insert wrote.")
    decisions: int = Field(description="How many decision traces the insert wrote.")
    merges: int = Field(description="How many entities the insert merged into another.")
    warnings: int = Field(description="How many warnings the insert raised.")
    source_diff: SourceDiffCounts | None = Field(default=None, description="The full length of each source_diff list.")


class ToolError(BaseModel):
    error: str = Field(description="What went wrong.")
    error_type: str = Field(description="The error class, such as ValidationError.")
    code: str = Field(description="The error code.")
    field: str | None = Field(default=None, description="The argument at fault, when one is.")
    hint: str | None = Field(default=None, description="How to fix it, the first time the session sees the code.")
    retryable: bool = Field(description="Whether the same call may succeed when retried.")
    docs: str | None = Field(default=None, description="The docs page of the code, sent with the hint.")
    agent_guide: str | None = Field(default=None, description="The agent guide for the code, sent with the hint.")
    tool: str = Field(description="The tool that failed.")


def _insert_reply() -> type[BaseModel]:
    """The insert tools' reply: InsertResult with each record list cut to ids unless full_result is set.

    @return (type[BaseModel]): the model, with the InsertResult descriptions.
    """
    fields: dict[str, Any] = {name: (field.annotation, field) for name, field in InsertResult.model_fields.items()}
    for name in ("entities", "relations", "preferences", "decisions", "merges"):
        text = f"{InsertResult.model_fields[name].description} Ids of the first 50, or full records with full_result."
        fields[name] = (list[str | dict[str, Any]], Field(default_factory=list, description=text))
    counts = Field(default=None, description="The full length of every list; left out with full_result.")
    cut = Field(default=None, description="True when a list was cut; left out with full_result.")
    hints = Field(default_factory=dict, description="The hint of each warning code the session has not seen yet.")
    return create_model(
        "InsertReply",
        **fields,
        counts=(InsertCounts | None, counts),
        truncated=(bool | None, cut),
        warning_hints=(dict[str, str], hints),
    )


TOOL_RESULTS: dict[str, Any] = {
    **dict.fromkeys(("insert_text", "insert_facts", "upsert_text", "upsert_facts"), _insert_reply()),
    "get_entity": Entity | None,
    "list_entities": Page[Entity],
    "find_entities": list[EntityMatch],
    "entity_evidence": Page[EvidenceRecord],
    "entity_merges": Page[MergeRecord],
    "get_relation": Relation | None,
    "list_relations": Page[Relation],
    "relation_versions": list[Relation],
    "relation_evidence": Page[EvidenceRecord],
    "get_preference": Preference | None,
    "list_preferences": Page[Preference],
    "preference_versions": list[Preference],
    "get_decision": DecisionTrace | None,
    "list_decisions": Page[DecisionTrace],
}


UNTYPED_OUTPUTS: dict[str, dict[str, Any]] = {
    "run_cypher": {"type": "object", "properties": {"truncated": {"type": "boolean"}}},
}


def _wire(node: Any, named: bool = False) -> Any:
    """Shape a JSON Schema as results are sent: no titles, and no field required that is left out when null or empty.

    @param node (Any): a schema, or a value inside one.
    @param named (bool): whether the keys of node are names, not schema keywords.
    @return (Any): the shaped schema.
    """
    if isinstance(node, list):
        return [_wire(item) for item in node]
    if not isinstance(node, dict):
        return node
    out = {
        key: _wire(value, not named and key in ("properties", "$defs"))
        for key, value in node.items()
        if named or (key not in ("title", "default") and (key, value) != ("additionalProperties", True))
    }
    if not named and "required" in out:
        parts = {key: (field, *field.get("anyOf", ())) for key, field in out["properties"].items()}
        droppable = {
            key for key, kinds in parts.items() if {p.get("type") for p in kinds} & {"array", "object", "null"}
        }
        out["required"] = [key for key in out["required"] if key == "result" or key not in droppable]
    return out


@cache
def output_schema(tool: str) -> dict[str, Any]:
    """The output schema a tool advertises: its result, or the error result of a failed call.

    @param tool (str): the tool name.
    @return (dict[str, Any]): the JSON Schema; a plain object for a tool with no typed result.
    """
    if tool not in TOOL_RESULTS:
        return UNTYPED_OUTPUTS.get(tool, {"type": "object"})
    kind = TOOL_RESULTS[tool]
    if not isinstance(kind, type) or not issubclass(kind, BaseModel):
        text = "What the tool found; null when a single record does not exist."
        kind = create_model(f"{tool}_result", result=(kind, Field(description=text)))
    return {"type": "object", **_wire(TypeAdapter(cast(Any, kind | ToolError)).json_schema())}
