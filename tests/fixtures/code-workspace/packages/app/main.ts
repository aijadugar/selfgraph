import { built } from "@s/built";
import { bundled } from "@s/bundled";
import { mapped } from "@s/mapped";
import { decoy } from "@s/mapped/any/deep";
import { deep } from "@s/mapped/deep";
import { deep as either } from "@s/mapped/either";
import { skipped } from "@s/skipped";
import { twin } from "@s/twin";
import { button } from "@s/ui";
import { panel } from "@s/ui/panel";
import { kit } from "kit";
import { panel as shared } from "#shared/panel";
import { panel as top } from "~/panel";

export function start() {
  button();
  panel();
  built();
  mapped();
  deep();
  shared();
  return [bundled(), decoy(), either(), skipped(), twin(), kit(), top()];
}
