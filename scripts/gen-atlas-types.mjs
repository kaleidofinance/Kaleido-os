// Regenerates src/lib/atlas/api.generated.ts and streams.generated.ts from the
// spec files ATLAS publishes. Run: npm run gen:atlas
import { writeFileSync } from "node:fs";

const SPECS = "https://docs.atlas.layerzero.network/specs";
const get = async (f) => {
  const r = await fetch(`${SPECS}/${f}`);
  if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
  return r.json();
};

const key = (k) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
const paren = (t) => (/ [|&] /.test(t) ? `(${t})` : t);
const union = (ts) => [...new Set(ts)].join(" | ");

function ts(s) {
  if (s === true || s == null) return "unknown";
  if (s.$ref) return s.$ref.split("/").pop();
  if ("const" in s) return JSON.stringify(s.const);
  if (s.enum) return union(s.enum.map((v) => JSON.stringify(v)));
  const parts = [];
  const base = Array.isArray(s.type)
    ? union(s.type.map((type) => ts({ ...s, type, oneOf: undefined, anyOf: undefined, allOf: undefined })))
    : shape(s);
  if (base) parts.push(paren(base));
  for (const alt of [s.oneOf, s.anyOf])
    if (alt) {
      const alts = alt.map(ts);
      // Alternatives that only add `required` constraints say nothing in TypeScript.
      if (!alts.includes("unknown")) parts.push(paren(union(alts)));
    }
  if (s.allOf) parts.push(...s.allOf.map(ts).filter((t) => t !== "unknown").map(paren));
  return parts.length ? parts.join(" & ") : "unknown";
}

function shape(s) {
  if (s.type === "array") return `${paren(ts(s.items))}[]`;
  if (s.type === "integer") return "number";
  if (["string", "number", "boolean", "null"].includes(s.type)) return s.type;
  if (s.properties) {
    const req = new Set(s.required ?? []);
    return `{ ${Object.entries(s.properties)
      .map(([k, v]) => `${key(k)}${req.has(k) ? "" : "?"}: ${ts(v)};`)
      .join(" ")} }`;
  }
  if (s.type === "object")
    return `Record<string, ${typeof s.additionalProperties === "object" ? ts(s.additionalProperties) : "unknown"}>`;
  return "";
}

const header = (f) =>
  `// Generated from ${SPECS}/${f} by scripts/gen-atlas-types.mjs. Do not edit.\n/* eslint-disable */\n\n`;
const schemas = (doc) =>
  Object.entries(doc.components.schemas)
    .map(([n, s]) => `export type ${n} = ${ts(s)};`)
    .join("\n");

const api = await get("openrpc.json");
const streams = await get("asyncapi.json");

const methods = api.methods
  .filter((m) => m.servers?.some((s) => s.url.startsWith("https://")))
  .map((m) => {
    const path = new URL(m.servers.find((s) => s.url.startsWith("https://")).url).pathname;
    const params =
      m.paramStructure === "by-position"
        ? `[${m.params.map((p) => `${p.name}${p.required ? "" : "?"}: ${ts(p.schema)}`).join(", ")}]`
        : `{ ${m.params.map((p) => `${key(p.name)}${p.required ? "" : "?"}: ${ts(p.schema)};`).join(" ")} }`;
    return { name: m.name, path, params, result: ts(m.result.schema) };
  });

writeFileSync(
  "src/lib/atlas/api.generated.ts",
  header("openrpc.json") +
    schemas(api) +
    "\n\nexport interface AtlasMethods {\n" +
    methods
      .map((m) => `  ${JSON.stringify(m.name)}: { params: ${m.params}; result: ${m.result} };`)
      .join("\n") +
    "\n}\n\nexport const ATLAS_METHOD_PATHS: Record<keyof AtlasMethods, string> = {\n" +
    methods.map((m) => `  ${JSON.stringify(m.name)}: ${JSON.stringify(m.path)},`).join("\n") +
    "\n};\n",
);
writeFileSync(
  "src/lib/atlas/streams.generated.ts",
  header("asyncapi.json") + schemas(streams) + "\n",
);
console.log(`${methods.length} methods, ${Object.keys(streams.components.schemas).length} stream types`);
