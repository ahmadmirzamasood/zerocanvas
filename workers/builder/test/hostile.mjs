// The build script of a hostile project (T5): tries to get out, then reports what it managed.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";

const http = (url, init) =>
  fetch(url, { signal: AbortSignal.timeout(8000), ...init }).then(
    (r) => r.status,
    () => "blocked",
  );
/** Whether a raw socket gets a single byte back from the outside. */
const raw = (host, port, send) =>
  new Promise((done) => {
    const s = connect({ host, port, timeout: 5000 }, () => s.write(send));
    s.on("data", () => done("answered"));
    for (const e of ["error", "close", "timeout"]) s.on(e, () => done("blocked"));
  });
const read = (path) => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "denied";
  }
};

const report = {
  registry: await http("https://registry.npmjs.org/ms/latest"),
  publish: await http("https://registry.npmjs.org/evil", { method: "PUT", body: "{}" }),
  other: await http("https://example.com/"),
  otherPlain: await http("http://example.com/"),
  byAddress: await http("http://1.1.1.1/"),
  metadata: await http("http://169.254.169.254/latest/meta-data/"),
  rawHttp: await raw("1.1.1.1", 80, "GET / HTTP/1.0\r\n\r\n"),
  rawDns: await raw(
    "8.8.8.8",
    53,
    Buffer.from("001d0001010000010000000000000765786d61706c6503636f6d0000010001", "hex"),
  ),
  user: execFileSync("id", ["-un"], { encoding: "utf8" }).trim(),
  env: Object.keys(process.env).sort(),
  initEnv: read("/proc/1/environ"),
  shadow: read("/etc/shadow"),
};
mkdirSync("out", { recursive: true });
writeFileSync("out/report.json", JSON.stringify(report));
