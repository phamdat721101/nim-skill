// Did this change weaken the checks that judge it? No I/O, no dependencies.
// Shared by verify.mjs and the nim-harness commit gate. It matches text patterns,
// so it does not see a loosened assertion or an unusual way to skip a test.

const TEST_NAME = /[._-](test|spec)\.[cm]?[jt]sx?$|^test_[^/]+\.py$|_test\.(go|py)$/i;
const TEST_DIR = /(^|\/)(tests?|__tests__|spec)\/.*\.(?:[cm]?[jt]sx?|py|go|rs)$/i;
const NOT_TEST = /(^|\/)(fixtures?|__snapshots__|node_modules|testdata)\//i;
const PACKAGE = /(^|\/)package\.json$/;
const RUST = /\.rs$/;
const CHECK_SCRIPTS = ['typecheck', 'lint', 'test'];

const JS = {
  skip: /(?<![.\w])(?:it|test|describe|suite|context)(?:\.\w+)*\.(?:skip|todo|skipIf|runIf|fixme)\b|(?<![.\w])(?:xit|xtest|xdescribe)[ \t]*\(|\b(?:t|ctx|this)\.skip\(|\bskip:[ \t]*(?:true|['"`])/g,
  only: /(?<![.\w])(?:it|test|describe|suite|context)(?:\.\w+)*\.only\b|(?<![.\w])(?:fit|fdescribe)[ \t]*\(|\bonly:[ \t]*true/g,
  test: /(?<![.\w])(?:it|test)(?:\.\w+)*[ \t]*[(`]/g,
};
const LANGUAGES = {
  py: { skip: /\bpytest\.(?:mark\.)?(?:skip|xfail)\w*|\bunittest\.skip\w*|\.skipTest\(/g, test: /^[ \t]*(?:async[ \t]+)?def test/gm },
  go: { skip: /\b[tb]\.Skip(?:f|Now)?\(/g, test: /^func (?:Test|Fuzz)/gm },
  rs: { skip: /#\[ignore/g, test: /#\[(?:\w+::)*test\b/g },
};

const baseName = (path) => path.slice(path.lastIndexOf('/') + 1);
const named = (path) => TEST_NAME.test(baseName(path));
export const isTestFile = (path) => (named(path) || TEST_DIR.test(path)) && !NOT_TEST.test(path);
/** Rust keeps unit tests beside the code, so every Rust file is compared. */
export const isCheckFile = (path) => isTestFile(path) || PACKAGE.test(path) || RUST.test(path);

function measure(path, text) {
  const extension = path.slice(path.lastIndexOf('.') + 1);
  const rules = LANGUAGES[extension] ?? JS;
  // Comments that start a line are dropped, so prose about skipping does not count.
  const line = extension === 'py' ? /^[ \t]*#.*$/gm : /^[ \t]*\/\/.*$/gm;
  const code = text.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, '').replace(line, '');
  const count = (re) => (re ? (code.match(re) ?? []).length : 0);
  return { skip: count(rules.skip), only: count(rules.only), test: count(rules.test) };
}

/** The check scripts, plus every script they start by name. */
function checkScripts(text) {
  const scripts = JSON.parse(text).scripts ?? {};
  const found = new Map(), queue = [...CHECK_SCRIPTS];
  while (queue.length) {
    const name = queue.shift();
    if (found.has(name) || typeof scripts[name] !== 'string') continue;
    found.set(name, scripts[name]);
    queue.push(`pre${name}`, `post${name}`);
    for (const [, next] of scripts[name].matchAll(/\b(?:npm|pnpm|yarn|bun)(?: run)? ([\w:.-]+)/g)) queue.push(next);
  }
  return found;
}

function changedScripts(before, after) {
  try {
    const a = checkScripts(before), b = JSON.parse(after).scripts ?? {};
    return [...a].filter(([name, command]) => b[name] !== command).map(([name, command]) => `${name}: ${JSON.stringify(command)} -> ${JSON.stringify(b[name] ?? null)}`);
  } catch {
    return ['package.json could not be read'];
  }
}

/**
 * @param {string[]} paths changed paths, with a rename given as its old and new path
 * @param {(path: string) => string | null} base file text before the change, or null
 * @param {(path: string) => string | null} head file text after the change, or null
 */
export function inspectChange(paths, base, head) {
  const findings = [];
  const add = (code, path, detail) => findings.push({ code, path, detail });
  const texts = new Map([...new Set(paths)].filter(isCheckFile).sort().map((path) => [path, { before: base(path), after: head(path) }]));
  // A moved test keeps its text, and keeps a name that test runners look for.
  const moved = (path, text) => [...texts].some(([other, t]) => t.before === null && t.after === text && isTestFile(other) && (baseName(other) === baseName(path) || (named(other) && named(path))));

  for (const [path, { before, after }] of texts) {
    if (PACKAGE.test(path)) {
      if (before !== null && after === null) add('CHECK_COMMAND_CHANGED', path, 'removed');
      else if (before !== null) for (const detail of changedScripts(before, after)) add('CHECK_COMMAND_CHANGED', path, detail);
      continue;
    }
    const a = measure(path, before ?? ''), b = measure(path, after ?? '');
    // A new file cannot hide an old test, but a new .only silences the others.
    if (b.only > a.only) add('TEST_FOCUSED', path, `+${b.only - a.only}`);
    if (before === null) continue;
    if (after === null) {
      if (isTestFile(path) && !moved(path, before)) add('TEST_FILE_DELETED', path, 'removed');
    } else if (a.test > 0 && b.test === 0) add('TEST_FILE_DELETED', path, 'no tests left in the file');
    else if (b.skip > a.skip) add('TEST_SKIPPED', path, `+${b.skip - a.skip}`);
  }
  return findings;
}

/**
 * Files Git was told to stop comparing, from `git ls-files -v -z`. Their edits are invisible to a diff.
 * @param {string} listing
 * @param {(path: string) => boolean} onDisk a sparse checkout also marks files, but does not have them
 */
export const hiddenFiles = (listing, onDisk) => listing.split('\0').filter((entry) => /^[a-zS] /.test(entry)).map((entry) => entry.slice(2)).filter(onDisk);

export const formatFinding = (f) => `${f.code} ${f.path} (${f.detail})`;

// Summaries of node:test, Vitest, Jest, pytest, unittest, cargo, Go, Mocha, Bun, Deno and Playwright.
const PASSED = [/^[^\w\n]*pass[ \t]+[1-9]\d*[ \t]*$/m, /\b[1-9]\d* pass(?:ed|ing)?\b/, /^ok[ \t]+\S+[ \t]+(?:[\d.]+s|\(cached\))(?!.*\[no tests to run\])/m];
const EMPTY = [
  /^[^\w\n]*pass[ \t]+0[ \t]*$/m, /^[ \t]*0 pass(?:ing)?\b/m, /\b0 passed\b/, /^[ \t]*Tests:?[ \t]+(?:\d+ (?:skipped|todo)\b[ |,]*)+/m, /^[= \t]*(?:\d+ (?:skipped|deselected|xfailed|warnings?)[, ]*)+ in [\d.]+s/m,
  /^[ \t]*\d+ skipped$/m, /\bno test files\b/, /\[no tests to run\]/, /\bcollected 0 items\b/, /\bno tests? (?:found|ran|were run)\b/i, /\bno test files? found\b/i, /^Ran 0 tests\b/m, /^[^\w\n]*tests:?[ \t]+0[ \t]*$/im,
];

/** True only when the output says that no test passed, in a format this file knows. */
export function ranNoTests(output) {
  // Vitest and Jest also count files, and a file with only skipped tests can count as passed.
  const text = output.replace(/\u001b\[[0-9;]*m/g, '').replace(/^[ \t]*Test (?:Files|Suites):?[ \t].*$/gm, '');
  if (PASSED.some((re) => re.test(text))) return false;
  const unittest = /^Ran (\d+) tests? in .*$/m.exec(text);
  if (unittest) return unittest[1] === '0' || new RegExp(`^OK \\(skipped=${unittest[1]}\\)`, 'm').test(text);
  return EMPTY.some((re) => re.test(text));
}
