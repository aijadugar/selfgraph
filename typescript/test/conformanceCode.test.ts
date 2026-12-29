import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { live, PY, py, ts } from "./conformance/helpers.js";
import {
  CALLBACKS_FIXTURE,
  CPP_FIXTURE,
  codeGraph,
  codeRemoteGraph,
  ENDPOINTS_FIXTURE,
  GO_FIXTURE,
  GO_METHODS_FIXTURE,
  JVM_FIXTURE,
  MAY_CALL_FIXTURE,
  NARROW_FIXTURE,
  RESOLVE_FIXTURE,
  RUST_FIXTURE,
  SCALA_CSHARP_FIXTURE,
  SCIP_FIXTURE,
  SCRIPTS_FIXTURE,
  SELF_FIXTURE,
  TYPES_FIXTURE,
  WORKSPACE_FIXTURE,
} from "./conformance/ts_side.js";
import { uniqueNs } from "./helpers.js";

describe.skipIf(!PY)("cross-language conformance with the Python SDK", () => {
  it.skipIf(!live.get("kuzu"))("kuzu: remote code ids, results and evidence match in both languages", async () => {
    const fromTs = await ts("kuzu", uniqueNs("conf_remote_ts"), codeRemoteGraph);
    expect(fromTs).toEqual(py("code_remote", "kuzu", uniqueNs("conf_remote_py")));
  });

  it.skipIf(!live.get("kuzu"))(
    "kuzu: both languages link routes to their handlers and client calls alike",
    async () => {
      const fromTs = (await ts("kuzu", uniqueNs("conf_endpoints_ts"), (g) => codeGraph(g, ENDPOINTS_FIXTURE))) as {
        relations: [string, string, string, string][];
      };
      expect(fromTs).toEqual(py("code_endpoints", "kuzu", uniqueNs("conf_endpoints_py")));
      expect(fromTs.relations.filter((r) => r[2] === "EXPOSES").length).toBe(18);
      expect(fromTs.relations.filter((r) => r[2] === "REQUESTS").length).toBe(31);
    },
  );

  it.skipIf(!live.get("kuzu"))("kuzu: both languages index the code fixture into the same graph", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_code_ts"), codeGraph)) as {
      second: { files: { status: string }[] };
      entities: unknown[];
      languages: unknown[];
    };
    expect(fromTs).toEqual(py("code", "kuzu", uniqueNs("conf_code_py")));
    expect([fromTs.entities.length, fromTs.languages.length]).toEqual([205, 19]);
    expect([...new Set(fromTs.second.files.map((f) => f.status))]).toEqual(["unchanged"]);
  });

  it.skipIf(!live.get("kuzu"))("kuzu: both languages resolve calls, imports, and bases alike", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_resolve_ts"), (g) => codeGraph(g, RESOLVE_FIXTURE))) as {
      relations: [string, string, string, string, { resolution?: string }][];
    };
    expect(fromTs).toEqual(py("code_resolve", "kuzu", uniqueNs("conf_resolve_py")));
    const counts: Record<string, number> = {};
    for (const [, , type, , { resolution }] of fromTs.relations) {
      if (resolution) counts[`${type} ${resolution}`] = (counts[`${type} ${resolution}`] ?? 0) + 1;
    }
    expect(counts).toEqual({
      "CALLS import": 13,
      "CALLS member": 36,
      "CALLS scope": 5,
      "CONSTRUCTS import": 3,
      "CONSTRUCTS scope": 10,
      "EXTENDS import": 1,
      "EXTENDS scope": 2,
      "IMPLEMENTS scope": 3,
      "IMPORTS path": 15,
      "REEXPORTS path": 3,
      "REFERENCES scope": 1,
    });
  });

  it.skipIf(!live.get("kuzu"))(
    "kuzu: both languages resolve a package root's imports of itself and directory imports alike",
    async () => {
      const fromTs = (await ts("kuzu", uniqueNs("conf_self_ts"), (g) => codeGraph(g, SELF_FIXTURE))) as {
        relations: [string, string, string, string, { resolution?: string }][];
      };
      expect(fromTs).toEqual(py("code_self", "kuzu", uniqueNs("conf_self_py")));
      expect(fromTs.relations.filter((r) => r[4].resolution).length).toBe(10);
    },
  );

  it.skipIf(!live.get("kuzu"))("kuzu: both languages link the packages of a monorepo alike", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_workspace_ts"), (g) => codeGraph(g, WORKSPACE_FIXTURE))) as {
      relations: [string, string, string, string, { resolution?: string }][];
    };
    expect(fromTs).toEqual(py("code_workspace", "kuzu", uniqueNs("conf_workspace_py")));
    expect(fromTs.relations.filter((r) => r[4].resolution).length).toBe(23);
  });

  it.skipIf(!live.get("kuzu"))("kuzu: both languages resolve receivers through declared types alike", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_types_ts"), (g) => codeGraph(g, TYPES_FIXTURE))) as {
      relations: [string, string, string, string, { resolution?: string }][];
    };
    expect(fromTs).toEqual(py("code_types", "kuzu", uniqueNs("conf_types_py")));
    expect(fromTs.relations.filter((r) => r[4].resolution === "member").length).toBe(12);
  });

  it.skipIf(!live.get("kuzu"))(
    "kuzu: both languages narrow receivers and resolve conditional imports alike",
    async () => {
      const fromTs = (await ts("kuzu", uniqueNs("conf_narrow_ts"), (g) => codeGraph(g, NARROW_FIXTURE))) as {
        relations: [string, string, string, string, { resolution?: string }][];
      };
      expect(fromTs).toEqual(py("code_narrow", "kuzu", uniqueNs("conf_narrow_py")));
      expect(fromTs.relations.filter((r) => r[4].resolution === "member").length).toBe(9);
    },
  );

  it.skipIf(!live.get("kuzu"))("kuzu: both languages resolve C++ headers, macros, and namespaces alike", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_cpp_ts"), (g) => codeGraph(g, CPP_FIXTURE))) as {
      relations: [string, string, string, string, { resolution?: string }][];
    };
    expect(fromTs).toEqual(py("code_cpp", "kuzu", uniqueNs("conf_cpp_py")));
    expect(fromTs.relations.filter((r) => r[4].resolution === "member").length).toBe(3);
  });

  it.skipIf(!live.get("kuzu"))("kuzu: both languages link possible calls alike", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_may_call_ts"), (g) => codeGraph(g, MAY_CALL_FIXTURE))) as {
      relations: [string, string, string, string, { resolution?: string }][];
    };
    expect(fromTs).toEqual(py("code_may_call", "kuzu", uniqueNs("conf_may_call_py")));
    const found = fromTs.relations.filter((r) => r[2] === "MAY_CALL").map((r) => r[4].resolution);
    expect(["event", "field"].map((how) => found.filter((one) => one === how).length)).toEqual([19, 18]);
  });

  it.skipIf(!live.get("kuzu"))(
    "kuzu: both languages resolve Ruby and PHP modules, mixins, and namespaces alike",
    async () => {
      const fromTs = (await ts("kuzu", uniqueNs("conf_scripts_ts"), (g) => codeGraph(g, SCRIPTS_FIXTURE))) as {
        relations: [string, string, string, string, { resolution?: string }][];
      };
      expect(fromTs).toEqual(py("code_ruby_php", "kuzu", uniqueNs("conf_scripts_py")));
      expect(fromTs.relations.filter((r) => r[4].resolution === "member").length).toBe(6);
    },
  );

  it.skipIf(!live.get("kuzu"))(
    "kuzu: both languages resolve Java and Kotlin packages, overloads, extensions, and local functions alike",
    async () => {
      const fromTs = (await ts("kuzu", uniqueNs("conf_jvm_ts"), (g) => codeGraph(g, JVM_FIXTURE))) as {
        relations: [string, string, string, string, { resolution?: string }][];
      };
      expect(fromTs).toEqual(py("code_jvm", "kuzu", uniqueNs("conf_jvm_py")));
      expect(fromTs.relations.filter((r) => r[4].resolution === "member").length).toBe(11);
    },
  );

  it.skipIf(!live.get("kuzu"))(
    "kuzu: both languages resolve Scala packages and C# namespaces, usings, and extensions alike",
    async () => {
      const fromTs = (await ts("kuzu", uniqueNs("conf_scala_csharp_ts"), (g) =>
        codeGraph(g, SCALA_CSHARP_FIXTURE),
      )) as {
        relations: [string, string, string, string, { resolution?: string }][];
      };
      expect(fromTs).toEqual(py("code_scala_csharp", "kuzu", uniqueNs("conf_scala_csharp_py")));
      expect(fromTs.relations.filter((r) => r[4].resolution === "member").length).toBe(5);
    },
  );

  it.skipIf(!live.get("kuzu"))("kuzu: both languages resolve Go modules, literals, and embedding alike", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_go_ts"), (g) => codeGraph(g, GO_FIXTURE))) as {
      relations: [string, string, string, string, { resolution?: string }][];
    };
    expect(fromTs).toEqual(py("code_go", "kuzu", uniqueNs("conf_go_py")));
    expect(fromTs.relations.filter((r) => r[4].resolution === "member").length).toBe(5);
  });

  it.skipIf(!live.get("kuzu"))("kuzu: both languages link Go types to interfaces by their methods alike", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_go_methods_ts"), (g) => codeGraph(g, GO_METHODS_FIXTURE))) as {
      relations: [string, string, string, string, { resolution?: string }][];
    };
    expect(fromTs).toEqual(py("code_go_methods", "kuzu", uniqueNs("conf_go_methods_py")));
    expect(fromTs.relations.filter((r) => r[4].resolution === "methods").length).toBe(19);
  });

  it.skipIf(!live.get("kuzu"))(
    "kuzu: both languages resolve Rust crates, modules, and trait bounds alike",
    async () => {
      const fromTs = (await ts("kuzu", uniqueNs("conf_rust_ts"), (g) => codeGraph(g, RUST_FIXTURE))) as {
        relations: [string, string, string, string, { resolution?: string }][];
      };
      expect(fromTs).toEqual(py("code_rust", "kuzu", uniqueNs("conf_rust_py")));
      expect(fromTs.relations.filter((r) => r[4].resolution === "member").length).toBe(4);
    },
  );

  it.skipIf(!live.get("kuzu"))("kuzu: both languages take the calls a SCIP index settles alike", async () => {
    const scip = [join(SCIP_FIXTURE, "index.scip")];
    const fromTs = (await ts("kuzu", uniqueNs("conf_scip_ts"), (g) => codeGraph(g, SCIP_FIXTURE, scip))) as {
      relations: [string, string, string, string, { resolution?: string }][];
    };
    expect(fromTs).toEqual(py("code_scip", "kuzu", uniqueNs("conf_scip_py")));
    expect(fromTs.relations.filter((r) => r[4].resolution === "scip").length).toBe(6);
  });

  it.skipIf(!live.get("kuzu"))("kuzu: both languages type callbacks and destructured names alike", async () => {
    const fromTs = (await ts("kuzu", uniqueNs("conf_callbacks_ts"), (g) => codeGraph(g, CALLBACKS_FIXTURE))) as {
      relations: [string, string, string, string, { resolution?: string }][];
    };
    expect(fromTs).toEqual(py("code_callbacks", "kuzu", uniqueNs("conf_callbacks_py")));
    expect(fromTs.relations.filter((r) => r[4].resolution === "member").length).toBe(7);
  });
});
