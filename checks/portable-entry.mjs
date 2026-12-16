import { handle } from "../src/service.ts";
import { transcript } from "./portable.mjs";

export function run() {
  return transcript(request => handle(JSON.parse(JSON.stringify(request))));
}

export default {
  fetch() {
    return new Response(run().text, { headers: { "content-type": "application/json; charset=utf-8" } });
  },
};
