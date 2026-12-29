export function named() {}
export default function main() {}
function listed() {}
export { listed as other };
export const arrow = () => 1;
function local() {
  function listed() {}
  return listed;
}
class Hidden {
  open() {}
}
export class Shown {
  open() {}
  private closed() {}
  #secret() {}
}
class Api {
  open() {}
  private closed() {}
}
class Main {
  run() {}
}
interface Port {
  send(): void;
}
export { Api, type Port };
export default Main;
