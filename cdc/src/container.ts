import { fork } from "node:child_process";
import { createServer } from "node:http";
import { Heartbeat } from "./heartbeat.js";

// Run outside the scheduler event loop so a blocked scheduler cannot report
// itself healthy. Docker owns restart policy and terminates remaining children.
const pulse = new Heartbeat();
const scheduler = fork(new URL("./watch.js", import.meta.url));
console.log(`Scheduler PID ${scheduler.pid}`);
let stopping = false;
scheduler.on("message", message => pulse.receive(message));
scheduler.once("error", () => {
  console.error("Scheduler process error");
  process.exit(1);
});
scheduler.once("exit", (code, signal) => {
  if (!stopping) console.error("Scheduler exited unexpectedly", code, signal);
  process.exit(stopping && code === 0 ? 0 : 1);
});

createServer((req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.url === "/health") {
    const alive = pulse.healthy();
    res.writeHead(alive ? 200 : 503).end(alive ? "ok\n" : "waiting for heartbeat\n");
  } else if (req.url === "/metrics") {
    res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.end(pulse.metrics());
  } else {
    res.writeHead(404).end();
  }
}).listen(9101, "0.0.0.0");

setInterval(() => {
  if (pulse.expired()) {
    console.error("Scheduler heartbeat missing for 45 seconds. Exiting for restart.");
    scheduler.kill("SIGKILL");
    process.exit(1);
  }
}, 1000);

function shutdown() {
  if (stopping) return;
  stopping = true;
  scheduler.kill("SIGTERM");
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
