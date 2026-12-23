/** Write the JSON Schemas of the environment documents, for editors and servers. */

import { join } from "node:path";
import { z } from "zod";
import { definitionSchema, lockSchema, reportSchema } from "../src/env/schema";

const DIR = join(import.meta.dir, "..", "schemas");

/** File name to content. A test compares these with what is committed. */
export const schemas = Object.fromEntries(
  Object.entries({
    "environment-definition": definitionSchema,
    "environment-lock": lockSchema,
    "environment-report": reportSchema,
  }).map(([name, schema]) => [
    `${name}.schema.json`,
    `${JSON.stringify(z.toJSONSchema(schema, { io: "input" }), null, 2)}\n`,
  ]),
);

if (import.meta.main) {
  for (const [file, content] of Object.entries(schemas)) await Bun.write(join(DIR, file), content);
}
