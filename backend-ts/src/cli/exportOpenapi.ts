/** OpenAPI export for the Bun backend. Paths currently implemented are listed here. */
export {};

const schema = {
  openapi: "3.1.0",
  info: { title: "ZPPZ-web", version: "2.0.0" },
  paths: {
    "/health": { get: { responses: { "200": { description: "ok" } } } },
  },
};

const output = process.argv.includes("--output") ? process.argv[process.argv.indexOf("--output") + 1] : null;
const text = `${JSON.stringify(schema, null, 2)}\n`;
if (output) await Bun.write(output, text);
else console.log(text);
