import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { jsonSchema } from '../scripts/generate-knowledge-schema.js';
import { knowledgeConfigSchema, proposalSchema, receiptSchema, storedRecordSchema } from '../src/knowledge/schema.js';
import { graphQuerySchema, hydrateRecordsSchema } from '../src/knowledge/graph.js';
import { learnSchema, recallLessonsSchema } from '../src/knowledge/learning.js';

describe('published memory wire schemas', () => {
  it('keeps proposed and committed record contracts synchronized with the Zod gates', () => {
    for (const [name, schema] of [['knowledge-config', knowledgeConfigSchema], ['knowledge-proposal', proposalSchema], ['knowledge-record', storedRecordSchema], ['knowledge-receipt', receiptSchema], ['knowledge-graph-query', graphQuerySchema], ['knowledge-hydrate-records', hydrateRecordsSchema], ['knowledge-learn', learnSchema], ['knowledge-recall-lessons', recallLessonsSchema]] as const) {
      const file = JSON.parse(readFileSync(`schema/${name}.json`, 'utf8'));
      expect(file).toEqual({ $schema: 'http://json-schema.org/draft-07/schema#', title: name, ...jsonSchema(schema) });
    }
  });
});
