#!/usr/bin/env node
/**
 * Fails if the repo contains an AI SDK, an AI inference host, or any *_API_KEY name.
 * Scans every text file, plus the full dependency tree in each package-lock.json.
 * Usage: node scripts/check-no-ai.mjs [directory]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = resolve(process.argv[2] ?? join(dirname(self), ".."));
const SKIP_DIRS = new Set(["node_modules", "dist", "build", ".git", "data", "generated", ".next"]);

const AI_PACKAGES = [
  /^openai$/, /^@openai\//, /^@anthropic-ai\//, /^@google\/(genai|generative-ai)$/, /^@google-cloud\/(aiplatform|vertexai)$/,
  /^ai$/, /^@ai-sdk\//, /^langchain$/, /^@langchain\//, /^llamaindex$/, /^@llamaindex\//, /^cohere-ai$/, /^@mistralai\//,
  /^groq-sdk$/, /^replicate$/, /^together-ai$/, /^ollama$/, /^@huggingface\//, /^@xenova\/transformers$/, /^@azure\/openai$/,
  /^@azure-rest\/ai-inference$/, /^@aws-sdk\/client-bedrock/, /^onnxruntime/, /^@tensorflow\//, /^node-llama-cpp$/, /^@openrouter\//,
];
const TEXT_RULES = [
  ["API key name", /\b[A-Z][A-Z0-9_]*_API_KEY\b/],
  ["AI key value", /\bsk-(ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ["AI inference host", /\b(api\.(openai|anthropic|mistral|cohere|groq|together|deepseek)\.(com|ai|xyz)|generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|openrouter\.ai|bedrock-runtime\.)/i],
];
const isAi = (name) => AI_PACKAGES.some((r) => r.test(name));
const problems = [];
let files = 0;
let packages = 0;

function checkFile(path) {
  const where = relative(root, path);
  const text = readFileSync(path, "utf8");
  if (text.includes("\0")) return;
  files++;
  if (basename(path) === "package-lock.json") {
    for (const key of Object.keys(JSON.parse(text).packages ?? {})) {
      const name = key.split("node_modules/").pop();
      if (!name) continue;
      packages++;
      if (isAi(name)) problems.push(`${where}: AI package ${name}`);
    }
    return;
  }
  if (basename(path) === "package.json") {
    const pkg = JSON.parse(text);
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const name of Object.keys(pkg[field] ?? {})) if (isAi(name)) problems.push(`${where}: AI package ${name}`);
    }
  }
  text.split("\n").forEach((line, i) => {
    for (const [label, rule] of TEXT_RULES) if (rule.test(line)) problems.push(`${where}:${i + 1}: ${label}`);
    for (const m of line.matchAll(/(?:from\s+|import\s*\(?\s*|require\s*\(\s*)["']([^"']+)["']/g)) {
      const name = m[1].split("/").slice(0, m[1].startsWith("@") ? 2 : 1).join("/");
      if (isAi(name)) problems.push(`${where}:${i + 1}: imports ${name}`);
    }
  });
}

(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (path === self) continue;
    const stat = statSync(path);
    if (stat.isDirectory()) { if (!SKIP_DIRS.has(name)) walk(path); }
    else if (stat.size < 5_000_000) checkFile(path);
  }
})(root);

if (!files) { console.error(`FAIL  nothing to scan in ${root}`); process.exit(1); }
if (problems.length) {
  console.error(`FAIL  ${problems.length} AI reference(s) found:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`PASS  zero AI dependencies (${files} files and ${packages} locked packages checked)`);
