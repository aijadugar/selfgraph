export const NAV = [
  { title: "Agents", pages: ["agents.md", "code.md", "mcp.md", "cli.md", "trust.md"] },
  { title: "Start", pages: ["index.md", "install.md", "quickstart.md", "concepts.md", "naming.md", "tutorial/index.md"] },
  {
    title: "Build a graph",
    pages: ["inserting.md", "schema.md", "ontology.md", "resolution.md", "resources.md", "typescript.md"],
  },
  { title: "Read it back", pages: ["retrieval.md", "diffs.md", "studio.md"] },
  { title: "Use it", pages: ["integrations.md", "testing.md"] },
  { title: "Configure", pages: ["backends.md", "tiers.md", "providers.md"] },
  { title: "Run it", pages: ["production.md", "upgrading.md", "exports.md", "maintenance.md", "tracing.md", "telemetry.md", "errors.md", "troubleshooting.md"] },
  { title: "Lookup", pages: ["reference/index.md", "reference/exports.md"] },
];

/** Pages that are built and linked from others, but left out of the menu. */
export const UNLISTED = [
  "contributing/adding-a-language.md",
  "contributing/adding-a-store.md",
  "maintainers/code.md",
  "maintainers/retrieval.md",
  "maintainers/typescript.md",
];
