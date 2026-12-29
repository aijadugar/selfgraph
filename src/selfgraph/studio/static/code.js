const CODE_ID =
  /^(file|function|method|class|interface|struct|enum|type|namespace|module|callsite|endpoint|table|commit):/;
const IMPACT_ROWS = 12;
let codeFilter = "";

/** Whether an entity came from a code index, read from what the indexer stores on it, or from its id once it is gone. */
function isCode(id) {
  const e = S.ents[id];
  if (!e) return CODE_ID.test(id);
  const { language, method, sha } = e.properties || {};
  return Boolean(language || (e.type === "Endpoint" && method) || (e.type === "Commit" && sha));
}
const codeFact = (r) => isCode(r.from_entity) && isCode(r.to_entity);
const isFile = (e) => e.type === "File";
const shortSha = (sha) => sha.slice(0, 7);
const codeTo = (id, ...types) => S.code.filter((r) => r.to_entity === id && types.includes(r.type));
const codeFrom = (id, ...types) => S.code.filter((r) => r.from_entity === id && types.includes(r.type));

function placeOf(e, lines) {
  const { path, line, method } = e.properties || {};
  if (isFile(e)) return plural(e.properties.lines, "line");
  if (method) return "Endpoint";
  const at = lines?.[0] || line;
  return path ? path + (at ? ":" + at : "") : e.type;
}

function codeRow(e, detail, count, most) {
  const el = A(
    [
      div("", h("b", {}, e.name), sub(pixel(codeInk(e.id)), detail)),
      count &&
        meter(count[0], most, count[1], codeInk(e.id)),
    ],
    url("entity", e.id),
    "entity",
  );
  lightOnRest(el, [e.id]);
  return el;
}

function callers() {
  const found = new Map();
  for (const r of S.code) {
    if (!["CALLS", "CONSTRUCTS"].includes(r.type)) continue;
    if (!found.has(r.to_entity)) found.set(r.to_entity, new Set());
    found.get(r.to_entity).add(r.from_entity);
  }
  return found;
}

/** Files, declarations and endpoints whose name or path holds the words, the closest name and most called first. */
function findCode(words, by) {
  const low = words.trim().toLowerCase();
  if (!low) return [];
  const rank = (e) => {
    const name = e.name.toLowerCase();
    const last = name.split(/[./]/).filter(Boolean).at(-1);
    if (name === low) return 0;
    if (last === low) return 1;
    return name.startsWith(low) || last?.startsWith(low) ? 2 : name.includes(low) ? 3 : 4;
  };
  return Object.values(S.ents)
    .filter(
      (e) =>
        isCode(e.id) && !["Commit", "Module"].includes(e.type) && (e.name + " " + e.id).toLowerCase().includes(low),
    )
    .map((e) => [rank(e), by.get(e.id)?.size || 0, e])
    .sort((a, b) => a[0] - b[0] || b[1] - a[1] || a[2].name.localeCompare(b[2].name))
    .map((x) => x[2]);
}
/** What reaches this code, for a file from any of its declarations and leaving out the file itself. */
async function impactOf(e) {
  const asked = isFile(e) ? { changes: { [e.name]: [[1, Math.max(1, e.properties.lines)]] } } : { entity_id: e.id };
  const { reached = [], truncated } = await call("code_impact", asked);
  return { truncated, reached: isFile(e) ? reached.filter((x) => x.entity.properties.path !== e.name) : reached };
}

function impactBrief(e, reached, truncated) {
  return [
    `Before you change ${e.name} (${e.id}${isFile(e) ? "" : ", " + placeOf(e)}), check what reaches it in ${graphName()}:`,
    reached
      .map(
        (x) =>
          `- ${x.entity.name} (${placeOf(x.entity)}), ${x.distance === 1 ? "calls it" : x.distance + " calls away"}`,
      )
      .join("\n") + (truncated ? "\n- and more, past the limit" : ""),
    "Read each direct caller, then keep it working or update it. Run code_impact again after the change if the tool is available.",
  ].join("\n\n");
}

async function showImpact(e, box) {
  const turn = epoch;
  try {
    const { reached, truncated } = await impactOf(e);
    if (turn !== epoch) return;
    if (!reached.length) return box.replaceChildren(bar("Can break"), p("Nothing indexed calls this."));
    const row = (x) =>
      codeRow(x.entity, (x.distance === 1 ? "Direct" : x.distance + " calls away") + " · " + placeOf(x.entity));
    const list = div("entities", ...reached.slice(0, IMPACT_ROWS).map(row));
    if (reached.length > IMPACT_ROWS)
      list.append(moreRow(reached.length - IMPACT_ROWS, () => list.replaceChildren(...reached.map(row))));
    const total = reached.length + (truncated ? "+" : "");
    box.replaceChildren(
      div(
        "bar",
        h("h2", {}, "Can break"),
        sub(total),
        handTo(() => impactBrief(e, reached, truncated)),
      ),
      list,
    );
  } catch (error) {
    if (turn === epoch) box.replaceChildren(bar("Can break"), p(error.message));
  }
}

const VERBS = {
  CALLS: "calls",
  CONSTRUCTS: "creates",
  MAY_CALL: "may call",
  IMPORTS: "imports",
  EXTENDS: "extends",
  IMPLEMENTS: "implements",
  REEXPORTS: "re-exports",
  CHANGES: "changes",
  REQUESTS: "requests",
  EXPOSES: "handles",
};

/** A quoted excerpt without the indentation its later lines share. */
function dedent(text) {
  const [first, ...rest] = text.trim().split("\n");
  const deep = Math.min(...rest.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  return [first, ...rest.map((l) => l.slice(deep))].join("\n");
}

/** The facts behind an arrow, each with its place and the source line the index quoted for it. */
async function proof(facts) {
  return Promise.all(
    facts.map(async (r) => {
      const { items = [] } = await call("relation_evidence", { id: r.id, limit: 20 });
      const quotes = [...new Set(items.filter((x) => x.quote?.trim()).map((x) => dedent(x.quote)))];
      const path = ent(r.from_entity).properties?.path || ent(r.from_entity).name;
      return { r, quotes, at: (r.properties?.lines || []).map((line) => `${path}:${line}`) };
    }),
  );
}
const proofRow = ({ r, quotes, at }) =>
  div(
    "proof",
    div("", link(r.from_entity), ` ${VERBS[r.type] || r.type} `, link(r.to_entity)),
    at.length > 0 && sub(at.slice(0, 4).join(", "), at.length > 4 && ` and ${at.length - 4} more`),
    ...quotes.slice(0, 3).map((q) => h("pre", { class: "signature" }, q)),
  );

/** Opens the source lines an arrow stands for. */
async function showLines({ from, to, facts }) {
  const turn = epoch;
  const list = div("proofs");
  let shown = 0;
  const grow = async () => {
    const next = await proof(facts.slice(shown, shown + IMPACT_ROWS));
    shown += next.length;
    list.querySelector(".btn")?.remove();
    list.append(...next.map(proofRow));
    if (shown < facts.length) list.append(moreRow(facts.length - shown, grow));
  };
  try {
    await grow();
    if (turn === epoch) modal(`${baseName(ent(from).name)} to ${baseName(ent(to).name)}`, list);
  } catch (error) {
    if (turn === epoch) notify(error.message, true);
  }
}

/** A field that finds other code and opens the path between it and this item. */
function tracer(e) {
  const by = callers();
  const found = div("entities");
  const pick = (words) =>
    findCode(words, by)
      .filter((x) => x.id !== e.id && x.type !== "Endpoint")
      .slice(0, 6);
  const to = (x) => "#/path/" + E(e.id) + "/" + E(x.id);
  const row = (x) => A([div("", h("b", {}, x.name), sub(placeOf(x)))], to(x), "entity");
  return div(
    "tracer",
    h("input", {
      class: "filter",
      placeholder: "Trace a path to",
      "aria-label": "Trace a path to other code",
      oninput: (evt) => found.replaceChildren(...pick(evt.target.value).map(row)),
      onkeydown: (evt) => {
        const [best] = evt.key === "Enter" ? pick(evt.target.value) : [];
        if (best) jump(to(best));
      },
    }),
    found,
  );
}

const pathBrief = (from, to, hops) =>
  [
    `How ${from.name} (${from.id}) reaches ${to.name} (${to.id}) in ${graphName()}:`,
    hops
      .map(({ r, quotes, at }) => {
        const said = quotes[0] ? `: ${quotes[0].split("\n")[0]}` : "";
        return `- ${ent(r.from_entity).name} ${VERBS[r.type] || r.type} ${ent(r.to_entity).name} (${at[0] || "no line"})${said}`;
      })
      .join("\n"),
    "Read these lines before you change anything on the path.",
  ].join("\n\n");

/** The shortest way between two pieces of code, in whichever direction one leads, with the line behind each step. */
async function codePath(a, b) {
  if (!S.ents[a] || !S.ents[b]) return V.append(title("Not in the index"), A("All code", "#/code"));
  const whole = isFile(ent(a)) || isFile(ent(b));
  const end = (id) => (whole && !isFile(ent(id)) ? fileOf(id) : id);
  const links = whole ? arrows(USING, fileOf) : arrows(CALLING);
  const ahead = routes(end(a), end(b), links);
  const ways = ahead.length ? ahead : routes(end(b), end(a), links);
  const [from, to] = (ahead.length || !ways.length ? [a, b] : [b, a]).map((id) => ent(end(id)));
  V.append(title(`${baseName(from.name)} to ${baseName(to.name)}`));
  if (!ways.length) {
    paintCode(a);
    return V.append(
      p(`No ${whole ? "import or call" : "call"} in the index leads from one to the other, either way.`),
      A("Back to " + ent(a).name, url("entity", a)),
    );
  }
  openColumns = new Set();
  pinned = [];
  paintColumns({ ways: ways.slice(0, WAYS), target: to.id }, from.id);
  const list = div("proofs", p("Reading the lines…"));
  const head = div("bar", h("h2", {}, plural(ways[0].length, "step")));
  if (!ahead.length) V.append(sub(`Turned around: ${to.name} does not lead to ${from.name}.`));
  if (ways.length > WAYS) V.append(sub(`The graph shows ${WAYS} of the shortest ways.`));
  V.append(head, list);
  const turn = epoch;
  const read = await proof(ways[0].map((x) => x.facts[0]));
  if (turn !== epoch) return;
  head.append(handTo(() => pathBrief(from, to, read)));
  list.replaceChildren(...read.map(proofRow));
}

function codeItem(id) {
  const e = S.ents[id];
  if (!e) return V.append(title("Not in the index"), A("All code", "#/code"));
  paintCode(id);
  const { signature, sha, author, committed_at } = e.properties;
  const ends = (name, rs, side) => {
    const seen = new Map(rs.map((r) => [r[side], r]));
    const rows = [...seen].map(([end, r]) => {
      const other = ent(end);
      const line = r.properties?.lines && !isFile(other) && side === "from_entity" ? r.properties.lines : undefined;
      return codeRow(other, S.ents[end] ? placeOf(other, line) : other.type);
    });
    return rows.length ? fold([name, sub(rows.length)], div("entities", ...rows)) : null;
  };
  const about = S.current.filter((r) => [r.from_entity, r.to_entity].includes(id)).map((r) => fact(r, id));
  V.append(
    title(e.name),
    sub(sha ? `Commit ${shortSha(sha)} by ${author}, ${day(committed_at)}` : [pixel(codeInk(e.id)), `${e.type} · ${placeOf(e)}`]),
  );
  if (signature) V.append(h("pre", { class: "signature" }, signature));
  if (about.length) V.append(div("facts", bar("Saved about this", sub(about.length)), ...about));
  if (!sha && e.type !== "Endpoint") V.append(tracer(e));
  const impact = div("impact", bar("Can break"), p("Following the calls…"));
  if (!sha && e.type !== "Endpoint") V.append(impact);
  V.append(
    ...[
      ends("Handled by", codeTo(id, "EXPOSES"), "from_entity"),
      ends("Requested by", codeTo(id, "REQUESTS"), "from_entity"),
      ends("Calls", codeFrom(id, "CALLS", "CONSTRUCTS"), "to_entity"),
      ends("Defines", codeFrom(id, "CONTAINS"), "to_entity"),
      ends("Extends", codeFrom(id, "EXTENDS", "IMPLEMENTS"), "to_entity"),
      ends("Extended by", codeTo(id, "EXTENDS", "IMPLEMENTS"), "from_entity"),
      ends("Imports", codeFrom(id, "IMPORTS"), "to_entity"),
      ends("Imported by", codeTo(id, "IMPORTS"), "from_entity"),
      ends("Changed in", codeTo(id, "CHANGES"), "from_entity"),
      ends("Changes", codeFrom(id, "CHANGES"), "to_entity"),
    ].filter(Boolean),
  );
  const shut = [...V.querySelectorAll("details")];
  if (shut.length && (sha || e.type === "Endpoint")) shut[0].open = true;
  if (impact.isConnected) showImpact(e, impact);
}
