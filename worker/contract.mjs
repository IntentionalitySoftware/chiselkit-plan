// The one source of the Plan Worker's RPC contract. \`node contract.mjs <outdir>\` writes contract.json and contract.ts
// pinned to the Plan commit (git HEAD) and the Brain commit resolved in package-lock.json.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export const ENGINE = "chiselkit-plan/1";
export const SERVICE = "Plan";

export const LIMITS = {
  contextMaxAgeMs: 30000,
  contextMaxFutureMs: 5000,
  maxDeltaBytes: 4194304,
  maxResultBytes: 10485760,
  maxChangesSinceTx: 1000,
  maxChangeItems: 10000,
  snapshotEvery: 64,
};

export const ERRORS = {
  InvalidContext: [false, "bad context shape or version, stale or future issuedAt (details.reason)"],
  TenantMismatch: [false, "organization or canvas differs from the artifact's pin"],
  RoleForbidden: [false, "a viewer called a write method"],
  ArtifactNotFound: [false, "the plan was never created"],
  Deleted: [false, "the plan was destroyed (tombstone)"],
  InvalidRequest: [false, "bad input shape, field or requestId"],
  RequestMismatch: [false, "requestId reused with a different body"],
  Conflict: [false, "baseTx is not the current head (details.headTx)"],
  DeltaTooLarge: [false, "edits over maxDeltaBytes"],
  ResultTooLarge: [false, "resulting state over maxDeltaBytes"],
  EngineMismatch: [false, "stored engine identity differs from this Worker's"],
  Unavailable: [true, "storage or object temporarily unavailable; retry with the same requestId"],
  InvalidEdit: [false, "Plan: bad edit shape or value (details.edit)"],
  Ambiguous: [false, "Plan: a reference matches several tasks or links"],
  MissingTask: [false, "Plan: unknown task reference"],
  MissingLink: [false, "Plan: unknown link reference"],
  MissingBaseline: [false, "Plan: unknown baseline name"],
  DuplicateTask: [false, "Plan: task ID in use"],
  DuplicateLink: [false, "Plan: link ID in use"],
  DuplicateKey: [false, "Plan: key in use"],
  DuplicateBaseline: [false, "Plan: baseline name in use"],
  InvalidTask: [false, "Plan: invalid duration or floor"],
  InvalidLink: [false, "Plan: invalid link type or lag"],
  InvalidOutline: [false, "Plan: invalid parent"],
  GroupLink: [false, "Plan: groups take no links"],
  Cycle: [false, "Plan: the edit creates a dependency cycle (details.tasks, details.links)"],
  InvalidCalendar: [false, "Plan: invalid calendar field"],
  InvalidWallTime: [false, "Plan: missing, ambiguous or transition-crossing wall time"],
  NoWork: [false, "Plan: the calendar has no working minute"],
  MinuteOverflow: [false, "Plan: a value exceeds the safe integer range"],
  WindowExceeded: [false, "Plan: the schedule does not fit the calendar window"],
  BudgetTooSmall: [false, "Plan: describe budget below details.minimum"],
};

const ref = (name) => ({ $ref: "#/$defs/" + name });
const string = { type: "string" };
const tx = { type: "string", pattern: "^(0|[1-9][0-9]*)$" };
const requestId = { type: "integer", minimum: 1 };
const object = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });

export const DEFS = {
  Json: { anyOf: [{ type: "null" }, { type: "boolean" }, { type: "number" }, { type: "string" },
    { type: "array", items: ref("Json") }, { type: "object", additionalProperties: ref("Json") }] },
  Actor: object({ kind: { enum: ["person", "agent", "grant", "visitor", "system"] }, id: string, label: string }),
  PlanContext: object({
    version: { const: 1 }, issuedAt: { type: "integer" }, organization: string, canvas: string, artifact: string,
    actor: ref("Actor"), role: { enum: ["viewer", "participant", "editor", "manager", "system"] },
  }),
  PlanDoc: { type: "object", description: "chiselkit-plan/1 authored plan (STAGE2.md)", additionalProperties: ref("Json") },
  Edit: { type: "object", description: "one Plan semantic edit (STAGE2.md)", additionalProperties: ref("Json") },
  Revision: object({ tx, digest: string, engine: string }),
  ChangeSet: object({ tx, edits: { type: "array", items: ref("Json") } }),
  Written: object({
    tx, digest: string, engine: string,
    changes: { anyOf: [ref("ChangeSet"), { type: "null" }] },
    previous: { anyOf: [{ type: "array", items: ref("Edit") }, { type: "null" }] },
    counts: object({ edits: { type: "integer" } }),
    domainCounts: { type: "object", additionalProperties: { type: "integer" } },
    truncated: { const: true },
  }, ["tx", "digest", "engine", "changes", "previous", "counts"]),
};

const write = { requestId, baseTx: tx, diffLimit: { type: "integer", minimum: 0 } };
export const METHODS = {
  create: { write: true, input: object({ state: ref("PlanDoc") }), output: ref("Revision") },
  head: { write: false, input: object({}), output: ref("Revision") },
  read: { write: false, input: object({ at: tx }, []),
    output: object({ tx, digest: string, engine: string, state: ref("PlanDoc"), timeZone: string }) },
  apply: { write: true, input: object({ ...write, edits: { type: "array", items: ref("Edit") } }, ["requestId", "edits"]), output: ref("Written") },
  revertTo: { write: true, input: object({ ...write, tx }, ["requestId", "tx"]), output: ref("Written") },
  changesSince: { write: false, input: object({ tx }), output: object({ tx, changes: { type: "array", items: ref("ChangeSet") } }) },
  describe: { write: false, input: object({ budget: { type: "integer", minimum: 0 } }), output: ref("Json") },
  traceInstance: { write: false, input: object({ query: object({ task: ref("Json") }) }), output: ref("Json") },
  verifyIntegrity: { write: false, input: object({}), output: ref("Json") },
  lastEdited: { write: false, input: object({ at: tx }, []), output: object({ tx, actor: ref("Actor"), clockMs: { type: "integer" } }) },
  fork: { write: true, input: object({ requestId, at: tx, target: ref("PlanContext") }, ["requestId", "target"]),
    output: object({ tx, digest: string, engine: string, sourceTx: tx }) },
  destroy: { write: true, input: object({}), output: object({ destroyed: { const: true } }) },
};

function tsType(schema) {
  if (schema.$ref) return schema.$ref.split("/").pop();
  if ("const" in schema) return JSON.stringify(schema.const);
  if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  if (schema.anyOf) return schema.anyOf.map((item) => "(" + tsType(item) + ")").join(" | ");
  switch (schema.type) {
    case "string": return "string";
    case "integer": case "number": return "number";
    case "boolean": return "boolean";
    case "null": return "null";
    case "array": return "Array<" + tsType(schema.items) + ">";
    case "object": {
      const required = new Set(schema.required ?? []);
      const fields = Object.entries(schema.properties ?? {}).map(([key, item]) => key + (required.has(key) ? "" : "?") + ": " + tsType(item));
      if (schema.additionalProperties && schema.additionalProperties !== false) fields.push("[key: string]: " + tsType(schema.additionalProperties));
      return fields.length ? "{ " + fields.join("; ") + " }" : "Record<string, never>";
    }
    default: throw new Error("schema type " + schema.type);
  }
}

export function pins() {
  const plan = execFileSync("git", ["rev-parse", "HEAD"], { cwd: HERE, encoding: "utf8" }).trim();
  const modified = execFileSync("git", ["status", "--porcelain"], { cwd: HERE, encoding: "utf8" }).trim() !== "";
  const lock = JSON.parse(readFileSync(join(HERE, "package-lock.json"), "utf8"));
  const brain = /#([0-9a-f]{40})$/.exec(lock.packages["node_modules/@chiselkit/brain"].resolved)?.[1];
  if (!/^[0-9a-f]{40}$/.test(plan) || !brain) throw new Error("expected pinned Plan and Brain commits");
  return { plan, brain, modified };
}

export function generate(outdir) {
  const { plan, brain, modified } = pins();
  const contract = {
    version: 1, service: SERVICE, engine: ENGINE, commit: plan, brain, sourceModified: modified,
    context: ref("PlanContext"), methods: METHODS,
    errors: Object.fromEntries(Object.entries(ERRORS).map(([code, [retryable, description]]) => [code, { retryable, description }])),
    limits: LIMITS, $defs: DEFS,
  };
  const cap = (name) => name[0].toUpperCase() + name.slice(1);
  const names = Object.keys(METHODS);
  const codes = Object.keys(ERRORS);
  const lines = [
    "// Generated by worker/contract.mjs from chiselkit-plan commit " + plan + (modified ? " (with uncommitted changes)" : "") + ",",
    "// hosted by @chiselkit/brain commit " + brain + ". Do not edit.",
    "",
    ...Object.entries(DEFS).map(([name, schema]) => "export type " + name + " = " + tsType(schema) + ";"),
    "export type ErrorCode = " + codes.map((code) => JSON.stringify(code)).join(" | ") + ";",
    "export type Outcome<T> = { ok: true; value: T } | { ok: false; code: ErrorCode | (string & {}); message: string; details?: Record<string, unknown> };",
    ...names.flatMap((name) => [
      "export type " + cap(name) + "Input = " + tsType(METHODS[name].input) + ";",
      "export type " + cap(name) + "Value = " + tsType(METHODS[name].output) + ";",
    ]),
    "export interface " + SERVICE + "Contract {",
    ...names.map((name) => "  " + name + "(ctx: PlanContext, input: " + cap(name) + "Input): Promise<Outcome<" + cap(name) + "Value>>;"),
    "}",
    "export const CONTRACT_COMMIT = " + JSON.stringify(plan) + ";",
    "export const BRAIN_COMMIT = " + JSON.stringify(brain) + ";",
    "export const SOURCE_MODIFIED = " + JSON.stringify(modified) + ";",
    "export const ENGINE = " + JSON.stringify(ENGINE) + ";",
    "export const METHODS = " + JSON.stringify(names) + " as const;",
    "export const WRITE_METHODS = " + JSON.stringify(names.filter((name) => METHODS[name].write)) + " as const;",
    "export const ERROR_CODES = " + JSON.stringify(codes) + " as const;",
    "export const RETRYABLE = " + JSON.stringify(codes.filter((code) => ERRORS[code][0])) + " as const;",
    "export const LIMITS = " + JSON.stringify(LIMITS) + " as const;",
    "",
  ];
  mkdirSync(outdir, { recursive: true });
  writeFileSync(join(outdir, "contract.json"), JSON.stringify(contract, null, 2) + "\n");
  writeFileSync(join(outdir, "contract.ts"), lines.join("\n"));
  return contract;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) generate(process.argv[2] ?? join(HERE, "..", ".build", "worker"));
