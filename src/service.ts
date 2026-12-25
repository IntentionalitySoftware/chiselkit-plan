import { compareBaseline, compareScenario, describe, fork, scenarioPatch, trace, verifyIntegrity } from "./analysis.ts";
import { canonical, type Json } from "./canonical.ts";
import { applyEdits } from "./changes.ts";
import { EditError, transition, type Edit, type Failure } from "./edits.ts";
import { digest, normalize, project, type PlanDoc } from "./model.ts";
import { exportCsv, importCsv, previewCsv, type CsvFiles } from "./interchange.ts";
import { modernZones } from "./zones.ts";

type Request = Record<string, Json>;

const zones = modernZones();

function state(request: Request, field: string): PlanDoc {
  const doc = request[field] as unknown as PlanDoc;
  const report = verifyIntegrity(doc, zones) as { ok: boolean; problems: Json[] };
  if (!report.ok) throw new EditError("InvalidState", { field, problems: report.problems });
  return doc;
}

function files(request: Request): CsvFiles {
  const result: Record<string, unknown> = {};
  for (const key of ["tasks", "links"]) if (request[key] !== undefined) result[key] = request[key];
  return result as CsvFiles;
}

function csvOptions(request: Request) {
  return request["removeMissing"] === undefined ? {} : { removeMissing: request["removeMissing"] as boolean };
}

function run(request: Request): unknown {
  switch (request["command"]) {
    case "apply": {
      const options = request["diffLimit"] === undefined ? {} : { diffLimit: request["diffLimit"] as number };
      return applyEdits(state(request, "state"), request["edits"] as unknown as Edit[], zones, options);
    }
    case "schedule": {
      const result = project(state(request, "state"), zones);
      return "error" in result ? new EditError(result.error, { ...result }).failure() : { ok: true, value: result };
    }
    case "normalize": return { ok: true, value: normalize(state(request, "state")) };
    case "digest": return { ok: true, value: digest(state(request, "state")) };
    case "describe": return describe(state(request, "state"), request["budget"] as number, zones);
    case "trace": return trace(state(request, "state"), request["task"], zones);
    case "verify": return { ok: true, value: verifyIntegrity(request["state"] as unknown as PlanDoc, zones) };
    case "fork": return { ok: true, value: fork(state(request, "state")) };
    case "compareBaseline": return compareBaseline(state(request, "state"), request["name"] as string, zones);
    case "compareScenario": return compareScenario(state(request, "source"), state(request, "scenario"), zones);
    case "scenarioPatch": return scenarioPatch(state(request, "source"), state(request, "scenario"), zones);
    case "exportCsv": return exportCsv(state(request, "state"), zones, request["bom"] === undefined ? {} : { bom: request["bom"] as boolean });
    case "previewCsv": return previewCsv(state(request, "state"), files(request), zones, csvOptions(request));
    case "importCsv": {
      const options = { ...csvOptions(request), ...request["diffLimit"] === undefined ? {} : { diffLimit: request["diffLimit"] as number } };
      return importCsv(state(request, "state"), files(request), zones, options);
    }
    case "transition": return { ok: true, value: transition(state(request, "state"), state(request, "target"), zones) };
    default: throw new EditError("InvalidRequest", { reason: "command" });
  }
}

export function handle(request: unknown): string {
  let outcome: unknown;
  try {
    if (!request || typeof request !== "object" || Array.isArray(request)) throw new EditError("InvalidRequest");
    outcome = run(request as Request);
  } catch (error) {
    if (!(error instanceof EditError)) throw error;
    outcome = error.failure();
  }
  return canonical(outcome as Failure | Json);
}
