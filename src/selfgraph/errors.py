from __future__ import annotations

import errno
import functools
import json
import os
import re
import socket
import sys
import unicodedata
from collections.abc import Mapping
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal
from urllib.parse import unquote

if TYPE_CHECKING:
    from .models import SchemaViolation

__all__ = [
    "ErrorCode",
    "SelfGraphError",
    "ValidationError",
    "NotFoundError",
    "ConflictError",
    "ExtractionError",
    "SetupError",
    "PromptTemplateError",
    "StoreError",
    "TransientError",
    "InternalError",
]


ErrorCode = Literal[
    "invalid_argument",
    "unknown_key",
    "credential_in_project",
    "invalid_setting",
    "llm_required",
    "embedder_required",
    "schema_required",
    "schema_violation",
    "schema_outdated",
    "immutable_identity",
    "external_id_conflict",
    "unknown_reference",
    "relation_certified",
    "relation_invalidated",
    "preference_invalidated",
    "merge_reverted",
    "merge_order",
    "unfinished_move",
    "invalid_cursor",
    "invalid_resolver_decision",
    "unbound_variable",
    "unsupported_plan",
    "read_only_query",
    "remote_code_disabled",
    "profile_required",
    "tool_not_served",
    "cypher_query_limit",
    "cypher_run_limit",
    "scan_too_large",
    "delete_limit",
    "missing_package",
    "outdated_package",
    "not_found",
    "already_exists",
    "extraction_failed",
    "llm_rate_limited",
    "llm_auth_failed",
    "llm_model_not_found",
    "invalid_llm_output",
    "invalid_prompt_template",
    "query_failed",
    "inexact_value",
    "invalid_stored_data",
    "graph_closed",
    "store_closed",
    "store_unreachable",
    "store_locked",
    "store_migration_required",
    "store_not_started",
    "store_auth_failed",
    "plan_limit",
    "unsupported_store_version",
    "database_not_found",
    "wrong_engine",
    "read_only_store",
    "unsupported_read",
    "inconsistent_snapshot",
    "graph_unavailable",
    "write_too_large",
    "write_conflict",
    "store_busy",
    "connection_lost",
    "internal_error",
]
HINTS: dict[ErrorCode, str] = {
    "invalid_argument": (
        "An argument, input field, or option has an invalid value. Use the message and `field` to locate it "
        "and supply the required type, format, or range."
    ),
    "unknown_key": (
        "The call does not accept the key or option named in the message. Rename it to the `did you mean` "
        "suggestion when present; otherwise check the accepted keys for that call. Preserve the intended "
        "value."
    ),
    "credential_in_project": (
        "Keep raw credentials out of project files. Pass --global to write the entry, with the credential in its "
        "`env`, to your private user config. For the login or the LLM key, --auth-env NAME or --llm-api-key-env NAME "
        "writes only the name of the variable that holds it."
    ),
    "invalid_setting": (
        "A graph setting is missing or invalid. Correct the setting named by the message or `field` in the "
        "graph options, CLI flag, or corresponding `SELFGRAPH_*` environment variable, then reconnect."
    ),
    "llm_required": (
        "The call needs an LLM and none is configured. Configure one: the `llm` option, or `--llm-provider` "
        "and `--llm-model` in the CLI and MCP server. Do not lower `level` or turn the feature off to avoid "
        "the LLM unless the user asks."
    ),
    "embedder_required": (
        "The `embeddings` seeds or rerank tier needs an embedder. Pass one with the SDK's `embedder` option. The CLI "
        "and MCP server cannot take one: there, ask the user before you use the tier the message names instead."
    ),
    "schema_required": (
        "Strict schema mode, exporting the schema, or suggesting what it lacks needs a schema. Pass one: the "
        "`schema` option, or `--schema` when you start the CLI or MCP server. Or store one in the namespace, which "
        "a graph or server opened later without a schema loads: the first write of a graph opened with a schema "
        "stores it. Do not switch to schema mode `warn` unless the user asks."
    ),
    "schema_violation": (
        "The write contains facts that do not match the strict schema. Correct the types, properties, "
        "endpoints, or relation counts identified in the message and retry the write. Ask the user before "
        "changing the schema or its mode."
    ),
    "schema_outdated": (
        "A newer schema version is stored in the namespace, and this graph's older schema would replace it, "
        "so the write was refused. Open the graph with the stored schema or a newer version of it, or without "
        "a schema to use the stored one. Ask the user before lowering the stored schema's version."
    ),
    "immutable_identity": (
        "The change touches a field that is part of the object's id: an entity's type, a relation's endpoints "
        "and type, or a preference's subject, stance, key, and value. Change an entity's type with `entities.retype` "
        "(CLI `entity retype`, MCP `retype_entity`). For a relation or preference, create a new one instead of "
        "updating this one."
    ),
    "external_id_conflict": (
        "Two mentions of one entity id carry different values for an external id key. External ids are an "
        "entity's stable handles, so a disagreement means they are not the same entity. Give the mentions "
        "separate ids or names, or correct the external id that is wrong. Do not drop the external id to make "
        "the write pass."
    ),
    "unknown_reference": (
        "An entity or relation id in the input does not exist in the active namespace. Correct the referenced "
        "id or namespace, or create the referenced object first when supported by the facts."
    ),
    "relation_certified": (
        "A certified relation blocks the change. Certification is a person's sign-off, so ask the user before "
        "uncertifying it. Do not uncertify it yourself to make the call pass."
    ),
    "relation_invalidated": (
        "The relation was invalidated (superseded or retired). Act on its current version. Create it again "
        "only when the facts say it holds again."
    ),
    "preference_invalidated": (
        "The preference was superseded by its opposite stance. Act on the current preference. Create it again only "
        "when the facts say it holds again."
    ),
    "merge_reverted": "The merge was already reverted. There is nothing left to undo.",
    "merge_order": (
        "A later merge moved what this merge wrote. Unmerge the later merge named in the message first, then this one."
    ),
    "unfinished_move": (
        "An earlier merge or retype of this entity stopped part way, so its facts are split between two ids. Run the "
        "call named in the message again to finish it, then run this one."
    ),
    "invalid_cursor": (
        "The cursor is malformed or does not match this listing. Restart the listing without a cursor, then "
        "pass its returned `next_cursor` unchanged with the same filters."
    ),
    "invalid_resolver_decision": (
        "A custom entity resolver returned a bad decision. Return a `ResolutionDecision` whose target is one "
        "of the offered entities, with a confidence and a reason."
    ),
    "unbound_variable": (
        "The query plan uses a variable that its `nodes` and `relations` do not declare. Declare it there, or use one "
        "of the variables the message lists."
    ),
    "unsupported_plan": (
        "A query plan reads one node, or one relation between two different nodes, and only the fields the message "
        "lists. Reshape the plan, or use `neighbors`, `find_path`, or `retrieve` for a longer path."
    ),
    "read_only_query": (
        "`run_cypher` and `query --read-only` run a single read. Write through the typed tools or commands instead. "
        "Do not reword the query to get a write past the guard."
    ),
    "remote_code_disabled": (
        "This MCP server does not fetch remote git URLs. Index a directory inside the server's working directory "
        "instead, or ask the user to restart the server with `--allow-remote-code` or `SELFGRAPH_ALLOW_REMOTE_CODE=1`."
    ),
    "profile_required": (
        "This MCP server's tool profile does not allow the argument named by `field`. Leave the argument out, or ask "
        "the user to restart the server with the `--tools` profile the message names or `SELFGRAPH_TOOLS`."
    ),
    "tool_not_served": (
        "This MCP server leaves the tool out on purpose: it is read-only, or it keeps every session in one "
        "namespace. Do not retry the call under another name; use the tools it lists, or ask the user to restart "
        "the server with the flag the message names."
    ),
    "cypher_query_limit": "Shorten the Cypher statement or reduce its delimiter nesting before trying again.",
    "cypher_run_limit": (
        "The raw Cypher query ran past its `timeout` or returned more rows than its `max_rows` cap or the server's "
        "own result cap, so it was stopped. Narrow it with a WHERE filter, a LIMIT, or an aggregate, then run it "
        "again. Ask the user before you raise `timeout` or `max_rows`."
    ),
    "scan_too_large": (
        "The duplicate scan would compare more same-type name and alias pairs than `max_comparisons` allows, so it did "
        "not start. Pass `type` to scan one type and the types it may merge with. Ask the user before you raise "
        "`max_comparisons`: the scan time grows with the square of the largest type's size."
    ),
    "delete_limit": (
        "The prune would remove more entities and relations than `max_delete` allows, so it removed nothing. "
        "Review its dry run and narrow the criteria, such as an earlier `older_than` or `types`. Ask the user "
        "before you raise `max_delete`."
    ),
    "missing_package": (
        "An optional package is not installed. Run the install command in the message, or ask the user to."
    ),
    "outdated_package": (
        "An optional package is older than SelfGraph needs. Run the upgrade command in the message, or ask the user to."
    ),
    "not_found": (
        "The requested object id was not found in the active namespace. Check the id and namespace in the "
        "message; use the `did you mean` id when present, or list objects in that namespace to find the "
        "correct id. Do not create a placeholder to bypass the error."
    ),
    "already_exists": (
        "An object with this id already exists, or a property rename's new key is already set on an entity. Update "
        "the object, or insert it, which upserts; for a property, pick a key no entity of the type has, or drop that "
        "key first. When a retype or rename lands on a taken id, merge the two entities, or pick another type or name."
    ),
    "extraction_failed": (
        "LLM extraction failed. The message carries the first failure. Check the LLM settings and the "
        "provider, then run the insert again."
    ),
    "llm_rate_limited": (
        "The LLM provider rate limited the calls or was overloaded, so every call failed. Wait a minute and run the "
        "same call again. If it keeps happening, lower the LLM `concurrency` or set `requests_per_minute`."
    ),
    "llm_auth_failed": (
        "The LLM provider got no API key, or rejected it. Pass `api_key` in the LLM config, or set "
        "`SELFGRAPH_LLM_API_KEY` or the provider's own variable. Do not write the key into source code."
    ),
    "llm_model_not_found": "The provider does not know the model. Check the model name and the provider.",
    "invalid_llm_output": (
        "The model, or a custom LLM client, returned output that does not match the pass's schema, or a reply "
        "cut off at `max_tokens`. Raise `max_tokens`, use another model, or fix the client."
    ),
    "invalid_prompt_template": (
        "A prompt template is malformed. Keep `{text}` in the user template and use no placeholder other than "
        "`{text}` and `{instructions}`."
    ),
    "query_failed": (
        "The backend rejected a query. The message keeps the engine's reason. Check any Cypher you passed yourself."
    ),
    "inexact_value": (
        "The Kuzu driver cannot return a result value exactly. Cast the column in the query to a type it returns "
        "exactly, such as `cast(x AS STRING)` for an integer beyond 2^53 or a wide DECIMAL, or `cast(x AS DOUBLE)` "
        "for a negative DECIMAL between -0.1 and 0. Do not drop the column to make the call pass."
    ),
    "invalid_stored_data": (
        "A stored node or edge is malformed. Repair the document identified by the message in its namespace "
        "before reading it again."
    ),
    "graph_closed": (
        "This graph instance has been closed and cannot be reused. Create a new store and graph instance "
        "before making another call."
    ),
    "store_closed": (
        "This store instance has been closed because the last SelfGraph using it closed or close() was called "
        "on the store. Open a new store for the next graph; do not reuse the closed store."
    ),
    "store_unreachable": (
        "The connection to the backend failed. Check the host, port, and reason in the message, verify the "
        "server is running and reachable from this process, and correct the address or network access before "
        "retrying."
    ),
    "store_locked": (
        "Another process has the embedded database open. On Linux and macOS, `lsof` with the file's path lists that "
        "process's id. Stop it, set `kuzu_busy_timeout` to wait for it, or use a different database path, then open "
        "the store again. Do not delete database files to release the lock."
    ),
    "store_migration_required": (
        "An earlier SelfGraph stored this project's graph in a Kuzu file, and the default store is now HydraDB. Run "
        "the commands in the message in order: install the `kuzu` package if the message names it, run `selfgraph "
        "migrate` to copy the graph into HydraDB with its history, then run `selfgraph install` again for each agent "
        "so its MCP entry runs this release. Or set the store to `kuzu` to keep using that file. Do not delete the "
        "Kuzu file."
    ),
    "store_not_started": (
        "No HydraDB node is running for this project, or another project's node holds its port. Stop the node the "
        "message names, if any. Then install Docker or HydraDB's `graph-node` on PATH so SelfGraph starts the node "
        "(`start_local` is on unless `--no-start-local` or `SELFGRAPH_START_LOCAL=0` turns it off), or run the start "
        "command in the message, then reconnect. For a project you want to keep in an embedded file, pass "
        "`--store sqlite` (or `SELFGRAPH_STORE=sqlite`)."
    ),
    "store_auth_failed": (
        "The backend credentials are missing or were rejected. Supply valid credentials with `auth`, "
        "`--auth`, or `SELFGRAPH_AUTH`, then reconnect. Keep credentials out of source code and error "
        "reports."
    ),
    "plan_limit": (
        "The HydraDB account reached a plan or daily limit, so a retry fails too. Tell the user: wait for the limit to "
        "reset, or change the plan."
    ),
    "unsupported_store_version": ("Upgrade HydraDB to at least the version named in the error, then reconnect."),
    "database_not_found": (
        "The database named in the connection settings does not exist: the server has no database of that name, "
        "or read-only mode found no store file or graph to open. Correct the database name or path, or ask the "
        "user to create that database, then reconnect."
    ),
    "wrong_engine": (
        "The server does not match the configured store backend. Check which engine is running at the "
        "configured host and port, then correct the `store` setting or server address before reconnecting."
    ),
    "read_only_store": (
        "This store is read-only, so it refuses every write. A Postgres store reads tables the application owns: "
        "change the rows through the application. A Kuzu or SQLite database opens read-only when `read_only` is set, "
        "and a Kuzu one also when another process holds it: drop `read_only` or stop that process, then open the "
        "store again to write."
    ),
    "unsupported_read": (
        "This store has no Cypher engine, or reads rows only by id, by a name match, or by a walk from known "
        "rows. Use retrieve, entities.get, neighbors, or find_path instead of a call that lists every row or runs "
        "Cypher."
    ),
    "inconsistent_snapshot": (
        "This store cannot read every row from one committed state, or the export ran inside a write on the same "
        "store, so the snapshot could hold an old row beside a new one or miss that write. Stop every writer first, "
        "then set `allow_inconsistent` (`--allow-inconsistent` in the CLI), or wait for the write on the same store "
        "to finish before exporting. Ask the user before you set `allow_inconsistent` while anything writes."
    ),
    "graph_unavailable": (
        "The pg_hydradb graph is not registered, is paused, or this login cannot read its tables. Do what the "
        "message says, or ask the database owner to register the graph, refresh it, or grant SELECT."
    ),
    "write_too_large": (
        "A write is larger than the store accepts. Split large property values or text, or the write into smaller "
        "calls. Do not cut data without asking the user."
    ),
    "write_conflict": (
        "A concurrent write conflicted and the SDK's own retries ran out. Run the same call again: ids are "
        "deterministic and inserts are upserts, so a retry does not duplicate anything."
    ),
    "store_busy": "The server timed out or was too busy to take the query. Run the same call again after a moment.",
    "connection_lost": (
        "The connection to the server dropped during the call, as when a load balancer, NAT, or firewall closes an "
        "idle connection or the server restarts. Run the same call again; it opens a new connection. When the message "
        "says the write may already be stored, read it back first and run it again only if it is missing."
    ),
    "internal_error": (
        "An unexpected error reached the CLI or MCP boundary and was not mapped to a specific code. The message "
        "keeps the original error with any credentials masked. Report it with the message if it persists."
    ),
}
WarningCode = Literal[
    "unknown_entity_type",
    "unknown_relation_type",
    "endpoint_type_violation",
    "missing_required_property",
    "property_type_mismatch",
    "property_rule_violation",
    "undeclared_property",
    "cardinality_violation",
    "contradiction",
    "contradiction_out_of_order",
    "relation_superseded",
    "relation_reasserted",
    "preference_superseded",
    "preference_value_changed",
    "dropped_off_schema",
    "entity_merged",
    "merge_self_loop",
    "certified_kept",
    "certified_dropped",
    "certified_deleted",
    "fact_retired_by_source",
    "placeholder_created",
    "duplicate_name",
    "rows_folded",
    "extraction_partial_failure",
    "dropped_reserved_relation",
    "front_matter_ignored",
    "heading_ignored",
    "wiki_link_ignored",
    "prompts_ignored",
    "basic_extraction",
    "ner_extraction",
    "caseless_script",
    "source_skipped",
    "source_failed",
    "folder_conflict",
    "extraction_settings_changed",
    "source_unchanged",
    "grammar_missing",
    "credential_file_readable",
    "redacted",
    "quote_not_in_source",
    "outcome_in_alternatives",
    "stored_kept",
    "type_not_stored",
    "code_root_changed",
]
WARNING_HINTS: dict[str, str] = {
    "unknown_entity_type": (
        "An entity's type is not in the schema. Use a type the schema lists, or ask the user to add the type "
        "to the schema."
    ),
    "unknown_relation_type": (
        "A relation's type is not in the schema. Use a type the schema lists, or ask the user to add the type "
        "to the schema."
    ),
    "endpoint_type_violation": (
        "A relation endpoint is not one of the types the schema allows. Check the relation's direction and "
        "its endpoints."
    ),
    "missing_required_property": "A required property is absent or null. Add the property to the facts.",
    "property_type_mismatch": (
        "A property value does not match its declared type. Write the value as the declared type."
    ),
    "property_rule_violation": (
        "A property value breaks a rule its schema declares: `enum`, `minimum`, `maximum`, or `pattern`. Write a "
        "value the message allows, or ask the user to change the rule."
    ),
    "undeclared_property": (
        "A property is not declared on a type the schema marks `closed`. Use a declared property name, or ask the "
        "user to declare the property."
    ),
    "cardinality_violation": (
        "An entity has fewer relations of a type in this insert than the schema's `min_count`. Add the "
        "missing relations, or check the schema with the user."
    ),
    "contradiction": (
        "A relation breaks `max_count` against the graph, or a merge left opposite stances on one value, and "
        "both facts stay current. Decide which fact holds; when the newer one replaces the older, contradiction "
        "mode `supersede` retires the older."
    ),
    "contradiction_out_of_order": (
        "A relation just written ranks among the oldest at an endpoint, so it was stored as history, already "
        "invalidated. Check its `event_time` if it should be current."
    ),
    "relation_superseded": (
        "In `supersede` mode, a newer relation retired this one. The message names both ids. Nothing to fix "
        "unless the older fact still holds."
    ),
    "relation_reasserted": (
        "`relations.create` recreated a relation a contradiction retired, as its next revision. Nothing to "
        "fix if the fact holds again."
    ),
    "preference_superseded": (
        "An opposite stance on the same subject, key, and value retired a preference. The message names both ids. "
        "Nothing to fix unless the older stance still holds."
    ),
    "preference_value_changed": (
        "A preference gave a subject's key a new value, and the preferences with other values stay current; "
        "retrieve marks them as a conflict, newest first. Decide which holds: delete the older preference if the new "
        "value replaces it, or ask the user when no tool can delete it."
    ),
    "dropped_off_schema": (
        "In strict mode, `insert.text` dropped an extracted item that breaks the schema or references a "
        "dropped one. The item was not stored; insert it as facts that match the schema if it matters."
    ),
    "entity_merged": (
        "Entity resolution folded an entity into another. Use the survivor's id. Unmerge it if the two are "
        "different things."
    ),
    "merge_self_loop": (
        "A merge would have joined both ends of a relation, so the relation was dropped. Unmerging restores it."
    ),
    "stored_kept": (
        "An insert gave a stored record other values and the stored ones stayed, because a decision was written by "
        "hand and a source states others, the record changed after the facts were exported, or the `core` tool "
        "profile cannot change a stored decision. Ask the user which hold, and update the record if the insert was "
        "right."
    ),
    "certified_kept": (
        "A certified relation stayed current where a contradiction or a replaced source would have retired "
        "it. Ask the user whether the certification still holds."
    ),
    "certified_dropped": (
        "A write changed a certified relation, so its new revision is not certified. Ask the user to certify "
        "it again if it should be."
    ),
    "certified_deleted": (
        "A delete removed a certified relation. Ask the user whether the fact still holds, and create and certify it "
        "again if it does."
    ),
    "fact_retired_by_source": (
        "A replaced source no longer states a relation, preference, or decision, so it was retired, or marked "
        "reversed for a decision. Nothing to fix if the source changed on purpose."
    ),
    "outcome_in_alternatives": (
        "A decision listed its outcome among its alternatives, so that alternative was dropped. List only the "
        "entities not chosen in `alternative_entities`."
    ),
    "placeholder_created": (
        "With `placeholders`, a reference named an entity the graph did not hold, so a placeholder was stored under "
        "that id. Insert or create the entity with that id to fill it in."
    ),
    "duplicate_name": (
        "An entity was renamed to a name another entity of the same type already has, so a lookup by that name "
        "finds both. Merge them with `entities.merge` if they are one entity, or give one of them another name."
    ),
    "rows_folded": (
        "Differing entity or relation rows in one insert share an id, so they were stored as one and later "
        "properties won. Give each row its own `id` to keep them apart, or merge the rows yourself."
    ),
    "extraction_partial_failure": (
        "Some extraction calls or items failed, and the rest was inserted. The message names the failure, the "
        "source, and the chunk. Once the cause is fixed, run the same insert again: it extracts the incomplete "
        "version again, so the failed chunks are retried."
    ),
    "dropped_reserved_relation": (
        "A relation or decision step used a reserved type, so it was dropped. Use another relation type."
    ),
    "front_matter_ignored": "Use one type, a matching `type:name` ID and nonempty aliases and tags.",
    "heading_ignored": "Use a visible heading without control characters to set the note name.",
    "wiki_link_ignored": "Use a visible wiki link target without control characters.",
    "prompts_ignored": (
        "`instructions` and `prompts` were ignored, because extraction ran without an LLM. Configure an LLM "
        "for them to apply."
    ),
    "basic_extraction": (
        "Text was extracted with the built-in regex extractor, without an LLM. Configure an LLM when the graph matters."
    ),
    "ner_extraction": (
        "Text was extracted with spaCy NER, without an LLM (Python only). Configure an LLM when the graph matters."
    ),
    "caseless_script": (
        "The built-in regex extractor finds names by their capital letters, so it skipped text in a script without "
        "them, such as Chinese, Japanese, Arabic, or Hindi. Configure an LLM to extract names from that text."
    ),
    "source_skipped": (
        "`sync` skipped a directory or file that cannot be read, a file that is not valid UTF-8 or holds a NUL "
        "character, a new file that is empty, or a directory or file whose name is not valid UTF-8 or holds a "
        "control character, and left its sources as they are. Fix its permissions, save the file as UTF-8 text, add "
        "text to it, or rename it, or narrow `--glob` to leave a file out."
    ),
    "source_failed": (
        "`insert.sync` could not sync a source, so it was left as it is and `remove_missing` retired nothing in that "
        "call. The message names the source and the failure. Sync again once the cause is fixed."
    ),
    "folder_conflict": (
        "`remove_missing` retired nothing, because the folder's sources were synced from another directory with the "
        "same name that still exists, and two folders with the same name share their source ids. Sync one of them "
        "into its own namespace, or rename it. If you copied the folder rather than moved it, delete or rename the "
        "old copy first."
    ),
    "extraction_settings_changed": (
        "`insert.sync` extracted sources whose text had not changed again, because they were last extracted with "
        "other extraction settings, and what the new extraction no longer yields was retired. Sync a graph with the "
        "same settings everywhere: pin `extraction` on every host, to `regex` when Python and TypeScript share it, "
        "since spaCy runs only in Python. After a change you made on purpose, this shows once."
    ),
    "source_unchanged": (
        "`insert.text` made no extraction and no writes, because a current, complete version of its `source_id` "
        "already holds this exact text, with the same `event_time` and metadata, extracted with the same extraction "
        "settings. Pass `force` to extract it again."
    ),
    "grammar_missing": (
        "`code.index` skipped files because no grammar is installed for their language. The message names each such "
        'language with its file count. Install them with `pip install "selfgraph[code]"` in Python, or '
        "`web-tree-sitter` and the grammar packages of your languages in TypeScript."
    ),
    "code_root_changed": (
        "`code.index` retired every file an earlier run indexed, as happens when the same code is indexed from a "
        "subfolder or as a `file://` URL, since paths are relative to the root. Index the root the earlier run used. "
        "Nothing to fix if the old files are gone on purpose."
    ),
    "credential_file_readable": (
        "A user config file that holds a credential can be read by other users on this machine. Run `chmod 600` on "
        "the file the warning names."
    ),
    "redacted": (
        "Text that looked like a secret, or a `<private>` block, was masked before it was stored or sent to the LLM. "
        "The message counts the masks; the values are not kept anywhere. If a masked span was not secret, ask the "
        "user whether to insert that text with `redact` off."
    ),
    "quote_not_in_source": (
        "An evidence quote was not in the text of the source it cites, so it was dropped and the relation was kept. "
        "Copy the quote word for word from the text and insert it again."
    ),
    "type_not_stored": (
        "No stored entity or relation has the type the call names, so nothing changed. Check the spelling against "
        "the closest stored type the message names, or list the types the graph holds."
    ),
}
_MCP_WARNING_HINTS: dict[str, str] = {
    "basic_extraction": (
        "Text was extracted with the built-in regex extractor, without an LLM. Pass the entities and relations you "
        "see in the text as `facts` to `insert_text`; nothing is extracted then."
    ),
    "ner_extraction": (
        "Text was extracted with spaCy NER, without an LLM (Python only). Pass the entities and relations you see in "
        "the text as `facts` to `insert_text`; nothing is extracted then."
    ),
    "caseless_script": (
        "The built-in regex extractor finds names by their capital letters, so it skipped text in a script without "
        "them, such as Chinese, Japanese, Arabic, or Hindi. Pass the entities and relations you see in the text as "
        "`facts` to `insert_text`; nothing is extracted then."
    ),
    "prompts_ignored": (
        "`instructions` and `prompts` were ignored, because extraction ran without an LLM. They apply only when the "
        "server has an LLM; ask the user to configure one, or pass the entities and relations you see in the text as "
        "`facts` to `insert_text`."
    ),
    "redacted": (
        "Text that looked like a secret, or a `<private>` block, was masked before it was stored or sent to the LLM. "
        "The message counts the masks; the values are not kept anywhere. The tools cannot turn redaction off; if a "
        "masked span was not secret, ask the user to restart the server with `--redact false`."
    ),
    "relation_reasserted": (
        "A write recreated a relation a contradiction retired, as its next revision. Nothing to fix if the fact "
        "holds again."
    ),
    "dropped_off_schema": (
        "In strict mode, an insert dropped an extracted item that breaks the schema or references a dropped one. The "
        "item was not stored; insert it as facts that match the schema if it matters."
    ),
    "merge_self_loop": (
        "A merge would have joined both ends of a relation, so the relation was dropped. Unmerge it with "
        "`unmerge_entity` to restore the relation."
    ),
    "duplicate_name": (
        "An entity was renamed to a name another entity of the same type already has, so a lookup by that name finds "
        "both. Merge them with `merge_entities` if they are one entity, or give one of them another name."
    ),
    "source_skipped": (
        "A sync skipped a directory or file that cannot be read, a file that is not valid UTF-8 or holds a NUL "
        "character, a new file that is empty, or a directory or file whose name is not valid UTF-8 or holds a "
        "control character, and left its sources as they are. Fix its permissions, save the file as UTF-8 text, add "
        "text to it, or rename it, or narrow `globs` to leave a file out."
    ),
    "source_failed": (
        "A source could not be synced, so it was left as it is and `remove_missing` retired nothing in that call. The "
        "message names the source and the failure. Sync again once the cause is fixed."
    ),
    "extraction_settings_changed": (
        "Sync extracted sources whose text had not changed again, because they were last extracted with other "
        "extraction settings, and what the new extraction no longer yields was retired. Sync a graph with the same "
        "settings everywhere: pin `extraction` on every host, to `regex` when Python and TypeScript share it, since "
        "spaCy runs only in Python. After a change you made on purpose, this shows once."
    ),
    "source_unchanged": (
        "The insert made no extraction and no writes, because a current, complete version of its `source_id` already "
        "holds this exact text, with the same `event_time` and metadata, extracted with the same extraction settings. "
        "Pass `force` to extract it again."
    ),
}
_CORE_WARNING_HINTS: dict[str, str] = {
    "contradiction": (
        "A relation breaks `max_count` against the graph, or a merge left opposite stances on one value, and "
        "both facts stay current. Decide which fact holds; the older fact stays current, and the user can restart "
        "the server with `--tools write` to retire it."
    ),
    "preference_value_changed": (
        "A preference gave a subject's key a new value, and the preferences with other values stay current; "
        "retrieve marks them as a conflict, newest first. Decide which holds; the older preference stays current, and "
        "the user can restart the server with `--tools write` to delete it."
    ),
    "entity_merged": (
        "Entity resolution folded an entity into another. Use the survivor's id. Unmerging needs the write tool "
        "profile: the user can restart the server with `--tools write` if the two are different things."
    ),
    "duplicate_name": (
        "An entity was renamed to a name another entity of the same type already has, so a lookup by that name finds "
        "both. Merging needs the write tool profile: the user can restart the server with `--tools write` if they "
        "are one entity, or give one of them another name."
    ),
    "merge_self_loop": (
        "A merge would have joined both ends of a relation, so the relation was dropped. Restoring the relation needs "
        "the write tool profile: the user can restart the server with `--tools write`."
    ),
}


def mcp_warning_hints(tools: str) -> dict[str, str]:
    """The warning hints an MCP server sends, worded for the tools and arguments its profile serves.

    @param tools (str): the tool profile: core, write, admin, or all.
    @return (dict[str, str]): the hint by warning code.
    """
    return {**WARNING_HINTS, **_MCP_WARNING_HINTS, **(_CORE_WARNING_HINTS if tools == "core" else {})}


DOCS_URL = "https://github.com/hydra-db/selfgraph/blob/{ref}/docs/errors.md"


@functools.cache
def _agent_guide() -> str:
    """Find the copy of the errors page installed with the package, or the checkout's when running from source.

    @return (str): the absolute path of errors.md.
    """
    here = Path(__file__).resolve().parent
    for path in (here / "errors.md", here.parents[1] / "docs" / "errors.md"):
        if path.is_file():
            return str(path)
    return str(here / "errors.md")


class SelfGraphError(Exception):
    code: ErrorCode = "invalid_argument"
    field: str | None = None

    def __init__(self, message: str = "", *, code: ErrorCode | None = None, field: str | None = None) -> None:
        """An SDK error with a stable code that names the failure and its repair.

        @param message (str): what happened, with the fix when one applies.
        @param code (ErrorCode | None): the code, or None for the class default.
        @param field (str | None): the argument, key, or setting at fault, when one is.
        """
        super().__init__(message)
        if code is not None:
            self.code = code
        if field is not None:
            self.field = field

    @property
    def hint(self) -> str:
        """How to repair this error's code, as its docs section says.

        @return (str): the repair.
        """
        return HINTS[self.code]

    @property
    def retryable(self) -> bool:
        """Whether the same call can succeed when run again unchanged.

        @return (bool): True for a TransientError or a rate limited LLM provider.
        """
        return isinstance(self, TransientError) or self.code == "llm_rate_limited"

    @property
    def docs(self) -> str:
        """The docs section for this error's code, at the installed release (main for a dev build).

        Only a dev build is unreleased; a release candidate links to its own tag, as in TypeScript.

        @return (str): the URL.
        """
        from . import __version__

        ref = "main" if "dev" in __version__ else f"v{__version__}"
        return f"{DOCS_URL.format(ref=ref)}#{self.code}"

    @property
    def agent_guide(self) -> str:
        """The same docs section in the copy installed with the package, readable without a network.

        @return (str): the absolute path, with the code's section.
        """
        return f"{_agent_guide()}#{self.code}"

    def to_dict(self) -> dict[str, Any]:
        """The error as JSON-ready fields, as the MCP server returns it.

        @return (dict[str, Any]): error, error_type, code, field when one is at fault, hint, retryable, docs, and
            agent_guide.
        """
        field = {} if self.field is None else {"field": self.field}
        return {
            "error": str(self),
            "error_type": type(self).__name__,
            "code": self.code,
            **field,
            "hint": self.hint,
            "retryable": self.retryable,
            "docs": self.docs,
            "agent_guide": self.agent_guide,
        }


class ValidationError(SelfGraphError):
    def __init__(
        self,
        message: str = "",
        *,
        code: ErrorCode | None = None,
        field: str | None = None,
        violations: list[SchemaViolation] | None = None,
    ) -> None:
        """An error for input that fails validation, listing each schema violation of a strict write.

        @param message (str): what happened, with the fix when one applies.
        @param code (ErrorCode | None): the code, or None for the class default.
        @param field (str | None): the argument, key, or setting at fault, when one is.
        @param violations (list[SchemaViolation] | None): for schema_violation, each violation found.
        """
        super().__init__(message, code=code, field=field)
        self.violations = violations or []

    def to_dict(self) -> dict[str, Any]:
        """The error as JSON-ready fields, with violations when a strict write found any.

        @return (dict[str, Any]): the fields of SelfGraphError.to_dict, and violations.
        """
        violations = [violation.model_dump() for violation in self.violations]
        return {**super().to_dict(), **({"violations": violations} if violations else {})}


class NotFoundError(SelfGraphError):
    code: ErrorCode = "not_found"

    def __init__(
        self,
        object_type: str,
        object_id: str,
        message: str | None = None,
        *,
        namespace: str | None = None,
        suggestion: str | None = None,
    ) -> None:
        """An error for an object that does not exist, naming its namespace and the closest existing id.

        @param object_type (str): the object type, such as "Entity".
        @param object_id (str): the id that was looked up.
        @param message (str | None): a message that replaces the default one.
        @param namespace (str | None): the namespace that was searched.
        @param suggestion (str | None): the closest existing id, when one is close.
        """
        self.object_type = object_type
        self.object_id = object_id
        where = "" if namespace is None else f" in namespace {namespace!r}"
        guess = "" if suggestion is None else f"; did you mean {suggestion!r}?"
        super().__init__(message or f"{object_type} {object_id!r} does not exist{where}{guess}")


class ConflictError(SelfGraphError):
    code: ErrorCode = "already_exists"

    def __init__(self, object_type: str, object_id: str, message: str | None = None) -> None:
        """An error for a write that conflicts with a stored object.

        @param object_type (str): the object type, such as "Entity".
        @param object_id (str): the id of the stored object.
        @param message (str | None): a message that replaces the default one.
        """
        self.object_type = object_type
        self.object_id = object_id
        super().__init__(message or f"{object_type} {object_id!r} already exists")


class SetupError(SelfGraphError):
    code: ErrorCode = "missing_package"


class ExtractionError(SelfGraphError):
    code: ErrorCode = "extraction_failed"


class PromptTemplateError(SelfGraphError):
    code: ErrorCode = "invalid_prompt_template"


class StoreError(SelfGraphError):
    code: ErrorCode = "query_failed"


def stored_data_error(props: Mapping[str, Any], field: str = "doc", holds: str | None = None) -> StoreError:
    """Identify a malformed stored record without exposing its contents.

    @param props (Mapping[str, Any]): the stored record, whose id and namespace the message names.
    @param field (str): the stored field at fault, or "doc" when the whole document is.
    @param holds (str | None): the JSON the field should hold, such as "a JSON object", when it is a known field.
    @return (StoreError): the error, with code invalid_stored_data and the field at fault.
    """
    detail = "" if holds is None else f": {field} does not hold {holds}"
    return StoreError(
        f"stored document {props.get('id')!r} in namespace {props.get('ns')!r} is malformed{detail}",
        code="invalid_stored_data",
        field=field,
    )


class TransientError(StoreError):
    code: ErrorCode = "write_conflict"


class InternalError(SelfGraphError):
    code: ErrorCode = "internal_error"


CLOSED_MESSAGE = "this SelfGraph is closed; create a new SelfGraph to keep using the store"
CLOSED_WRITE_MESSAGE = (
    "this SelfGraph was closed while a write was running and the write did not finish; run it again on a new SelfGraph"
)
CLOSED_READ_MESSAGE = (
    "this SelfGraph was closed while a read was running and the read did not finish; run it again on a new SelfGraph"
)
LLM_HINT = "pass llm= to SelfGraph (or set SELFGRAPH_LLM_PROVIDER and SELFGRAPH_LLM_MODEL and use SelfGraph.from_env)"
EMBEDDER_HINT = "pass embedder= to SelfGraph"
RERANK_EMBEDDER_HINT = "pass embedder= to SelfGraph to rerank by embeddings"
STORE_CLOSED_MESSAGE = (
    "this store is closed because its last SelfGraph closed or close() was called on it; open a new store"
)
TOKEN_HINT = "pass auth=TOKEN to HydraDBStore (or set SELFGRAPH_AUTH)"
STORE_KUZU_HINT = 'pass store="kuzu" (or SELFGRAPH_STORE=kuzu)'
STORE_HYDRADB_HINT = 'pass store="hydradb" (or SELFGRAPH_STORE=hydradb)'
STORE_SQLITE_HINT = 'pass store="sqlite" (or SELFGRAPH_STORE=sqlite)'
OTHER_ENGINE_HINT = 'pass store="neo4j" (or store="memgraph")'
DECAY_HINT = "run maintenance.decay(dry_run=False) first"
RETYPE_HINT = "use entities.retype to change its type"
FIND_HINT = "to look one up by name, use entities.find"
KEY_SOURCES = "api_key in the llm config (or SELFGRAPH_LLM_API_KEY)"


def on_path(name: str, *, absolute: bool = False) -> str | None:
    """Find an executable in the non-empty PATH entries only.

    shutil.which reads an empty entry, such as a trailing colon, as the working folder, so a cloned repo's own
    `./docker` would run; this lookup skips those entries, as the TypeScript SDK does.

    @param name (str): the command, such as docker.
    @param absolute (bool): True to skip relative entries such as `.` too.
    @return (str | None): the path of the first executable file with that name, or None when no entry holds one.
    """
    suffixes = os.environ.get("PATHEXT", ".EXE").split(";") if sys.platform == "win32" else [""]
    for folder in os.environ.get("PATH", os.defpath).split(os.pathsep):
        for suffix in suffixes if folder and (os.path.isabs(folder) or not absolute) else ():
            path = os.path.join(folder, name + suffix)
            if os.path.isfile(path) and os.access(path, os.X_OK):
                return path
    return None


def pip_command(*, isolated: bool = False) -> list[str]:
    """The command that installs packages into this interpreter, through uv when it is on the path.

    @param isolated (bool): True to find uv only in absolute PATH entries and keep the working folder's uv config and
        modules out of the install.
    @return (list[str]): the command, before the package specs.
    """
    uv = on_path("uv", absolute=True) if isolated else on_path("uv")
    if uv:
        return [uv, *(["--no-config"] if isolated else []), "pip", "install", "--python", sys.executable]
    safe = ["-P"] if isolated and sys.version_info >= (3, 11) else []
    return [sys.executable, *safe, "-m", "pip", "install"]


def shell_command(parts: list[str], *, quote: str = "") -> str:
    """Join a command for a message, naming PowerShell on Windows when a quoted program needs its call operator.

    @param parts (list[str]): the program and its arguments.
    @param quote (str): the mark to put around the whole command, such as an apostrophe.
    @return (str): the command, such as `& "C:\\Program Files\\python.exe" -m pip in PowerShell`.
    """
    line = " ".join(f'"{part}"' if re.search(r"[\s\[]", part) else part for part in parts)
    if sys.platform == "win32" and line.startswith('"'):
        return f"{quote}& {line}{quote} in PowerShell"
    return f"{quote}{line}{quote}"


def install_command(*extras: str) -> str:
    """The shell command that adds selfgraph extras the way this selfgraph was installed: uv tool, pipx, or pip.

    A uv tool or pipx environment keeps a receipt in its folder, and a plain pip install there is lost on the next
    tool upgrade, so the command goes through the tool instead. Any other environment gets a pip command bound to
    this interpreter, because agents run <venv>/bin/selfgraph without activating the venv, and a bare pip there
    can belong to another environment.

    @param extras (str): the extras to add, such as kuzu.
    @return (str): the command, such as `uv tool install "selfgraph[mcp,kuzu]" --force`.
    """
    prefix = Path(sys.prefix)
    try:
        receipt = (prefix / "uv-receipt.toml").read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        receipt = None
    if receipt is not None:
        entry = re.search(r'\{\s*name\s*=\s*"selfgraph"[^}]*\}', receipt)
        kept = re.search(r"extras\s*=\s*\[([^\]]*)\]", entry.group(0)) if entry else None
        names = dict.fromkeys([*re.findall(r'"([^"]+)"', kept.group(1) if kept else ""), *extras])
        return f'uv tool install "selfgraph[{",".join(names)}]" --force'
    if (prefix / "pipx_metadata.json").is_file():
        from importlib.metadata import PackageNotFoundError, requires

        try:
            requirements = requires("selfgraph") or []
        except PackageNotFoundError:
            requirements = []
        wanted = [
            requirement.split(";")[0].strip()
            for requirement in requirements
            if any(re.search(rf"extra\s*==\s*['\"]{re.escape(extra)}['\"]", requirement) for extra in extras)
        ]
        return "pipx inject selfgraph " + " ".join(f'"{name}"' for name in wanted or extras)
    return shell_command([*pip_command(), f"selfgraph[{','.join(extras)}]"])


def needs_llm(what: str) -> ValidationError:
    """The error for a feature that needs an LLM when none is configured.

    @param what (str): the feature, such as "level 'max'".
    @return (ValidationError): the error, with code llm_required.
    """
    return ValidationError(f"{what} needs an LLM: {LLM_HINT}", code="llm_required")


def read_only_store(call: str) -> StoreError:
    """The error for a write on a store that reads tables it does not own.

    @param call (str): the refused primitive, such as "upsert_node".
    @return (StoreError): the error, with code read_only_store.
    """
    return StoreError(f"the postgres store is read-only and refuses {call}", code="read_only_store")


def missing_store(where: str, field: str) -> StoreError:
    """The error for a read-only open of a store that does not exist, which read-only mode never creates.

    @param where (str): what is missing, such as "no store exists at '/data/g.kuzu'".
    @param field (str): the setting that names the store, uri or database.
    @return (StoreError): the error, with code database_not_found.
    """
    return StoreError(
        f"{where}; read-only mode opens an existing store and never creates one", code="database_not_found", field=field
    )


def unsupported_read(what: str) -> StoreError:
    """The error for a read that a store which reads only by id, name, or walk cannot serve.

    @param what (str): the refused read, such as "list every entity".
    @return (StoreError): the error, with code unsupported_read.
    """
    return StoreError(
        f"the postgres store cannot {what}; it reads rows only by id, by name, or by a walk from known rows",
        code="unsupported_read",
    )


def inconsistent_snapshot(store: str, *, in_write: bool = False) -> StoreError:
    """The error for a snapshot export from a store that cannot read every row from one committed state.

    @param store (str): the store class name.
    @param in_write (bool): the export ran inside a write on the same store.
    @return (StoreError): the error, with code inconsistent_snapshot.
    """
    reason = (
        "inside a write on the same store; export after the write ends, or"
        if in_write
        else "from one committed state; stop every writer and"
    )
    return StoreError(
        f"{store} cannot export a snapshot {reason} pass allow_inconsistent to export anyway",
        code="inconsistent_snapshot",
        field="allow_inconsistent",
    )


def graph_unavailable(graph: str, reason: str) -> StoreError:
    """The error for a pg_hydradb graph that is missing, paused, or unreadable.

    @param graph (str): the graph name.
    @param reason (str): what is wrong and how to fix it.
    @return (StoreError): the error, with code graph_unavailable.
    """
    return StoreError(f"pg_hydradb graph {graph!r} {reason}", code="graph_unavailable", field="graph")


def internal_error(exc: BaseException, *uris: str | None) -> InternalError:
    """Wrap an unexpected error that reached a boundary as a coded InternalError with every URI's credentials masked.

    @param exc (BaseException): the unmapped error.
    @param uris (str | None): the configured URIs to mask, such as the store URI and the LLM base_url.
    @return (InternalError): the coded error, safe to print.
    """
    return InternalError(redact_uris(f"{type(exc).__name__}: {exc}", *uris))


def setting_hint(key: str) -> str:
    """Name a connect or from_env setting with its environment variable, as library messages do.

    @param key (str): the setting name, such as "llm_model".
    @return (str): the hint, such as "the llm_model option (or SELFGRAPH_LLM_MODEL)", which the CLI rewords to its flag.
    """
    return f"the {key} option (or SELFGRAPH_{key.upper()})"


_SURFACE_HINTS = (
    (LLM_HINT, "pass --llm-provider and --llm-model (or SELFGRAPH_LLM_*)"),
    (RERANK_EMBEDDER_HINT, "the CLI cannot take one; use --rerank lexical"),
    (EMBEDDER_HINT, "the CLI cannot take one; use --seeds bm25 or synonyms"),
    (RETYPE_HINT, "run selfgraph entity retype ID TYPE to change its type"),
    (FIND_HINT, "to look one up by name, run selfgraph entity find NAME"),
    (TOKEN_HINT, "pass --auth TOKEN (or SELFGRAPH_AUTH)"),
    (STORE_KUZU_HINT, "pass --store kuzu (or SELFGRAPH_STORE=kuzu)"),
    (STORE_HYDRADB_HINT, "pass --store hydradb (or SELFGRAPH_STORE=hydradb)"),
    (STORE_SQLITE_HINT, "pass --store sqlite (or SELFGRAPH_STORE=sqlite)"),
    (OTHER_ENGINE_HINT, "pass --store neo4j (or memgraph)"),
    (DECAY_HINT, "run maintenance decay --apply first"),
    (KEY_SOURCES, "--llm-api-key (or SELFGRAPH_LLM_API_KEY)"),
    *(
        (setting_hint(key), f"--{key.replace('_', '-')} (or SELFGRAPH_{key.upper()})")
        for key in (
            "uri",
            "auth",
            "auth_env",
            "llm_provider",
            "llm_model",
            "llm_api_key_env",
            "llm_max_tokens",
            "start_local",
        )
    ),
)
_MCP_HINTS = (
    (DECAY_HINT, "call maintenance_decay with dry_run false first"),
    (RETYPE_HINT, "call retype_entity to change its type"),
    (FIND_HINT, "to look one up by name, call find_entities"),
    (RERANK_EMBEDDER_HINT, "the MCP server cannot take one; set rerank to lexical"),
    (EMBEDDER_HINT, "the MCP server cannot take one; set seeds to bm25 or synonyms"),
)

_CONNECT_CODES = {
    errno.ECONNREFUSED: "connection refused",
    errno.ECONNRESET: "connection reset",
    errno.EHOSTUNREACH: "host unreachable",
    errno.ETIMEDOUT: "connection timed out",
}
_LOST_MARKERS = (
    "defunct connection",
    "closed by server",
    "connection reset",
    "socket closed unexpectedly",
    "broken pipe",
)
_CONNECT_MARKERS = ("couldn't connect", "failed to connect", "failed to establish", "connecting to")
_DROPPED_MARKERS = ("read econnreset", "write econnreset", "write epipe")
_LOOKUP_CODES = {socket.EAI_NONAME: "host not found", socket.EAI_AGAIN: "host lookup failed"}
_DANGLING = re.compile(r":[\s.]*$")
_DRIVER_BOILERPLATE = re.compile(
    r"(?:Connection Failed\. )?Please ensure that your database is listening on the correct host and port[^.]*\. "
    r"Note that the default encryption setting has changed in Neo4j 4\.0\.(?: See the docs for more information\.)?\s*"
)


def surface_hint(message: str, mcp: bool = False) -> str:
    """Reword a library message for the CLI and MCP server, which take the LLM from flags or the environment.

    @param message (str): the library message.
    @param mcp (bool): word the SDK calls that have an MCP tool as that tool, for the MCP server.
    @return (str): the message with the library setting hints (llm=, auth=, store=, uri=, llm_model=, and the like)
        replaced by the flag hints.
    """
    for library, surface in (*_MCP_HINTS, *_SURFACE_HINTS) if mcp else _SURFACE_HINTS:
        message = message.replace(library, surface)
    return message


_SCHEME = re.compile(r"[A-Za-z][A-Za-z0-9+.-]*://")
_AT_SIGNS = ("@", "\uff20", "\ufe6b")


def split_scheme(uri: str) -> tuple[str, str]:
    """Split a URI into its scheme and the rest, taking a scheme only when the URI starts with one followed by ://.

    @param uri (str): the URI, such as bolt://host:7687 or host:7687.
    @return (tuple[str, str]): the scheme, empty when there is none, and the text after its ://, or the whole URI.
    """
    match = _SCHEME.match(uri)
    return (uri[: match.end() - 3], uri[match.end() :]) if match else ("", uri)


UNENCODED_USERINFO = (
    "the store URI has an unencoded character in its user or password; "
    "percent-encode it (/ as %2F, ? as %3F, # as %23, @ as %40, [ as %5B, ] as %5D)"
)
MALFORMED_USERINFO_ESCAPE = (
    "the store URI has a malformed percent escape in its user or password; "
    "write a literal % as %25 and percent-encode other characters as UTF-8"
)


def _uri_authority(uri: str) -> tuple[str, str]:
    """Split off a URI's scheme and find its authority.

    @param uri (str): the URI, with or without a scheme.
    @return (tuple[str, str]): the text after the scheme's :// (the whole URI when it has no scheme), and the authority
        at its start, which runs to the first /, ? or #.
    """
    rest = split_scheme(uri)[1]
    return rest, re.split(r"[/?#]", rest, maxsplit=1)[0]


def _nfkc_separator(authority: str) -> bool:
    """Whether an authority holds non-ASCII text that NFKC turns into a /, ?, #, @, :, [ or ].

    urlsplit refuses a netloc whose text NFKC turns into a /, ?, #, @ or : with a ValueError that quotes it, and other
    parsers read such a character as part of the host, so a fullwidth ＠ sends the password to the DNS resolver.

    @param authority (str): the URI text between the scheme's :// and the first /, ? or #.
    @return (bool): true when one of its characters is non-ASCII and NFKC-normalizes to text holding a separator.
    """
    return any(not c.isascii() and re.search(r"[/?#@:\[\]]", unicodedata.normalize("NFKC", c)) for c in authority)


def require_encoded_userinfo(uri: str) -> None:
    """Reject a URI whose user or password holds an unencoded /, ?, #, @, [ or ], before any driver reads it.

    Drivers read such a URI as another host, port, path, or query and repeat pieces of the password in their errors,
    so the message names the problem without quoting the URI. Brackets around an IPv6 host stay valid.

    @param uri (str): the store URI, with or without a scheme.
    @return (None): nothing; raises ValidationError when the text between the scheme and the last @ (counting the
        fullwidth ＠ and small ﹫) holds a /, ?, #, [ or ], the authority holds more than one @, or the authority holds
        a character that NFKC turns into one of / ? # @ : [ ].
    """
    rest, authority = _uri_authority(uri)
    userinfo = rest[: max(max(rest.rfind(at) for at in _AT_SIGNS), 0)]
    if re.search(r"[/?#\[\]]", userinfo) or authority.count("@") > 1 or _nfkc_separator(authority):
        raise ValidationError(UNENCODED_USERINFO, code="invalid_setting", field="uri")


def _uri_userinfo(uri: str) -> tuple[int, str]:
    """Locate the user and password of a URI inside its authority.

    @param uri (str): the URI, with or without a scheme.
    @return (tuple[int, str]): the offset where the userinfo starts and the userinfo, which runs to the last @ before
        the first /, ? or # after any scheme, counting the fullwidth ＠ and small ﹫ that NFKC turns into @ (parsers
        that normalize read them as the separator); the userinfo is empty when the authority has none.
    """
    rest, authority = _uri_authority(uri)
    end = max(authority.rfind(at) for at in _AT_SIGNS)
    return len(uri) - len(rest), authority[: max(end, 0)]


_URL_WITH_PARAMS = re.compile(r"(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*://[^\s\"<>]+")
_URL = re.compile(
    r"(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*://"
    r"(?:(?!(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*://)"
    r"(?:[^\s\"'<>]|'(?![^A-Za-z0-9\s\"'<>]*'[A-Za-z][A-Za-z0-9+.-]*://)(?=[^\s\"<>])))+"
)
_PARAM = re.compile(r"[?&#;]([^?&#;=\s'\"]*)=")
_PARAM_VALUE = re.compile(r"(?:[^&#\s\"']|'(?=[^&#\s\"]))+")
_SECRET_NAME = re.compile(r"(?:key|token|secret|password|passwd|pwd|signature|sig|auth|credential)s?$")


def _mask_params(text: str) -> str:
    """Replace the value of each query or fragment parameter whose decoded name looks like a credential with ***.

    @param text (str): a URI, or text that holds one.
    @return (str): the text with those values hidden; a parameter name is read after percent-decoding, text is kept.
    """
    out: list[str] = []
    kept = scan = 0
    while found := _PARAM.search(text, scan):
        scan = found.end()
        name = re.sub(r"[^a-z0-9]", "", unquote(found[1]).lower())
        if not _SECRET_NAME.search(name):
            continue
        value = _PARAM_VALUE.match(text, scan)
        if value:
            out += [text[kept:scan], "***"]
            kept = scan = value.end()
    return "".join(out) + text[kept:]


def mask_uri(uri: str) -> str:
    """Hide the user and password of a URI, and the value of a credential query parameter, so a message can show it.

    @param uri (str): the URI, such as redis://user:pass@host:6379 or https://host/v1?key=abc.
    @return (str): the URI with its userinfo replaced by ***, such as redis://***@host:6379, and the value of each
        parameter named like a key, token, secret, password, signature, or auth replaced by ***.
    """
    start, userinfo = _uri_userinfo(uri)
    hidden = f"{uri[:start]}***{uri[start + len(userinfo) :]}" if userinfo else uri
    return _mask_params(hidden)


def redact_uri(text: str, uri: str | None) -> str:
    """Replace the user, password, and credential query values of a URI with *** wherever a message shows them.

    @param text (str): the message, which may quote the URI or repeat a driver's text about it.
    @param uri (str | None): the configured URI.
    @return (str): the message with each raw, repr, or JSON rendering of the whole URI replaced by the same rendering
        of the masked URI, then each such rendering of the userinfo before its separator replaced by ***.
    """
    if not uri or mask_uri(uri) == uri:
        return text
    masked = mask_uri(uri)
    for render in (repr, lambda s: json.dumps(s, ensure_ascii=False), str):
        text = text.replace(render(uri), render(masked))
    start, userinfo = _uri_userinfo(uri)
    if userinfo:
        at = uri[start + len(userinfo)]
        for form in (userinfo, repr(userinfo)[1:-1], json.dumps(userinfo, ensure_ascii=False)[1:-1]):
            text = text.replace(f"{form}{at}", f"***{at}")
    return text


def redact_urls(text: str) -> str:
    """Mask the credentials of every URI a message quotes, whether or not the caller knows which URI it configured.

    @param text (str): the message.
    @return (str): the message with the userinfo and the credential query values of each scheme://... URI replaced
        by *** (see mask_uri).
    """
    text = _URL_WITH_PARAMS.sub(lambda m: mask_uri(m[0]), text)
    return _URL.sub(lambda m: mask_uri(m[0]), text)


def redact_uris(text: str, *uris: str | None) -> str:
    """Mask the userinfo of each configured URI wherever a message shows it.

    @param text (str): the message.
    @param uris (str | None): the configured URIs, such as the store URI and the LLM base_url; None entries are skipped.
    @return (str): the message with every URI's credentials replaced by ***.
    """
    for uri in uris:
        text = redact_uri(text, uri)
    return text


def _connect_failure(exc: BaseException | None, seen: set[int]) -> str:
    """The plain-words connection failure ("connection refused") of the first known errno or refusal in a cause chain.

    @param exc (BaseException | None): the error.
    @param seen (set[int]): ids of errors already visited.
    @return (str): the phrase, or "" when no known errno or ConnectionRefusedError is present.
    """
    if exc is None or id(exc) in seen:
        return ""
    seen.add(id(exc))
    codes = _LOOKUP_CODES if isinstance(exc, socket.gaierror) else _CONNECT_CODES
    code = errno.ECONNREFUSED if isinstance(exc, ConnectionRefusedError) else getattr(exc, "errno", None)
    return codes.get(code) or _connect_failure(exc.__cause__ or exc.__context__, seen)


def connection_reason(exc: BaseException) -> str:
    """Describe a failed connection in plain words ("connection refused") when the cause chain says which.

    @param exc (BaseException): the raised error.
    @return (str): the phrase, or the error's reason.
    """
    return _connect_failure(exc, set()) or error_reason(exc)


def connection_lost(exc: BaseException) -> bool:
    """Report whether a driver error says an open connection dropped, rather than that a connection could not be made.

    @param exc (BaseException): the driver error.
    @return (bool): True when the server or the network closed a connection that was already open.
    """
    lowered = str(exc).lower()
    if any(k in lowered for k in _DROPPED_MARKERS):
        return True
    return any(k in lowered for k in _LOST_MARKERS) and not any(k in lowered for k in _CONNECT_MARKERS)


def error_reason(exc: BaseException) -> str:
    """Describe an error, filling an empty or dangling reason from its cause chain or errno, minus trailing dots.

    @param exc (BaseException): the raised error.
    @return (str): the reason, or the error type name when nothing says more.
    """
    seen: set[int] = set()

    def reason(err: BaseException | None) -> str:
        if err is None or id(err) in seen:
            return ""
        seen.add(id(err))
        text = _DRIVER_BOILERPLATE.sub("", " ".join(str(err).split()))
        head = text.rstrip(" .:;,")
        if head and not _DANGLING.search(text):
            return head
        inner = _connect_failure(err, set()) or reason(err.__cause__ or err.__context__)
        return f"{head}: {inner}" if head and inner else head or inner

    return reason(exc) or type(exc).__name__


def escape_controls(text: str) -> str:
    """Render control characters as backslash escapes, the way repr shows quoted input.

    Engine error text can quote the query, so a raw escape byte in it would run in a
    terminal or log viewer. Newline, carriage return, and tab get their short forms;
    other C0/C1 controls, DEL, lone surrogates, and bidi/format and zero-width
    characters get \\xNN or \\uNNNN.

    @param text (str): the text, such as an engine error message.
    @return (str): the text with control characters escaped.
    """
    out = []
    for ch in text:
        if ch == "\n":
            out.append("\\n")
        elif ch == "\r":
            out.append("\\r")
        elif ch == "\t":
            out.append("\\t")
        else:
            point = ord(ch)
            if (
                point < 0x20
                or 0x7F <= point <= 0x9F
                or 0xD800 <= point <= 0xDFFF
                or 0x200B <= point <= 0x200F
                or 0x202A <= point <= 0x202E
                or 0x2066 <= point <= 0x2069
                or point == 0xFEFF
            ):
                out.append(f"\\x{point:02x}" if point < 0x100 else f"\\u{point:04x}")
            else:
                out.append(ch)
    return "".join(out)
