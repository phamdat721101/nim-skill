// Ten small jobs from agent, payment and developer tooling. `shown` checks are in the prompt and are what the gate runs.
// `hidden` checks follow from the spec, are never shown to the model, and decide the score.
export const tasks = [
  {
    id: 'parse-duration',
    spec: `parseDuration(text): milliseconds as a number. Units: d, h, m, s, ms. Each part is a non-negative whole number followed by a unit, with no spaces. Units must appear from largest to smallest and at most once each. Anything else, including an empty string, throws an Error.`,
    shown: [`eq(f('1h30m'), 5400000)`, `eq(f('250ms'), 250)`, `throws(() => f('30m1h'))`],
    hidden: [`eq(f('1d2h3m4s5ms'), 93784005)`, `eq(f('0s'), 0)`, `eq(f('1m5ms'), 60005)`, `throws(() => f(''))`, `throws(() => f('1h1h'))`, `throws(() => f('1.5h'))`, `throws(() => f('1h 30m'))`, `throws(() => f('10'))`, `throws(() => f('-5s'))`],
    reference: `export default (t) => { const m = /^(?:(\\d+)d)?(?:(\\d+)h)?(?:(\\d+)m(?!s))?(?:(\\d+)s)?(?:(\\d+)ms)?$/.exec(t); if (!t || !m) throw new Error('bad'); const w = [864e5, 36e5, 6e4, 1e3, 1]; return w.reduce((a, x, i) => a + Number(m[i + 1] ?? 0) * x, 0); };`,
  },
  {
    id: 'parse-token-amount',
    spec: `parseAmount(text, decimals): a BigInt in the smallest unit. text is a plain decimal such as "12.5". Digits are required on both sides of a decimal point, if there is one. No sign, spaces, commas or exponent. If text has more fractional digits than decimals, throw, unless the extra digits are all zero. Any invalid text throws. Results must be exact for amounts of any size.`,
    shown: [`eq(f('12.5', 6), 12500000n)`, `eq(f('1', 18), 1000000000000000000n)`, `throws(() => f('0.1234567', 6))`],
    hidden: [`eq(f('0.1234560', 6), 123456n)`, `eq(f('123456789012345678901234.000000000000000001', 18), 123456789012345678901234000000000000000001n)`, `eq(f('5.000', 0), 5n)`, `eq(f('007', 2), 700n)`, `throws(() => f('.5', 6))`, `throws(() => f('5.', 6))`, `throws(() => f('-1', 6))`, `throws(() => f('1e6', 6))`, `throws(() => f('', 6))`, `throws(() => f(' 1', 6))`, `throws(() => f('1,000', 6))`],
    reference: `export default (t, d) => { const m = /^(\\d+)(?:\\.(\\d+))?$/.exec(t); if (!m) throw new Error('bad'); const x = m[2] ?? ''; if (/[^0]/.test(x.slice(d))) throw new Error('precision'); return BigInt(m[1] + x.slice(0, d).padEnd(d, '0')); };`,
  },
  {
    id: 'split-payment',
    spec: `splitPayment(total, weights): divide the non-negative BigInt total between weights, an array of non-negative BigInts, and return an array of BigInts whose sum is exactly total. Give each share the floor of its exact portion, then hand out the remaining units one each, in order of largest fractional remainder; on a tie the lower index goes first. If weights is empty or sums to zero, throw. Do not change the input array.`,
    shown: [`eq(f(100n, [1n, 1n, 1n]), [34n, 33n, 33n])`, `eq(f(10n, [3n, 7n]), [3n, 7n])`, `throws(() => f(5n, []))`],
    hidden: [`eq(f(5n, [1n, 2n, 3n]), [1n, 2n, 2n])`, `eq(f(10n, [1n, 5n, 1n]), [2n, 7n, 1n])`, `eq(f(1n, [0n, 1n, 1n]), [0n, 1n, 0n])`, `eq(f(0n, [1n, 2n]), [0n, 0n])`, `throws(() => f(5n, [0n, 0n]))`, `eq(f(10n ** 30n + 1n, [1n, 1n]), [5n * 10n ** 29n + 1n, 5n * 10n ** 29n])`, `eq(f(100n, [3n, 1n, 3n]), [43n, 14n, 43n])`],
    reference: `export default (t, w) => { const s = w.reduce((a, b) => a + b, 0n); if (s === 0n) throw new Error('bad'); const o = w.map((x) => (t * x) / s); let r = t - o.reduce((a, b) => a + b, 0n); const ix = w.map((x, i) => [(t * x) % s, i]).sort((a, b) => (a[0] === b[0] ? a[1] - b[1] : a[0] > b[0] ? -1 : 1)); for (const [, i] of ix) { if (r === 0n) break; o[i]++; r--; } return o; };`,
  },
  {
    id: 'retry-after',
    spec: `retryDelayMs(header, nowMs, maxMs): read an HTTP Retry-After header value and return how many milliseconds to wait. The value is either a non-negative whole number of seconds or an HTTP date such as "Wed, 21 Oct 2026 07:28:00 GMT". Spaces around the value are allowed. A date in the past gives 0. Never return more than maxMs. If header is null, undefined or anything else, return null.`,
    shown: [`eq(f('120', 0, 600000), 120000)`, `eq(f('Thu, 01 Jan 1970 00:00:10 GMT', 4000, 60000), 6000)`, `eq(f('soon', 0, 60000), null)`],
    hidden: [`eq(f(' 5 ', 0, 60000), 5000)`, `eq(f('0', 0, 60000), 0)`, `eq(f('999999', 0, 60000), 60000)`, `eq(f('Thu, 01 Jan 1970 00:00:10 GMT', 20000, 60000), 0)`, `eq(f(null, 0, 60000), null)`, `eq(f(undefined, 0, 60000), null)`, `eq(f('', 0, 60000), null)`, `eq(f('-5', 0, 60000), null)`, `eq(f('1.5', 0, 60000), null)`, `eq(f('Wed, 21 Oct 2026 07:28:00 GMT', 0, 60000), 60000)`],
    reference: `export default (h, n, m) => { if (typeof h !== 'string') return null; const t = h.trim(); if (/^\\d+$/.test(t)) return Math.min(Number(t) * 1000, m); if (!/^[A-Z][a-z]{2}, \\d{2} [A-Z][a-z]{2} \\d{4} \\d{2}:\\d{2}:\\d{2} GMT$/.test(t)) return null; const d = Date.parse(t); return Number.isNaN(d) ? null : Math.min(Math.max(d - n, 0), m); };`,
  },
  {
    id: 'path-allowlist',
    spec: `matches(pattern, path): does the whole path match the glob? "?" is exactly one character except "/". "*" is zero or more characters except "/". "**" as a complete segment is zero or more whole segments. Every other character is literal, including "." and "+". Matching is case-sensitive.`,
    shown: [`eq(f('src/*.ts', 'src/a.ts'), true)`, `eq(f('src/*.ts', 'src/x/a.ts'), false)`, `eq(f('src/**/a.ts', 'src/x/y/a.ts'), true)`],
    hidden: [`eq(f('src/**/a.ts', 'src/a.ts'), true)`, `eq(f('**/a.ts', 'a.ts'), true)`, `eq(f('src/**', 'src/a/b'), true)`, `eq(f('src/**', 'srcx/a'), false)`, `eq(f('a?c', 'a/c'), false)`, `eq(f('a.ts', 'abts'), false)`, `eq(f('a+b', 'a+b'), true)`, `eq(f('a+b', 'aab'), false)`, `eq(f('*', ''), true)`, `eq(f('src/**/a.ts', 'src/xa.ts'), false)`, `eq(f('**', 'a/b/c'), true)`, `eq(f('(a)/[b]', '(a)/[b]'), true)`],
    reference: `export default (p, s) => { const one = (a, b) => new RegExp('^' + [...a].map((c) => (c === '*' ? '[^/]*' : c === '?' ? '[^/]' : c.replace(/[.+^$(){}|[\\]\\\\]/g, '\\\\$&'))).join('') + '$', 's').test(b); const go = (P, S) => (!P.length ? !S.length : P[0] === '**' ? go(P.slice(1), S) || (S.length > 0 && go(P, S.slice(1))) : S.length > 0 && one(P[0], S[0]) && go(P.slice(1), S.slice(1))); return go(p.split('/'), s.split('/')); };`,
  },
  {
    id: 'compare-versions',
    spec: `compareVersions(a, b): return -1, 0 or 1 following Semantic Versioning 2.0.0 precedence. Inputs are valid versions without a leading "v". Build metadata (after "+") is ignored. Numeric parts may be larger than Number.MAX_SAFE_INTEGER.`,
    shown: [`eq(f('1.10.0', '1.9.0'), 1)`, `eq(f('1.0.0-alpha', '1.0.0'), -1)`, `eq(f('1.0.0+a', '1.0.0+b'), 0)`],
    hidden: [`eq(f('1.0.0-alpha', '1.0.0-alpha.1'), -1)`, `eq(f('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1)`, `eq(f('1.0.0-beta.11', '1.0.0-beta.2'), 1)`, `eq(f('1.0.0-rc.1', '1.0.0-rc.1'), 0)`, `eq(f('1.0.9007199254740993', '1.0.9007199254740992'), 1)`, `eq(f('1.0.0-a-b', '1.0.0-a'), 1)`, `eq(f('1.0.0-1', '1.0.0-a'), -1)`, `eq(f('1.0.0-B', '1.0.0-a'), -1)`, `eq(f('1.0.0+x-y', '1.0.0'), 0)`],
    reference: `export default (a, b) => { const P = (v) => { v = v.split('+')[0]; const i = v.indexOf('-'); return [(i < 0 ? v : v.slice(0, i)).split('.'), i < 0 ? null : v.slice(i + 1).split('.')]; }; const N = (x) => /^\\d+$/.test(x); const C = (x, y) => { if (N(x) && N(y)) { x = BigInt(x); y = BigInt(y); } else if (N(x)) return -1; else if (N(y)) return 1; return x < y ? -1 : x > y ? 1 : 0; }; const [A, p] = P(a), [B, q] = P(b); for (let i = 0; i < 3; i++) { const c = C(A[i], B[i]); if (c) return c; } if (!p || !q) return p ? -1 : q ? 1 : 0; for (let i = 0; i < Math.max(p.length, q.length); i++) { if (p[i] === undefined) return -1; if (q[i] === undefined) return 1; const c = C(p[i], q[i]); if (c) return c; } return 0; };`,
  },
  {
    id: 'parse-csv',
    spec: `parseCsv(text): an array of rows, each an array of strings. Fields are separated by commas and rows by \\n or \\r\\n. A field that starts with a double quote is quoted: it may contain commas, line breaks (kept exactly as written) and doubled quotes, which mean one quote. One line break at the very end does not add a row. An empty line elsewhere is a row with one empty field. Empty text gives []. A quoted field that is never closed throws, and so does any character other than a separator after a closing quote.`,
    shown: [`eq(f('a,b\\n1,2\\n'), [['a','b'],['1','2']])`, `eq(f('"x,y",z'), [['x,y','z']])`, `throws(() => f('"open'))`],
    hidden: [`eq(f('"a""b"'), [['a"b']])`, `eq(f('"l1\\r\\nl2",x\\r\\ny,z'), [['l1\\r\\nl2','x'],['y','z']])`, `eq(f(''), [])`, `eq(f('a,'), [['a','']])`, `eq(f('a\\n\\nb'), [['a'],[''],['b']])`, `eq(f('""'), [['']])`, `eq(f('a\\n\\n'), [['a'],['']])`, `throws(() => f('"a"b'))`, `eq(f(',\\n'), [['','']])`, `eq(f('a"b,c'), [['a"b','c']])`],
    reference: `export default (t) => { const R = []; let i = 0; if (!t) return R; for (;;) { const r = []; for (;;) { let v = ''; if (t[i] === '"') { i++; for (;;) { if (i >= t.length) throw new Error('open'); if (t[i] === '"') { if (t[i + 1] === '"') { v += '"'; i += 2; continue; } i++; break; } v += t[i++]; } if (i < t.length && t[i] !== ',' && t[i] !== '\\n' && !(t[i] === '\\r' && t[i + 1] === '\\n')) throw new Error('after'); } else while (i < t.length && t[i] !== ',' && t[i] !== '\\n' && !(t[i] === '\\r' && t[i + 1] === '\\n')) v += t[i++]; r.push(v); if (t[i] === ',') { i++; continue; } break; } R.push(r); if (i >= t.length) return R; i += t[i] === '\\r' ? 2 : 1; if (i >= t.length) return R; } };`,
  },
  {
    id: 'plan-steps',
    spec: `planSteps(deps): deps maps a step name to an array of the steps it needs first. Steps that appear only inside an array also count, and need nothing. Return every step once, each after everything it needs. Whenever more than one step is ready, take the one that sorts first by plain string comparison (<). If there is a cycle, throw an Error whose message contains "cycle". Do not change the input.`,
    shown: [`eq(f({ b: ['a'], c: ['a'] }), ['a', 'b', 'c'])`, `eq(f({ a: ['z'] }), ['z', 'a'])`, `throws(() => f({ a: ['b'], b: ['a'] }), 'cycle')`],
    hidden: [`eq(f({}), [])`, `eq(f({ a: ['c'], b: [] }), ['b', 'c', 'a'])`, `eq(f({ d: ['a'], b: ['d'], c: [] }), ['a', 'c', 'd', 'b'])`, `throws(() => f({ a: ['a'] }), 'cycle')`, `eq(f({ a: ['b', 'b'] }), ['b', 'a'])`, `eq(f({ a: [], B: [] }), ['B', 'a'])`, `eq(f({ constructor: ['toString'] }), ['toString', 'constructor'])`, `throws(() => f({ x: [], a: ['b'], b: ['c'], c: ['a'] }), 'cycle')`],
    reference: `export default (d) => { const m = new Map(); for (const [k, v] of Object.entries(d)) { m.set(k, new Set(v)); for (const x of v) if (!m.has(x)) m.set(x, new Set()); } const o = [], done = new Set(); while (o.length < m.size) { const r = [...m.keys()].filter((k) => !done.has(k) && [...m.get(k)].every((x) => done.has(x))).sort((a, b) => (a < b ? -1 : 1)); if (!r.length) throw new Error('cycle'); done.add(r[0]); o.push(r[0]); } return o; };`,
  },
  {
    id: 'redact-secrets',
    spec: `redact(value, names): return a deep copy of a JSON value in which every object property whose key equals one of names, ignoring case and ignoring "_" and "-" on both sides, has its value replaced by the string "[redacted]", whatever the value was. Look inside nested objects and arrays. Keep key order. Do not change the input.`,
    shown: [`eq(f({ apiKey: 'x', n: 1 }, ['api_key']), { apiKey: '[redacted]', n: 1 })`, `eq(f([{ a: { token: 't' } }], ['token']), [{ a: { token: '[redacted]' } }])`, `eq(f('token', ['token']), 'token')`],
    hidden: [`eq(f({ 'API-KEY': { deep: 1 } }, ['apiKey']), { 'API-KEY': '[redacted]' })`, `eq(f({ token: null, tokens: 5 }, ['token']), { token: '[redacted]', tokens: 5 })`, `eq(f(null, ['a']), null)`, `eq(f({ a: null, b: [null, 1] }, ['x']), { a: null, b: [null, 1] })`, `{ const i = { a: { token: 'k' } }; const o = f(i, ['token']); eq(i, { a: { token: 'k' } }); eq(o.a === i.a, false); }`, `eq(Object.keys(f({ z: 1, token: 2, a: 3 }, ['token'])), ['z', 'token', 'a'])`, `{ const o = f(JSON.parse('{"__proto__":{"token":"k"},"b":1}'), ['token']); eq(JSON.stringify(o), '{"__proto__":{"token":"[redacted]"},"b":1}'); }`],
    reference: `export default (v, n) => { const k = (s) => s.toLowerCase().replace(/[_-]/g, ''); const S = new Set(n.map(k)); const go = (x) => (Array.isArray(x) ? x.map(go) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([a, b]) => [a, S.has(k(a)) ? '[redacted]' : go(b)])) : x); return go(v); };`,
  },
  {
    id: 'spend-window',
    spec: `createLimiter(maxSpend, windowMs): return an object with trySpend(amount, nowMs). It returns true and records the spend if the total recorded in the window, plus amount, is at most maxSpend; otherwise it returns false and records nothing. A spend made at time t counts while nowMs - t < windowMs. Amounts are BigInts; an amount that is zero or negative throws. Calls always arrive in time order.`,
    shown: [`{ const l = f(10n, 1000); eq(l.trySpend(6n, 0), true); eq(l.trySpend(5n, 10), false); eq(l.trySpend(4n, 20), true); }`, `{ const l = f(5n, 100); eq(l.trySpend(5n, 0), true); eq(l.trySpend(5n, 100), true); }`, `throws(() => f(5n, 100).trySpend(0n, 0))`],
    hidden: [`{ const l = f(5n, 100); eq(l.trySpend(5n, 0), true); eq(l.trySpend(1n, 99), false); eq(l.trySpend(1n, 100), true); }`, `{ const l = f(10n, 100); l.trySpend(4n, 0); l.trySpend(4n, 50); eq(l.trySpend(4n, 100), true); eq(l.trySpend(4n, 149), false); eq(l.trySpend(4n, 150), true); }`, `throws(() => f(5n, 100).trySpend(-1n, 0))`, `{ const a = f(5n, 100), b = f(5n, 100); a.trySpend(5n, 0); eq(b.trySpend(5n, 0), true); }`, `eq(f(5n, 100).trySpend(6n, 0), false)`, `{ const l = f(3n, 10); eq(l.trySpend(9n, 0), false); eq(l.trySpend(3n, 1), true); }`],
    reference: `export default (max, w) => { let s = []; return { trySpend(a, n) { if (a <= 0n) throw new Error('bad'); s = s.filter(([t]) => n - t < w); if (s.reduce((x, [, y]) => x + y, 0n) + a > max) return false; s.push([n, a]); return true; } }; };`,
  },
];
