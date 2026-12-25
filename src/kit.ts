import { describe, trace, verifyIntegrity } from "./analysis.ts";
import type { ApplyOptions, BackendAdapter, Inputs, Kit } from "./brain-shape.ts";
import { copy, type Json } from "./canonical.ts";
import { applyEdits, type ChangeSet } from "./changes.ts";
import { transition, type Edit } from "./edits.ts";
import { FORMAT, type PlanDoc } from "./model.ts";
import type { ZoneRules } from "./types.ts";

export function changeRecords(changes: ChangeSet): Json[] {
  const records: Json[] = [{ entity: "digest", ...changes.digest }];
  if (changes.finish) records.push({ entity: "finish", ...changes.finish } as unknown as Json);
  if (changes.truncated) return [...records, { entity: "truncated", ...changes.counts }];
  for (const item of changes.authored!) records.push(item as unknown as Json);
  for (const item of changes.schedule!) records.push({ entity: "schedule", ...item } as unknown as Json);
  const { tasks, links } = changes.critical!;
  if (tasks.added.length + tasks.removed.length + links.added.length + links.removed.length) {
    records.push({ entity: "critical", tasks: { ...tasks }, links: { ...links } });
  }
  return records;
}

export function planKit(zones: ZoneRules): Kit<PlanDoc, Json, Json[], Json, Json[] | null> {
  return {
    version: FORMAT,
    checkpoint: state => copy(state) as unknown as Json,
    restore: checkpoint => copy(checkpoint) as unknown as PlanDoc,
    apply(state: PlanDoc, edits: Json[], _inputs: Inputs, options: ApplyOptions = {}) {
      const result = applyEdits(state, edits as unknown as Edit[], zones,
        options.diffLimit === undefined ? {} : { diffLimit: options.diffLimit });
      if (!result.ok) return result;
      const { state: next, changes } = result.value;
      return { ok: true, value: { state: next, changes: changeRecords(changes), previous: changes.previous as unknown as Json[] | null,
        counts: { ...changes.counts }, ...changes.truncated ? { truncated: true as const } : {} } };
    },
  };
}

export function planBackend(zones: ZoneRules): BackendAdapter {
  const kit = planKit(zones);
  const doc = (state: Json) => state as unknown as PlanDoc;
  return {
    version: kit.version,
    apply(state, edits, inputs, options) {
      const result = kit.apply(doc(state), edits, inputs, options);
      if (!result.ok) return result;
      const { state: next, changes, previous, counts, truncated } = result.value;
      return { ok: true, value: { state: kit.checkpoint(next), edits: changes, previous,
        ...counts ? { counts } : {}, ...truncated ? { truncated } : {} } };
    },
    transition: (state, target) => transition(doc(state), doc(target), zones) as unknown as Json[],
    describe: (state, budget) => describe(doc(state), budget, zones),
    verifyIntegrity: state => verifyIntegrity(doc(state), zones),
    trace: (state, query) => trace(doc(state), (query as { task?: Json } | null)?.task, zones),
  };
}
