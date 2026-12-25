import { WorkerEntrypoint } from "cloudflare:workers";
import { BrainObject, BrainService } from "@chiselkit/brain/cloudflare";
import type { BrainMethod, CallerContext } from "@chiselkit/brain";
import { planBackend } from "../src/kit.ts";
import { modernZones } from "../src/zones.ts";
import type * as C from "../.build/worker/contract.ts";

interface Env {
  ARTIFACTS: DurableObjectNamespace<PlanObject>;
}

export class PlanObject extends BrainObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env, { backend: planBackend(modernZones()) });
  }
}

const route = BrainService.prototype.call;

function forward<T>(self: Plan, method: BrainMethod, ctx: C.PlanContext, input: unknown): Promise<C.Outcome<T>> {
  return route.call(self as unknown as BrainService, ctx as CallerContext, method, input) as Promise<C.Outcome<T>>;
}

export class Plan extends WorkerEntrypoint<Env> implements C.PlanContract {
  create(ctx: C.PlanContext, input: C.CreateInput) {
    return forward<C.CreateValue>(this, "create", ctx, input);
  }
  head(ctx: C.PlanContext, input: C.HeadInput) {
    return forward<C.HeadValue>(this, "head", ctx, input);
  }
  read(ctx: C.PlanContext, input: C.ReadInput) {
    return forward<C.ReadValue>(this, "read", ctx, input);
  }
  apply(ctx: C.PlanContext, input: C.ApplyInput) {
    return forward<C.ApplyValue>(this, "apply", ctx, input);
  }
  revertTo(ctx: C.PlanContext, input: C.RevertToInput) {
    return forward<C.RevertToValue>(this, "revertTo", ctx, input);
  }
  changesSince(ctx: C.PlanContext, input: C.ChangesSinceInput) {
    return forward<C.ChangesSinceValue>(this, "changesSince", ctx, input);
  }
  describe(ctx: C.PlanContext, input: C.DescribeInput) {
    return forward<C.DescribeValue>(this, "describe", ctx, input);
  }
  traceInstance(ctx: C.PlanContext, input: C.TraceInstanceInput) {
    return forward<C.TraceInstanceValue>(this, "trace", ctx, input);
  }
  verifyIntegrity(ctx: C.PlanContext, input: C.VerifyIntegrityInput) {
    return forward<C.VerifyIntegrityValue>(this, "verifyIntegrity", ctx, input);
  }
  lastEdited(ctx: C.PlanContext, input: C.LastEditedInput) {
    return forward<C.LastEditedValue>(this, "lastEdited", ctx, input);
  }
  fork(ctx: C.PlanContext, input: C.ForkInput) {
    return forward<C.ForkValue>(this, "fork", ctx, input);
  }
  destroy(ctx: C.PlanContext, input: C.DestroyInput) {
    return forward<C.DestroyValue>(this, "destroy", ctx, input);
  }
}

export default {
  async fetch(): Promise<Response> {
    return new Response(null, { status: 404 });
  },
} satisfies ExportedHandler<Env>;
