/**
 * src/guard/credentials.ts — host-side credential policy for nim-harness workers (PRD 31, A19).
 * Workers receive a minimal env allowlist; credential-named variables are never
 * forwarded, and their values are used to detect leaks in job output/files.
 */
import { isSecretField } from '../security/secrets.js';

const EXTRA_CREDENTIAL = /(api[_-]?key|access[_-]?key|credential|client[_-]?secret|auth)/i;
const BASE_ENV = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'SHELL', 'USER'];

/** Wider than isSecretField: also catches *_API_KEY, *_ACCESS_KEY, *CREDENTIAL*, *AUTH*. */
export function isCredentialName(name: string): boolean {
  return isSecretField(name) || EXTRA_CREDENTIAL.test(name);
}

/** Build a worker env: base allowlist + explicit passthrough, minus any credential-named var. */
export function scrubbedEnv(source: NodeJS.ProcessEnv, passthrough: string[], extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...BASE_ENV, ...passthrough]) {
    const value = source[name];
    if (value !== undefined && !isCredentialName(name)) env[name] = value;
  }
  return { ...env, ...extra };
}

/** Values of credential-named host vars long enough to be meaningful leak signals. */
export function credentialValues(source: NodeJS.ProcessEnv, minLength = 8): Array<{ name: string; value: string }> {
  return Object.entries(source)
    .filter(([name, value]) => value !== undefined && value.length >= minLength && isCredentialName(name))
    .map(([name, value]) => ({ name, value: value! }));
}

/** Content shapes that are secrets regardless of variable names. */
export const SECRET_SHAPES: Array<{ id: string; re: RegExp }> = [
  { id: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'private-key-pem', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |)PRIVATE KEY-----/ },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/ },
];
