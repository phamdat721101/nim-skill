# System Map: nim-harness

```json nim-deliver
{
  "featureId": "nim-harness",
  "taskType": "feature",
  "status": "Done",
  "input": {
    "entrypoint": "harness <verb> CLI | harnessd POST /v1/*",
    "payload": "BatchSpec/JobSpec JSON (src/jobs/schema.ts)"
  },
  "processing": {
    "apiHops": [
      "harnessd client -> local socket/HTTP or in-process engine",
      "scheduler -> isolation.prepare -> worker spawn",
      "commit gate -> git commit + receipt",
      "merge in integration worktree"
    ],
    "datastores": [
      ".nim/harness/batches/<b>/jobs/<j>/{state.json,events.jsonl,stdout.log,stderr.log}",
      ".nim/harness/receipts/*.json",
      "harness.knowledge root (episodes, provisional lessons)"
    ],
    "services": [
      "git (worktree, status, commit, merge)"
    ]
  },
  "output": {
    "state": "JobState status + receipt + merged integration branch",
    "transitions": [
      "QUEUED->RUNNING",
      "RUNNING->PASSED|FAILED|REFUSED|CANCELLED",
      "FAILED(dep)->BLOCKED",
      "RUNNING(dead pid)->QUEUED",
      "PASSED->COMMITTED|BLOCKED(gate)",
      "COMMITTED->MERGED",
      "RUNNING->PAUSED(budget)"
    ]
  },
  "seams": [
    {
      "id": "S1",
      "description": "CLI <-> harnessd transport (socket/HTTP, auth token)"
    },
    {
      "id": "S2",
      "description": "scheduler <-> job process group (timeout/kill)"
    },
    {
      "id": "S3",
      "description": "catalog state on disk (owner lock, resume)"
    },
    {
      "id": "S4",
      "description": "input boundary (DAG/spec validation)"
    },
    {
      "id": "S5",
      "description": "git mutation (gate commit, merge, rollback)"
    }
  ],
  "edgeProofs": [
    {
      "edgeId": "EDGE-01",
      "seamId": "S1",
      "command": "npx vitest run tests/harness-daemon.test.ts -t \"EDGE-01\"",
      "logMarker": "ECONNREFUSED",
      "sourceFiles": [
        "src/harnessd/client.ts"
      ]
    },
    {
      "edgeId": "EDGE-02",
      "seamId": "S2",
      "command": "npx vitest run tests/harness-worker.test.ts -t \"EDGE-02\"",
      "logMarker": "timedOut = true",
      "sourceFiles": [
        "src/jobs/worker.ts"
      ]
    },
    {
      "edgeId": "EDGE-03",
      "seamId": "S3",
      "command": "npx vitest run tests/harness-engine.test.ts -t \"resumes idempotently\"",
      "logMarker": "'requeued'",
      "sourceFiles": [
        "src/jobs/scheduler.ts"
      ]
    },
    {
      "edgeId": "EDGE-04",
      "seamId": "S4",
      "command": "npx vitest run tests/harness-schema.test.ts -t \"EDGE-04\"",
      "logMarker": "Dependency cycle",
      "sourceFiles": [
        "src/jobs/schema.ts"
      ]
    },
    {
      "edgeId": "EDGE-05",
      "seamId": "S5",
      "command": "npx vitest run tests/harness-engine.test.ts -t \"EDGE-05\"",
      "logMarker": "post-merge verification failed",
      "sourceFiles": [
        "src/jobs/merge.ts"
      ]
    }
  ]
}
```

## Input Flow

Describe the entrypoint and typed payload.

## Processing Pipeline

Declare APIs, data stores, and external services.

## Output State

Declare state transitions and failure states.
