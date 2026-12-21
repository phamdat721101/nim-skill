#!/usr/bin/env node
// clay-guard: static checks on an exported Clay workflow JSON, run before an agent ships it.
// Zero dependencies, no network. Field names come from clay-run/agent-plugins issue repros
// (#18, #19, #21); the export shape is not documented, so the walk is shape-tolerant.
//
//   node check-workflow.mjs workflow.json [--strict]
//   exit 0 = no errors (warnings allowed unless --strict) · 1 = errors · 2 = usage
import { readFileSync } from 'node:fs';

const [file, ...flags] = process.argv.slice(2);
if (!file) { process.stderr.write('usage: check-workflow.mjs <workflow.json> [--strict]\n'); process.exit(2); }
let doc;
try { doc = JSON.parse(readFileSync(file, 'utf8')); } catch (error) { process.stderr.write(`clay-guard: cannot read ${file}: ${error.message}\n`); process.exit(2); }

/** Visit every object in the document with its JSON path. */
function walk(value, path, visit) {
  if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${path}[${i}]`, visit));
  else if (value && typeof value === 'object') { visit(value, path); for (const [k, v] of Object.entries(value)) walk(v, `${path}.${k}`, visit); }
}

const nodeIds = new Set();
walk(doc, '$', (obj, path) => {
  if (/\.nodes\[\d+\]$/.test(path) && typeof obj.id === 'string') nodeIds.add(obj.id);
});

const findings = [];
walk(doc, '$', (obj, path) => {
  if (typeof obj.sourceNodeId === 'string' && nodeIds.size > 0 && !nodeIds.has(obj.sourceNodeId)) {
    findings.push({ level: 'error', issue: '#21', path, message: `sourceNodeId "${obj.sourceNodeId}" is not a node in this workflow (dangling pin, e.g. after delete-and-recreate)` });
  }
  if (typeof obj.sourcePath === 'string' && obj.sourcePath.startsWith('$.toolResult')) {
    findings.push({ level: 'error', issue: '#19', path, message: `sourcePath "${obj.sourcePath}" uses $.toolResult; runs deliver tool output at $.result, so this resolves undefined` });
  }
  if (typeof obj.agentModel === 'string' && /claude|anthropic/i.test(obj.agentModel) && obj.outputSchema) {
    findings.push({ level: 'warn', issue: '#18', path, message: `agentModel "${obj.agentModel}" with outputSchema has failed on every run and still billed credits per attempt; re-check before running` });
  }
});

if (nodeIds.size === 0) findings.push({ level: 'warn', issue: null, path: '$', message: 'no nodes[] with ids found; dangling-pin check skipped (unknown export shape?)' });

for (const f of findings) process.stdout.write(`${f.level.toUpperCase()} ${f.issue ?? ''} ${f.path}: ${f.message}\n`);
const errors = findings.filter((f) => f.level === 'error').length;
const warns = findings.length - errors;
process.stdout.write(`clay-guard: ${nodeIds.size} node(s), ${errors} error(s), ${warns} warning(s)\n`);
process.exit(errors > 0 || (flags.includes('--strict') && warns > 0) ? 1 : 0);
