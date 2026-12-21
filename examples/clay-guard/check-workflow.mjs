#!/usr/bin/env node
// clay-guard: static checks on a Clay workflow, run before an agent ships it.
// Zero dependencies. Field names verified against a live workspace with clay CLI 1.33.0
// (2026-12-21): pins live in node.inputSchema.properties.<input>.{sourceNodeId, sourcePath};
// agent nodes carry agentModel and outputSchema. `graph get --mode full` omits inputSchema,
// so --workflow reads every node with `clay workflows nodes get`.
//
//   node check-workflow.mjs workflow.json [--strict]       check a saved JSON document
//   node check-workflow.mjs --workflow wf_… [--strict]     read it live through the clay CLI
//   exit 0 = no errors (warnings allowed unless --strict) · 1 = errors · 2 = usage
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const flags = args.filter((a) => a === '--strict');
const workflowAt = args.indexOf('--workflow');
const file = workflowAt === -1 ? args.find((a) => !a.startsWith('--')) : undefined;
if (workflowAt === -1 && !file) { process.stderr.write('usage: check-workflow.mjs <workflow.json> | --workflow <wf_id> [--strict]\n'); process.exit(2); }

/** Read a workflow live: the graph lists node ids; each node's inputs need a separate read. */
function readLive(workflowId) {
  const clay = (...a) => JSON.parse(execFileSync('clay', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const graph = clay('workflows', 'graph', 'get', workflowId, '--mode', 'full');
  const ids = (graph.nodes ?? graph.summary?.nodes ?? []).map((n) => n.id);
  return { workflowId, nodes: ids.map((id) => clay('workflows', 'nodes', 'get', workflowId, id).node) };
}

let doc;
try {
  doc = workflowAt !== -1 ? readLive(args[workflowAt + 1]) : JSON.parse(readFileSync(file, 'utf8'));
} catch (error) {
  process.stderr.write(`clay-guard: cannot read ${workflowAt !== -1 ? `workflow ${args[workflowAt + 1]}` : file}: ${(error.stderr || error.message).toString().trim()}\n`);
  process.exit(2);
}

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
  if (/\.inputSchema\.properties\.[^.[\]]+$/.test(path) && obj.sourceNodeId === undefined) {
    findings.push({ level: 'warn', issue: '#21', path, message: 'input has no sourceNodeId; deleting an upstream node silently drops its pins, so check this input is meant to be unwired' });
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
