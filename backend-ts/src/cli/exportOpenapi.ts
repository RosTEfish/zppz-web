import { parseArgs } from "node:util";
import { buildOpenApiDocument } from "../openapi/document.ts";

if (import.meta.main) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { output: { type: "string" } },
    strict: false,
  });
  const output = typeof values.output === "string" ? values.output : null;
  const text = `${JSON.stringify(await buildOpenApiDocument())}\n`;
  if (output) await Bun.write(output, text);
  else process.stdout.write(text);
}
