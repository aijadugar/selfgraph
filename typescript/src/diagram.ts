import { ValidationError } from "./errors.js";
import { escapeHidden } from "./internal/payload.js";
import { comparePy, isPlainObject, pyJsonDumps } from "./internal/py.js";
import type { Entity, Evidence, NeighborsResult, PathResult, Relation, RetrievalResult, Subgraph } from "./models.js";
import { toJsonable } from "./output.js";
import { typeName } from "./validate.js";

export const DIAGRAM_FORMATS = ["json", "mermaid", "dot", "graphml"] as const;
export type DiagramFormat = (typeof DIAGRAM_FORMATS)[number];
export type GraphHtmlData = Subgraph &
  Partial<Pick<RetrievalResult, "context_records" | "evidence" | "hubs" | "conflicts">> & {
    record_evidence?: Record<string, Evidence[]>;
  };
// biome-ignore lint/suspicious/noControlCharactersInRegex: Mermaid labels write control characters as entity codes
const MERMAID_UNSAFE = /["#&<>()[\]{}|`\x00-\x1f\x7f\u2028\u2029]/g;
const DOT_UNSAFE = /[\\"\n\r]/g;
const DOT_CODES: Record<string, string> = { "\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\r" };
// biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0 forbids control characters below 0x20 (except tab, LF, CR) and U+FFFE/U+FFFF
const XML_UNSAFE = /[&<>"'\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g;
const XML_CODES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
const GRAPHML_KEYS = [
  '  <key id="d_entity_id" for="node" attr.name="entity_id" attr.type="string"/>',
  '  <key id="d_name" for="node" attr.name="name" attr.type="string"/>',
  '  <key id="d_node_type" for="node" attr.name="type" attr.type="string"/>',
  '  <key id="d_role" for="node" attr.name="role" attr.type="string"/>',
  '  <key id="d_relation_id" for="edge" attr.name="relation_id" attr.type="string"/>',
  '  <key id="d_edge_type" for="edge" attr.name="type" attr.type="string"/>',
] as const;
const MERMAID_MARKS = { start: "stroke-width:3px", finish: "stroke-width:3px,stroke-dasharray:5 5" } as const;
const DOT_MARKS = { start: "style=bold", finish: "peripheries=2" } as const;
const CUT = "truncated: the walk was cut short, so some nodes and relations are missing";
type Mark = keyof typeof MERMAID_MARKS;

/**
 * The entities, their safe node ids, the relations, and the marked ends of a walk, all in id order.
 *
 * @param result (NeighborsResult | PathResult): the walk.
 * @return ({ entities: Entity[]; names: Map<string, string>; edges: Relation[]; ends: [Mark, string][] }): the
 *   entities by id, each entity id's node id (n0, n1, ...), the relations between them by id, and each end's mark
 *   and entity id.
 */
function walked(result: NeighborsResult | PathResult): {
  entities: Entity[];
  names: Map<string, string>;
  edges: Relation[];
  ends: [Mark, string][];
} {
  const given: unknown = result;
  if (!isPlainObject(given) || !("neighbors" in given || "steps" in given)) {
    throw new ValidationError(`a diagram needs a neighbors or find_path result, got ${typeName(given)}`, {
      field: "result",
    });
  }
  const near = "neighbors" in result;
  const all = near
    ? [result.start, ...result.neighbors.map((n) => n.entity)]
    : [result.start, result.end, ...result.steps.map((s) => s.entity)];
  const relations = near ? result.relations : result.steps.map((s) => s.relation);
  const ends: [Mark, string][] = near
    ? [["start", result.start.id]]
    : [
        ["start", result.start.id],
        ["finish", result.end.id],
      ];
  const byId = new Map([...all].sort((a, b) => comparePy(a.id, b.id)).map((e) => [e.id, e]));
  const names = new Map([...byId.keys()].map((id, i) => [id, `n${i}`]));
  const edges = new Map(
    relations.filter((r) => names.has(r.from_entity) && names.has(r.to_entity)).map((r) => [r.id, r]),
  );
  const sorted = [...edges.values()].sort((a, b) => comparePy(a.id, b.id));
  return { entities: [...byId.values()], names, edges: sorted, ends };
}

/**
 * Comment lines that say a walk was cut short, and that a path walk found no path, whose ends are drawn alone.
 *
 * @param result (NeighborsResult | PathResult): the walk.
 * @param comment (string): the diagram language's comment mark.
 * @return (string[]): the lines, or nothing for a whole walk.
 */
const notes = (result: NeighborsResult | PathResult, comment: string): string[] => [
  ...(result.truncated ? [`    ${comment} ${CUT}`] : []),
  ...("steps" in result && !result.found ? [`    ${comment} no path was found`] : []),
];

/**
 * Escape text for a quoted Mermaid label, writing each special or invisible character as its #code; entity.
 *
 * @param text (string): the text.
 * @return (string): the escaped text.
 */
const mermaid = (text: string): string =>
  escapeHidden(
    text.replace(MERMAID_UNSAFE, (c) => `#${c.codePointAt(0)};`),
    (point) => `#${point};`,
  );

/**
 * Escape text for a quoted DOT string with backslashes, writing each invisible character as a shown \\uXXXX.
 *
 * @param text (string): the text.
 * @return (string): the escaped text.
 */
const dot = (text: string): string =>
  escapeHidden(
    text.replace(DOT_UNSAFE, (c) => DOT_CODES[c]!),
    (point) => `\\\\u${point.toString(16).padStart(4, "0")}`,
  );

/**
 * Escape text for XML 1.0 character data, writing illegal control and hidden characters as \uXXXX.
 *
 * @param text (string): the text.
 * @return (string): the escaped text.
 */
const xml = (text: string): string =>
  escapeHidden(
    text.replace(XML_UNSAFE, (c) => XML_CODES[c] ?? `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}`),
    (point) => `\\u${point.toString(16).padStart(4, "0")}`,
  );

/**
 * Render entities and edges in id order as a directed GraphML 1.0 document.
 *
 * @param entities (Entity[]): entities in id order.
 * @param names (Map<string, string>): map from entity id to node id.
 * @param edges (Relation[]): relations in id order.
 * @param noteLines (string[]): optional XML comment lines.
 * @param ends ([Mark, string][]): optional [role, entityId] markers.
 * @return (string): the GraphML XML document.
 */
function renderGraphml(
  entities: Entity[],
  names: Map<string, string>,
  edges: Relation[],
  noteLines: string[] = [],
  ends: [Mark, string][] = [],
): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<graphml xmlns="http://graphml.graphdrawing.org/xmlns">',
    ...GRAPHML_KEYS,
    '  <graph id="G" edgedefault="directed">',
    ...noteLines,
  ];
  for (const e of entities) {
    const role = ends
      .filter(([, id]) => id === e.id)
      .map(([mark]) => mark)
      .join(",");
    lines.push(
      `    <node id="${names.get(e.id)}">`,
      `      <data key="d_entity_id">${xml(e.id)}</data>`,
      `      <data key="d_name">${xml(e.name)}</data>`,
      `      <data key="d_node_type">${xml(e.type)}</data>`,
      ...(role ? [`      <data key="d_role">${xml(role)}</data>`] : []),
      "    </node>",
    );
  }
  edges.forEach((r, i) => {
    lines.push(
      `    <edge id="e${i}" source="${names.get(r.from_entity)}" target="${names.get(r.to_entity)}">`,
      `      <data key="d_relation_id">${xml(r.id)}</data>`,
      `      <data key="d_edge_type">${xml(r.type)}</data>`,
      "    </edge>",
    );
  });
  lines.push("  </graph>", "</graphml>");
  return lines.join("\n");
}

/**
 * Render a neighbors or path result as a Mermaid flowchart, nodes and edges in id order, the ends and a cut marked.
 *
 * @param result (NeighborsResult | PathResult): the walk, from graph.neighbors or graph.findPath.
 * @return (string): the flowchart text.
 */
export function neighborsMermaid(result: NeighborsResult | PathResult): string {
  const { entities, names, edges, ends } = walked(result);
  return [
    "flowchart LR",
    ...notes(result, "%%"),
    ...entities.map((e) => `    ${names.get(e.id)}["${mermaid(e.name)} (${mermaid(e.type)})"]`),
    ...edges.map((r) => `    ${names.get(r.from_entity)} -->|"${mermaid(r.type)}"| ${names.get(r.to_entity)}`),
    ...ends.flatMap(([mark, id]) => [
      `    classDef ${mark} ${MERMAID_MARKS[mark]}`,
      `    class ${names.get(id)} ${mark}`,
    ]),
  ].join("\n");
}

/**
 * Render a neighbors or path result as a Graphviz DOT digraph, nodes and edges in id order, ends and a cut marked.
 *
 * @param result (NeighborsResult | PathResult): the walk, from graph.neighbors or graph.findPath.
 * @return (string): the digraph text.
 */
export function neighborsDot(result: NeighborsResult | PathResult): string {
  const { entities, names, edges, ends } = walked(result);
  const node = (e: Entity) => {
    const attrs = ends.filter(([, id]) => id === e.id).map(([mark]) => `, ${DOT_MARKS[mark]}`);
    return `    "${names.get(e.id)}" [label="${dot(e.name)} (${dot(e.type)})"${attrs.join("")}];`;
  };
  return [
    "digraph {",
    ...notes(result, "//"),
    ...entities.map(node),
    ...edges.map((r) => `    "${names.get(r.from_entity)}" -> "${names.get(r.to_entity)}" [label="${dot(r.type)}"];`),
    "}",
  ].join("\n");
}

/**
 * Render a neighbors or path result as a directed GraphML document, nodes and edges in id order.
 *
 * @param result (NeighborsResult | PathResult): the walk, from graph.neighbors or graph.findPath.
 * @return (string): the GraphML XML document.
 */
export function neighborsGraphml(result: NeighborsResult | PathResult): string {
  const { entities, names, edges, ends } = walked(result);
  const noteLines = notes(result, "<!--").map((line) => `${line} -->`);
  return renderGraphml(entities, names, edges, noteLines, ends);
}

function subgraphParts(graph: Subgraph) {
  const entities = [...graph.entities].sort((a, b) => comparePy(a.id, b.id));
  const names = new Map(entities.map((e, i) => [e.id, `n${i}`]));
  const edges = graph.relations
    .filter((r) => names.has(r.from_entity) && names.has(r.to_entity))
    .sort((a, b) => comparePy(a.id, b.id));
  return { entities, names, edges };
}

/**
 * Render a collected subgraph as Mermaid, ordered by record id.
 *
 * @param graph (Subgraph): the collected graph.
 * @return (string): Mermaid flowchart text.
 */
export function subgraphMermaid(graph: Subgraph): string {
  const { entities, names, edges } = subgraphParts(graph);
  return [
    "flowchart LR",
    ...entities.map((e) => `    ${names.get(e.id)}["${mermaid(e.name)} (${mermaid(e.type)})"]`),
    ...edges.map((r) => `    ${names.get(r.from_entity)} -->|"${mermaid(r.type)}"| ${names.get(r.to_entity)}`),
  ].join("\n");
}

/**
 * Render a collected subgraph as Graphviz DOT, ordered by record id.
 *
 * @param graph (Subgraph): the collected graph.
 * @return (string): DOT digraph text.
 */
export function subgraphDot(graph: Subgraph): string {
  const { entities, names, edges } = subgraphParts(graph);
  return [
    "digraph {",
    ...entities.map((e) => `    "${names.get(e.id)}" [label="${dot(e.name)} (${dot(e.type)})"];`),
    ...edges.map((r) => `    "${names.get(r.from_entity)}" -> "${names.get(r.to_entity)}" [label="${dot(r.type)}"];`),
    "}",
  ].join("\n");
}

/**
 * Render a collected subgraph as a directed GraphML document, ordered by record id.
 *
 * @param graph (Subgraph): the collected graph.
 * @return (string): the GraphML XML document.
 */
export function subgraphGraphml(graph: Subgraph): string {
  const { entities, names, edges } = subgraphParts(graph);
  return renderGraphml(entities, names, edges);
}

/**
 * Render a graph subgraph as a standalone interactive HTML document.
 *
 * @param graph (GraphHtmlData): the collected graph and optional context/evidence data.
 * @return (string): a self-contained HTML document.
 */
export function graphHtml(graph: GraphHtmlData): string {
  const payload = pyJsonDumps(toJsonable(graph), { sortKeys: true, ensureAscii: false })
    .replaceAll("<", "\\u003c")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
  return `<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>
<title>SelfGraph</title><style>body{margin:0;background:#111827;color:#e5e7eb;font:14px system-ui}main{display:grid;grid-template-columns:minmax(0,3fr) minmax(18rem,1fr);height:100vh}svg{width:100%;height:100%;background:#0b1220;min-width:0;touch-action:none;cursor:grab}aside{overflow:auto;padding:1rem;border-left:1px solid #374151;display:flex;flex-direction:column;gap:.5rem}h2,h3,p{margin:0}button{background:#1f2937;color:#e5e7eb;border:1px solid #4b5563;border-radius:4px;padding:.3rem .6rem;cursor:pointer;align-self:flex-start}.legend{display:flex;flex-wrap:wrap;gap:.35rem;font-size:12px}.badge{padding:1px 6px;border-radius:999px;font-size:11px;background:#1f2937;border:1px solid #4b5563;margin-right:4px}.item{cursor:pointer}.edge{fill:#94a3b8;font-size:11px}.sec{border-top:1px solid #374151;padding-top:.45rem}text{fill:#e5e7eb;font-size:12px;pointer-events:none;user-select:none}pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;color:#cbd5e1}#d{display:flex;flex-direction:column;gap:.45rem}.quote{border-left:2px solid #38bdf8;padding-left:.5rem;margin:.2rem 0;color:#f8fafc}</style>
<main><svg id=g></svg><aside><h2>SelfGraph</h2><div class=legend><span class=badge>● Entity</span><span class=badge>◆ Preference</span><span class=badge>■ Decision</span><span class=badge style='border-color:#facc15'>certified</span><span class=badge style='border-color:#ef4444'>conflict</span><span class=badge style='border-color:#a78bfa'>reversed</span><span class=badge style='border-color:#38bdf8'>via hub</span></div><button id=rst type=button>Reset view</button><div id=d><p>Click a node or edge to inspect properties, evidence quotes, sources, and dates.</p></div></aside></main><script>
const data=${payload},svg=document.querySelector('#g'),detail=document.querySelector('#d'),ns='http://www.w3.org/2000/svg',graph=data.subgraph||data,ents=graph.entities||[],rels=graph.relations||[],prefs=graph.preferences||[],decs=graph.decisions||[],contexts=data.context_records||[],evidence=data.evidence||[],recEv=data.record_evidence||{},hubs=new Set(data.hubs||[]),conflicts=new Set((data.conflicts||[]).flatMap(x=>x.relations||[]));
const pal=['#60a5fa','#34d399','#f472b6','#fbbf24','#a78bfa','#2dd4bf','#fb7185','#818cf8'],typeColor=t=>{let h=0;for(const c of String(t||'Thing'))h=(h*31+c.charCodeAt(0))>>>0;return pal[h%pal.length]};
const records=[...ents,...prefs,...decs],cols=Math.max(1,Math.ceil(Math.sqrt(records.length))),pos=new Map(records.map((x,i)=>[x.id,{x:120+(i%cols)*170,y:100+Math.floor(i/cols)*130}])),links=rels.map(r=>({a:r.from_entity,b:r.to_entity}));
for(const p of prefs){links.push({a:p.subject_entity,b:p.id},{a:p.id,b:p.value_entity});if(p.about_entity)links.push({a:p.id,b:p.about_entity})}
for(const d of decs){if(d.actor_entity)links.push({a:d.actor_entity,b:d.id});if(d.outcome_entity)links.push({a:d.id,b:d.outcome_entity});for(const alt of d.alternative_entities||[])links.push({a:d.id,b:alt})}
for(let tick=0;tick<60;tick++){for(let i=0;i<records.length;i++){const a=pos.get(records[i].id);for(let j=i+1;j<records.length;j++){const b=pos.get(records[j].id),dx=a.x-b.x,dy=a.y-b.y,d=Math.max(1,Math.hypot(dx,dy)),f=900/(d*d);a.x+=dx*f;a.y+=dy*f;b.x-=dx*f;b.y-=dy*f}}for(const lk of links){const a=pos.get(lk.a),b=pos.get(lk.b);if(a&&b){const dx=b.x-a.x,dy=b.y-a.y,d=Math.max(1,Math.hypot(dx,dy)),f=(d-160)*.002;a.x+=dx*f;a.y+=dy*f;b.x-=dx*f;b.y-=dy*f}}}
const el=(t,a)=>{const n=document.createElementNS(ns,t);for(const k in a)n.setAttribute(k,a[k]);return n},h=(t,c,txt)=>{const n=document.createElement(t);if(c)n.className=c;if(txt!=null)n.textContent=txt;return n},defs=el('defs',{}),mk=el('marker',{id:'arr',viewBox:'0 0 10 10',refX:10,refY:5,markerWidth:6,markerHeight:6,orient:'auto-start-reverse'});mk.append(el('path',{d:'M 0 1 L 10 5 L 0 9 z',fill:'#64748b'}));defs.append(mk);svg.append(defs);let moved=false;
function marksOf(x,kind){const s=new Set(contexts.filter(c=>c.id===x.id&&c.kind===kind).flatMap(c=>c.labels||[]));if(kind==='relation'){if(conflicts.has(x.id))s.add('conflict');if(x.certified_at||x.certifications?.length)s.add('certified');if(x.invalidated_by||x.invalidated_at)s.add('reversed');if(hubs.has(x.from_entity)||hubs.has(x.to_entity))s.add('via_hub')}if(kind==='entity'&&hubs.has(x.id))s.add('via_hub');if(kind==='decision'&&x.status==='reversed')s.add('reversed');return[...s]}
function inspect(x,kind){if(moved)return;detail.replaceChildren();const title=x.name||x.title||(x.stance?x.stance+': '+x.key:x.type)||x.id;detail.append(h('h3',null,title+' ('+kind+')'),h('pre',null,x.id));const ms=marksOf(x,kind);if(ms.length){const r=h('div');for(const m of ms)r.append(h('span','badge',m.replace('_',' ')));detail.append(r)}const dates=Object.entries({created_at:x.created_at,updated_at:x.updated_at,event_time:x.event_time,certified_at:x.certified_at,invalidated_at:x.invalidated_at}).filter(([,v])=>v!=null);if(dates.length){const s=h('div','sec');s.append(h('strong',null,'Dates'),h('pre',null,dates.map(([k,v])=>k+': '+v).join('\\n')));detail.append(s)}const ctx=contexts.filter(c=>c.id===x.id&&c.kind===kind),evs=evidence.filter(v=>v.id===x.id&&v.kind===kind),quotes=recEv[x.id]||[],srcIds=[...new Set([...quotes.map(q=>q.source_id),...ctx.flatMap(c=>c.source_ids||[]),...ctx.map(c=>c.source_id),...evs.flatMap(v=>v.source_ids||[]),...evs.map(v=>v.source_id)].filter(Boolean))];if(srcIds.length||quotes.length||ctx.length||evs.length){const s=h('div','sec');s.append(h('strong',null,'Evidence & Sources'));if(srcIds.length)s.append(h('pre',null,'Sources: '+srcIds.join(', ')));for(const q of quotes)s.append(h('div','quote',(q.quote||'(no quote)')+(q.source_id?' ('+q.source_id+')':'')));for(const c of ctx)s.append(h('pre',null,'['+(c.n!=null?'#'+c.n+' ':'')+'context] '+c.text));for(const v of evs)s.append(h('pre',null,'[#'+v.n+'] '+v.text+(v.source_id?' ('+v.source_id+')':'')));const pass=contexts.filter(c=>c.kind==='passage'&&((c.source_ids||[]).some(id=>srcIds.includes(id))||srcIds.includes(c.source_id)));for(const p of pass.slice(0,5))s.append(h('div','quote',p.text));detail.append(s)}const s=h('div','sec');s.append(h('strong',null,'Record & Properties'),h('pre',null,JSON.stringify(x,null,2)));detail.append(s)}
const loops=new Map();
function drawEdge(x1,y1,x2,y2,label,stroke,dash,onClick,nth=0){const loop=x1===x2&&y1===y2,cx=50+16*nth,cy=80+24*nth,l=el(loop?'path':'line',{...(loop?{d:\`M \${x1-12} \${y1-21} C \${x1-cx} \${y1-cy} \${x1+cx} \${y1-cy} \${x1+12} \${y1-21}\`,fill:'none'}:{x1,y1,x2,y2}),stroke,'stroke-width':2,'marker-end':'url(#arr)',class:'item'});if(dash)l.setAttribute('stroke-dasharray',dash);if(onClick)l.onclick=onClick;svg.append(l);if(label){const t=el('text',{x:(x1+x2)/2,y:loop?y1-69-18*nth:(y1+y2)/2-4,'text-anchor':'middle',class:'edge'});t.textContent=label;svg.append(t)}}
for(const r of rels){const a=pos.get(r.from_entity),b=pos.get(r.to_entity);if(!a||!b)continue;const nth=a===b?loops.get(r.from_entity)||0:0;if(a===b)loops.set(r.from_entity,nth+1);const s=new Set(marksOf(r,'relation')),stroke=s.has('conflict')?'#ef4444':s.has('certified')?'#facc15':s.has('reversed')?'#a78bfa':s.has('via_hub')?'#38bdf8':'#64748b';drawEdge(a.x,a.y,b.x,b.y,r.type,stroke,s.has('reversed')?'6 4':null,()=>inspect(r,'relation'),nth)}
for(const p of prefs){const mp=pos.get(p.id),sa=pos.get(p.subject_entity),va=pos.get(p.value_entity),oa=pos.get(p.about_entity);if(mp&&sa)drawEdge(sa.x,sa.y,mp.x,mp.y,p.stance,'#475569','4 3',()=>inspect(p,'preference'));if(mp&&va)drawEdge(mp.x,mp.y,va.x,va.y,p.key,'#475569','4 3',()=>inspect(p,'preference'));if(mp&&oa)drawEdge(mp.x,mp.y,oa.x,oa.y,'about','#475569','4 3',()=>inspect(p,'preference'))}
for(const d of decs){const md=pos.get(d.id),ac=pos.get(d.actor_entity),oc=pos.get(d.outcome_entity);if(md&&ac)drawEdge(ac.x,ac.y,md.x,md.y,'actor','#475569','4 3',()=>inspect(d,'decision'));if(md&&oc)drawEdge(md.x,md.y,oc.x,oc.y,'outcome','#475569','4 3',()=>inspect(d,'decision'));for(const alt of d.alternative_entities||[]){const al=pos.get(alt);if(md&&al)drawEdge(md.x,md.y,al.x,al.y,'alternative','#475569','4 3',()=>inspect(d,'decision'))}}
for(const e of ents){const p=pos.get(e.id),hub=hubs.has(e.id),c=el('circle',{cx:p.x,cy:p.y,r:24,fill:typeColor(e.type),stroke:hub?'#38bdf8':'#fff','stroke-width':hub?3.5:2,class:'item'});c.onclick=()=>inspect(e,'entity');svg.append(c);const t=el('text',{x:p.x,y:p.y+38,'text-anchor':'middle'});t.textContent=e.name+' ('+e.type+')';svg.append(t)}
for(const p of prefs){const q=pos.get(p.id),fill=p.stance==='disinterest'?'#f43f5e':'#10b981',pts=q.x+','+(q.y-24)+' '+(q.x+24)+','+q.y+' '+q.x+','+(q.y+24)+' '+(q.x-24)+','+q.y,c=el('polygon',{points:pts,fill,stroke:'#fff','stroke-width':2,class:'item'});c.onclick=()=>inspect(p,'preference');svg.append(c);const t=el('text',{x:q.x,y:q.y+38,'text-anchor':'middle'});t.textContent=p.stance+': '+p.key;svg.append(t)}
for(const d of decs){const q=pos.get(d.id),rev=marksOf(d,'decision').includes('reversed'),c=el('rect',{x:q.x-26,y:q.y-18,width:52,height:36,rx:6,fill:'#8b5cf6',stroke:rev?'#a78bfa':'#fff','stroke-width':rev?3:2,class:'item'});if(rev)c.setAttribute('stroke-dasharray','6 4');c.onclick=()=>inspect(d,'decision');svg.append(c);const t=el('text',{x:q.x,y:q.y+32,'text-anchor':'middle'});t.textContent=d.title||d.id;svg.append(t)}
const ps=[...pos],minX=Math.min(0,...ps.map(([id,p])=>p.x-Math.max(80,34+16*(loops.get(id)||0)))),minY=Math.min(0,...ps.map(([id,p])=>p.y-62-18*(loops.get(id)||1))),maxX=Math.max(400,...ps.map(([id,p])=>p.x+Math.max(80,34+16*(loops.get(id)||0)))),maxY=Math.max(260,...ps.map(([id,p])=>p.y+80)),fit={x:minX,y:minY,w:maxX-minX,h:maxY-minY};let box={...fit};const setBox=()=>svg.setAttribute('viewBox',box.x+' '+box.y+' '+box.w+' '+box.h);setBox();document.querySelector('#rst').onclick=()=>{box={...fit};setBox()};svg.addEventListener('wheel',e=>{e.preventDefault();const r=svg.getBoundingClientRect(),px=box.x+(e.clientX-r.left)/r.width*box.w,py=box.y+(e.clientY-r.top)/r.height*box.h,f=e.deltaY<0?.8:1.25;box={x:px-(px-box.x)*f,y:py-(py-box.y)*f,w:box.w*f,h:box.h*f};setBox()},{passive:false});let drag=null;svg.addEventListener('pointerdown',e=>{moved=false;drag={x:e.clientX,y:e.clientY,sx:e.clientX,sy:e.clientY}});window.addEventListener('pointermove',e=>{if(!drag)return;if(!moved&&Math.hypot(e.clientX-drag.sx,e.clientY-drag.sy)>4)moved=true;if(!moved)return;const r=svg.getBoundingClientRect();box.x-=(e.clientX-drag.x)/r.width*box.w;box.y-=(e.clientY-drag.y)/r.height*box.h;drag={...drag,x:e.clientX,y:e.clientY};setBox()});window.addEventListener('pointerup',()=>{drag=null;setTimeout(()=>{moved=false},0)});</script>`;
}
