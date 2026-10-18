/** Generate the published draft-07 contracts from the authoritative Zod schemas. */
import { writeFileSync } from 'node:fs';
import { z } from 'zod';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { knowledgeConfigSchema, proposalSchema, receiptSchema, storedRecordSchema } from '../src/knowledge/schema.js';
import { graphQuerySchema, hydrateRecordsSchema } from '../src/knowledge/graph.js';
import { recallLessonsSchema, learnSchema } from '../src/knowledge/learning.js';

export function jsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const d = schema._def;
  if (schema instanceof z.ZodOptional) return jsonSchema(schema.unwrap());
  if (schema instanceof z.ZodDefault) return { ...jsonSchema(schema.removeDefault()), default: schema._def.defaultValue() };
  if (schema instanceof z.ZodNullable) return { anyOf: [jsonSchema(schema.unwrap()), { type: 'null' }] };
  if (schema instanceof z.ZodLiteral) return { const: schema.value };
  if (schema instanceof z.ZodEnum) return { type: 'string', enum: schema.options };
  if (schema instanceof z.ZodString) {
    const out: Record<string, unknown> = { type: 'string' };
    for (const check of schema._def.checks) {
      if (check.kind === 'min') out.minLength = check.value;
      if (check.kind === 'max') out.maxLength = check.value;
      if (check.kind === 'regex') out.pattern = check.regex.source;
      if (check.kind === 'datetime') out.format = 'date-time';
    }
    return out;
  }
  if (schema instanceof z.ZodNumber) {
    const out: Record<string, unknown> = { type: schema.isInt ? 'integer' : 'number' };
    for (const check of schema._def.checks) {
      if (check.kind === 'min') out[check.inclusive ? 'minimum' : 'exclusiveMinimum'] = check.value;
      if (check.kind === 'max') out[check.inclusive ? 'maximum' : 'exclusiveMaximum'] = check.value;
    }
    return out;
  }
  if (schema instanceof z.ZodBoolean) return { type: 'boolean' };
  if (schema instanceof z.ZodArray) return { type: 'array', items: jsonSchema(schema.element), ...(schema._def.minLength ? { minItems: schema._def.minLength.value } : {}), ...(schema._def.maxLength ? { maxItems: schema._def.maxLength.value } : {}) };
  if (schema instanceof z.ZodTuple) return { type: 'array', items: schema.items.map(jsonSchema), minItems: schema.items.length, maxItems: schema.items.length, additionalItems: false };
  if (schema instanceof z.ZodRecord) return { type: 'object', propertyNames: jsonSchema(schema.keySchema), additionalProperties: jsonSchema(schema.valueSchema) };
  if (schema instanceof z.ZodObject) {
    const entries = Object.entries(schema.shape) as Array<[string, z.ZodTypeAny]>;
    return { type: 'object', properties: Object.fromEntries(entries.map(([key, value]) => [key, jsonSchema(value)])), required: entries.filter(([, value]) => !value.isOptional()).map(([key]) => key), additionalProperties: schema._def.unknownKeys !== 'strict' };
  }
  if (schema instanceof z.ZodDiscriminatedUnion || schema instanceof z.ZodUnion) return { oneOf: [...schema.options].map(jsonSchema) };
  throw new Error('Unsupported schema kind: ' + String(d.typeName));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const [name, schema] of [['knowledge-config', knowledgeConfigSchema], ['knowledge-proposal', proposalSchema], ['knowledge-record', storedRecordSchema], ['knowledge-receipt', receiptSchema], ['knowledge-graph-query', graphQuerySchema], ['knowledge-hydrate-records', hydrateRecordsSchema], ['knowledge-recall-lessons', recallLessonsSchema], ['knowledge-learn', learnSchema]] as const) {
    writeFileSync(new URL(`../schema/${name}.json`, import.meta.url), JSON.stringify({ $schema: 'http://json-schema.org/draft-07/schema#', title: name, ...jsonSchema(schema) }, null, 2) + '\n');
  }
}
