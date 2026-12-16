import { handle } from "./service.ts";

declare const process: {
  stdin: AsyncIterable<string | Uint8Array> & { setEncoding(encoding: string): void };
  stdout: { write(text: string): boolean };
  exitCode: number;
};

process.stdin.setEncoding("utf8");
let input = "";
for await (const chunk of process.stdin) input += chunk as string;
let request: unknown;
try {
  request = JSON.parse(input);
} catch {
  request = undefined;
  process.exitCode = 2;
}
process.stdout.write(process.exitCode === 2
  ? '{"code":"Malformed","message":"Send one JSON request on standard input.","ok":false}\n'
  : `${handle(request)}\n`);
