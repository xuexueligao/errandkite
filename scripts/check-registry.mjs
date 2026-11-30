#!/usr/bin/env node
// Checks registry/service.yaml the way the kite-x402-services CI does
// (scripts/validate.mjs at commit 893a275): the JSON schema, then the rules the
// schema cannot express. registry/service.schema.json is that repository's
// schema/service.schema.json, copied unchanged (Apache-2.0, see NOTICE).
// Agreement with the running code is checked by test/registry.test.ts.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse } from "yaml";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "registry");
const ajv = new Ajv2020({ allErrors: true, strictRequired: false });
addFormats(ajv);
const validate = ajv.compile(JSON.parse(readFileSync(join(dir, "service.schema.json"), "utf8")));

const problems = [];
const doc = parse(readFileSync(join(dir, "service.yaml"), "utf8"));
if (!validate(doc)) {
  for (const e of validate.errors) problems.push(`${e.instancePath || "/"} ${e.message}`);
} else {
  if (!existsSync(join(dir, "README.md"))) problems.push("registry/README.md is required");
  const seen = new Set();
  for (const ep of doc.endpoints) {
    const key = `${ep.method} ${ep.path}`;
    if (seen.has(key)) problems.push(`duplicate endpoint ${key}`);
    seen.add(key);
    if (doc.status !== "draft" && !ep.example_request) problems.push(`${key} needs example_request once the service is deployed`);
  }
}

if (problems.length) {
  console.error(problems.map((p) => `✗ registry/service.yaml: ${p}`).join("\n"));
  process.exit(1);
}
console.log(`✓ registry/service.yaml is valid for the kite-x402-services catalog (status: ${doc.status})`);
