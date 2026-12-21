/**
 * src/jobs/prefilter.ts — deterministic static pre-filter before LLM fan-out (PRD 31, deepsec pattern).
 * A plugin is JSON: { id, include: globs, exclude?: globs, patterns: regex[], maxFileBytes? }.
 * Candidate files = tracked files matching include, not exclude, whose content
 * matches any pattern. Groups of candidates become jobs from a template.
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { matchesGlob } from '../lessons/match.js';
import { git } from './git.js';
import { HarnessError, parseJobSpec, type JobSpec } from './schema.js';

export const prefilterPluginSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/),
  include: z.array(z.string().min(1)).min(1),
  exclude: z.array(z.string().min(1)).default([]),
  patterns: z.array(z.string().min(1)).min(1).max(50),
  maxFileBytes: z.number().int().positive().default(1_000_000),
}).strict();
export type PrefilterPlugin = z.output<typeof prefilterPluginSchema>;

export function loadPlugin(root: string, rel: string): PrefilterPlugin {
  const file = resolve(root, rel);
  if (!existsSync(file)) throw new HarnessError('NOT_FOUND', `Prefilter plugin not found: ${rel}`);
  const r = prefilterPluginSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  if (!r.success) throw new HarnessError('INVALID_INPUT', `Invalid prefilter plugin ${rel}: ${r.error.issues[0]?.message}`);
  for (const p of r.data.patterns) { try { new RegExp(p); } catch { throw new HarnessError('INVALID_INPUT', `Invalid regex in ${rel}: ${p}`); } }
  return r.data;
}

/** Candidate files across all plugins (sorted, de-duplicated). */
export function scanCandidates(root: string, plugins: PrefilterPlugin[]): string[] {
  const tracked = git(root, ['ls-files', '-z']).split('\0').filter(Boolean);
  const hits = new Set<string>();
  for (const plugin of plugins) {
    const res = plugin.patterns.map((p) => new RegExp(p));
    for (const file of tracked) {
      if (!plugin.include.some((g) => matchesGlob(file, g)) || plugin.exclude.some((g) => matchesGlob(file, g))) continue;
      const abs = resolve(root, file);
      if (!existsSync(abs) || statSync(abs).size > plugin.maxFileBytes) continue;
      const text = readFileSync(abs, 'utf8');
      if (res.some((re) => re.test(text))) hits.add(file);
    }
  }
  return [...hits].sort();
}

/** Expand candidates into job specs: one job per group of `groupSize` files. */
export function fanOut(candidates: string[], template: Record<string, unknown>, groupSize: number): JobSpec[] {
  const jobs: JobSpec[] = [];
  for (let i = 0; i < candidates.length; i += groupSize) {
    const files = candidates.slice(i, i + groupSize);
    const { id: _ignored, ...rest } = template;
    jobs.push(parseJobSpec({ ...rest, inputs: { files } }));
  }
  return jobs;
}
