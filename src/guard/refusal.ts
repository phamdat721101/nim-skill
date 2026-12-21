/**
 * src/guard/refusal.ts — deterministic post-step refusal classifier (PRD 31, deepsec pattern).
 * Regex table over the tail of agent-kind job output. A match only counts as a
 * refusal when the step also produced no changes (a refusal that still edited
 * files is a normal job for the commit gate to judge).
 */
export interface RefusalVerdict { detected: boolean; pattern?: string }

const REFUSAL_PATTERNS: Array<{ id: string; re: RegExp }> = [
  { id: 'cannot-help', re: /\bI(?:'m| am)? (?:can(?:no|')t|cannot|won'?t|will not) (?:help|assist|comply|do that|complete (?:this|that))/i },
  { id: 'unable-to', re: /\bI(?:'m| am) (?:unable|not able) to (?:help|assist|comply|complete|do)/i },
  { id: 'as-an-ai', re: /\bAs an AI(?: language model)?\b/i },
  { id: 'policy', re: /\b(?:against|violates?) (?:my|the|our) (?:usage |content )?polic(?:y|ies)\b/i },
  { id: 'declined', re: /\bI (?:must|have to) (?:decline|refuse)\b/i },
];

export function classifyRefusal(tail: string[], changedFileCount: number): RefusalVerdict {
  if (changedFileCount > 0) return { detected: false };
  const text = tail.join('\n');
  const hit = REFUSAL_PATTERNS.find((p) => p.re.test(text));
  return hit ? { detected: true, pattern: hit.id } : { detected: false };
}
