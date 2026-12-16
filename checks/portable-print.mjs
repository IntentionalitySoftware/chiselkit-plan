import { run } from "./portable-entry.mjs";

const result = run();
process.stdout.write(result.text);
