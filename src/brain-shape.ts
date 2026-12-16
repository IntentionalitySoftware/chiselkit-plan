import type { Json } from "./canonical.ts";

export type Failure = { ok: false; code: string; message: string; details?: Record<string, unknown> };
export type Outcome<T> = { ok: true; value: T } | Failure;
export type Inputs = { clockMs: number; seed: string; timeZone: string };

export interface Kit<State, Edit, Changes, Checkpoint = State, Previous = Edit[] | null> {
  version: string;
  checkpoint(state: State): Checkpoint;
  restore(checkpoint: Checkpoint): State;
  apply(state: State, edits: Edit[], inputs: Inputs): Outcome<{ state: State; changes: Changes; previous: Previous }>;
}

export interface BackendAdapter {
  version: string;
  apply(state: Json, edits: Json[], inputs: Inputs): Outcome<{ state: Json; edits: Json[]; previous: Json[] | null }>;
  transition?(state: Json, target: Json): Json[];
  describe?(state: Json, budget: number): Json;
  verifyIntegrity?(state: Json): Json;
  trace?(state: Json, query: Json): Json;
}
