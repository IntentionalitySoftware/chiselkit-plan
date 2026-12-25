// Local-only check of the private Plan Worker: contract, types, config, bundle, RPC surface, and one Brain session
// through a Service Binding in workerd, compared with the same session on Node Brain. Never deploys.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { generate, METHODS } from "./contract.mjs";
import { planBackend } from "../src/kit.ts";
import { modernZones } from "../src/zones.ts";
import { context, scenario } from "./scenario.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "..", ".build", "worker");
const WORKERD = process.env.WORKERD ?? join(HERE, "node_modules", ".bin", "workerd");
const COMPATIBILITY = "2026-12-01";

const contract = generate(OUT);
execFileSync(join(HERE, "node_modules", ".bin", "tsc"), ["-p", HERE], { stdio: "inherit" });
console.log(`contract: Plan ${contract.commit.slice(0, 12)}${contract.sourceModified ? " (modified tree)" : ""}, Brain ${contract.brain.slice(0, 12)}, ${Object.keys(METHODS).length} methods`);

const wrangler = JSON.parse(readFileSync(join(HERE, "wrangler.json"), "utf8"));
for (const key of ["route", "routes", "routes_override", "triggers", "vars", "services", "tail_consumers", "assets", "site"]) {
  assert.ok(!(key in wrangler), `wrangler.json must not set ${key}`);
}
assert.equal(wrangler.workers_dev, false);
assert.equal(wrangler.preview_urls, false);
assert.equal(wrangler.main, "index.ts");
assert.equal(wrangler.compatibility_date, COMPATIBILITY);
assert.deepEqual(wrangler.durable_objects, { bindings: [{ name: "ARTIFACTS", class_name: "PlanObject" }] });
assert.deepEqual(wrangler.migrations, [{ tag: "v1", new_sqlite_classes: ["PlanObject"] }]);

const common = { bundle: true, format: "esm", logLevel: "silent", metafile: true, absWorkingDir: HERE };
const worker = await build({ ...common, entryPoints: [join(HERE, "index.ts")], platform: "browser", external: ["cloudflare:workers"],
  outfile: join(OUT, "plan.mjs") });
const inputs = Object.keys(worker.metafile.inputs);
assert.ok(inputs.every(name => !name.includes("/sheet/") && !name.endsWith("src/node.ts") && !name.startsWith("node:")), inputs.join("\n"));
const imports = Object.values(worker.metafile.outputs).flatMap(output => output.imports.map(item => item.path));
assert.deepEqual([...new Set(imports)], ["cloudflare:workers"]);
const probe = `import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { Plan, PlanObject } from "./index.ts";
const exposed = (cls, base) => {
  const names = [];
  for (let p = cls.prototype; p && p !== base.prototype; p = Object.getPrototypeOf(p))
    for (const name of Object.getOwnPropertyNames(p)) if (name !== "constructor") names.push(name);
  return names.sort();
};
export default { fetch() { return Response.json({ Plan: exposed(Plan, WorkerEntrypoint), PlanObject: exposed(PlanObject, DurableObject) }); } };`;
await build({ ...common, stdin: { contents: probe, resolveDir: HERE, loader: "ts" }, platform: "browser",
  external: ["cloudflare:workers"], outfile: join(OUT, "probe.mjs") });
await build({ ...common, stdin: { contents: 'export { openNodeBrain } from "@chiselkit/brain/node";', resolveDir: HERE, loader: "ts" },
  platform: "node", outfile: join(OUT, "brain-node.mjs") });

writeFileSync(join(OUT, "caller.mjs"), `export default { async fetch(request, env) {
  const url = new URL(request.url);
  if (url.pathname === "/default") { const r = await env.PLAIN.fetch("http://plan/"); return Response.json({ status: r.status, body: await r.text() }); }
  if (url.pathname === "/probe") return env.PROBE.fetch("http://probe/");
  const { method, ctx, input } = await request.json();
  try { return Response.json(await env.PLAN[method](ctx, input)); }
  catch (error) { return Response.json({ thrown: String(error) }); }
} };
`);
writeFileSync(join(OUT, "plan.capnp"), `using W = import "/workerd/workerd.capnp";
const config :W.Config = (
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "caller")],
  services = [
    (name = "disk", disk = (writable = true)),
    (name = "plan", worker = (
      compatibilityDate = "${COMPATIBILITY}",
      modules = [(name = "plan.mjs", esModule = embed "plan.mjs")],
      bindings = [(name = "ARTIFACTS", durableObjectNamespace = "PlanObject")],
      durableObjectNamespaces = [(className = "PlanObject", uniqueKey = "chiselkit-plan-local", enableSql = true)],
      durableObjectStorage = (localDisk = "disk"))),
    (name = "probe", worker = (
      compatibilityDate = "${COMPATIBILITY}",
      modules = [(name = "probe.mjs", esModule = embed "probe.mjs")])),
    (name = "caller", worker = (
      compatibilityDate = "${COMPATIBILITY}",
      modules = [(name = "caller.mjs", esModule = embed "caller.mjs")],
      bindings = [(name = "PLAN", service = (name = "plan", entrypoint = "Plan")),
                  (name = "PLAIN", service = "plan"),
                  (name = "PROBE", service = "probe")])),
  ],
);
`);

async function serve(disk) {
  const child = spawn(WORKERD, ["serve", join(OUT, "plan.capnp"), "-d", `disk=${disk}`, "--control-fd", "3"],
    { cwd: OUT, stdio: ["ignore", "ignore", "inherit", "pipe"] });
  const port = await Promise.race([
    once(child.stdio[3], "data").then(([data]) => JSON.parse(String(data)).port),
    once(child, "exit").then(() => 0),
  ]);
  assert.ok(port, "workerd did not start");
  running.add(child);
  const url = `http://127.0.0.1:${port}`;
  return {
    async call(method, input, ctx) {
      const response = await fetch(`${url}/`, { method: "POST", body: JSON.stringify({ method, ctx, input }) });
      return response.json();
    },
    get: async path => (await fetch(url + path)).json(),
    async stop() {
      const ended = once(child, "exit");
      child.kill();
      await ended;
      running.delete(child);
    },
  };
}

const scratch = mkdtempSync(join(tmpdir(), "plan-worker-"));
const running = new Set();
try {
  const disk = join(scratch, "disk");
  mkdirSync(disk);
  let workerd = await serve(disk);
  const version = execFileSync(WORKERD, ["--version"], { encoding: "utf8" }).trim().replace(/\n/g, " ");
  assert.deepEqual(await workerd.get("/default"), { status: 404, body: "" });
  const surface = await workerd.get("/probe");
  assert.deepEqual(surface, { Plan: Object.keys(METHODS).sort(), PlanObject: ["call", "markTombstone", "tombstonePin"] });
  for (const name of ["call", "trace", "env", "ctx", "markTombstone"]) {
    const reply = await workerd.call(name, {}, context());
    assert.ok(reply.thrown, `${name} must not be callable: ${JSON.stringify(reply)}`);
  }
  const viaWorkerd = await scenario((method, input, ctx) => workerd.call(method, input, ctx));
  await workerd.stop();
  workerd = await serve(disk);
  const reopened = await workerd.call("read", {}, context("release-what-if"));
  assert.equal(reopened.ok && reopened.value.digest, viaWorkerd.forkDigest, "restart lost the fork");
  assert.equal((await workerd.call("head", {}, context())).code, "Deleted");
  await workerd.stop();

  const { openNodeBrain } = await import(join(OUT, "brain-node.mjs"));
  const node = openNodeBrain({ directory: join(scratch, "node"), backend: planBackend(modernZones()) });
  let viaNode;
  try {
    viaNode = await scenario((method, input, ctx) => node[method === "traceInstance" ? "trace" : method](ctx, input));
  } finally {
    await node.close();
  }
  assert.equal(viaNode.transcript.length, viaWorkerd.transcript.length);
  viaWorkerd.transcript.forEach(([label, outcome], index) => assert.deepEqual(outcome, viaNode.transcript[index][1], `workerd vs Node: ${label}`));
  console.log(`Worker PASS: ${viaWorkerd.transcript.length} calls over a Service Binding in ${version} equal Node Brain; ` +
    "RPC surface, 404 default fetch, restart recovery and no-route config checked");
} finally {
  for (const child of running) child.kill();
  rmSync(scratch, { recursive: true, force: true });
}
