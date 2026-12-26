// Compares one model with and without nim-skill's verify gate. See README.md for the rules, which were fixed before the first run.
// Usage: node evals/verify-gate/run.mjs [--model claude-haiku-4-5] [--trials 3] [--self-test]
import { execFile, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyOrHeal } from '../../dist/index.js';
import { tasks } from './tasks.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d);
const model = arg('--model', 'claude-haiku-4-5');
const trials = Number(arg('--trials', 3));
const work = mkdtempSync(join(tmpdir(), 'verify-gate-'));
const SYSTEM = 'You write correct JavaScript. Reply with one complete ES module in a single code block and nothing else.';

// Model code runs in a child process with no file writes, no child processes and a time limit.
function check(file, id, set) {
  const r = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--no-warnings', join(here, 'check.mjs'), file, id, set], { encoding: 'utf8', timeout: 30000 });
  return { ok: r.status === 0, detail: r.status === 0 ? '' : r.stderr.trim() || 'timed out' };
}

if (process.argv.includes('--self-test')) {
  let bad = 0;
  for (const t of tasks) {
    const f = join(work, `${t.id}.mjs`), empty = join(work, `${t.id}-empty.mjs`);
    writeFileSync(f, t.reference); writeFileSync(empty, 'export default () => undefined;');
    for (const s of ['shown', 'hidden']) {
      const good = check(f, t.id, s), blank = check(empty, t.id, s);
      if (!good.ok || blank.ok) { bad++; console.log('PROBLEM', t.id, s, good.detail || 'an empty answer passes'); }
    }
  }
  console.log(bad ? `${bad} problems` : `ok: ${tasks.length} reference answers pass, empty answers fail`);
  process.exit(bad ? 1 : 0);
}

function ask(prompt, tries = 2) {
  const env = { ...process.env }; delete env.ANTHROPIC_API_KEY;
  const args = ['-p', prompt, '--model', model, '--output-format', 'json', '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--system-prompt', SYSTEM];
  return new Promise((res, rej) => {
    execFile('claude', args, { cwd: work, env, timeout: 180000, maxBuffer: 1e7 }, (err, out) => {
      try {
        const d = JSON.parse(out);
        if (d.is_error) throw new Error(d.result);
        const blocks = [...d.result.matchAll(/```[a-z]*\n([\s\S]*?)```/g)];
        res({ code: blocks.length ? blocks.at(-1)[1] : d.result, cost: d.total_cost_usd });
      } catch (e) { tries > 1 ? ask(prompt, tries - 1).then(res, rej) : rej(err ?? e); }
    }).stdin.end();
  });
}

async function one(t, trial) {
  const base = `Write a module whose default export is this function.\n\n${t.spec}\n\nExamples, where f is your function:\n${t.shown.join('\n')}`;
  const save = (name, code) => { const f = join(work, `${t.id}-${trial}-${name}.mjs`); writeFileSync(f, code); return f; };
  const draft = await ask(base);
  const plainFile = save('plain', draft.code);

  // Control: one more model call, but nothing is executed.
  const review = await ask(`${base}\n\nA first answer:\n\`\`\`js\n${draft.code}\n\`\`\`\nCheck it against the description and the examples, fix any mistake, and return the final module.`);
  const reviewFile = save('review', review.code);

  // nim-skill gate: the same first answer, but the shown examples must pass before it ships.
  let n = 0, file = save('gate0', draft.code), code = draft.code, cost = 0;
  const gate = await verifyOrHeal({ code }, { mode: 'strict', maxHeals: 2, strategies: [{ kind: 'test', command: 'shown examples' }] }, {
    runner: () => check(file, t.id, 'shown'),
    reExecute: async (feedback) => {
      const r = await ask(`${base}\n\nYour previous answer:\n\`\`\`js\n${code}\n\`\`\`\n${feedback}`);
      code = r.code; cost += r.cost; file = save(`gate${++n}`, code);
      return { code };
    },
  });
  const hidden = (f) => check(f, t.id, 'hidden');
  const p = hidden(plainFile), r = hidden(reviewFile), g = hidden(file);
  return {
    task: t.id, trial, shownPassedFirstTime: check(plainFile, t.id, 'shown').ok,
    plain: { shipped: true, correct: p.ok && check(plainFile, t.id, 'shown').ok, extraCalls: 0, cost: draft.cost, failed: p.detail },
    review: { shipped: true, correct: r.ok && check(reviewFile, t.id, 'shown').ok, extraCalls: 1, cost: draft.cost + review.cost, failed: r.detail },
    gate: { shipped: gate.verified, correct: gate.verified && g.ok, extraCalls: gate.heals, cost: draft.cost + cost, failed: g.detail },
  };
}

const queue = Array.from({ length: trials }, (_, i) => tasks.map((t) => [t, i + 1])).flat();
const rows = [], errors = [];
await Promise.all(Array.from({ length: 6 }, async () => {
  while (queue.length) {
    const [t, i] = queue.shift();
    try { rows.push(await one(t, i)); console.log('done', t.id, i); } catch (e) { errors.push({ task: t.id, trial: i, error: String(e.message).slice(0, 200) }); console.log('ERROR', t.id, i); }
  }
}));
rows.sort((a, b) => a.task.localeCompare(b.task) || a.trial - b.trial);
const sum = (arm) => ({
  runs: rows.length,
  correct: rows.filter((r) => r[arm].correct).length,
  wrongShipped: rows.filter((r) => r[arm].shipped && !r[arm].correct).length,
  blocked: rows.filter((r) => !r[arm].shipped).length,
  extraCalls: rows.reduce((a, r) => a + r[arm].extraCalls, 0),
  costUsd: Number(rows.reduce((a, r) => a + r[arm].cost, 0).toFixed(3)),
});
const report = { date: new Date().toISOString(), model, trials, node: process.version, firstAnswersFailingShown: rows.filter((r) => !r.shownPassedFirstTime).length, summary: { plain: sum('plain'), review: sum('review'), gate: sum('gate') }, errors, rows };
mkdirSync(join(here, 'results'), { recursive: true });
const out = join(here, 'results', `${report.date.slice(0, 10)}-${model}.json`);
writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report.summary, null, 2), '\nfirst answers failing the shown examples:', report.firstAnswersFailingShown, '\nerrors:', errors.length, '\nanswers kept in', work, '\nwrote', out);
