// Usage: node check.mjs <module> <task id> <shown|hidden>. Exits 1 and prints each failed check.
import { isDeepStrictEqual, inspect } from 'node:util';
import { pathToFileURL } from 'node:url';
import { tasks } from './tasks.mjs';

const [file, id, set] = process.argv.slice(2);
const eq = (got, want) => { if (!isDeepStrictEqual(got, want)) throw new Error(`got ${inspect(got)}, expected ${inspect(want)}`); };
const throws = (fn, text = '') => {
  let e; try { fn(); } catch (x) { e = x; }
  if (!e) throw new Error('expected an error, none was thrown');
  if (!String(e.message).includes(text)) throw new Error(`error message should contain "${text}"`);
};
const failures = [];
try {
  const f = (await import(pathToFileURL(file))).default;
  if (typeof f !== 'function') throw new Error('the module has no default export function');
  for (const c of tasks.find((t) => t.id === id)[set]) {
    try { new Function('f', 'eq', 'throws', c)(f, eq, throws); } catch (e) { failures.push(`${c} -> ${e.message}`); }
  }
} catch (e) { failures.push(`module did not load: ${e.message}`); }
if (failures.length) { console.error(failures.join('\n')); process.exit(1); }
