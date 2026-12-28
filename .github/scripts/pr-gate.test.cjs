const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const gate = require("./pr-gate.cjs");
const validate = require("./pr-description.cjs");

const template = readFileSync(join(__dirname, "../pull_request_template.md"), "utf8").replaceAll("\r\n", "\n");
const workflow = readFileSync(join(__dirname, "../workflows/pr-gate.yml"), "utf8");

const SUMMARY = "Reject colons in entity types before the id is derived.\nEntity writes use the same guard.";
const FILLED = template
  .replace(
    "<!-- Two or three nonempty lines, at most 400 characters in all. Everything else goes in the block below. -->",
    SUMMARY,
  )
  .replace("### Validation\n", "### Validation\n\nID regressions and conformance pass.\n")
  .replace("Closes #\n", "Closes #323\n")
  .replace("### Checklist", "| Model | Effort |\n|-------|--------|\n| GPT-6 Astra | High |\n\n### Checklist");

const LEGACY = [
  "## Summary",
  "",
  "Reject ':' in entity types before deriving an id. Reuse the guard in entity writes.",
  "",
  "Validation: 36 python tests and 41 typescript tests pass.",
  "",
  "## Linked issue",
  "",
  "Closes #323",
  "",
  "## AI Assistance",
  "",
  "| Model | Effort |",
  "|-------|--------|",
  "| GPT-6 Astra | High |",
  "",
  "## Checklist",
  "",
  "- [x] Implements an issue a maintainer has `/approved`.",
  "",
  "### Breaking changes",
  "",
  "None.",
].join("\n");

const FOOTER = "\n\n<!-- codesmith:footer -->\n---\n<sup>Open in codesmith</sup>\n<!-- /codesmith:footer -->";

test("accepts the template once its blanks are filled", () => assert.deepEqual(validate(FILLED), []));

test("rejects the template as it ships", () => assert.ok(validate(template).length > 0));

test("rejects an AI Assistance section left as the template ships it", () => {
  const untouched = template.match(/### AI Assistance\n[\s\S]*?(?=### Checklist)/)[0];
  const body = FILLED.replace(/### AI Assistance\n[\s\S]*?(?=### Checklist)/, untouched);
  assert.deepEqual(validate(body), ["Fill in AI Assistance; write None. where a section does not apply."]);
});

test("rejects the description format that predates the template", () => assert.ok(validate(LEGACY).length > 0));

test("accepts Windows line endings", () => assert.deepEqual(validate(FILLED.replaceAll("\n", "\r\n")), []));

test("accepts a bot footer after the collapsed block", () => assert.deepEqual(validate(FILLED + FOOTER), []));

test("accepts a three line summary at the character limit", () => {
  const edge = ["a".repeat(100), "b".repeat(100), "c".repeat(198)].join("\n");
  assert.equal(edge.length, 400);
  assert.deepEqual(validate(FILLED.replace(SUMMARY, edge)), []);
});

test("counts characters, not UTF-16 units, in the summary", () => {
  const emoji = ["\u{1F600}".repeat(150), "\u{1F600}".repeat(124)].join("\n");
  assert.deepEqual(validate(FILLED.replace(SUMMARY, emoji)), []);
});

test("accepts nested details, extra headings and None. answers", () => {
  const body = FILLED.replace(
    "ID regressions and conformance pass.",
    "ID regressions and conformance pass.\n\n#### Notes\n\n<details>\n<summary>log</summary>\n\nok\n\n</details>",
  );
  assert.deepEqual(validate(body), []);
});

test("accepts summary lines that start with an issue number or a comparison", () => {
  assert.deepEqual(
    validate(FILLED.replace(SUMMARY, "#323 asked for a short description.\n<5% overhead on insert.")),
    [],
  );
});

test("accepts section titles in any letter case", () => {
  assert.deepEqual(validate(FILLED.replace("### AI Assistance", "### AI assistance")), []);
});

test("ignores headings inside code fences", () => {
  const fenced = "ID regressions and conformance pass.\n\n```md\n### Limits\n\nNone.\n```";
  assert.deepEqual(validate(FILLED.replace("ID regressions and conformance pass.", fenced)), []);
});

test("reports an empty section even when another heading follows it", () => {
  const problems = validate(FILLED.replace("ID regressions and conformance pass.\n", "### Notes\n\nlater\n"));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /Fill in Validation/);
});

for (const [name, change] of [
  ["a one line summary", (text) => text.replace(SUMMARY, "Reject colons in entity types.")],
  ["a four line summary", (text) => text.replace(SUMMARY, `${SUMMARY}\nThird.\nFourth.`)],
  ["a summary over 400 characters", (text) => text.replace(SUMMARY, `${"a".repeat(200)}\n${"b".repeat(201)}`)],
  ["a summary that carries a heading", (text) => text.replace(SUMMARY, `First line.\n### Validation`)],
  ["a summary that opens a tag", (text) => text.replace(SUMMARY, "First line.\n<details>")],
  ["a summary that opens a tilde fence", (text) => text.replace(SUMMARY, "First line.\n~~~js")],
  ["visible text after the block", (text) => `${text}\n\n## Full write-up\n\nLong prose.`],
  ["an expanded details block", (text) => text.replace("<details>", "<details open>")],
  ["no details block", (text) => text.replace("<details>", "").replace("</details>", "")],
  ["text before the summary", (text) => `Intro.\n\n${text}`],
  ["a missing section", (text) => text.replace("### Limits\n\nNone.\n\n", "")],
  ["a repeated section", (text) => text.replace("### Limits", "### Limits\n\nNone.\n\n### Limits")],
  ["sections out of order", (text) => text.replace("### Decisions", "### Limits\n\nNone.\n\n### Decisions")],
  ["an empty validation", (text) => text.replace("ID regressions and conformance pass.", "")],
  ["an empty limits", (text) => text.replace("### Limits\n\nNone.", "### Limits")],
  [
    "a section moved after the block",
    (text) =>
      text.replace("### Breaking changes\n\nNone.\n\n</details>", "</details>\n\n### Breaking changes\n\nNone."),
  ],
  [
    "a section hidden in a comment",
    (text) =>
      text.replace(
        "### Validation\n\nID regressions and conformance pass.",
        "<!-- ### Validation\n\nID regressions and conformance pass. -->",
      ),
  ],
]) {
  test(`rejects ${name}`, () => assert.ok(validate(change(FILLED)).length > 0));
}

/** Drive the gate with fake GitHub responses.
 * @param options (object): the author, description and event to simulate.
 * @return (Promise<object>): the failures, comments, closed pull requests and added labels.
 */
const run = async ({
  login = "outsider",
  permission = "none",
  type = "User",
  labels = [],
  body = FILLED,
  action = "opened",
  sender = login,
  approved = true,
  createdAt = "2026-11-21T00:00:00Z",
  files = [],
  posted = [],
  readOnly = false,
} = {}) => {
  const seen = { failures: [], comments: [], closed: [], labels: [] };
  const github = {
    paginate: async (method, args) => (await method(args)).data,
    rest: {
      repos: {
        getContent: async () => ({
          data: { content: Buffer.from(JSON.stringify({ maintainers: ["rostered"] })).toString("base64") },
        }),
        getCollaboratorPermissionLevel: async ({ username }) => ({
          data: { permission: username === "writer" ? "write" : permission },
        }),
      },
      issues: {
        get: async () => ({
          data: { labels: approved ? [{ name: "approved-for-pr" }] : [], user: { login }, assignees: [] },
        }),
        listComments: async () => ({ data: posted }),
        createComment: async ({ body: text }) => seen.comments.push(text),
        updateComment: async ({ comment_id, body: text }) => {
          if (readOnly) throw new Error("Resource not accessible by integration");
          posted.find((c) => c.id === comment_id).body = text;
        },
        addLabels: async ({ labels: added }) => seen.labels.push(...added),
      },
      pulls: {
        update: async ({ state }) => seen.closed.push(state),
        listFiles: async () => ({ data: files.map((filename) => ({ filename })) }),
      },
    },
  };
  const context = {
    repo: { owner: "hydra-db", repo: "selfgraph" },
    payload: {
      action,
      sender: { login: sender },
      repository: { default_branch: "main" },
      pull_request: { user: { login, type }, number: 7, body, labels, created_at: createdAt },
    },
  };
  const core = { info: () => {}, warning: () => {}, setFailed: (message) => seen.failures.push(message) };
  await gate({ github, context, core });
  return seen;
};

test("the gate passes an external contributor who follows the template", async () => {
  const seen = await run();
  assert.deepEqual(seen, { failures: [], comments: [], closed: [], labels: [] });
});

test("the gate fails an external contributor on the old format and says what to fix", async () => {
  const seen = await run({ body: LEGACY });
  assert.deepEqual(seen.failures, ["PR template requirements not met."]);
  assert.equal(seen.comments.length, 1);
  assert.match(seen.comments[0], /collapsed/);
  assert.deepEqual(seen.closed, []);
});

test("the gate updates its own comment instead of posting it again", async () => {
  const posted = [
    { id: 1, user: { type: "User" }, body: "<!-- pr-gate -->\nquoted by a person" },
    { id: 2, user: { type: "Bot" }, body: "<!-- pr-gate -->\nold problems" },
  ];
  const seen = await run({ body: LEGACY, posted });
  assert.deepEqual(seen.comments, []);
  assert.equal(posted[0].body, "<!-- pr-gate -->\nquoted by a person");
  assert.match(posted[1].body, /collapsed/);
});

test("the gate still reports the problems when it may not edit its comment", async () => {
  const posted = [{ id: 2, user: { type: "Bot" }, body: "<!-- pr-gate -->\nold problems" }];
  const seen = await run({ body: LEGACY, posted, readOnly: true });
  assert.match(seen.comments[0], /collapsed/);
  assert.deepEqual(seen.failures, ["PR template requirements not met."]);
});

test("the gate still requires the AI assistance section", async () => {
  const seen = await run({ body: FILLED.replace("### AI Assistance", "### Models") });
  assert.deepEqual(seen.failures, ["PR template requirements not met."]);
  assert.match(seen.comments.join("\n"), /AI assistance/);
});

const BREAKING = FILLED.replace("### Breaking changes\n\nNone.", "### Breaking changes\n\nRenames the --nam flag.");

test("reads the Breaking changes section", () => {
  assert.equal(validate.breakingChanges(FILLED), "None.");
  assert.equal(validate.breakingChanges(BREAKING), "Renames the --nam flag.");
  assert.equal(validate.breakingChanges(LEGACY), "None.");
  assert.equal(validate.breakingChanges("## Summary\n\nNo sections."), null);
});

test("the gate asks for a changelog line when a PR lists breaking changes", async () => {
  for (const login of ["outsider", "rostered"]) {
    const seen = await run({ login, body: BREAKING, files: ["src/selfgraph/cli.py"] });
    assert.deepEqual(seen.failures, ["PR template requirements not met."]);
    assert.match(seen.comments.join("\n"), /CHANGELOG\.md/);
  }
});

test("the gate passes breaking changes that the changelog describes", async () => {
  const seen = await run({ body: BREAKING, files: ["src/selfgraph/cli.py", "CHANGELOG.md"] });
  assert.deepEqual(seen, { failures: [], comments: [], closed: [], labels: [] });
});

test("the gate still closes a PR without an approved issue", async () => {
  const seen = await run({ approved: false });
  assert.deepEqual(seen.closed, ["closed"]);
  assert.deepEqual(seen.failures, ["No linked approved issue."]);
});

for (const [name, options, labelled] of [
  ["roster maintainers", { login: "rostered" }, []],
  ["write access maintainers", { login: "writer" }, []],
  ["admin maintainers", { permission: "admin" }, []],
  ["bots", { type: "Bot" }, []],
  ["PRs with the override label", { labels: [{ name: "gate-override" }] }, []],
  ["PRs opened before the gate", { createdAt: "2026-10-01T00:00:00Z" }, []],
  ["PRs a maintainer reopens", { action: "reopened", sender: "rostered" }, ["gate-override"]],
]) {
  test(`the gate keeps the exemption for ${name}`, async () => {
    const seen = await run({ ...options, body: LEGACY });
    assert.deepEqual(seen.failures, []);
    assert.deepEqual(seen.comments, []);
    assert.deepEqual(seen.labels, labelled);
  });
}

test("the gate does not exempt a reopen by the author", async () => {
  const seen = await run({ action: "reopened", body: LEGACY });
  assert.deepEqual(seen.failures, ["PR template requirements not met."]);
});

test("the privileged workflow loads its code from the default branch only", () => {
  const steps = workflow.split("      - uses:");
  assert.match(steps[1], /actions\/checkout@[0-9a-f]{40} # v\d+\./);
  assert.match(steps[1], /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/);
  assert.match(steps[1], /persist-credentials: false/);
  assert.match(steps[2], /actions\/github-script@[0-9a-f]{40} # v\d+\./);
  assert.match(steps[2], /\.github\/scripts\/pr-gate\.cjs/);
});

for (const [name, body, approved, count, permission, rejected] of [
  ["accepts a compliant contributor", FILLED, true, 1, "read", false],
  ["rejects a missing template", LEGACY, true, 1, "read", true],
  ["rejects an unapproved issue", FILLED, false, 1, "read", true],
  ["rejects eleven open PRs", FILLED, true, 11, "read", true],
  ["keeps the maintainer exemption", LEGACY, false, 11, "write", false],
]) {
  test(`the required contributor check ${name} without writes`, async () => {
    const source = readFileSync(join(__dirname, "../workflows/review-precheck.yml"), "utf8");
    assert.match(source, /review-precheck:\n    if: always\(\)\n    needs: contributor-check/);
    assert.match(source, /ref: \$\{\{ github.event.repository.default_branch \}\}/);
    const script = source.split("          script: |\n")[1].split("\n\n  review-precheck:")[0]
      .split("\n").map(line => line.slice(12)).join("\n");
    const failures = [];
    const pr = { number: 7, body, user: { login: "contributor", type: "User" }, labels: [], created_at: "2026-12-08T00:00:00Z", draft: false };
    const noWrites = async () => { assert.fail("the required check attempted a GitHub write"); };
    const github = {
      paginate: async () => Array.from({ length: count }, () => pr),
      rest: {
        repos: {
          getContent: async () => ({ data: { content: Buffer.from(JSON.stringify({ maintainers: [] })).toString("base64") } }),
          getCollaboratorPermissionLevel: async () => ({ data: { permission } }),
        },
        pulls: { get: async () => ({ data: pr }), list: () => {}, update: noWrites },
        issues: {
          get: async () => ({ data: { user: pr.user, labels: approved ? [{ name: "approved-for-pr" }] : [] } }),
          createComment: noWrites,
          addLabels: noWrites,
        },
      },
    };
    const context = { repo: { owner: "hydra-db", repo: "selfgraph" }, issue: { number: 7 }, payload: { action: "opened", repository: { default_branch: "main" }, sender: pr.user, pull_request: pr } };
    const core = { info() {}, warning() {}, setFailed(message) { failures.push(message); } };
    const root = process.env.GITHUB_WORKSPACE;
    process.env.GITHUB_WORKSPACE = join(__dirname, "../..");
    try {
      const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
      await new AsyncFunction("require", "github", "context", "core", script)(require, github, context, core);
    } finally {
      if (root === undefined) delete process.env.GITHUB_WORKSPACE;
      else process.env.GITHUB_WORKSPACE = root;
    }
    assert.equal(failures.length > 0, rejected, failures.join("\n"));
  });
}


test("the required job fails when contributor validation fails or is cancelled", () => {
  const { spawnSync } = require("node:child_process");
  const source = readFileSync(join(__dirname, "../workflows/review-precheck.yml"), "utf8");
  const required = source.split("  review-precheck:\n")[1];
  assert.match(required, /if: always\(\)/);
  assert.match(required, /RESULT: \$\{\{ needs.contributor-check.result \}\}/);
  const command = required.match(/- run: (test "\$RESULT" = success)/)[1];
  for (const result of ["success", "failure", "cancelled", "skipped"]) {
    const ran = spawnSync("sh", ["-c", command], { env: { ...process.env, RESULT: result } });
    assert.equal(ran.status === 0, result === "success");
  }
});
