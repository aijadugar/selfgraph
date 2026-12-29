## SelfGraph memory

The `selfgraph` MCP server is long-term memory for this work. Use it on every task.

- At the start of a task, call `retrieve` with the task in one sentence. Use what it returns, and say so when it holds nothing relevant.
- Save what should outlast the session: decisions and their reasons, user preferences, project conventions, fixes that took effort, and facts the user corrects. Call `insert_text` with a short plain summary and a stable `source_id` such as `note:<topic>`.
- Only an LLM on the server turns that summary into decisions and preferences. Call `check_readiness` at the start of a task, and when its `tiers.extraction` is not `llm`, write the facts yourself on every save, from the first one: pass them as `facts` to `insert_text` with the summary, which keeps the summary as the source and extracts nothing, or alone to `insert_facts`. Give each entity an `id` of its type and name in lower case, joined by a colon, with hyphens between words, and use that id in preferences and decisions, as in this example: `{"entities": [{"id": "person:ana", "type": "Person", "name": "Ana"}, {"id": "style:short-pr-descriptions", "type": "Style", "name": "short PR descriptions"}, {"id": "tool:postgres", "type": "Tool", "name": "Postgres"}], "preferences": [{"subject_entity": "person:ana", "key": "pr_description", "value_entity": "style:short-pr-descriptions"}], "decisions": [{"title": "Use Postgres for billing", "rationale": "The team already runs it.", "outcome_entity": "tool:postgres"}]}`.
- This server serves the core tools, which cannot retire a saved fact. When one changes, save the correction with `insert_text` and say in the text what it replaces. Retiring the old fact needs the write tool profile, set with `install --tools write`.
- Do not save secrets, credentials, or anything you can read back from the code or the docs.
- Keep one namespace per project or person. Call `use_namespace` before reading or writing when the task belongs to another one.
