import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";

import { beforeAll, describe, expect, it } from "vitest";
import { graphHtml, subgraphGraphml } from "../src/diagram.js";
import {
  type DecisionTrace,
  type Entity,
  type ImpactResult,
  type NeighborsResult,
  neighborsDot,
  neighborsGraphml,
  neighborsMermaid,
  type PathResult,
  type Preference,
  type Relation,
  type SelfGraph,
} from "../src/index.js";
import { buildCli, forEachStore, freshGraphs, runCli, type StoreSpec, tempDir } from "./helpers.js";

const T = new Date("2025-01-01T00:00:00Z");
const FACTS = {
  entities: [
    { type: "Person", name: "Ada" },
    { type: "Person", name: "Bob" },
    { type: "Machine", name: "Engine" },
  ],
  relations: [
    { id: "relation:built", from_entity: "person:ada", type: "BUILT", to_entity: "machine:engine" },
    { id: "relation:knows", from_entity: "person:bob", type: "KNOWS", to_entity: "person:ada" },
  ],
};
const NEAR_MERMAID = `flowchart LR
    n0["Engine (Machine)"]
    n1["Ada (Person)"]
    n2["Bob (Person)"]
    n1 -->|"BUILT"| n0
    n2 -->|"KNOWS"| n1
    classDef start stroke-width:3px
    class n1 start`;
const NEAR_DOT = `digraph {
    "n0" [label="Engine (Machine)"];
    "n1" [label="Ada (Person)", style=bold];
    "n2" [label="Bob (Person)"];
    "n1" -> "n0" [label="BUILT"];
    "n2" -> "n1" [label="KNOWS"];
}`;
const PATH_MERMAID = `flowchart LR
    n0["Engine (Machine)"]
    n1["Ada (Person)"]
    n2["Bob (Person)"]
    n1 -->|"BUILT"| n0
    n2 -->|"KNOWS"| n1
    classDef start stroke-width:3px
    class n2 start
    classDef finish stroke-width:3px,stroke-dasharray:5 5
    class n0 finish`;
const PATH_DOT = `digraph {
    "n0" [label="Engine (Machine)", peripheries=2];
    "n1" [label="Ada (Person)"];
    "n2" [label="Bob (Person)", style=bold];
    "n1" -> "n0" [label="BUILT"];
    "n2" -> "n1" [label="KNOWS"];
}`;

const entity = (id: string, name: string): Entity => ({
  warnings: [],
  outcome: null,
  id,
  type: "Thing",
  name,
  aliases: [],
  external_ids: {},
  properties: {},
  source_count: 0,
  created_at: T,
  updated_at: T,
  relevance: null,
  relevance_at: null,
  placeholder: false,
});

const relation = (id: string, from: string, type: string, to: string): Relation => ({
  warnings: [],
  outcome: null,
  id,
  revision: 1,
  from_entity: from,
  type,
  to_entity: to,
  properties: {},
  event_time: null,
  created_at: T,
  is_current: true,
  source_count: 0,
  invalidated_at: null,
  invalidated_by: null,
  invalidated_known_at: null,
  invalidated_reason: null,
  relevance: null,
  relevance_at: null,
  certified_at: null,
  certified_by: null,
  certifications: [],
  corrections: [],
});

interface Drawn {
  tag: string;
  attrs: Record<string, unknown>;
  textContent: string;
  onclick?: () => void;
}

const samplePath = (d: string, steps = 64): [number, number][] => {
  const [x0, y0, x1, y1, x2, y2, x3, y3] = d.match(/-?\d+(?:\.\d+)?/g)!.map(Number);
  return Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    const u = 1 - t;
    return [
      u ** 3 * x0 + 3 * u ** 2 * t * x1 + 3 * u * t ** 2 * x2 + t ** 3 * x3,
      u ** 3 * y0 + 3 * u ** 2 * t * y1 + 3 * u * t ** 2 * y2 + t ** 3 * y3,
    ];
  });
};

const draw = (html: string): Drawn[] => {
  const drawn: Drawn[] = [];
  const element = (tag: string) => {
    const node = {
      tag,
      attrs: {} as Record<string, unknown>,
      textContent: "",
      setAttribute: (key: string, value: unknown) => {
        node.attrs[key] = value;
      },
      append: () => {},
      replaceChildren: () => {},
      addEventListener: () => {},
    };
    drawn.push(node);
    return node;
  };
  runInNewContext(html.split("<script>")[1]!.split("</script>")[0]!, {
    document: {
      querySelector: () => element("root"),
      createElement: element,
      createElementNS: (_: string, tag: string) => element(tag),
    },
    window: { addEventListener: () => {} },
  });
  return drawn;
};

function suite(spec: StoreSpec): void {
  const open = freshGraphs(spec, "diagram");
  const graph = async (): Promise<SelfGraph> => {
    const g = open();
    await g.insert.facts(FACTS);
    return g;
  };

  it("renders neighbors as Mermaid and DOT in id order with the start marked", async () => {
    const near = await (await graph()).neighbors("person:ada");
    expect(neighborsMermaid(near)).toBe(NEAR_MERMAID);
    expect(neighborsDot(near)).toBe(NEAR_DOT);
  });

  it("renders a path's steps with the start and end marked", async () => {
    const g = await graph();
    const path = await g.findPath("person:bob", "machine:engine");
    expect(neighborsMermaid(path)).toBe(PATH_MERMAID);
    expect(neighborsDot(path)).toBe(PATH_DOT);
    const lost = await g.findPath("machine:engine", "person:bob", { direction: "out" });
    expect(lost.found).toBe(false);
    expect(neighborsMermaid(lost).split("\n").slice(0, 2)).toEqual(["flowchart LR", "    %% no path was found"]);
    expect(neighborsDot(lost)).toBe(
      [
        "digraph {",
        "    // no path was found",
        '    "n0" [label="Engine (Machine)", style=bold];',
        '    "n1" [label="Bob (Person)", peripheries=2];',
        "}",
      ].join("\n"),
    );
  });
}

describe("diagram labels", () => {
  it("embeds evidence safely and provides a fitted viewport", () => {
    const html = graphHtml({
      entities: [],
      relations: [],
      preferences: [],
      decisions: [],
      context_records: [
        {
          kind: "relation",
          id: "relation:r",
          text: "Ada works here",
          labels: ["certified"],
          n: null,
          source_id: null,
          source_version: null,
          source_ids: [],
        },
      ],
      evidence: [
        {
          n: 1,
          kind: "relation",
          id: "relation:r",
          text: "</script><p>quote",
          source_id: "source:1",
          source_version: "v1",
          source_ids: ["source:1"],
        },
      ],
    });
    expect(html).not.toContain("</script><p>quote");
    expect(html).toContain("source:1");
    expect(html).toContain("viewBox");
    expect(html).toContain("typeColor");
    expect(html).toContain("marksOf");
  });

  it("draws a self relation, a decision's alternatives, and a preference's about entity", () => {
    const html = graphHtml({
      entities: [entity("a", "Ann"), entity("r", "Rust"), entity("g", "Go"), entity("p", "Project")],
      relations: [relation("relation:m", "a", "MANAGES", "a")],
      preferences: [
        {
          id: "preference:l",
          stance: "preference",
          key: "language",
          subject_entity: "a",
          value_entity: "r",
          about_entity: "p",
        } as Preference,
      ],
      decisions: [
        {
          id: "decision:d",
          title: "Use Rust",
          status: "completed",
          actor_entity: "a",
          outcome_entity: "r",
          alternative_entities: ["g"],
        } as DecisionTrace,
      ],
    });
    const drawn = draw(html);
    const labels = drawn.filter((node) => node.attrs.class === "edge").map((node) => node.textContent);
    expect(labels).toEqual(["MANAGES", "preference", "language", "about", "actor", "outcome", "alternative"]);
    const edges = drawn.filter((node) => node.attrs["marker-end"]);
    expect(edges.map((node) => node.tag)).toEqual(["path", ...Array(6).fill("line")]);
  });

  it("gives each self relation of an entity its own loop, label, and record", () => {
    const drawn = draw(
      graphHtml({
        entities: [entity("a", "Ann"), entity("b", "Bob")],
        relations: [
          relation("relation:1", "a", "MANAGES", "a"),
          relation("relation:2", "b", "TRUSTS", "b"),
          relation("relation:3", "a", "TRUSTS", "a"),
          relation("relation:4", "a", "PAYS", "a"),
        ],
        preferences: [],
        decisions: [],
      }),
    );
    const loops = drawn.filter((node) => node.tag === "path" && node.attrs["marker-end"]);
    const labels = drawn.filter((node) => node.attrs.class === "edge");
    expect(new Set(loops.map((node) => node.attrs.d)).size).toBe(4);
    const [first, , second, third] = labels.map((node) => node.attrs.y as number);
    expect([first! - second!, second! - third!]).toEqual([18, 18]);
    const view = drawn.find((node) => node.tag === "root" && node.attrs.viewBox)!.attrs.viewBox as string;
    expect(Number(view.split(" ")[1])).toBeLessThan(third!);
    const opened = loops.map((node) => {
      const before = drawn.length;
      node.onclick!();
      return drawn.slice(before).find((made) => made.textContent.startsWith("relation:"))!.textContent;
    });
    expect(opened).toEqual(["relation:1", "relation:2", "relation:3", "relation:4"]);
  });

  it("fits the viewBox to the drawn self-relation loops and keeps its width through 12 loops", () => {
    for (const n of [1, 10, 12, 13, 23, 60]) {
      const drawn = draw(
        graphHtml({
          entities: [entity("thing:ann", "Ann")],
          relations: Array.from({ length: n }, (_, i) =>
            relation(`relation:loop-${i}`, "thing:ann", `LOOP_${i}`, "thing:ann"),
          ),
          preferences: [],
          decisions: [],
        }),
      );
      const loops = drawn.filter((node) => node.tag === "path" && node.attrs["marker-end"]);
      expect(loops.length).toBe(n);
      const view = drawn.find((node) => node.tag === "root" && node.attrs.viewBox)!.attrs.viewBox as string;
      const [vx, vy, vw, vh] = view.split(" ").map(Number);
      if (n <= 12) {
        expect([vx, vw]).toEqual([0, 400]);
      }
      for (const loop of loops) {
        const points = samplePath(loop.attrs.d as string);
        const xs = points.map(([x]) => x);
        const ys = points.map(([, y]) => y);
        expect(Math.min(...xs)).toBeGreaterThanOrEqual(vx);
        expect(Math.max(...xs)).toBeLessThanOrEqual(vx + vw);
        expect(Math.min(...ys)).toBeGreaterThanOrEqual(vy);
        expect(Math.max(...ys)).toBeLessThanOrEqual(vy + vh);
      }
    }
  });

  it("escapes every less-than sign in the embedded JSON", () => {
    const html = graphHtml({
      entities: [entity("thing:a", "see <!--<script> tag")],
      relations: [],
      preferences: [],
      decisions: [],
    });
    const data = html.split("const data=")[1]!.split(",svg=document")[0]!;
    expect(data).not.toContain("<");
    expect(data).toContain('"name": "see \\u003c!--\\u003cscript> tag"');
  });

  it("escapes quotes, brackets, and newlines and keeps unicode", () => {
    const odd = entity("thing:odd", 'A "q" [b] (c) {d} | #1 <i> & `t` \\ x\ny\rz');
    const uni = entity("thing:uni", "Zoë 東京 🚀");
    const result: NeighborsResult = {
      start: odd,
      neighbors: [{ entity: uni, distance: 1 }],
      relations: [relation("relation:r", "thing:odd", "SEES", "thing:uni")],
      truncated: false,
    };
    expect(neighborsMermaid(result).split("\n").slice(1, 3)).toEqual([
      '    n0["A #34;q#34; #91;b#93; #40;c#41; #123;d#125; #124; #35;1 #60;i#62; #38; #96;t#96; \\ x#10;y#13;z (Thing)"]',
      '    n1["Zoë 東京 🚀 (Thing)"]',
    ]);
    expect(neighborsDot(result).split("\n").slice(1, 3)).toEqual([
      '    "n0" [label="A \\"q\\" [b] (c) {d} | #1 <i> & `t` \\\\ x\\ny\\rz (Thing)", style=bold];',
      '    "n1" [label="Zoë 東京 🚀 (Thing)"];',
    ]);
    const hidden: NeighborsResult = {
      start: entity("thing:h", "abc\u202edef\u200bg 👩\u200d💻"),
      neighbors: [],
      relations: [],
      truncated: false,
    };
    expect(neighborsMermaid(hidden).split("\n")[1]).toBe('    n0["abc#8238;def#8203;g 👩\u200d💻 (Thing)"]');
    expect(neighborsDot(hidden).split("\n")[1]).toBe(
      '    "n0" [label="abc\\\\u202edef\\\\u200bg 👩\u200d💻 (Thing)", style=bold];',
    );
  });

  it("marks a cut walk in both formats", () => {
    const result: NeighborsResult = { start: entity("thing:a", "a"), neighbors: [], relations: [], truncated: true };
    const cut = "truncated: the walk was cut short, so some nodes and relations are missing";
    expect(neighborsMermaid(result).split("\n")[1]).toBe(`    %% ${cut}`);
    expect(neighborsDot(result).split("\n")[1]).toBe(`    // ${cut}`);
  });

  it("refuses a retrieve result", () => {
    const retrieved = { query: "Ada", seeds: [], context: "" } as never;
    for (const draw of [neighborsMermaid, neighborsDot, neighborsGraphml]) {
      expect(() => draw(retrieved)).toThrow("a diagram needs a neighbors or find_path result, got object");
    }
  });

  it("renders GraphML for walks and subgraphs and escapes XML", () => {
    const start = entity("thing:a", "A & <B> \"C\" 'D' \x01\u202e\ufffe\uffff");
    const end = entity("thing:b", "Bob");
    const walk: PathResult = { start, end, found: true, steps: [], truncated: true };
    const xmlText = neighborsGraphml(walk);
    expect(xmlText).toContain('<graphml xmlns="http://graphml.graphdrawing.org/xmlns">');
    expect(xmlText).toContain("truncated: the walk was cut short");
    expect(xmlText).toContain(
      'key="d_name">A &amp; &lt;B&gt; &quot;C&quot; &apos;D&apos; \\u0001\\u202e\\ufffe\\uffff</data>',
    );
    expect(xmlText).toContain('key="d_role">start</data>');
    expect(xmlText).toContain('key="d_role">finish</data>');
    expect(neighborsGraphml({ start: end, end, found: true, steps: [] })).toContain('key="d_role">start,finish</data>');
    const sub = subgraphGraphml({
      entities: [end, start],
      relations: [relation("relation:1", "thing:a", "KNOWS", "thing:b")],
      preferences: [],
      decisions: [],
    });
    expect(sub).toContain('<edge id="e0" source="n0" target="n1">');
    expect(sub).not.toContain('key="d_role"');
  });

  it("renders empty neighbors as the start alone and skips relations off the result", () => {
    const start = entity("thing:a", "a");
    const empty: NeighborsResult = {
      start,
      neighbors: [],
      relations: [relation("relation:x", "thing:a", "LINKS", "thing:z")],
      truncated: false,
    };
    expect(neighborsMermaid(empty)).toBe(
      ["flowchart LR", '    n0["a (Thing)"]', "    classDef start stroke-width:3px", "    class n0 start"].join("\n"),
    );
    expect(neighborsDot(empty)).toBe('digraph {\n    "n0" [label="a (Thing)", style=bold];\n}');
    const self: PathResult = { start, end: start, found: true, steps: [] };
    expect(neighborsDot(self)).toBe(
      ["digraph {", '    "n0" [label="a (Thing)", style=bold, peripheries=2];', "}"].join("\n"),
    );
  });
});

describe("built CLI --format", () => {
  beforeAll(buildCli);
  const dir = tempDir("sg-diagram-");
  const kuzu = ["--store", "kuzu", "--uri", join(dir, "cli.kuzu"), "--namespace", "diagram"];
  const cli = (args: string[], input?: string) => runCli([...kuzu, ...args], { input });

  it("prints neighbors and path as JSON, Mermaid, or DOT", () => {
    expect(cli(["insert", "facts", "-"], JSON.stringify(FACTS)).code).toBe(0);
    expect(cli(["neighbors", "person:ada", "--format", "mermaid"]).out).toBe(`${NEAR_MERMAID}\n`);
    expect(cli(["neighbors", "person:ada", "--format", "dot"]).out).toBe(`${NEAR_DOT}\n`);
    expect(cli(["neighbors", "person:ada", "--format", "graphml"]).out).toContain("<graphml ");
    expect(cli(["neighbors", "person:ada", "--format", "json"]).out).toMatchObject({ start: { id: "person:ada" } });
    expect(cli(["neighbors", "person:ada"]).out).toMatchObject({ start: { id: "person:ada" } });
    const path = ["path", "person:bob", "machine:engine"];
    expect(cli([...path, "--format", "mermaid"]).out).toBe(`${PATH_MERMAID}\n`);
    expect(cli([...path, "--format", "dot"]).out).toBe(`${PATH_DOT}\n`);
    expect(cli([...path, "--format", "graphml"]).out).toContain("<graphml ");
    expect(cli(path).out).toMatchObject({ found: true });
  });

  it("exports namespace, type, query, and empty diagrams and writes a complete view", () => {
    const emptyCli = (args: string[]) =>
      runCli(["--store", "kuzu", "--uri", join(dir, "empty.kuzu"), "--namespace", "empty", ...args]);
    expect(emptyCli(["export", "mermaid"]).out).toBe("flowchart LR\n");
    expect(emptyCli(["export", "dot"]).out).toBe("digraph {\n}\n");
    expect(emptyCli(["view", "--out", join(dir, "empty-view.html")]).code).toBe(0);
    expect(readFileSync(join(dir, "empty-view.html"), "utf8")).toContain("viewBox");

    const rich = {
      ...FACTS,
      relations: [
        {
          id: "relation:built",
          from_entity: "person:ada",
          type: "BUILT",
          to_entity: "machine:engine",
          event_time: "2024-06-01T00:00:00Z",
          evidence: [{ source_id: "src:1", quote: "Ada built </script><p>Engine" }],
        },
        FACTS.relations[1],
      ],
      preferences: [
        { subject_entity: "person:ada", stance: "preference", key: "tool", value_entity: "machine:engine" },
      ],
      decisions: [
        { title: "Ship Engine", actor_entity: "person:ada", outcome_entity: "machine:engine", status: "reversed" },
      ],
    };
    expect(cli(["insert", "facts", "-"], JSON.stringify(rich)).code).toBe(0);
    expect(cli(["export", "mermaid"]).out).toContain("Engine (Machine)");
    expect(cli(["export", "dot"]).out).toContain("digraph {");
    expect(cli(["export", "graphml"]).out).toContain('<data key="d_name">Engine</data>');
    const typed = cli(["export", "mermaid", "-", "--type", "Person", "--depth", "1", "--max-nodes", "2"]).out;
    expect(typed).toContain("Ada (Person)");
    expect(typed).toContain("Bob (Person)");
    expect(typed).not.toContain("Engine (Machine)");
    const onlySeed = cli(["export", "mermaid", "-", "--type", "Person", "--depth", "1", "--max-nodes", "1"]).out;
    expect(onlySeed).toContain("Ada (Person)");
    expect(onlySeed).not.toContain("Engine (Machine)");
    expect(cli(["export", "dot", "-", "--query", "Ada", "--depth", "1"]).out).toContain("Ada (Person)");
    expect(cli(["export", "mermaid", "-", "--max-nodes", "1001"]).code).toBe(0);
    expect(cli(["export", "dot", "-", "--type", "UnknownType"]).out).toBe("digraph {\n}\n");
    const htmlPath = join(dir, "view.html");
    expect(cli(["view", "--out", htmlPath]).code).toBe(0);
    const html = readFileSync(htmlPath, "utf8");
    expect(html).toContain("viewBox");
    expect(html).toContain("src:1");
    expect(html).not.toContain("</script><p>Engine");
    expect(html).toContain("Ada built \\u003c/script>\\u003cp>Engine");
    expect(cli(["view", "--out", htmlPath, "--known-at", "2000-01-01"]).code).toBe(0);
    const histHtml = readFileSync(htmlPath, "utf8");
    expect(histHtml).not.toContain("Ada");
    expect(histHtml).toContain("viewBox");
  });

  it("notes on stderr when a Mermaid diagram holds more than 500 edges", () => {
    const edges = (ns: string, args: string[], input?: string) =>
      runCli(["--store", "kuzu", "--uri", join(dir, "edges.kuzu"), "--namespace", ns, ...args], { input });
    const people = Array.from({ length: 40 }, (_, i) => ({ name: `P${i}`, type: "Person" }));
    const knows = people.flatMap((_, i) =>
      Array.from({ length: 14 }, (_, j) => j)
        .filter((j) => j !== i)
        .map((j) => ({ from_entity: `person:p${i}`, type: "KNOWS", to_entity: `person:p${j}` })),
    );
    expect(edges("many", ["insert", "facts", "-"], JSON.stringify({ entities: people, relations: knows })).code).toBe(
      0,
    );
    const drawn = edges("many", ["export", "mermaid", "-", "--max-nodes", "40"]);
    expect(drawn.code).toBe(0);
    expect(drawn.err).toMatch(
      /^note: the diagram has \d{3} edges and Mermaid draws at most 500 by default; use --format dot or a lower --max-nodes\n$/,
    );
    expect(edges("many", ["export", "dot", "-", "--max-nodes", "40"]).err).toBe("");
  });

  it("drops evidence a historical view's context records do not cite", () => {
    const history = (ns: string, args: string[], input?: string) =>
      runCli(["--store", "kuzu", "--uri", join(dir, "history.kuzu"), "--namespace", ns, ...args], { input });
    const notes = Array.from({ length: 300 }, (_, i) => `word${i}`).join(" ");
    const many = JSON.stringify({
      entities: Array.from({ length: 30 }, (_, i) => ({
        type: "Thing",
        name: `thing ${i}`,
        properties: { note: notes },
      })),
    });
    expect(history("known", ["insert", "facts", "-", "--source-id", "src:early"], many).code).toBe(0);
    const cutoff = new Date().toISOString();
    expect(history("known", ["insert", "facts", "-", "--source-id", "src:late"], many).code).toBe(0);
    const out = join(dir, "history.html");
    expect(history("known", ["view", "--out", out, "--known-at", cutoff]).code).toBe(0);
    let html = readFileSync(out, "utf8");
    expect(html).toContain("src:early");
    expect(html).not.toContain("src:late");

    const built = JSON.stringify({
      entities: [
        { type: "Person", name: "Ada" },
        { type: "Machine", name: "Engine" },
      ],
      relations: [
        { from_entity: "person:ada", type: "BUILT", to_entity: "machine:engine", event_time: "2024-06-01T00:00:00Z" },
      ],
    });
    expect(history("as_of", ["insert", "facts", "-", "--source-id", "src:now"], built).code).toBe(0);
    expect(history("as_of", ["view", "--out", out, "--as-of", "2024-07-01"]).code).toBe(0);
    html = readFileSync(out, "utf8");
    expect(html).toContain("Ada");
    expect(html).not.toContain("src:now");
  });

  it("filters a walk with --relation-type and warns on the deprecated --type alias", () => {
    expect(cli(["insert", "facts", "-"], JSON.stringify(FACTS)).code).toBe(0);
    const walks: [string, string[], (out: unknown) => string[], string[]][] = [
      [
        "neighbors",
        ["neighbors", "person:ada"],
        (out) => (out as NeighborsResult).neighbors.map((n) => n.entity.id),
        ["person:bob"],
      ],
      [
        "path",
        ["path", "person:bob", "person:ada"],
        (out) => (out as PathResult).steps.map((s) => s.relation.id),
        ["relation:knows"],
      ],
      [
        "code impact",
        ["code", "impact", "person:ada"],
        (out) => (out as ImpactResult).reached.map((n) => n.entity.id),
        ["person:bob"],
      ],
    ];
    for (const [command, walk, read, expected] of walks) {
      const exact = cli([...walk, "--relation-type", "KNOWS"]);
      expect([exact.code, read(exact.out), exact.err]).toEqual([0, expected, ""]);
      const alias = cli([...walk, "--type", "KNOWS"]);
      expect([alias.code, read(alias.out)]).toEqual([0, expected]);
      expect(alias.err).toBe(
        `warning: ${command} --type filters relation types and is deprecated; use --relation-type\n`,
      );
    }
  });

  it("rejects an unknown format with a coded error", () => {
    for (const command of [
      ["neighbors", "thing:a"],
      ["path", "thing:a", "thing:b"],
    ]) {
      const res = cli([...command, "--format", "svg"]);
      expect(res.code).toBe(2);
      expect(res.err).toMatch(
        /^error\[invalid_argument\]: --format got 'svg'; choose from json, mermaid, dot, graphml\n/,
      );
      expect(res.err).toContain("field: format");
    }
    for (const [argv, message, command] of [
      [["export", "mermaid", "--max-nodes", "0"], "--max-nodes must be >= 1, got 0", "selfgraph export mermaid"],
      [["view", "--max-nodes", "0"], "--max-nodes must be >= 1, got 0", "selfgraph view"],
      [["export", "dot", "--query", ""], "query cannot be empty", "selfgraph export dot"],
      [["view", "--query", ""], "query cannot be empty", "selfgraph view"],
    ] as const) {
      const res = cli([...argv]);
      expect(res.code).toBe(2);
      expect(res.err.startsWith(`error[invalid_argument]: ${message}\n`)).toBe(true);
      expect(res.err).toContain(`command: ${command}\n`);
    }
    expect(cli(["export", "mermaid", dir]).err).toContain("cannot write the diagram");
    expect(cli(["view", "--out", dir]).err).toContain("cannot write the graph view");
  });
});

await forEachStore("neighbors and path diagrams", suite);
