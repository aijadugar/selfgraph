export class K {
  dep?: Dep;
  m() {}
  make(): K { return this; }
  own() { this.dep!.go(); }
}
export class Dep { go() {} }
export class Other { m() {} }
export function free() {}
export function make(): K { return new K(); }
export const bang = (k?: K) => k!.m();
export const twice = (k: K) => (k!)!?.m();
export const paren = (k: K) => (k).m();
export const as = (k: K) => (k as K).m();
export const angle = (k: K) => (<K>k).m();
export const satisfies = (k: K) => (k satisfies K).m();
export const loose = (k: K) => (k as any).m();
export const built = () => new K()!.m();
export const held = () => (make() as K).m();
export const chain = (k: K) => (k!.make())!.m();
export const deep = (k: K) => (k as K).dep!.go();
export const bound = () => { const k = make!(); k.m(); };
export const typed = (k: any) => (k as K).m();
export const either = (a: any, b: any) => ((a ?? b) as K).m();
export const swapped = (k: K) => (k as unknown as Other).m();
export const lost = (k: K) => (k as unknown as Missing).m();
export const inner = (k: K) => (k as Other).make().m();
export const keyed = (k: any) => (k as K)["a|b"].m();
export class Box<T> { m() {} }
export const boxed = (k: any) => (k as Box<K>).m();
export const boxedAngle = (k: any) => (<Box<K> | null>k)!.m();
export const boxedList = (k: any) => (k as Box<K[]>).m();
export const boxedMap = (k: any) => (k as Box<Map<string, K[]>>).m();
export const boxedOrNull = (k: any) => (k as Box<K[]> | null)!.m();
export const listed = (k: any) => (k as Box<K>[]).m();
export const relisted = (k: K) => (k as unknown as Box<K>[]).m();
export const reunited = (k: K) => (k as unknown as Box<K> | Other).m();
export const mixed = (k: any) => (k as Box<K> & Other<K>).m();
export const plainList = (k: any) => (k as K[]).m();
export const arrayed = (k: any) => (k as Array<K>).m();
export const later = (k: any) => (k as Promise<K>).m();
export const choice = (a: K, b: Other) => (a ?? b).m();
export const f1 = () => free!();
export const f2 = () => (free)();
export const f3 = () => (free as any)();
export const f4 = () => (free satisfies unknown)();
export const ctor = () => new (K as any)();
