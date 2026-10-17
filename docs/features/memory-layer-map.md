# Memory layer System Map

The user approved implementation of the reviewed file-backed memory plan.
Each edge runs a real assertion against filesystem state, typed runtime output,
or process behavior. Source marker presence alone is not treated as proof.

```json nim-deliver
{
  "featureId": "memory-layer",
  "taskType": "feature",
  "status": "Done",
  "input": {
    "entrypoint": "nim-skill memory ingest / createKnowledgeHelper",
    "payload": "Normalized sources and KnowledgeProposal v1"
  },
  "processing": {
    "apiHops": [
      "Host SourceAdapter (opt-in)",
      "Host research/embedding adapters (opt-in)"
    ],
    "datastores": [
      ".nim-memory/transactions",
      ".nim-memory/proposals",
      "derived wiki/skills/index"
    ],
    "services": [
      "schema/citation/coverage validator",
      "atomic file writer",
      "BM25/context/lifecycle helpers"
    ]
  },
  "output": {
    "state": "Committed cited knowledge and bounded task context",
    "transitions": [
      "raw -> normalized -> proposed",
      "proposed -> validated -> committed",
      "provisional/draft -> explicitly approved -> active",
      "active -> superseded/retracted",
      "committed snapshot -> bounded retrieval -> task outcome -> consolidation"
    ]
  },
  "seams": [
    {
      "id": "transport",
      "description": "Explicit host source acquisition boundary"
    },
    {
      "id": "timeout",
      "description": "Abortable host adapter deadline"
    },
    {
      "id": "state",
      "description": "Revision and writer-lock boundary"
    },
    {
      "id": "boundary",
      "description": "Input schema, credential, citation and coverage validation"
    },
    {
      "id": "publication",
      "description": "Staging-to-committed directory publication"
    }
  ],
  "edgeProofs": [
    {
      "edgeId": "EDGE-01",
      "seamId": "transport",
      "command": "node node_modules/vitest/vitest.mjs run tests/knowledge-ingest.test.ts -t EDGE-01",
      "logMarker": "memory:transport",
      "sourceFiles": [
        "src/knowledge/schema.ts"
      ]
    },
    {
      "edgeId": "EDGE-02",
      "seamId": "timeout",
      "command": "node node_modules/vitest/vitest.mjs run tests/knowledge-ingest.test.ts -t EDGE-02",
      "logMarker": "memory:timeout",
      "sourceFiles": [
        "src/knowledge/schema.ts"
      ]
    },
    {
      "edgeId": "EDGE-03",
      "seamId": "state",
      "command": "node node_modules/vitest/vitest.mjs run tests/e2e/knowledge-cli.test.ts -t EDGE-03",
      "logMarker": "memory:state",
      "sourceFiles": [
        "src/knowledge/schema.ts"
      ]
    },
    {
      "edgeId": "EDGE-04",
      "seamId": "boundary",
      "command": "node node_modules/vitest/vitest.mjs run tests/knowledge-ingest.test.ts -t 'rejects malformed'",
      "logMarker": "memory:boundary",
      "sourceFiles": [
        "src/knowledge/cli.ts"
      ]
    },
    {
      "edgeId": "EDGE-05",
      "seamId": "publication",
      "command": "node node_modules/vitest/vitest.mjs run tests/e2e/knowledge-cli.test.ts -t EDGE-05",
      "logMarker": "memory:publication",
      "sourceFiles": [
        "src/knowledge/schema.ts"
      ]
    }
  ]
}
```
