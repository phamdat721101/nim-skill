/**
 * src/jobs/router.ts — deterministic task-complexity router (PRD 31 Router layer, Clay pattern).
 * No model call: an explicit `complexity` wins, otherwise a large input set
 * routes to the frontier tier. The worker receives NIM_MODEL_TIER / NIM_MODEL.
 */
import type { HarnessdConfig, JobSpec } from './schema.js';

export interface Route { tier: 'fast' | 'frontier'; model: string; reason: string }

export function routeJob(spec: JobSpec, cfg: Pick<HarnessdConfig, 'router'>): Route {
  const files = spec.inputs?.files.length ?? 0;
  const tier = spec.complexity === 'high' ? 'frontier' : spec.complexity === 'low' ? 'fast' : files >= cfg.router.highFileCount ? 'frontier' : 'fast';
  const reason = spec.complexity ? `complexity=${spec.complexity}` : `files=${files} (threshold ${cfg.router.highFileCount})`;
  return { tier, model: cfg.router.tiers[tier], reason };
}
