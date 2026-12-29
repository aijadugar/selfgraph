import { L_ENTITY, L_PROFILE, PREFERENCE_EDGE_TYPES } from "../labels.js";
import type { EdgeRow, EdgeWrite, GraphPrimitives, MatchEdgesOptions, Props } from "../protocols.js";
import { comparePy } from "./py.js";

const idOf = (edge: EdgeRow): string => edge.props.id as string;
const revision = (props: Props): number => Number(props.revision ?? 1);
const isHeld = (from: string, to?: string | null): boolean =>
  [L_ENTITY, L_PROFILE].includes(from) && (to ?? L_ENTITY) === L_ENTITY;

/**
 * Report whether an edge held in memory fits the filters of matchEdges.
 *
 * @param edge (EdgeRow): the edge.
 * @param given (MatchEdgesOptions): the filters.
 * @return (boolean): true when it fits each.
 */
function matches(edge: EdgeRow, given: MatchEdgesOptions): boolean {
  const from = PREFERENCE_EDGE_TYPES.includes(edge.type) ? L_PROFILE : L_ENTITY;
  return (
    given.from_label === from &&
    (given.type ?? edge.type) === edge.type &&
    (given.from_id ?? edge.from_id) === edge.from_id &&
    (given.to_id ?? edge.to_id) === edge.to_id &&
    (given.from_in ?? [edge.from_id]).includes(edge.from_id) &&
    (given.to_in ?? [edge.to_id]).includes(edge.to_id) &&
    (!given.current_only || edge.props.is_current === true) &&
    Object.entries(given.equals ?? {}).every(([name, value]) => edge.props[name] === value)
  );
}

/** Reads through to a runner. The relation and preference edges written to it show in later reads, and every node write is dropped. */
class EdgePreview {
  private readonly held = new Map<string, EdgeRow[]>();
  private hidden = 0;

  constructor(private readonly runner: GraphPrimitives) {}

  getNode: GraphPrimitives["getNode"] = (...args) => this.runner.getNode(...args);
  nodeExists: GraphPrimitives["nodeExists"] = (...args) => this.runner.nodeExists(...args);
  matchNodes: GraphPrimitives["matchNodes"] = (...args) => this.runner.matchNodes(...args);
  childNodes: GraphPrimitives["childNodes"] = (...args) => this.runner.childNodes(...args);

  async lockNode(): Promise<void> {}
  async upsertNode(): Promise<void> {}
  async upsertNodes(): Promise<void> {}
  async deleteNode(): Promise<void> {}
  async deleteNodes(): Promise<void> {}
  async deleteNodesBy(): Promise<number> {
    return 0;
  }

  /**
   * Get the versions of an edge to change, read from the runner the first time.
   *
   * @param ns (string): the namespace.
   * @param id (string): the edge id.
   * @return (EdgeRow[]): the versions held here.
   */
  private async versions(ns: string, id: string): Promise<EdgeRow[]> {
    const known = this.held.get(id);
    if (known) return known;
    const stored = await this.runner.listEdgeVersions(ns, id);
    this.held.set(id, stored);
    this.hidden += stored.length;
    return stored;
  }

  async listEdgeVersions(ns: string, id: string): Promise<EdgeRow[]> {
    return [...(this.held.get(id) ?? (await this.runner.listEdgeVersions(ns, id)))];
  }

  async getCurrentEdge(ns: string, id: string): Promise<EdgeRow | null> {
    const known = this.held.get(id);
    return known ? (known.find((e) => e.props.is_current) ?? null) : this.runner.getCurrentEdge(ns, id);
  }

  /**
   * Read one page of edges by id and revision, with the versions held here in place of the stored ones.
   *
   * @param ns (string): the namespace.
   * @param options (MatchEdgesOptions): the filters and the page.
   * @return (EdgeRow[]): the edges.
   */
  async matchEdges(ns: string, options: MatchEdgesOptions): Promise<EdgeRow[]> {
    if (!this.held.size || !isHeld(options.from_label, options.to_label)) return this.runner.matchEdges(ns, options);
    const { skip = 0, limit = 1000, id_gt = null } = options;
    const rows = await this.runner.matchEdges(ns, { ...options, skip: 0, limit: skip + limit + this.hidden });
    const written = [...this.held.values()].flat().filter((e) => matches(e, options));
    return [...rows.filter((e) => !this.held.has(idOf(e))), ...written]
      .filter((e) => id_gt === null || comparePy(idOf(e), id_gt) > 0)
      .sort((a, b) => comparePy(idOf(a), idOf(b)) || revision(a.props) - revision(b.props))
      .slice(skip, skip + limit);
  }

  async createEdge(
    ns: string,
    type: string,
    fromLabel: string,
    fromId: string,
    toLabel: string,
    toId: string,
    props: Props,
  ): Promise<boolean> {
    await this.createEdges(ns, fromLabel, toLabel, [[type, fromId, toId, props]]);
    return true;
  }

  /**
   * Hold relation and preference edges, each in place of the same revision, and drop any other.
   *
   * @param ns (string): the namespace.
   * @param fromLabel (string): the source node label.
   * @param toLabel (string): the destination node label.
   * @param rows (readonly EdgeWrite[]): the edges.
   */
  async createEdges(ns: string, fromLabel: string, toLabel: string, rows: readonly EdgeWrite[]): Promise<void> {
    if (!isHeld(fromLabel, toLabel)) return;
    for (const [type, from_id, to_id, props] of rows) {
      const id = props.id as string;
      const kept = (await this.versions(ns, id)).filter((e) => revision(e.props) !== revision(props));
      kept.push({ type, from_id, to_id, props: { ...props } });
      this.held.set(
        id,
        kept.sort((a, b) => revision(a.props) - revision(b.props)),
      );
    }
  }

  async updateCurrentEdge(ns: string, id: string, props: Props): Promise<void> {
    const versions = await this.versions(ns, id);
    this.held.set(
      id,
      versions.map((e) => (e.props.is_current ? { ...e, props: { ...e.props, ...props } } : e)),
    );
  }

  async deleteEdges(ns: string, id: string, revisions?: readonly number[]): Promise<number> {
    const versions = await this.versions(ns, id);
    const left = revisions ? versions.filter((e) => !revisions.includes(revision(e.props))) : [];
    this.held.set(id, left);
    return versions.length - left.length;
  }
}

/**
 * Wrap a graph runner so a write can be planned without storing anything.
 *
 * @param runner (GraphPrimitives): the runner to read from.
 * @return (GraphPrimitives): a runner that keeps the edges written to it in memory.
 */
export function edgePreview(runner: GraphPrimitives): GraphPrimitives {
  return new EdgePreview(runner) as Partial<GraphPrimitives> as GraphPrimitives;
}
