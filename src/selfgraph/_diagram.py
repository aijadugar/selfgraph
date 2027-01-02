from __future__ import annotations

import json
import re
from collections.abc import Sequence

from ._payload import escape_hidden
from .errors import ValidationError
from .ids import type_name
from .models import Entity, NeighborsResult, PathResult, Relation, Subgraph

DIAGRAM_FORMATS = ("json", "mermaid", "dot", "graphml")
_MERMAID_UNSAFE = re.compile(r'["#&<>()\[\]{}|`\x00-\x1f\x7f\u2028\u2029]')
_DOT_UNSAFE = re.compile(r'[\\"\n\r]')
_DOT_CODES = {"\\": "\\\\", '"': '\\"', "\n": "\\n", "\r": "\\r"}
_XML_UNSAFE = re.compile(r'[&<>"\'\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]')
_XML_CODES = {"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;"}
_GRAPHML_KEYS = (
    '  <key id="d_entity_id" for="node" attr.name="entity_id" attr.type="string"/>',
    '  <key id="d_name" for="node" attr.name="name" attr.type="string"/>',
    '  <key id="d_node_type" for="node" attr.name="type" attr.type="string"/>',
    '  <key id="d_role" for="node" attr.name="role" attr.type="string"/>',
    '  <key id="d_relation_id" for="edge" attr.name="relation_id" attr.type="string"/>',
    '  <key id="d_edge_type" for="edge" attr.name="type" attr.type="string"/>',
)
_MERMAID_MARKS = {"start": "stroke-width:3px", "finish": "stroke-width:3px,stroke-dasharray:5 5"}
_DOT_MARKS = {"start": "style=bold", "finish": "peripheries=2"}
_CUT = "truncated: the walk was cut short, so some nodes and relations are missing"


def _walked(
    result: NeighborsResult | PathResult,
) -> tuple[list[Entity], dict[str, str], list[Relation], list[tuple[str, str]]]:
    """The entities, their safe node ids, the relations, and the marked ends of a walk, all in id order.

    @param result (NeighborsResult | PathResult): the walk.
    @return (tuple[list[Entity], dict[str, str], list[Relation], list[tuple[str, str]]]): the entities by id, each
        entity id's node id (n0, n1, ...), the relations between them by id, and each end's mark and entity id.
    """
    if isinstance(result, NeighborsResult):
        entities = [result.start, *(n.entity for n in result.neighbors)]
        relations = result.relations
        ends = [("start", result.start.id)]
    elif not isinstance(result, PathResult):
        raise ValidationError(
            f"a diagram needs a neighbors or find_path result, got {type_name(result)}", field="result"
        )
    else:
        entities = [result.start, result.end, *(s.entity for s in result.steps)]
        relations = [s.relation for s in result.steps]
        ends = [("start", result.start.id), ("finish", result.end.id)]
    by_id = {e.id: e for e in sorted(entities, key=lambda e: e.id)}
    names = {eid: f"n{i}" for i, eid in enumerate(by_id)}
    edges = {r.id: r for r in relations if r.from_entity in names and r.to_entity in names}
    return list(by_id.values()), names, [edges[rid] for rid in sorted(edges)], ends


def _notes(result: NeighborsResult | PathResult, comment: str) -> list[str]:
    """Comment lines that say a walk was cut short, and that a path walk found no path, whose ends are drawn alone.

    @param result (NeighborsResult | PathResult): the walk.
    @param comment (str): the diagram language's comment mark.
    @return (list[str]): the lines, or nothing for a whole walk.
    """
    unfound = isinstance(result, PathResult) and not result.found
    return [
        *([f"    {comment} {_CUT}"] if result.truncated else []),
        *([f"    {comment} no path was found"] if unfound else []),
    ]


def _mermaid(text: str) -> str:
    """Escape text for a quoted Mermaid label, writing each special or invisible character as its #code; entity.

    @param text (str): the text.
    @return (str): the escaped text.
    """
    return escape_hidden(_MERMAID_UNSAFE.sub(lambda m: f"#{ord(m.group())};", text), lambda point: f"#{point};")


def _dot(text: str) -> str:
    """Escape text for a quoted DOT string with backslashes, writing each invisible character as a shown \\uXXXX.

    @param text (str): the text.
    @return (str): the escaped text.
    """
    return escape_hidden(_DOT_UNSAFE.sub(lambda m: _DOT_CODES[m.group()], text), lambda point: f"\\\\u{point:04x}")


def _xml(text: str) -> str:
    """Escape text for XML 1.0 character data, writing illegal control and hidden characters as \\uXXXX.

    @param text (str): the text.
    @return (str): the escaped text.
    """
    return escape_hidden(
        _XML_UNSAFE.sub(lambda m: _XML_CODES.get(m.group()) or f"\\u{ord(m.group()):04x}", text),
        lambda point: f"\\u{point:04x}",
    )


def _render_graphml(
    entities: list[Entity],
    names: dict[str, str],
    edges: list[Relation],
    note_lines: Sequence[str] = (),
    ends: Sequence[tuple[str, str]] = (),
) -> str:
    """Render entities and edges in id order as a directed GraphML 1.0 document.

    @param entities (list[Entity]): entities in id order.
    @param names (dict[str, str]): map from entity id to node id.
    @param edges (list[Relation]): relations in id order.
    @param note_lines (Sequence[str]): optional XML comment lines.
    @param ends (Sequence[tuple[str, str]]): optional (role, entity_id) markers.
    @return (str): the GraphML XML document.
    """
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<graphml xmlns="http://graphml.graphdrawing.org/xmlns">',
        *_GRAPHML_KEYS,
        '  <graph id="G" edgedefault="directed">',
        *note_lines,
    ]
    for e in entities:
        role = ",".join(mark for mark, eid in ends if eid == e.id)
        lines.extend(
            [
                f'    <node id="{names[e.id]}">',
                f'      <data key="d_entity_id">{_xml(e.id)}</data>',
                f'      <data key="d_name">{_xml(e.name)}</data>',
                f'      <data key="d_node_type">{_xml(e.type)}</data>',
                *([f'      <data key="d_role">{_xml(role)}</data>'] if role else []),
                "    </node>",
            ]
        )
    for i, r in enumerate(edges):
        lines.extend(
            [
                f'    <edge id="e{i}" source="{names[r.from_entity]}" target="{names[r.to_entity]}">',
                f'      <data key="d_relation_id">{_xml(r.id)}</data>',
                f'      <data key="d_edge_type">{_xml(r.type)}</data>',
                "    </edge>",
            ]
        )
    lines.extend(["  </graph>", "</graphml>"])
    return "\n".join(lines)


def neighbors_mermaid(result: NeighborsResult | PathResult) -> str:
    """Render a neighbors or path result as a Mermaid flowchart, nodes and edges in id order, the ends and a cut marked.

    @param result (NeighborsResult | PathResult): the walk, from graph.neighbors or graph.find_path.
    @return (str): the flowchart text.
    """
    entities, names, edges, ends = _walked(result)
    lines = ["flowchart LR", *_notes(result, "%%")]
    lines += [f'    {names[e.id]}["{_mermaid(e.name)} ({_mermaid(e.type)})"]' for e in entities]
    lines += [f'    {names[r.from_entity]} -->|"{_mermaid(r.type)}"| {names[r.to_entity]}' for r in edges]
    for mark, eid in ends:
        lines += [f"    classDef {mark} {_MERMAID_MARKS[mark]}", f"    class {names[eid]} {mark}"]
    return "\n".join(lines)


def neighbors_dot(result: NeighborsResult | PathResult) -> str:
    """Render a neighbors or path result as a Graphviz DOT digraph, nodes and edges in id order, ends and a cut marked.

    @param result (NeighborsResult | PathResult): the walk, from graph.neighbors or graph.find_path.
    @return (str): the digraph text.
    """
    entities, names, edges, ends = _walked(result)
    lines = ["digraph {", *_notes(result, "//")]
    for e in entities:
        attrs = "".join(f", {_DOT_MARKS[mark]}" for mark, eid in ends if eid == e.id)
        lines.append(f'    "{names[e.id]}" [label="{_dot(e.name)} ({_dot(e.type)})"{attrs}];')
    lines += [f'    "{names[r.from_entity]}" -> "{names[r.to_entity]}" [label="{_dot(r.type)}"];' for r in edges]
    lines.append("}")
    return "\n".join(lines)


def neighbors_graphml(result: NeighborsResult | PathResult) -> str:
    """Render a neighbors or path result as a directed GraphML document, nodes and edges in id order.

    @param result (NeighborsResult | PathResult): the walk, from graph.neighbors or graph.find_path.
    @return (str): the GraphML XML document.
    """
    entities, names, edges, ends = _walked(result)
    note_lines = [f"{line} -->" for line in _notes(result, "<!--")]
    return _render_graphml(entities, names, edges, note_lines, ends)


def _subgraph_parts(result: Subgraph) -> tuple[list[Entity], dict[str, str], list[Relation]]:
    """Order subgraph entities and internal relations by id with safe Mermaid/DOT node names.

    @param result (Subgraph): the collected graph.
    @return (tuple[list[Entity], dict[str, str], list[Relation]]): sorted entities, node id map, and edges.
    """
    entities = sorted(result.entities, key=lambda e: e.id)
    names = {e.id: f"n{i}" for i, e in enumerate(entities)}
    edges = sorted((r for r in result.relations if r.from_entity in names and r.to_entity in names), key=lambda r: r.id)
    return entities, names, edges


def subgraph_mermaid(result: Subgraph) -> str:
    """Render a collected subgraph as a Mermaid flowchart in stable id order.

    @param result (Subgraph): the collected graph.
    @return (str): the flowchart text.
    """
    entities, names, edges = _subgraph_parts(result)
    return "\n".join(
        [
            "flowchart LR",
            *(f'    {names[e.id]}["{_mermaid(e.name)} ({_mermaid(e.type)})"]' for e in entities),
            *(f'    {names[r.from_entity]} -->|"{_mermaid(r.type)}"| {names[r.to_entity]}' for r in edges),
        ]
    )


def subgraph_dot(result: Subgraph) -> str:
    """Render a collected subgraph as a Graphviz DOT digraph in stable id order.

    @param result (Subgraph): the collected graph.
    @return (str): the digraph text.
    """
    entities, names, edges = _subgraph_parts(result)
    return "\n".join(
        [
            "digraph {",
            *(f'    "{names[e.id]}" [label="{_dot(e.name)} ({_dot(e.type)})"];' for e in entities),
            *(f'    "{names[r.from_entity]}" -> "{names[r.to_entity]}" [label="{_dot(r.type)}"];' for r in edges),
            "}",
        ]
    )


def subgraph_graphml(result: Subgraph) -> str:
    """Render a collected subgraph as a directed GraphML document in stable id order.

    @param result (Subgraph): the collected graph.
    @return (str): the GraphML XML document.
    """
    entities, names, edges = _subgraph_parts(result)
    return _render_graphml(entities, names, edges)


_HTML_HEAD = (
    "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'>\n"
    "<title>SelfGraph</title><style>body{margin:0;background:#111827;color:#e5e7eb;font:14px system-ui}"
    "main{display:grid;grid-template-columns:minmax(0,3fr) minmax(18rem,1fr);height:100vh}svg{width:100%;height:100%;"
    "background:#0b1220;min-width:0;touch-action:none;cursor:grab}aside{overflow:auto;padding:1rem;"
    "border-left:1px solid #374151;display:flex;flex-direction:column;gap:.5rem}h2,h3,p{margin:0}"
    "button{background:#1f2937;color:#e5e7eb;border:1px solid #4b5563;border-radius:4px;padding:.3rem .6rem;"
    "cursor:pointer;align-self:flex-start}.legend{display:flex;flex-wrap:wrap;gap:.35rem;font-size:12px}"
    ".badge{padding:1px 6px;border-radius:999px;font-size:11px;background:#1f2937;border:1px solid #4b5563;"
    "margin-right:4px}.item{cursor:pointer}.edge{fill:#94a3b8;font-size:11px}.sec{border-top:1px solid #374151;"
    "padding-top:.45rem}text{fill:#e5e7eb;font-size:12px;pointer-events:none;user-select:none}pre{margin:0;"
    "white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px;color:#cbd5e1}#d{display:flex;flex-direction:column;"
    "gap:.45rem}.quote{border-left:2px solid #38bdf8;padding-left:.5rem;margin:.2rem 0;color:#f8fafc}</style>\n"
    "<main><svg id=g></svg><aside><h2>SelfGraph</h2><div class=legend><span class=badge>● Entity</span>"
    "<span class=badge>◆ Preference</span><span class=badge>■ Decision</span>"
    "<span class=badge style='border-color:#facc15'>certified</span><span class=badge style='border-color:#ef4444'>"
    "conflict</span><span class=badge style='border-color:#a78bfa'>reversed</span>"
    "<span class=badge style='border-color:#38bdf8'>via hub</span></div><button id=rst type=button>"
    "Reset view</button><div id=d><p>Click a node or edge to inspect properties, evidence quotes, sources,"
    " and dates.</p></div></aside></main><script>\n"
    "const data="
)
_HTML_TAIL = (
    ",svg=document.querySelector('#g'),detail=document.querySelector('#d'),ns='http://www.w3.org/2000/svg',"
    "graph=data.subgraph||data,ents=graph.entities||[],rels=graph.relations||[],prefs=graph.preferences||[],"
    "decs=graph.decisions||[],contexts=data.context_records||[],evidence=data.evidence||[],"
    "recEv=data.record_evidence||{},hubs=new Set(data.hubs||[]),conflicts=new Set((data.conflicts||[]).flatMap(x=>"
    "x.relations||[]));\n"
    "const pal=['#60a5fa','#34d399','#f472b6','#fbbf24','#a78bfa','#2dd4bf','#fb7185','#818cf8'],typeColor=t=>"
    "{let h=0;for(const c of String(t||'Thing'))h=(h*31+c.charCodeAt(0))>>>0;return pal[h%pal.length]};\n"
    "const records=[...ents,...prefs,...decs],cols=Math.max(1,Math.ceil(Math.sqrt(records.length))),"
    "pos=new Map(records.map((x,i)=>[x.id,{x:120+(i%cols)*170,y:100+Math.floor(i/cols)*130}])),links=rels.map(r=>"
    "({a:r.from_entity,b:r.to_entity}));\n"
    "for(const p of prefs){links.push({a:p.subject_entity,b:p.id},{a:p.id,b:p.value_entity});"
    "if(p.about_entity)links.push({a:p.id,b:p.about_entity})}\n"
    "for(const d of decs){if(d.actor_entity)links.push({a:d.actor_entity,b:d.id});"
    "if(d.outcome_entity)links.push({a:d.id,b:d.outcome_entity});"
    "for(const alt of d.alternative_entities||[])links.push({a:d.id,b:alt})}\n"
    "for(let tick=0;tick<60;tick++){for(let i=0;i<records.length;i++){const a=pos.get(records[i].id);for(let j=i+1;"
    "j<records.length;j++){const b=pos.get(records[j].id),dx=a.x-b.x,dy=a.y-b.y,d=Math.max(1,Math.hypot(dx,dy)),"
    "f=900/(d*d);a.x+=dx*f;a.y+=dy*f;b.x-=dx*f;b.y-=dy*f}}for(const lk of links){const a=pos.get(lk.a),"
    "b=pos.get(lk.b);if(a&&b){const dx=b.x-a.x,dy=b.y-a.y,d=Math.max(1,Math.hypot(dx,dy)),f=(d-160)*.002;a.x+=dx*f;"
    "a.y+=dy*f;b.x-=dx*f;b.y-=dy*f}}}\n"
    "const el=(t,a)=>{const n=document.createElementNS(ns,t);for(const k in a)n.setAttribute(k,a[k]);return n},h=(t,"
    "c,txt)=>{const n=document.createElement(t);if(c)n.className=c;if(txt!=null)n.textContent=txt;return n},"
    "defs=el('defs',{}),mk=el('marker',{id:'arr',viewBox:'0 0 10 10',refX:10,refY:5,markerWidth:6,markerHeight:6,"
    "orient:'auto-start-reverse'});mk.append(el('path',{d:'M 0 1 L 10 5 L 0 9 z',fill:'#64748b'}));defs.append(mk);"
    "svg.append(defs);let moved=false;\n"
    "function marksOf(x,kind){const s=new Set(contexts.filter(c=>c.id===x.id&&c.kind===kind).flatMap(c=>"
    "c.labels||[]));if(kind==='relation'){if(conflicts.has(x.id))s.add('conflict');"
    "if(x.certified_at||x.certifications?.length)s.add('certified');"
    "if(x.invalidated_by||x.invalidated_at)s.add('reversed');if(hubs.has(x.from_entity)||hubs.has(x.to_entity))s.add("
    "'via_hub')}if(kind==='entity'&&hubs.has(x.id))s.add('via_hub');"
    "if(kind==='decision'&&x.status==='reversed')s.add('reversed');return[...s]}\n"
    "function inspect(x,kind){if(moved)return;detail.replaceChildren();"
    "const title=x.name||x.title||(x.stance?x.stance+': '+x.key:x.type)||x.id;detail.append(h('h3',null,"
    "title+' ('+kind+')'),h('pre',null,x.id));const ms=marksOf(x,kind);if(ms.length){const r=h('div');"
    "for(const m of ms)r.append(h('span','badge',m.replace('_',' ')));detail.append(r)}"
    "const dates=Object.entries({created_at:x.created_at,updated_at:x.updated_at,event_time:x.event_time,"
    "certified_at:x.certified_at,invalidated_at:x.invalidated_at}).filter(([,v])=>v!=null);"
    "if(dates.length){const s=h('div','sec');s.append(h('strong',null,'Dates'),h('pre',null,dates.map(([k,v])=>"
    "k+': '+v).join('\\n')));detail.append(s)}const ctx=contexts.filter(c=>c.id===x.id&&c.kind===kind),"
    "evs=evidence.filter(v=>v.id===x.id&&v.kind===kind),quotes=recEv[x.id]||[],srcIds=[...new Set([...quotes.map(q=>"
    "q.source_id),...ctx.flatMap(c=>c.source_ids||[]),...ctx.map(c=>c.source_id),...evs.flatMap(v=>v.source_ids||[]),"
    "...evs.map(v=>v.source_id)].filter(Boolean))];if(srcIds.length||quotes.length||ctx.length||evs.length){const s=h"
    "('div','sec');s.append(h('strong',null,'Evidence & Sources'));if(srcIds.length)s.append(h('pre',null,"
    "'Sources: '+srcIds.join(', ')));for(const q of quotes)s.append(h('div','quote',"
    "(q.quote||'(no quote)')+(q.source_id?' ('+q.source_id+')':'')));for(const c of ctx)s.append(h('pre',null,"
    "'['+(c.n!=null?'#'+c.n+' ':'')+'context] '+c.text));for(const v of evs)s.append(h('pre',null,"
    "'[#'+v.n+'] '+v.text+(v.source_id?' ('+v.source_id+')':'')));const pass=contexts.filter(c=>"
    "c.kind==='passage'&&((c.source_ids||[]).some(id=>srcIds.includes(id))||srcIds.includes(c.source_id)));"
    "for(const p of pass.slice(0,5))s.append(h('div','quote',p.text));detail.append(s)}const s=h('div','sec');"
    "s.append(h('strong',null,'Record & Properties'),h('pre',null,JSON.stringify(x,null,2)));detail.append(s)}\n"
    "const loops=new Map();\n"
    "function drawEdge(x1,y1,x2,y2,label,stroke,dash,onClick,nth=0){const loop=x1===x2&&y1===y2,cx=50+16*nth,"
    "cy=80+24*nth,l=el(loop?'path':'line',{...(loop?{d:`M ${x1-12} ${y1-21} C ${x1-cx} ${y1-cy} ${x1+cx} ${y1-cy} "
    "${x1+12} ${y1-21}`,fill:'none'}:{x1,y1,x2,y2}),stroke,'stroke-width':2,'marker-end':'url(#arr)',class:'item'});"
    "if(dash)l.setAttribute('stroke-dasharray',dash);"
    "if(onClick)l.onclick=onClick;svg.append(l);if(label){const t=el('text',{x:(x1+x2)/2,"
    "y:loop?y1-69-18*nth:(y1+y2)/2-4,'text-anchor':'middle',class:'edge'});t.textContent=label;svg.append(t)}}\n"
    "for(const r of rels){const a=pos.get(r.from_entity),b=pos.get(r.to_entity);if(!a||!b)continue;"
    "const nth=a===b?loops.get(r.from_entity)||0:0;if(a===b)loops.set(r.from_entity,nth+1);"
    "const s=new Set(marksOf(r,'relation')),stroke=s.has('conflict')?'#ef4444':s.has('certified')?'#facc15':s.has('re"
    "versed')?'#a78bfa':s.has('via_hub')?'#38bdf8':'#64748b';drawEdge(a.x,a.y,b.x,b.y,r.type,stroke,"
    "s.has('reversed')?'6 4':null,()=>inspect(r,'relation'),nth)}\n"
    "for(const p of prefs){const mp=pos.get(p.id),sa=pos.get(p.subject_entity),va=pos.get(p.value_entity),"
    "oa=pos.get(p.about_entity);"
    "if(mp&&sa)drawEdge(sa.x,sa.y,mp.x,mp.y,p.stance,'#475569','4 3',()=>inspect(p,'preference'));"
    "if(mp&&va)drawEdge(mp.x,mp.y,va.x,va.y,p.key,'#475569','4 3',()=>inspect(p,'preference'));"
    "if(mp&&oa)drawEdge(mp.x,mp.y,oa.x,oa.y,'about','#475569','4 3',()=>inspect(p,'preference'))}\n"
    "for(const d of decs){const md=pos.get(d.id),ac=pos.get(d.actor_entity),oc=pos.get(d.outcome_entity);"
    "if(md&&ac)drawEdge(ac.x,ac.y,md.x,md.y,'actor','#475569','4 3',()=>inspect(d,'decision'));"
    "if(md&&oc)drawEdge(md.x,md.y,oc.x,oc.y,'outcome','#475569','4 3',()=>inspect(d,'decision'));"
    "for(const alt of d.alternative_entities||[]){const al=pos.get(alt);"
    "if(md&&al)drawEdge(md.x,md.y,al.x,al.y,'alternative','#475569','4 3',()=>inspect(d,'decision'))}}\n"
    "for(const e of ents){const p=pos.get(e.id),hub=hubs.has(e.id),c=el('circle',{cx:p.x,cy:p.y,r:24,"
    "fill:typeColor(e.type),stroke:hub?'#38bdf8':'#fff','stroke-width':hub?3.5:2,class:'item'});c.onclick=()=>"
    "inspect(e,'entity');svg.append(c);const t=el('text',{x:p.x,y:p.y+38,'text-anchor':'middle'});"
    "t.textContent=e.name+' ('+e.type+')';svg.append(t)}\n"
    "for(const p of prefs){const q=pos.get(p.id),fill=p.stance==='disinterest'?'#f43f5e':'#10b981',pts=q.x+',"
    "'+(q.y-24)+' '+(q.x+24)+','+q.y+' '+q.x+','+(q.y+24)+' '+(q.x-24)+','+q.y,c=el('polygon',{points:pts,fill,"
    "stroke:'#fff','stroke-width':2,class:'item'});c.onclick=()=>inspect(p,'preference');svg.append(c);"
    "const t=el('text',{x:q.x,y:q.y+38,'text-anchor':'middle'});t.textContent=p.stance+': '+p.key;svg.append(t)}\n"
    "for(const d of decs){const q=pos.get(d.id),rev=marksOf(d,'decision').includes('reversed'),c=el('rect',{x:q.x-26,"
    "y:q.y-18,width:52,height:36,rx:6,fill:'#8b5cf6',stroke:rev?'#a78bfa':'#fff','stroke-width':rev?3:2,class:'item'}"
    ");if(rev)c.setAttribute('stroke-dasharray','6 4');c.onclick=()=>inspect(d,'decision');svg.append(c);"
    "const t=el('text',{x:q.x,y:q.y+32,'text-anchor':'middle'});t.textContent=d.title||d.id;svg.append(t)}\n"
    "const ps=[...pos],minX=Math.min(0,...ps.map(([id,p])=>p.x-Math.max(80,34+16*(loops.get(id)||0)))),"
    "minY=Math.min(0,...ps.map(([id,p])=>p.y-62-18*(loops.get(id)||1))),"
    "maxX=Math.max(400,...ps.map(([id,p])=>p.x+Math.max(80,34+16*(loops.get(id)||0)))),maxY=Math.max(260,...ps.map(([id,p])=>p.y+80)),fit={x:minX,y:minY,w:maxX-minX,"
    "h:maxY-minY};let box={...fit};const setBox=()=>svg.setAttribute('viewBox',box.x+' '+box.y+' '+box.w+' '+box.h);"
    "setBox();document.querySelector('#rst').onclick=()=>{box={...fit};setBox()};svg.addEventListener('wheel',e=>"
    "{e.preventDefault();const r=svg.getBoundingClientRect(),px=box.x+(e.clientX-r.left)/r.width*box.w,"
    "py=box.y+(e.clientY-r.top)/r.height*box.h,f=e.deltaY<0?.8:1.25;box={x:px-(px-box.x)*f,y:py-(py-box.y)*f,"
    "w:box.w*f,h:box.h*f};setBox()},{passive:false});let drag=null;svg.addEventListener('pointerdown',e=>"
    "{moved=false;drag={x:e.clientX,y:e.clientY,sx:e.clientX,sy:e.clientY}});window.addEventListener('pointermove',"
    "e=>{if(!drag)return;if(!moved&&Math.hypot(e.clientX-drag.sx,e.clientY-drag.sy)>4)moved=true;if(!moved)return;"
    "const r=svg.getBoundingClientRect();box.x-=(e.clientX-drag.x)/r.width*box.w;"
    "box.y-=(e.clientY-drag.y)/r.height*box.h;drag={...drag,x:e.clientX,y:e.clientY};setBox()});"
    "window.addEventListener('pointerup',()=>{drag=null;setTimeout(()=>{moved=false},0)});</script>"
)


def graph_html(data: dict) -> str:
    """Render graph data as a self-contained interactive HTML file.

    @param data (dict): graph records serialized as JSON-compatible values.
    @return (str): a standalone HTML document.
    """
    payload = (
        json.dumps(data, ensure_ascii=False, sort_keys=True)
        .replace("<", "\\u003c")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )
    return _HTML_HEAD + payload + _HTML_TAIL
