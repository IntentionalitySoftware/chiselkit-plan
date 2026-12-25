import type { Json } from "./canonical.ts";

export type Failure = { ok: false; code: string; message: string; details?: Record<string, unknown> };
export type Outcome<T> = { ok: true; value: T } | Failure;
export type Inputs = { clockMs: number; seed: string; timeZone: string };
export type ApplyOptions = { diffLimit?: number };
export type DomainSummary = { counts?: Record<string, number>; truncated?: true };

export interface Kit<State, Edit, Changes, Checkpoint = State, Previous = Edit[] | null> {
  version: string;
  checkpoint(state: State): Checkpoint;
  restore(checkpoint: Checkpoint): State;
  apply(state: State, edits: Edit[], inputs: Inputs, options?: ApplyOptions):
    Outcome<{ state: State; changes: Changes; previous: Previous } & DomainSummary>;
  describe?(state: State, budget: number): Json | Outcome<Json>;
  verifyIntegrity?(state: State): Json | Outcome<Json>;
  trace?(state: State, query: Json): Json | Outcome<Json>;
}

export interface BackendAdapter {
  version: string;
  apply(state: Json, edits: Json[], inputs: Inputs, options?: ApplyOptions):
    Outcome<{ state: Json; edits: Json[]; previous: Json[] | null } & DomainSummary>;
  transition?(state: Json, target: Json): Json[];
  describe?(state: Json, budget: number): Json | Outcome<Json>;
  verifyIntegrity?(state: Json): Json | Outcome<Json>;
  trace?(state: Json, query: Json): Json | Outcome<Json>;
}
