import { buildOpenApiDocument } from "../openapi/document.ts";

if (import.meta.main) {
  const output = process.argv.includes("--output") ? process.argv[process.argv.indexOf("--output") + 1] : null;
  const text = `${JSON.stringify(await buildOpenApiDocument())}\n`;
  if (output) await Bun.write(output, text);
  else process.stdout.write(text);
}
