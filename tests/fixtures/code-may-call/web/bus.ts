import { EventEmitter } from "node:events";

export const bus = new EventEmitter();
export const other = new EventEmitter();
const names = { save: "save" };

export function fire() {
  bus.emit("save", 1);
}
export function fireOther() {
  other.emit("save");
}
export function fireNamed(event: string) {
  bus.emit(event);
  bus.emit(names.save);
  bus.emit(`${event}`);
}
export function fireShadowed(bus: EventEmitter) {
  bus.emit("save");
}
export function fireLoop(all: EventEmitter[]) {
  for (const bus of all) bus.on("save", inLoop);
  bus.emit("save");
}
export function fireVarLoop(all: EventEmitter[]) {
  for (var bus of all) bus.on("save", inVarLoop);
  bus.emit("save");
}
export function fireSwitch(kind: number) {
  switch (kind) {
    case 1:
      const other = new EventEmitter();
      other.on("save", inLoop);
      other.emit("save");
  }
  other.emit("save");
}
function inLoop() {}
function inVarLoop() {}
export function fireHoisted(all: EventEmitter[]) {
  if (all.length) {
    var bus = all[0];
  }
  bus.emit("save");
}
