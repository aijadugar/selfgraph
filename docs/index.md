# SelfGraph

SelfGraph builds a knowledge graph from text. You read it back through typed
methods, graph traversal, or raw Cypher. It runs on any supported graph backend
and needs no vector store. The Python and TypeScript SDKs share one graph format.

Give your agent this prompt.

```text
Set up SelfGraph in this project.
Read https://raw.githubusercontent.com/hydra-db/selfgraph/main/docs/agents.md and follow it.
```

Or set it up yourself, then restart the agent.

```bash
uv tool install "selfgraph[mcp]"
selfgraph install claude
selfgraph studio
```

For another agent, swap `claude` for `cursor`, `codex`, `vscode`, `gemini` or `windsurf`.
[Studio](studio.md) shows what it saves.

- Agents: start with the [agent guide](agents.md).
- Python or TypeScript: start with the [quickstart](quickstart.md).
- Looking something up: see the [reference](reference/index.md), or the
  [glossary](naming.md) for a word.
- Something is wrong: see [troubleshooting](troubleshooting.md).

Coming from 0.3.0? [Upgrading](upgrading.md) lists what to change, and the
[changelog](../CHANGELOG.md) lists every change.

Code snippets assume `graph`, an open `SelfGraph` from the [quickstart](quickstart.md) (`const graph = new SelfGraph(...)` in TypeScript), and an async context such as `python -m asyncio` or an ES module, so top-level `await` works. Every other name is imported or defined in the snippet or in an earlier one on the same page.
