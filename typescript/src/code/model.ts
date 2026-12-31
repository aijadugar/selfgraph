import type { CodeNotice } from "../models.js";
import type { GoFile } from "./go.js";
import type { Emitters, Pointers } from "./possible.js";

export interface Span {
  start: number;
  end: number;
  line: number;
  column: number;
  end_line: number;
  end_column: number;
}

export interface Declaration {
  kind: string;
  name: string;
  qualified: string;
  parent: number | null;
  owner_type: string | null;
  span: Span;
  signature: string;
  excerpt: string;
  stub: boolean;
  exported?: boolean;
  visible: boolean;
  bodyless?: boolean;
  id: string;
}

export interface ModuleRef {
  specifier: string;
  module: string;
  relative: boolean;
  span: Span;
  excerpt: string;
  id: string;
}

export interface CallSite {
  callee: string;
  caller: number | null;
  span: Span;
  excerpt: string;
  id: string;
  args: number;
  label?: string;
  plain?: string;
}

export interface Binding {
  kind: string;
  name: string;
  value: string;
  span: Span;
  owner: number | null;
}

export interface Route {
  method: string;
  path: string;
  handler: string;
  at: number;
  span: Span;
  excerpt: string;
  id: string;
}

export interface Request {
  method: string;
  path: string;
  client: string;
  host: boolean;
  at: number;
  span: Span;
  excerpt: string;
}

export interface Reference {
  name: string;
  at: number;
  span: Span;
  excerpt: string;
}

export interface SourceFile {
  root: number;
  path: string;
  source_id: string;
  language: string;
  text: string;
  context?: boolean;
}

export interface FileModel {
  source: SourceFile;
  lines: number;
  declarations: Declaration[];
  modules: ModuleRef[];
  calls: CallSite[];
  bindings: Binding[];
  scopes: [number, number][];
  comprehensions?: [number, number][];
  routes: Route[];
  requests: Request[];
  references?: Reference[];
  notices: CodeNotice[];
  go?: GoFile;
  possible?: Emitters | Pointers;
  id: string;
}

export interface ProjectModel {
  roots: string[];
  names: string[];
  files: FileModel[];
  configs?: Record<string, string>[];
}

export interface ResolvedEdge {
  source_id: string;
  from_id: string;
  type: string;
  to_id: string;
  span: Span;
  excerpt: string;
  resolution: string;
}
