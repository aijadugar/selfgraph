const { EventEmitter } = require("node:events");

class Base {
  #own = new EventEmitter();
  constructor() {
    this.#own.on("done", this.onBase);
    this.bus = new EventEmitter();
    this.bus.on("done", this.onBase);
  }
  onBase() {}
  fire() {
    this.bus.emit("done");
  }
}

class Job extends Base {
  #own = new EventEmitter();
  wire() {
    this.bus.on("done", this.onDone);
    this.#own.on("done", this.onOwn);
  }
  onDone() {}
  onOwn() {}
  finish() {
    this.bus?.emit("done");
  }
  finishOwn() {
    [1].forEach(() => this.#own.emit("done"));
  }
  wrapped() {
    return {
      run() {
        this.bus.emit("done");
      },
    };
  }
}

class Task {
  bus = new EventEmitter();
  finish() {
    this.bus.emit("done");
  }
}

function finishJob() {
  const job = new Job();
  job.bus.emit("done");
}

class ReportJob extends Base {
  finish() {
    this.bus.emit("done");
  }
}
