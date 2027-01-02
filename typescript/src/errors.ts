import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { version } from "../package.json";
import { moduleUrl } from "./internal/optional.js";
import { pyRepr } from "./internal/py.js";
import type { SchemaViolation } from "./models.js";

export const HINTS = {
  invalid_argument:
    "An argument, input field, or option has an invalid value. Use the message and `field` to locate it and supply the required type, format, or range.",
  unknown_key:
    "The call does not accept the key or option named in the message. Rename it to the `did you mean` suggestion when present; otherwise check the accepted keys for that call. Preserve the intended value.",
  credential_in_project:
    "Keep raw credentials out of project files. Pass --global to write the entry, with the credential in its `env`, to your private user config. For the login or the LLM key, --auth-env NAME or --llm-api-key-env NAME writes only the name of the variable that holds it.",
  invalid_setting:
    "A graph setting is missing or invalid. Correct the setting named by the message or `field` in the graph options, CLI flag, or corresponding `SELFGRAPH_*` environment variable, then reconnect.",
  llm_required:
    "The call needs an LLM and none is configured. Configure one: the `llm` option, or `--llm-provider` and `--llm-model` in the CLI and MCP server. Do not lower `level` or turn the feature off to avoid the LLM unless the user asks.",
  embedder_required:
    "The `embeddings` seeds or rerank tier needs an embedder. Pass one with the SDK's `embedder` option. The CLI and MCP server cannot take one: there, ask the user before you use the tier the message names instead.",
  schema_required:
    "Strict schema mode, exporting the schema, or suggesting what it lacks needs a schema. Pass one: the `schema` option, or `--schema` when you start the CLI or MCP server. Or store one in the namespace, which a graph or server opened later without a schema loads: the first write of a graph opened with a schema stores it. Do not switch to schema mode `warn` unless the user asks.",
  schema_violation:
    "The write contains facts that do not match the strict schema. Correct the types, properties, endpoints, or relation counts identified in the message and retry the write. Ask the user before changing the schema or its mode.",
  schema_outdated:
    "A newer schema version is stored in the namespace, and this graph's older schema would replace it, so the write was refused. Open the graph with the stored schema or a newer version of it, or without a schema to use the stored one. Ask the user before lowering the stored schema's version.",
  immutable_identity:
    "The change touches a field that is part of the object's id: an entity's type, a relation's endpoints and type, or a preference's subject, stance, key, and value. Change an entity's type with `entities.retype` (CLI `entity retype`, MCP `retype_entity`). For a relation or preference, create a new one instead of updating this one.",
  external_id_conflict:
    "Two mentions of one entity id carry different values for an external id key. External ids are an entity's stable handles, so a disagreement means they are not the same entity. Give the mentions separate ids or names, or correct the external id that is wrong. Do not drop the external id to make the write pass.",
  unknown_reference:
    "An entity or relation id in the input does not exist in the active namespace. Correct the referenced id or namespace, or create the referenced object first when supported by the facts.",
  relation_certified:
    "A certified relation blocks the change. Certification is a person's sign-off, so ask the user before uncertifying it. Do not uncertify it yourself to make the call pass.",
  relation_invalidated:
    "The relation was invalidated (superseded or retired). Act on its current version. Create it again only when the facts say it holds again.",
  preference_invalidated:
    "The preference was superseded by its opposite stance. Act on the current preference. Create it again only when the facts say it holds again.",
  merge_reverted: "The merge was already reverted. There is nothing left to undo.",
  merge_order:
    "A later merge moved what this merge wrote. Unmerge the later merge named in the message first, then this one.",
  unfinished_move:
    "An earlier merge or retype of this entity stopped part way, so its facts are split between two ids. Run the call named in the message again to finish it, then run this one.",
  invalid_cursor:
    "The cursor is malformed or does not match this listing. Restart the listing without a cursor, then pass its returned `next_cursor` unchanged with the same filters.",
  invalid_resolver_decision:
    "A custom entity resolver returned a bad decision. Return a `ResolutionDecision` whose target is one of the offered entities, with a confidence and a reason.",
  unbound_variable:
    "The query plan uses a variable that its `nodes` and `relations` do not declare. Declare it there, or use one of the variables the message lists.",
  unsupported_plan:
    "A query plan reads one node, or one relation between two different nodes, and only the fields the message lists. Reshape the plan, or use `neighbors`, `find_path`, or `retrieve` for a longer path.",
  read_only_query:
    "`run_cypher` and `query --read-only` run a single read. Write through the typed tools or commands instead. Do not reword the query to get a write past the guard.",
  remote_code_disabled:
    "This MCP server does not fetch remote git URLs. Index a directory inside the server's working directory instead, or ask the user to restart the server with `--allow-remote-code` or `SELFGRAPH_ALLOW_REMOTE_CODE=1`.",
  profile_required:
    "This MCP server's tool profile does not allow the argument named by `field`. Leave the argument out, or ask the user to restart the server with the `--tools` profile the message names or `SELFGRAPH_TOOLS`.",
  tool_not_served:
    "This MCP server leaves the tool out on purpose: it is read-only, or it keeps every session in one namespace. Do not retry the call under another name; use the tools it lists, or ask the user to restart the server with the flag the message names.",
  cypher_query_limit: "Shorten the Cypher statement or reduce its delimiter nesting before trying again.",
  cypher_run_limit:
    "The raw Cypher query ran past its `timeout` or returned more rows than its `max_rows` cap or the server's own result cap, so it was stopped. Narrow it with a WHERE filter, a LIMIT, or an aggregate, then run it again. Ask the user before you raise `timeout` or `max_rows`.",
  scan_too_large:
    "The duplicate scan would compare more same-type name and alias pairs than `max_comparisons` allows, so it did not start. Pass `type` to scan one type and the types it may merge with. Ask the user before you raise `max_comparisons`: the scan time grows with the square of the largest type's size.",
  delete_limit:
    "The prune would remove more entities and relations than `max_delete` allows, so it removed nothing. Review its dry run and narrow the criteria, such as an earlier `older_than` or `types`. Ask the user before you raise `max_delete`.",
  missing_package: "An optional package is not installed. Run the install command in the message, or ask the user to.",
  outdated_package:
    "An optional package is older than SelfGraph needs. Run the upgrade command in the message, or ask the user to.",
  not_found:
    "The requested object id was not found in the active namespace. Check the id and namespace in the message; use the `did you mean` id when present, or list objects in that namespace to find the correct id. Do not create a placeholder to bypass the error.",
  already_exists:
    "An object with this id already exists, or a property rename's new key is already set on an entity. Update the object, or insert it, which upserts; for a property, pick a key no entity of the type has, or drop that key first. When a retype or rename lands on a taken id, merge the two entities, or pick another type or name.",
  extraction_failed:
    "LLM extraction failed. The message carries the first failure. Check the LLM settings and the provider, then run the insert again.",
  llm_rate_limited:
    "The LLM provider rate limited the calls or was overloaded, so every call failed. Wait a minute and run the same call again. If it keeps happening, lower the LLM `concurrency` or set `requests_per_minute`.",
  llm_auth_failed:
    "The LLM provider got no API key, or rejected it. Pass `api_key` in the LLM config, or set `SELFGRAPH_LLM_API_KEY` or the provider's own variable. Do not write the key into source code.",
  llm_model_not_found: "The provider does not know the model. Check the model name and the provider.",
  invalid_llm_output:
    "The model, or a custom LLM client, returned output that does not match the pass's schema, or a reply cut off at `max_tokens`. Raise `max_tokens`, use another model, or fix the client.",
  invalid_prompt_template:
    "A prompt template is malformed. Keep `{text}` in the user template and use no placeholder other than `{text}` and `{instructions}`.",
  query_failed:
    "The backend rejected a query. The message keeps the engine's reason. Check any Cypher you passed yourself.",
  inexact_value:
    "The Kuzu driver cannot return a result value exactly. Cast the column in the query to a type it returns exactly, such as `cast(x AS STRING)` for an integer beyond 2^53 or a wide DECIMAL, or `cast(x AS DOUBLE)` for a negative DECIMAL between -0.1 and 0. Do not drop the column to make the call pass.",
  invalid_stored_data:
    "A stored node or edge is malformed. Repair the document identified by the message in its namespace before reading it again.",
  graph_closed:
    "This graph instance has been closed and cannot be reused. Create a new store and graph instance before making another call.",
  store_closed:
    "This store instance has been closed because the last SelfGraph using it closed or close() was called on the store. Open a new store for the next graph; do not reuse the closed store.",
  store_unreachable:
    "The connection to the backend failed. Check the host, port, and reason in the message, verify the server is running and reachable from this process, and correct the address or network access before retrying.",
  store_locked:
    "Another process has the embedded database open. On Linux and macOS, `lsof` with the file's path lists that process's id. Stop it, set `kuzu_busy_timeout` to wait for it, or use a different database path, then open the store again. Do not delete database files to release the lock.",
  store_migration_required:
    "An earlier SelfGraph stored this project's graph in a Kuzu file, and the default store is now HydraDB. Run the commands in the message in order: install the `kuzu` package if the message names it, run `selfgraph migrate` to copy the graph into HydraDB with its history, then run `selfgraph install` again for each agent so its MCP entry runs this release. Or set the store to `kuzu` to keep using that file. Do not delete the Kuzu file.",
  store_not_started:
    "No HydraDB node is running for this project, or another project's node holds its port. Stop the node the message names, if any. Then install Docker or HydraDB's `graph-node` on PATH so SelfGraph starts the node (`start_local` is on unless `--no-start-local` or `SELFGRAPH_START_LOCAL=0` turns it off), or run the start command in the message, then reconnect. For a project you want to keep in an embedded file, pass `--store sqlite` (or `SELFGRAPH_STORE=sqlite`).",
  store_auth_failed:
    "The backend credentials are missing or were rejected. Supply valid credentials with `auth`, `--auth`, or `SELFGRAPH_AUTH`, then reconnect. Keep credentials out of source code and error reports.",
  plan_limit:
    "The HydraDB account reached a plan or daily limit, so a retry fails too. Tell the user: wait for the limit to reset, or change the plan.",
  unsupported_store_version: "Upgrade HydraDB to at least the version named in the error, then reconnect.",
  database_not_found:
    "The database named in the connection settings does not exist: the server has no database of that name, or read-only mode found no store file or graph to open. Correct the database name or path, or ask the user to create that database, then reconnect.",
  wrong_engine:
    "The server does not match the configured store backend. Check which engine is running at the configured host and port, then correct the `store` setting or server address before reconnecting.",
  read_only_store:
    "This store is read-only, so it refuses every write. A Postgres store reads tables the application owns: change the rows through the application. A Kuzu or SQLite database opens read-only when `read_only` is set, and a Kuzu one also when another process holds it: drop `read_only` or stop that process, then open the store again to write.",
  unsupported_read:
    "This store has no Cypher engine, or reads rows only by id, by a name match, or by a walk from known rows. Use retrieve, entities.get, neighbors, or find_path instead of a call that lists every row or runs Cypher.",
  inconsistent_snapshot:
    "This store cannot read every row from one committed state, or the export ran inside a write on the same store, so the snapshot could hold an old row beside a new one or miss that write. Stop every writer first, then set `allow_inconsistent` (`--allow-inconsistent` in the CLI), or wait for the write on the same store to finish before exporting. Ask the user before you set `allow_inconsistent` while anything writes.",
  graph_unavailable:
    "The pg_hydradb graph is not registered, is paused, or this login cannot read its tables. Do what the message says, or ask the database owner to register the graph, refresh it, or grant SELECT.",
  write_too_large:
    "A write is larger than the store accepts. Split large property values or text, or the write into smaller calls. Do not cut data without asking the user.",
  write_conflict:
    "A concurrent write conflicted and the SDK's own retries ran out. Run the same call again: ids are deterministic and inserts are upserts, so a retry does not duplicate anything.",
  store_busy: "The server timed out or was too busy to take the query. Run the same call again after a moment.",
  connection_lost:
    "The connection to the server dropped during the call, as when a load balancer, NAT, or firewall closes an idle connection or the server restarts. Run the same call again; it opens a new connection. When the message says the write may already be stored, read it back first and run it again only if it is missing.",
  internal_error:
    "An unexpected error reached the CLI or MCP boundary and was not mapped to a specific code. The message keeps the original error with any credentials masked. Report it with the message if it persists.",
} as const;
export type ErrorCode = keyof typeof HINTS;
export const WARNING_HINTS: Readonly<Record<string, string>> = {
  unknown_entity_type:
    "An entity's type is not in the schema. Use a type the schema lists, or ask the user to add the type to the schema.",
  unknown_relation_type:
    "A relation's type is not in the schema. Use a type the schema lists, or ask the user to add the type to the schema.",
  endpoint_type_violation:
    "A relation endpoint is not one of the types the schema allows. Check the relation's direction and its endpoints.",
  missing_required_property: "A required property is absent or null. Add the property to the facts.",
  property_type_mismatch: "A property value does not match its declared type. Write the value as the declared type.",
  property_rule_violation:
    "A property value breaks a rule its schema declares: `enum`, `minimum`, `maximum`, or `pattern`. Write a value the message allows, or ask the user to change the rule.",
  undeclared_property:
    "A property is not declared on a type the schema marks `closed`. Use a declared property name, or ask the user to declare the property.",
  cardinality_violation:
    "An entity has fewer relations of a type in this insert than the schema's `min_count`. Add the missing relations, or check the schema with the user.",
  contradiction:
    "A relation breaks `max_count` against the graph, or a merge left opposite stances on one value, and both facts stay current. Decide which fact holds; when the newer one replaces the older, contradiction mode `supersede` retires the older.",
  contradiction_out_of_order:
    "A relation just written ranks among the oldest at an endpoint, so it was stored as history, already invalidated. Check its `event_time` if it should be current.",
  relation_superseded:
    "In `supersede` mode, a newer relation retired this one. The message names both ids. Nothing to fix unless the older fact still holds.",
  relation_reasserted:
    "`relations.create` recreated a relation a contradiction retired, as its next revision. Nothing to fix if the fact holds again.",
  preference_superseded:
    "An opposite stance on the same subject, key, and value retired a preference. The message names both ids. Nothing to fix unless the older stance still holds.",
  preference_value_changed:
    "A preference gave a subject's key a new value, and the preferences with other values stay current; retrieve marks them as a conflict, newest first. Decide which holds: delete the older preference if the new value replaces it, or ask the user when no tool can delete it.",
  dropped_off_schema:
    "In strict mode, `insert.text` dropped an extracted item that breaks the schema or references a dropped one. The item was not stored; insert it as facts that match the schema if it matters.",
  entity_merged:
    "Entity resolution folded an entity into another. Use the survivor's id. Unmerge it if the two are different things.",
  merge_self_loop:
    "A merge would have joined both ends of a relation, so the relation was dropped. Unmerging restores it.",
  stored_kept:
    "An insert gave a stored record other values and the stored ones stayed, because a decision was written by hand and a source states others, the record changed after the facts were exported, or the `core` tool profile cannot change a stored decision. Ask the user which hold, and update the record if the insert was right.",
  certified_kept:
    "A certified relation stayed current where a contradiction or a replaced source would have retired it. Ask the user whether the certification still holds.",
  certified_dropped:
    "A write changed a certified relation, so its new revision is not certified. Ask the user to certify it again if it should be.",
  certified_deleted:
    "A delete removed a certified relation. Ask the user whether the fact still holds, and create and certify it again if it does.",
  fact_retired_by_source:
    "A replaced source no longer states a relation, preference, or decision, so it was retired, or marked reversed for a decision. Nothing to fix if the source changed on purpose.",
  outcome_in_alternatives:
    "A decision listed its outcome among its alternatives, so that alternative was dropped. List only the entities " +
    "not chosen in `alternative_entities`.",
  placeholder_created:
    "With `placeholders`, a reference named an entity the graph did not hold, so a placeholder was stored under that id. Insert or create the entity with that id to fill it in.",
  duplicate_name:
    "An entity was renamed to a name another entity of the same type already has, so a lookup by that name finds both. Merge them with `entities.merge` if they are one entity, or give one of them another name.",
  rows_folded:
    "Differing entity or relation rows in one insert share an id, so they were stored as one and later properties won. Give each row its own `id` to keep them apart, or merge the rows yourself.",
  extraction_partial_failure:
    "Some extraction calls or items failed, and the rest was inserted. The message names the failure, the source, and the chunk. Once the cause is fixed, run the same insert again: it extracts the incomplete version again, so the failed chunks are retried.",
  front_matter_ignored: "Use one type, a matching `type:name` ID and nonempty aliases and tags.",
  heading_ignored: "Use a visible heading without control characters to set the note name.",
  wiki_link_ignored: "Use a visible wiki link target without control characters.",
  dropped_reserved_relation:
    "A relation or decision step used a reserved type, so it was dropped. Use another relation type.",
  prompts_ignored:
    "`instructions` and `prompts` were ignored, because extraction ran without an LLM. Configure an LLM for them to apply.",
  basic_extraction:
    "Text was extracted with the built-in regex extractor, without an LLM. Configure an LLM when the graph matters.",
  ner_extraction:
    "Text was extracted with spaCy NER, without an LLM (Python only). Configure an LLM when the graph matters.",
  caseless_script:
    "The built-in regex extractor finds names by their capital letters, so it skipped text in a script without them, such as Chinese, Japanese, Arabic, or Hindi. Configure an LLM to extract names from that text.",
  source_skipped:
    "`sync` skipped a directory or file that cannot be read, a file that is not valid UTF-8 or holds a NUL character, a new file that is empty, or a directory or file whose name is not valid UTF-8 or holds a control character, and left its sources as they are. Fix its permissions, save the file as UTF-8 text, add text to it, or rename it, or narrow `--glob` to leave a file out.",
  source_failed:
    "`insert.sync` could not sync a source, so it was left as it is and `remove_missing` retired nothing in that call. The message names the source and the failure. Sync again once the cause is fixed.",
  folder_conflict:
    "`remove_missing` retired nothing, because the folder's sources were synced from another directory with the same name that still exists, and two folders with the same name share their source ids. Sync one of them into its own namespace, or rename it. If you copied the folder rather than moved it, delete or rename the old copy first.",
  extraction_settings_changed:
    "`insert.sync` extracted sources whose text had not changed again, because they were last extracted with other extraction settings, and what the new extraction no longer yields was retired. Sync a graph with the same settings everywhere: pin `extraction` on every host, to `regex` when Python and TypeScript share it, since spaCy runs only in Python. After a change you made on purpose, this shows once.",
  source_unchanged:
    "`insert.text` made no extraction and no writes, because a current, complete version of its `source_id` already holds this exact text, with the same `event_time` and metadata, extracted with the same extraction settings. Pass `force` to extract it again.",
  grammar_missing:
    '`code.index` skipped files because no grammar is installed for their language. The message names each such language with its file count. Install them with `pip install "selfgraph[code]"` in Python, or `web-tree-sitter` and the grammar packages of your languages in TypeScript.',
  code_root_changed:
    "`code.index` retired every file an earlier run indexed, as happens when the same code is indexed from a subfolder or as a `file://` URL, since paths are relative to the root. Index the root the earlier run used. Nothing to fix if the old files are gone on purpose.",
  credential_file_readable:
    "A user config file that holds a credential can be read by other users on this machine. Run `chmod 600` on the file the warning names.",
  redacted:
    "Text that looked like a secret, or a `<private>` block, was masked before it was stored or sent to the LLM. The message counts the masks; the values are not kept anywhere. If a masked span was not secret, ask the user whether to insert that text with `redact` off.",
  quote_not_in_source:
    "An evidence quote was not in the text of the source it cites, so it was dropped and the relation was kept. Copy the quote word for word from the text and insert it again.",
  type_not_stored:
    "No stored entity or relation has the type the call names, so nothing changed. Check the spelling against the closest stored type the message names, or list the types the graph holds.",
};
const MCP_WARNING_HINTS: Readonly<Record<string, string>> = {
  basic_extraction:
    "Text was extracted with the built-in regex extractor, without an LLM. Pass the entities and relations you see in the text as `facts` to `insert_text`; nothing is extracted then.",
  ner_extraction:
    "Text was extracted with spaCy NER, without an LLM (Python only). Pass the entities and relations you see in the text as `facts` to `insert_text`; nothing is extracted then.",
  caseless_script:
    "The built-in regex extractor finds names by their capital letters, so it skipped text in a script without them, such as Chinese, Japanese, Arabic, or Hindi. Pass the entities and relations you see in the text as `facts` to `insert_text`; nothing is extracted then.",
  prompts_ignored:
    "`instructions` and `prompts` were ignored, because extraction ran without an LLM. They apply only when the server has an LLM; ask the user to configure one, or pass the entities and relations you see in the text as `facts` to `insert_text`.",
  redacted:
    "Text that looked like a secret, or a `<private>` block, was masked before it was stored or sent to the LLM. The message counts the masks; the values are not kept anywhere. The tools cannot turn redaction off; if a masked span was not secret, ask the user to restart the server with `--redact false`.",
  relation_reasserted:
    "A write recreated a relation a contradiction retired, as its next revision. Nothing to fix if the fact holds again.",
  dropped_off_schema:
    "In strict mode, an insert dropped an extracted item that breaks the schema or references a dropped one. The item was not stored; insert it as facts that match the schema if it matters.",
  merge_self_loop:
    "A merge would have joined both ends of a relation, so the relation was dropped. Unmerge it with `unmerge_entity` to restore the relation.",
  duplicate_name:
    "An entity was renamed to a name another entity of the same type already has, so a lookup by that name finds both. Merge them with `merge_entities` if they are one entity, or give one of them another name.",
  source_skipped:
    "A sync skipped a directory or file that cannot be read, a file that is not valid UTF-8 or holds a NUL character, a new file that is empty, or a directory or file whose name is not valid UTF-8 or holds a control character, and left its sources as they are. Fix its permissions, save the file as UTF-8 text, add text to it, or rename it, or narrow `globs` to leave a file out.",
  source_failed:
    "A source could not be synced, so it was left as it is and `remove_missing` retired nothing in that call. The message names the source and the failure. Sync again once the cause is fixed.",
  extraction_settings_changed:
    "Sync extracted sources whose text had not changed again, because they were last extracted with other extraction settings, and what the new extraction no longer yields was retired. Sync a graph with the same settings everywhere: pin `extraction` on every host, to `regex` when Python and TypeScript share it, since spaCy runs only in Python. After a change you made on purpose, this shows once.",
  source_unchanged:
    "The insert made no extraction and no writes, because a current, complete version of its `source_id` already holds this exact text, with the same `event_time` and metadata, extracted with the same extraction settings. Pass `force` to extract it again.",
};
const CORE_WARNING_HINTS: Readonly<Record<string, string>> = {
  contradiction:
    "A relation breaks `max_count` against the graph, or a merge left opposite stances on one value, and both facts stay current. Decide which fact holds; the older fact stays current, and the user can restart the server with `--tools write` to retire it.",
  preference_value_changed:
    "A preference gave a subject's key a new value, and the preferences with other values stay current; retrieve marks them as a conflict, newest first. Decide which holds; the older preference stays current, and the user can restart the server with `--tools write` to delete it.",
  entity_merged:
    "Entity resolution folded an entity into another. Use the survivor's id. Unmerging needs the write tool profile: the user can restart the server with `--tools write` if the two are different things.",
  duplicate_name:
    "An entity was renamed to a name another entity of the same type already has, so a lookup by that name finds both. Merging needs the write tool profile: the user can restart the server with `--tools write` if they are one entity, or give one of them another name.",
  merge_self_loop:
    "A merge would have joined both ends of a relation, so the relation was dropped. Restoring the relation needs the write tool profile: the user can restart the server with `--tools write`.",
};

/**
 * The warning hints an MCP server sends, worded for the tools and arguments its profile serves.
 *
 * @param tools (string): the tool profile: core, write, admin, or all.
 * @return (Record<string, string>): the hint by warning code.
 */
export function mcpWarningHints(tools: string): Record<string, string> {
  return { ...WARNING_HINTS, ...MCP_WARNING_HINTS, ...(tools === "core" ? CORE_WARNING_HINTS : {}) };
}

/** Only a dev build is unreleased; a release candidate links to its own tag, as in Python. */
const DOCS_REF = version.includes("-dev") ? "main" : `ts-v${version}`;
const DOCS_URL = `https://github.com/hydra-db/selfgraph/blob/${DOCS_REF}/docs/errors.md`;
let agentGuide: string | undefined;

/**
 * Find the copy of the errors page installed with the package, or the checkout's when running from source.
 *
 * @return (string): the absolute path of errors.md.
 */
function agentGuideFile(): string {
  if (agentGuide === undefined) {
    const root = dirname(dirname(fileURLToPath(moduleUrl(import.meta.url))));
    const paths = [join(root, "errors.md"), join(root, "..", "docs", "errors.md")];
    agentGuide = paths.find((path) => existsSync(path)) ?? paths[0]!;
  }
  return agentGuide;
}

export type ErrorFields = {
  error: string;
  error_type: string;
  code: ErrorCode;
  field?: string;
  hint: string;
  retryable: boolean;
  docs: string;
  agent_guide: string;
  violations?: SchemaViolation[];
};

export class SelfGraphError extends Error {
  static readonly code: ErrorCode = "invalid_argument";
  readonly code: ErrorCode;
  readonly field?: string;

  /**
   * An SDK error with a stable code that names the failure and its repair.
   *
   * @param message (string | undefined): what happened, with the fix when one applies.
   * @param options ({ cause?: unknown; code?: ErrorCode; field?: string } | undefined): the cause, the code when not the class default, and the argument, key, or setting at fault, when one is.
   */
  constructor(
    message?: string,
    options?: { cause?: unknown; code?: ErrorCode | undefined; field?: string | undefined },
  ) {
    super(message, options);
    this.name = new.target.name;
    this.code = options?.code ?? (new.target as typeof SelfGraphError).code;
    if (options?.field !== undefined) this.field = options.field;
  }

  /**
   * How to repair this error's code, as its docs section says, naming the command that runs this CLI.
   *
   * @return (string): the repair.
   */
  get hint(): string {
    return HINTS[this.code].replaceAll("`selfgraph ", `\`${selfgraphCommand()} `);
  }

  /**
   * Whether the same call can succeed when run again unchanged.
   *
   * @return (boolean): true for a TransientError or a rate limited LLM provider.
   */
  get retryable(): boolean {
    return this instanceof TransientError || this.code === "llm_rate_limited";
  }

  /**
   * The docs section for this error's code, at the installed release.
   *
   * @return (string): the URL.
   */
  get docs(): string {
    return `${DOCS_URL}#${this.code}`;
  }

  /**
   * The same docs section in the copy installed with the package, readable without a network.
   *
   * @return (string): the absolute path, with the code's section.
   */
  get agentGuide(): string {
    return `${agentGuideFile()}#${this.code}`;
  }

  /**
   * The error as JSON-ready fields, as the MCP server returns it.
   *
   * @return (ErrorFields): error, error_type, code, field when one is at fault, hint, retryable, docs, and agent_guide.
   */
  toJSON(): ErrorFields {
    return {
      error: this.message,
      error_type: this.name,
      code: this.code,
      ...(this.field === undefined ? {} : { field: this.field }),
      hint: this.hint,
      retryable: this.retryable,
      docs: this.docs,
      agent_guide: this.agentGuide,
    };
  }
}

export class ValidationError extends SelfGraphError {
  readonly violations: SchemaViolation[];

  /**
   * An error for input that fails validation, listing each schema violation of a strict write.
   *
   * @param message (string | undefined): what happened, with the fix when one applies.
   * @param options ({ cause?: unknown; code?: ErrorCode; field?: string; violations?: SchemaViolation[] } | undefined): the cause, the code when not the class default, the argument at fault, and for schema_violation each violation found.
   */
  constructor(
    message?: string,
    options?: { cause?: unknown; code?: ErrorCode; field?: string; violations?: SchemaViolation[] },
  ) {
    super(message, options);
    this.violations = options?.violations ?? [];
  }

  /**
   * The error as JSON-ready fields, with violations when a strict write found any.
   *
   * @return (ErrorFields): the fields of SelfGraphError.toJSON, and violations.
   */
  override toJSON(): ErrorFields {
    return { ...super.toJSON(), ...(this.violations.length ? { violations: this.violations } : {}) };
  }
}

export class ObjectError extends SelfGraphError {
  /**
   * An error about one stored object, naming its type and id.
   *
   * @param object_type (string): the object type, e.g. "Entity".
   * @param object_id (string): the object id.
   * @param state (string): what is wrong with it, e.g. "does not exist".
   * @param message (string | undefined): a message that replaces the default one.
   */
  constructor(
    readonly object_type: string,
    readonly object_id: string,
    state: string,
    message?: string,
  ) {
    super(message || `${object_type} ${pyRepr(object_id)} ${state}`);
  }
}

/**
 * Whether a caught value is an SDK error of this build, or of the ESM or CommonJS build this one is not.
 *
 * @param exc (unknown): the caught value.
 * @return (boolean): true for an SDK error, whose code and retryable can be read.
 */
export function isSelfGraphError(exc: unknown): exc is SelfGraphError {
  if (exc instanceof SelfGraphError) return true;
  const { code, retryable } = (exc instanceof Error ? exc : {}) as { code?: unknown; retryable?: unknown };
  return typeof code === "string" && Object.hasOwn(HINTS, code) && typeof retryable === "boolean";
}

export class NotFoundError extends ObjectError {
  static override readonly code: ErrorCode = "not_found";

  /**
   * An error for an object that does not exist, naming its namespace and the closest existing id.
   *
   * @param objectType (string): the object type, such as "Entity".
   * @param objectId (string): the id that was looked up.
   * @param message (string | undefined): a message that replaces the default one.
   * @param options ({ namespace?: string; suggestion?: string | null } | undefined): the namespace that was searched, and the closest existing id when one is close.
   */
  constructor(
    objectType: string,
    objectId: string,
    message?: string,
    options: { namespace?: string | undefined; suggestion?: string | null | undefined } = {},
  ) {
    const where = options.namespace === undefined ? "" : ` in namespace ${pyRepr(options.namespace)}`;
    const guess = options.suggestion == null ? "" : `; did you mean ${pyRepr(options.suggestion)}?`;
    super(objectType, objectId, `does not exist${where}${guess}`, message);
  }
}

export class ConflictError extends ObjectError {
  static override readonly code: ErrorCode = "already_exists";

  /**
   * An error for a write that conflicts with a stored object.
   *
   * @param objectType (string): the object type, such as "Entity".
   * @param objectId (string): the id of the stored object.
   * @param message (string | undefined): a message that replaces the default one.
   */
  constructor(objectType: string, objectId: string, message?: string) {
    super(objectType, objectId, "already exists", message);
  }
}

export class SetupError extends SelfGraphError {
  static override readonly code: ErrorCode = "missing_package";
}

export class ExtractionError extends SelfGraphError {
  static override readonly code: ErrorCode = "extraction_failed";
}

export class PromptTemplateError extends SelfGraphError {
  static override readonly code: ErrorCode = "invalid_prompt_template";
}

export class StoreError extends SelfGraphError {
  static override readonly code: ErrorCode = "query_failed";
}

/**
 * Identify a malformed stored record without exposing its contents.
 *
 * @param props (Record<string, unknown>): the stored record, whose id and namespace the message names.
 * @param field (string): the stored field at fault, or "doc" when the whole document is.
 * @param holds (string | undefined): the JSON the field should hold, such as "a JSON object", when it is a known field.
 * @return (StoreError): the error, with code invalid_stored_data and the field at fault.
 */
export function storedDataError(props: Record<string, unknown>, field = "doc", holds?: string): StoreError {
  const detail = holds === undefined ? "" : `: ${field} does not hold ${holds}`;
  return new StoreError(
    `stored document ${pyRepr(props.id ?? null)} in namespace ${pyRepr(props.ns ?? null)} is malformed${detail}`,
    { code: "invalid_stored_data", field },
  );
}

export class TransientError extends StoreError {
  static override readonly code: ErrorCode = "write_conflict";
}

export class InternalError extends SelfGraphError {
  static override readonly code: ErrorCode = "internal_error";
}

export const LLM_HINT =
  "pass llm in the SelfGraph options (or set SELFGRAPH_LLM_PROVIDER and SELFGRAPH_LLM_MODEL and use SelfGraph.fromEnv)";
export const EMBEDDER_HINT = "pass embedder in the SelfGraph options";
export const RERANK_EMBEDDER_HINT = "pass embedder in the SelfGraph options to rerank by embeddings";
export const STORE_CLOSED_MESSAGE =
  "this store is closed because its last SelfGraph closed or close() was called on it; open a new store";
export const TOKEN_HINT = "pass auth: TOKEN in the HydraDBStore options (or set SELFGRAPH_AUTH)";
export const STORE_KUZU_HINT = 'pass store: "kuzu" (or SELFGRAPH_STORE=kuzu)';
export const STORE_HYDRADB_HINT = 'pass store: "hydradb" (or SELFGRAPH_STORE=hydradb)';
export const STORE_SQLITE_HINT = 'pass store: "sqlite" (or SELFGRAPH_STORE=sqlite)';
export const OTHER_ENGINE_HINT = 'pass store: "neo4j" (or store: "memgraph")';
export const DECAY_HINT = "run maintenance.decay({ dry_run: false }) first";
export const RETYPE_HINT = "use entities.retype to change its type";
export const FIND_HINT = "to look one up by name, use entities.find";
export const KEY_SOURCES = "api_key in the llm config (or SELFGRAPH_LLM_API_KEY)";

/**
 * The error for a write on a store that reads tables it does not own.
 *
 * @param call (string): the refused primitive, such as "upsertNode".
 * @return (StoreError): the error, with code read_only_store.
 */
export function readOnlyStore(call: string): StoreError {
  return new StoreError(`the postgres store is read-only and refuses ${call}`, { code: "read_only_store" });
}

/**
 * The error for a read-only open of a store that does not exist, which read-only mode never creates.
 *
 * @param where (string): what is missing, such as "no store exists at '/data/g.kuzu'".
 * @param field (string): the setting that names the store, uri or database.
 * @return (StoreError): the error, with code database_not_found.
 */
export function missingStore(where: string, field: string): StoreError {
  return new StoreError(`${where}; read-only mode opens an existing store and never creates one`, {
    code: "database_not_found",
    field,
  });
}

/**
 * The error for a read that a store which reads only by id, name, or walk cannot serve.
 *
 * @param what (string): the refused read, such as "list every entity".
 * @return (StoreError): the error, with code unsupported_read.
 */
export function unsupportedRead(what: string): StoreError {
  return new StoreError(
    `the postgres store cannot ${what}; it reads rows only by id, by name, or by a walk from known rows`,
    { code: "unsupported_read" },
  );
}

/**
 * The error for a snapshot export from a store that cannot read every row from one committed state.
 *
 * @param store (string): the store class name.
 * @param inWrite (boolean): the export ran inside a write on the same store.
 * @return (StoreError): the error, with code inconsistent_snapshot.
 */
export function inconsistentSnapshot(store: string, inWrite = false): StoreError {
  const reason = inWrite
    ? "inside a write on the same store; export after the write ends, or"
    : "from one committed state; stop every writer and";
  return new StoreError(`${store} cannot export a snapshot ${reason} pass allow_inconsistent to export anyway`, {
    code: "inconsistent_snapshot",
    field: "allow_inconsistent",
  });
}

/**
 * The error for a pg_hydradb graph that is missing, paused, or unreadable.
 *
 * @param graph (string): the graph name.
 * @param reason (string): what is wrong and how to fix it.
 * @return (StoreError): the error, with code graph_unavailable.
 */
export function graphUnavailable(graph: string, reason: string): StoreError {
  return new StoreError(`pg_hydradb graph ${pyRepr(graph)} ${reason}`, { code: "graph_unavailable", field: "graph" });
}

/**
 * The command that runs this CLI: npx @hydradb/selfgraph when npx started it, since npx puts no selfgraph on the path.
 *
 * @return (string): the command, such as "selfgraph".
 */
export function selfgraphCommand(): string {
  const npx =
    process.env.npm_command === "exec" &&
    /[\\/](?:(?:_npx|@hydradb)[\\/]|\.bin[\\/]selfgraph$)/.test(process.argv[1] ?? "");
  return npx ? "npx @hydradb/selfgraph" : "selfgraph";
}

/**
 * The error for a feature that needs an LLM when none is configured.
 *
 * @param what (string): the feature, such as "level 'max'".
 * @return (ValidationError): the error, with code llm_required.
 */
export function needsLlm(what: string): ValidationError {
  return new ValidationError(`${what} needs an LLM: ${LLM_HINT}`, { code: "llm_required" });
}

/**
 * Name a connect or fromEnv setting with its environment variable, as library messages do.
 *
 * @param key (string): the setting name, such as "llm_model".
 * @return (string): the hint, such as "the llm_model option (or SELFGRAPH_LLM_MODEL)", which the CLI rewords to its flag.
 */
export function settingHint(key: string): string {
  return `the ${key} option (or SELFGRAPH_${key.toUpperCase()})`;
}

const SURFACE_HINTS: ReadonlyArray<readonly [string, string]> = [
  [LLM_HINT, "pass --llm-provider and --llm-model (or SELFGRAPH_LLM_*)"],
  [RERANK_EMBEDDER_HINT, "the CLI cannot take one; use --rerank lexical"],
  [EMBEDDER_HINT, "the CLI cannot take one; use --seeds bm25 or synonyms"],
  [RETYPE_HINT, `run ${selfgraphCommand()} entity retype ID TYPE to change its type`],
  [FIND_HINT, `to look one up by name, run ${selfgraphCommand()} entity find NAME`],
  [TOKEN_HINT, "pass --auth TOKEN (or SELFGRAPH_AUTH)"],
  [STORE_KUZU_HINT, "pass --store kuzu (or SELFGRAPH_STORE=kuzu)"],
  [STORE_HYDRADB_HINT, "pass --store hydradb (or SELFGRAPH_STORE=hydradb)"],
  [STORE_SQLITE_HINT, "pass --store sqlite (or SELFGRAPH_STORE=sqlite)"],
  [OTHER_ENGINE_HINT, "pass --store neo4j (or memgraph)"],
  [DECAY_HINT, "run maintenance decay --apply first"],
  [KEY_SOURCES, "--llm-api-key (or SELFGRAPH_LLM_API_KEY)"],
  ...["uri", "auth", "auth_env", "llm_provider", "llm_model", "llm_api_key_env", "llm_max_tokens", "start_local"].map(
    (key) => [settingHint(key), `--${key.replaceAll("_", "-")} (or SELFGRAPH_${key.toUpperCase()})`] as const,
  ),
];
const MCP_HINTS: ReadonlyArray<readonly [string, string]> = [
  [DECAY_HINT, "call maintenance_decay with dry_run false first"],
  [RETYPE_HINT, "call retype_entity to change its type"],
  [FIND_HINT, "to look one up by name, call find_entities"],
  [RERANK_EMBEDDER_HINT, "the MCP server cannot take one; set rerank to lexical"],
  [EMBEDDER_HINT, "the MCP server cannot take one; set seeds to bm25 or synonyms"],
];
const DRIVER_BOILERPLATE =
  /(?:Connection Failed\. )?Please ensure that your database is listening on the correct host and port[^.]*\. Note that the default encryption setting has changed in Neo4j 4\.0\.(?: See the docs for more information\.)?\s*/g;

/**
 * Reword a library message for the CLI and MCP server, which take the LLM from flags or the environment.
 *
 * @param message (string): the library message.
 * @param mcp (boolean): word the SDK calls that have an MCP tool as that tool, for the MCP server.
 * @return (string): the message with the library setting hints (llm, auth, store, uri, llm_model, and the like) replaced by the flag hints.
 */
export function surfaceHint(message: string, mcp = false): string {
  const hints = mcp ? [...MCP_HINTS, ...SURFACE_HINTS] : SURFACE_HINTS;
  return hints.reduce((text, [library, surface]) => text.replaceAll(library, surface), message);
}

/**
 * Split a URI into its scheme and the rest, taking a scheme only when the URI starts with one followed by ://.
 *
 * @param uri (string): the URI, such as bolt://host:7687 or host:7687.
 * @return ([string, string]): the scheme, empty when there is none, and the text after its ://, or the whole URI.
 */
export function splitScheme(uri: string): [string, string] {
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.exec(uri);
  return match ? [uri.slice(0, match[0].length - 3), uri.slice(match[0].length)] : ["", uri];
}

const AT_SIGNS = ["@", "\uff20", "\ufe6b"];

const UNENCODED_USERINFO =
  "the store URI has an unencoded character in its user or password; " +
  "percent-encode it (/ as %2F, ? as %3F, # as %23, @ as %40, [ as %5B, ] as %5D)";
export const MALFORMED_USERINFO_ESCAPE =
  "the store URI has a malformed percent escape in its user or password; " +
  "write a literal % as %25 and percent-encode other characters as UTF-8";

/**
 * Split off a URI's scheme and find its authority.
 *
 * @param uri (string): the URI, with or without a scheme.
 * @return ([string, string]): the text after the scheme's :// (the whole URI when it has no scheme), and the authority
 *   at its start, which runs to the first /, ? or #.
 */
function uriAuthority(uri: string): [string, string] {
  const rest = splitScheme(uri)[1];
  return [rest, rest.split(/[/?#]/, 1)[0] ?? ""];
}

/**
 * Whether an authority holds non-ASCII text that NFKC turns into a /, ?, #, @, :, [ or ].
 *
 * Python's urlsplit refuses a netloc whose text NFKC turns into a /, ?, #, @ or : with a ValueError that quotes it,
 * and other parsers read such a character as part of the host, so a fullwidth ＠ sends the password to the DNS resolver.
 *
 * @param authority (string): the URI text between the scheme's :// and the first /, ? or #.
 * @return (boolean): true when one of its characters is non-ASCII and NFKC-normalizes to text holding a separator.
 */
function nfkcSeparator(authority: string): boolean {
  return Array.from(authority).some(
    (char) => char.codePointAt(0)! >= 0x80 && /[/?#@:[\]]/.test(char.normalize("NFKC")),
  );
}

/**
 * Reject a URI whose user or password holds an unencoded /, ?, #, @, [ or ], before any driver reads it.
 *
 * Drivers read such a URI as another host, port, path, or query and repeat pieces of the password in their errors,
 * so the message names the problem without quoting the URI. Brackets around an IPv6 host stay valid.
 *
 * @param uri (string): the store URI, with or without a scheme.
 * @return (void): nothing; throws ValidationError when the text between the scheme and the last @ (counting the
 *   fullwidth ＠ and small ﹫) holds a /, ?, #, [ or ], the authority holds more than one @, or the authority holds a
 *   character that NFKC turns into one of / ? # @ : [ ].
 */
export function requireEncodedUserinfo(uri: string): void {
  const [rest, authority] = uriAuthority(uri);
  const userinfo = rest.slice(0, Math.max(...AT_SIGNS.map((at) => rest.lastIndexOf(at)), 0));
  if (/[/?#[\]]/.test(userinfo) || authority.split("@").length > 2 || nfkcSeparator(authority)) {
    throw new ValidationError(UNENCODED_USERINFO, { code: "invalid_setting", field: "uri" });
  }
}

/**
 * Locate the user and password of a URI inside its authority.
 *
 * @param uri (string): the URI, with or without a scheme.
 * @return ([number, string]): the offset where the userinfo starts and the userinfo, which runs to the last @ before
 *   the first /, ? or # after any scheme, counting the fullwidth ＠ and small ﹫ that NFKC turns into @ (parsers that
 *   normalize read them as the separator); the userinfo is empty when the authority has none.
 */
function uriUserinfo(uri: string): [number, string] {
  const [rest, authority] = uriAuthority(uri);
  const end = Math.max(...AT_SIGNS.map((at) => authority.lastIndexOf(at)));
  return [uri.length - rest.length, authority.slice(0, Math.max(end, 0))];
}

const URL_WITH_PARAMS = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"<>]+/g;
const URL_TEXT =
  /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/(?:(?!(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/)(?:[^\s"'<>]|'(?![^A-Za-z0-9\s"'<>]*'[A-Za-z][A-Za-z0-9+.-]*:\/\/)(?=[^\s"<>])))+/g;
const SECRET_NAME = /(?:key|token|secret|password|passwd|pwd|signature|sig|auth|credential)s?$/;

/**
 * Replace the value of each query or fragment parameter whose decoded name looks like a credential with ***.
 *
 * @param text (string): a URI, or text that holds one.
 * @return (string): the text with those values hidden; a parameter name is read after percent-decoding, text is kept.
 */
function maskParams(text: string): string {
  const param = /[?&#;]([^?&#;=\s'"]*)=/g;
  const value = /(?:[^&#\s"']|'(?=[^&#\s"]))+/y;
  let out = "";
  let kept = 0;
  for (let found = param.exec(text); found; found = param.exec(text)) {
    const name = found[1]!.replace(/%[0-9a-f]{2}/gi, (encoded) => String.fromCharCode(parseInt(encoded.slice(1), 16)));
    if (!SECRET_NAME.test(name.toLowerCase().replace(/[^a-z0-9]/g, ""))) continue;
    value.lastIndex = param.lastIndex;
    const held = value.exec(text);
    if (held) {
      out += `${text.slice(kept, param.lastIndex)}***`;
      kept = value.lastIndex;
      param.lastIndex = kept;
    }
  }
  return out + text.slice(kept);
}

/**
 * Hide the user and password of a URI, and the value of a credential query parameter, so a message can show it.
 *
 * @param uri (string): the URI, such as a Redis address with a user and password, or an https address ending in ?key=abc.
 * @return (string): the URI with its userinfo replaced by ***, and the value of each
 *   parameter named like a key, token, secret, password, signature, or auth replaced by ***.
 */
export function maskUri(uri: string): string {
  const [start, userinfo] = uriUserinfo(uri);
  const hidden = userinfo ? `${uri.slice(0, start)}***${uri.slice(start + userinfo.length)}` : uri;
  return maskParams(hidden);
}

/**
 * Replace the user, password, and credential query values of a URI with *** wherever a message shows them.
 *
 * @param text (string): the message, which may quote the URI or repeat a driver's text about it.
 * @param uri (string | null | undefined): the configured URI.
 * @return (string): the message with each raw, repr, or JSON rendering of the whole URI replaced by the same
 *   rendering of the masked URI, then each such rendering of the userinfo before its separator replaced by ***.
 */
export function redactUri(text: string, uri: string | null | undefined): string {
  if (!uri) return text;
  const masked = maskUri(uri);
  if (masked === uri) return text;
  const renders = [pyRepr, JSON.stringify, String] as ((value: string) => string)[];
  const whole = renders.reduce((out, render) => out.replaceAll(render(uri), () => render(masked)), text);
  const [start, userinfo] = uriUserinfo(uri);
  if (!userinfo) return whole;
  const at = uri.charAt(start + userinfo.length);
  return [userinfo, pyRepr(userinfo).slice(1, -1), JSON.stringify(userinfo).slice(1, -1)].reduce(
    (out, form) => out.replaceAll(`${form}${at}`, () => `***${at}`),
    whole,
  );
}

/**
 * Mask the credentials of every URI a message quotes, whether or not the caller knows which URI it configured.
 *
 * @param text (string): the message.
 * @return (string): the message with the userinfo and the credential query values of each URI with a scheme replaced
 *   by *** (see maskUri).
 */
export function redactUrls(text: string): string {
  return text.replace(URL_WITH_PARAMS, (found) => maskUri(found)).replace(URL_TEXT, (found) => maskUri(found));
}

/**
 * Mask the userinfo of each configured URI wherever a message shows it.
 *
 * @param text (string): the message.
 * @param uris ((string | null | undefined)[]): the configured URIs, such as the store URI and the LLM base_url; empty entries are skipped.
 * @return (string): the message with every URI's credentials replaced by ***.
 */
export function redactUris(text: string, ...uris: (string | null | undefined)[]): string {
  return uris.reduce<string>((out, uri) => redactUri(out, uri), text);
}

/**
 * The message of a thrown value, or its text when it is not an Error.
 *
 * @param exc (unknown): the thrown value.
 * @return (string): the message.
 */
export function errorMessage(exc: unknown): string {
  return exc instanceof Error ? exc.message : String(exc);
}

/**
 * Render control characters as backslash escapes, the way repr shows quoted input.
 *
 * Engine error text can quote the query, so a raw escape byte in it would run in a
 * terminal or log viewer. Newline, carriage return, and tab get their short forms;
 * other C0/C1 controls, DEL, lone surrogates, and bidi/format and zero-width
 * characters get \\xNN or \\uNNNN.
 *
 * @param text (string): the text, such as an engine error message.
 * @return (string): the text with control characters escaped.
 */
export function escapeControls(text: string): string {
  return Array.from(text, (ch) => {
    if (ch === "\n") return "\\n";
    if (ch === "\r") return "\\r";
    if (ch === "\t") return "\\t";
    const code = ch.codePointAt(0)!;
    if (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      (code >= 0xd800 && code <= 0xdfff) ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      return code < 0x100 ? `\\x${code.toString(16).padStart(2, "0")}` : `\\u${code.toString(16).padStart(4, "0")}`;
    }
    return ch;
  }).join("");
}

/**
 * Wrap an unexpected error that reached a boundary as a coded InternalError with every URI's credentials masked.
 *
 * @param exc (unknown): the unmapped error.
 * @param uris ((string | null | undefined)[]): the configured URIs to mask, such as the store URI and the LLM base_url.
 * @return (InternalError): the coded error, safe to print.
 */
export function internalError(exc: unknown, ...uris: (string | null | undefined)[]): InternalError {
  const name = exc instanceof Error ? exc.name : "Error";
  return new InternalError(redactUris(`${name}: ${errorMessage(exc)}`, ...uris));
}

const CONNECT_CODES: Readonly<Record<string, string>> = {
  ECONNREFUSED: "connection refused",
  ECONNRESET: "connection reset",
  ENOTFOUND: "host not found",
  EAI_AGAIN: "host lookup failed",
  EHOSTUNREACH: "host unreachable",
  ETIMEDOUT: "connection timed out",
};

const CAUSED_BY = /Caused by: \w+ (E[A-Z_]+)\b/;
const LOST_MARKERS = [
  "defunct connection",
  "closed by server",
  "connection reset",
  "socket closed unexpectedly",
  "broken pipe",
];
const CONNECT_MARKERS = ["couldn't connect", "failed to connect", "failed to establish", "connecting to"];
const DROPPED_MARKERS = ["read econnreset", "write econnreset", "write epipe"];

type ErrorLinks = {
  code?: unknown;
  cause?: unknown;
  errors?: unknown;
  socketError?: unknown;
  address?: unknown;
  port?: unknown;
};

/**
 * The errors behind an error: its cause, a node-redis socketError, and AggregateError members.
 *
 * @param err (unknown): the error.
 * @return (unknown[]): the inner errors.
 */
function innerErrors(err: unknown): unknown[] {
  const e = err as ErrorLinks;
  return [e.cause, e.socketError, ...(Array.isArray(e.errors) ? e.errors : [])].filter((x) => x != null);
}

/**
 * The first error in a chain that carries a known connection error code.
 *
 * @param exc (unknown): the error.
 * @param seen (Set<unknown>): errors already visited.
 * @return (ErrorLinks | null): the error, or null when no known code is present.
 */
function connectError(exc: unknown, seen = new Set<unknown>()): ErrorLinks | null {
  if (exc == null || seen.has(exc)) return null;
  seen.add(exc);
  const code = (exc as ErrorLinks).code;
  if (typeof code === "string" && CONNECT_CODES[code] !== undefined) return exc as ErrorLinks;
  return innerErrors(exc).reduce<ErrorLinks | null>((found, inner) => found ?? connectError(inner, seen), null);
}

/**
 * The connection failure of an error chain with the address it failed on, such as "connection refused 127.0.0.1:11434".
 *
 * @param exc (unknown): the error.
 * @return (string): the failure, or "" when the chain holds no connection error.
 */
export function connectionFailure(exc: unknown): string {
  const err = connectError(exc);
  if (err === null) return "";
  const phrase = CONNECT_CODES[err.code as string]!;
  return typeof err.address === "string" ? `${phrase} ${err.address}${err.port ? `:${err.port}` : ""}` : phrase;
}

/**
 * Describe a failed connection in plain words ("connection refused") when the error chain, or a Bolt driver's "Caused by" text, says which.
 *
 * @param exc (unknown): the thrown value.
 * @return (string): the phrase, or the error's reason.
 */
export function connectionReason(exc: unknown): string {
  const code = connectError(exc)?.code ?? CAUSED_BY.exec(errorMessage(exc))?.[1];
  return CONNECT_CODES[code as string] ?? errorReason(exc);
}

/**
 * Report whether a driver error says an open connection dropped, rather than that a connection could not be made.
 *
 * @param exc (unknown): the driver error.
 * @return (boolean): true when the server or the network closed a connection that was already open.
 */
export function connectionLost(exc: unknown): boolean {
  const lowered = errorMessage(exc).toLowerCase();
  if (DROPPED_MARKERS.some((k) => lowered.includes(k))) return true;
  return LOST_MARKERS.some((k) => lowered.includes(k)) && !CONNECT_MARKERS.some((k) => lowered.includes(k));
}

/**
 * The reason an error gives, with an empty or dangling reason (such as "Cannot connect to API: ") filled in from a connection error code in its chain, else its causes, and with no trailing punctuation.
 *
 * @param exc (unknown): the thrown value.
 * @return (string): the reason, or the error name when nothing says more.
 */
export function errorReason(exc: unknown): string {
  const seen = new Set<unknown>();
  const reason = (err: unknown): string => {
    if (err == null || seen.has(err)) return "";
    seen.add(err);
    const text = errorMessage(err).split(/\s+/).join(" ").trim().replace(DRIVER_BOILERPLATE, "");
    const head = text.replace(/[\s.:;,]+$/, "");
    if (head && !/:[\s.]*$/.test(text)) return head;
    const code = (err as ErrorLinks).code;
    const found = connectError(err);
    const inner =
      (found && CONNECT_CODES[found.code as string]) ||
      innerErrors(err).reduce<string>((found, x) => found || reason(x), "") ||
      (typeof code === "string" ? code : "");
    return head && inner ? `${head}: ${inner}` : head || inner;
  };
  return reason(exc) || (exc instanceof Error ? exc.name : String(exc));
}
