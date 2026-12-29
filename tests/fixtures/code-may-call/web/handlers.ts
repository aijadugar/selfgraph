import { bus as events, other } from "./bus";
import * as hub from "./bus";
import { remote } from "remote-bus";

export function onSave() {}
export function onSaveOnce() {}
function onOther() {}
function onHub() {}
function onRemote() {}
function onLocal() {}

events.on("save", onSave);
events.once("save", onSaveOnce);
events.on("save", () => onOther());
events.on("load", onOther);
other.addListener("save", onOther);
hub.bus.on("save", onHub);
remote.on("save", onRemote);

export function local(onSave: () => void) {
  const events = hub.other;
  events.on("save", onLocal);
  hub.bus.on("save", onSave);
}
export function fireRemote() {
  remote.emit("save");
}
export function fireHoistedRemote(all: any[]) {
  if (all.length) {
    var remote = all[0];
  }
  remote.emit("save");
}
