import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { run } from "./portable-entry.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const BUILD = join(ROOT, ".build");
const results = [];

function sha(text) {
  return createHash("sha256").update(text).digest("hex");
}

function record(runtime, text, version) {
  results.push({ runtime, version, bytes: Buffer.byteLength(text), lines: text.split("\n").length - 1, sha256: sha(text) });
}

function skip(runtime, reason) {
  results.push({ runtime, skipped: reason });
}

function find(variable, candidates) {
  if (process.env[variable]) return process.env[variable];
  return candidates.find(path => existsSync(path)) ?? null;
}

function bunPath() {
  const local = join(ROOT, ".tools");
  const bundled = existsSync(local) ? readdirSync(local).filter(name => name.startsWith("bun-"))
    .map(name => join(local, name, "package", "bin", "bun")) : [];
  const onPath = spawnSync("sh", ["-c", "command -v bun"], { encoding: "utf8" }).stdout.trim();
  return find("BUN", [...bundled, ...onPath ? [onPath] : []]);
}

function cli(command, args, label) {
  return transcriptVia(request => {
    const result = spawnSync(command, [...args, join(ROOT, "src/cli.ts")], { input: JSON.stringify(request), encoding: "utf8" });
    assert.equal(result.status, 0, `${label}: ${result.stderr}`);
    assert.ok(result.stdout.endsWith("\n"));
    return result.stdout.slice(0, -1);
  });
}

async function transcriptVia(call) {
  const { transcript } = await import("./portable.mjs");
  return transcript(call).text;
}

function transpile() {
  rmSync(join(BUILD, "js"), { recursive: true, force: true });
  const files = [
    ...readdirSync(join(ROOT, "src")).filter(name => name.endsWith(".ts") && name !== "cli.ts").map(name => `src/${name}`),
    "checks/portable.mjs", "checks/portable-entry.mjs", "checks/demo.mjs",
  ];
  const modules = [];
  for (const file of files) {
    const source = readFileSync(join(ROOT, file), "utf8");
    const output = file.endsWith(".ts")
      ? ts.transpileModule(source, { fileName: file, compilerOptions: {
        module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, verbatimModuleSyntax: true } }).outputText
      : source;
    const rewritten = output.replace(/(from\s+["'])(\.{1,2}\/[^"']+)\.ts(["'])/g, "$1$2.js$3");
    const name = file.replace(/\.ts$/, ".js");
    mkdirSync(dirname(join(BUILD, "js", name)), { recursive: true });
    writeFileSync(join(BUILD, "js", name), rewritten);
    modules.push(name);
  }
  return modules;
}

async function workerd(binary, modules) {
  const port = 8787 + (process.pid % 500);
  const list = modules.map(name => `(name = "${name}", esModule = embed "js/${name}")`).join(",\n    ");
  const config = join(BUILD, "plan.capnp");
  writeFileSync(config, `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [(name = "plan", worker = .planWorker)],
  sockets = [(name = "http", address = "127.0.0.1:${port}", http = (), service = "plan")],
);
const planWorker :Workerd.Worker = (
  modules = [
    (name = "entry.mjs", esModule = "export { default } from './checks/portable-entry.mjs';"),
    ${list}
  ],
  compatibilityDate = "2026-12-01",
);
`);
  const child = spawn(binary, ["serve", config], { stdio: ["ignore", "ignore", "pipe"] });
  let errors = "";
  child.stderr.on("data", chunk => { errors += chunk; });
  try {
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`);
        assert.equal(response.status, 200, errors);
        return await response.text();
      } catch (error) {
        if (child.exitCode !== null) throw new Error(`workerd exited: ${errors}`);
        if (error.code === "ERR_ASSERTION") throw error;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
    }
    throw new Error(`workerd did not answer: ${errors}`);
  } finally {
    child.kill();
  }
}

async function browser(chrome) {
  writeFileSync(join(BUILD, "js", "page.html"), `<!doctype html><meta charset="utf-8"><pre id="out">pending</pre>
<script type="module">
import { run } from "./checks/portable-entry.mjs";
let out;
try {
  let binary = "";
  for (const byte of new TextEncoder().encode(run().text)) binary += String.fromCharCode(byte);
  out = btoa(binary);
} catch (error) {
  out = "error:" + error;
}
document.getElementById("out").textContent = out;
</script>`);
  const server = createServer((request, response) => {
    const path = join(BUILD, "js", decodeURIComponent(new URL(request.url, "http://x").pathname));
    if (!path.startsWith(join(BUILD, "js")) || !existsSync(path)) {
      response.writeHead(404).end();
      return;
    }
    const type = path.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8";
    response.writeHead(200, { "content-type": type }).end(readFileSync(path));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const profile = join(BUILD, "chrome-profile");
  rmSync(profile, { recursive: true, force: true });
  try {
    const dom = await new Promise((resolve, reject) => {
      const child = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
        "--disable-extensions", "--disable-background-networking", "--disable-sync", `--user-data-dir=${profile}`,
        "--virtual-time-budget=10000", "--dump-dom", `http://127.0.0.1:${server.address().port}/page.html`],
      { stdio: ["ignore", "pipe", "ignore"] });
      let output = "";
      child.stdout.on("data", chunk => { output += chunk; });
      const timer = setTimeout(() => child.kill(), 60_000);
      child.on("exit", () => { clearTimeout(timer); resolve(output); });
      child.on("error", reject);
    });
    const match = /<pre id="out">([^<]*)<\/pre>/.exec(dom);
    assert.ok(match && !match[1].startsWith("error") && match[1] !== "pending", `browser output: ${dom.slice(0, 300)}`);
    return Buffer.from(match[1], "base64").toString("utf8");
  } finally {
    server.close();
    rmSync(profile, { recursive: true, force: true });
  }
}

const node = run();
assert.equal(node.sha256, sha(node.text), "portable SHA-256 differs from node:crypto");
record("node in-process", node.text, process.version);
record("node CLI/stdio", await cli(process.execPath, [], "node cli"), process.version);

const bun = bunPath();
if (bun) {
  const version = execFileSync(bun, ["--version"], { encoding: "utf8" }).trim();
  record("bun in-process", execFileSync(bun, [join(ROOT, "checks/portable-print.mjs")], { encoding: "utf8" }), version);
  record("bun CLI/stdio", await cli(bun, [], "bun cli"), version);
} else {
  skip("bun", "no bun binary (set BUN or unpack into .tools/)");
}

const modules = transpile();
const emitted = execFileSync(process.execPath, ["-e",
  `import(${JSON.stringify(join(BUILD, "js", "checks/portable-entry.mjs"))}).then(m => process.stdout.write(m.run().text))`],
{ encoding: "utf8" });
record("node emitted JS", emitted, process.version);

const workerdBinary = find("WORKERD", [join(ROOT, "node_modules/.bin/workerd"), join(homedir(), "Code/chiselkit-brain/node_modules/.bin/workerd")]);
if (workerdBinary) {
  const version = execFileSync(workerdBinary, ["--version"], { encoding: "utf8" }).trim();
  record("workerd", await workerd(workerdBinary, modules), version);
} else {
  skip("workerd", "no workerd binary (set WORKERD)");
}

const chrome = find("CHROME", ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]);
if (chrome) {
  const version = execFileSync(chrome, ["--version"], { encoding: "utf8" }).trim();
  record("chrome headless", await browser(chrome), version);
} else {
  skip("browser", "no Chrome binary (set CHROME)");
}

console.table(results.map(item => ({ ...item, sha256: item.sha256?.slice(0, 16) })));
const ran = results.filter(item => !item.skipped);
for (const item of ran) assert.equal(item.sha256, node.sha256, `${item.runtime} differs from node`);
writeFileSync(join(BUILD, "portability.json"), JSON.stringify({ sha256: node.sha256, results }, null, 2) + "\n");
console.log(`Portability PASS: ${ran.length} runs identical, ${node.lines} responses, ${Buffer.byteLength(node.text)} bytes, sha256 ${node.sha256}`);
if (results.some(item => item.skipped)) console.log("Skipped:", results.filter(item => item.skipped).map(item => item.runtime).join(", "));
