#!/usr/bin/env node
/**
 * src/harness-cli.ts — the standalone one-line `harness` binary (PRD 31).
 * Loads only commander + the verb registry; every verb lazy-imports the engine.
 */
import { Command } from 'commander';
import { registerHarnessVerbs } from './cli/commands/harness.js';

const program = new Command('harness').description('nim-harness: async, gated, resumable agent job API (one bash line).');
registerHarnessVerbs(program);
await program.parseAsync(process.argv);
