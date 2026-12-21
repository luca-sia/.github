# Shared CI change plan

`change-plan.yml` is the reusable workflow every Lucasia repository calls with its own `.github/ci-map.json`. It turns the changed paths of a pull request into the exact jobs, matrices, pages and messages that need a runner. Push to main, manual runs and the nightly schedule ask for full validation.

The plan module follows the Versimo last, current and next rule in `versions.json`:

- `last` is the previous module, kept for rollback.
- `current` is the module the workflow runs.
- `next` is the candidate being tested before it becomes `current`.

A caller pins the workflow by commit and passes the same commit as `plan-ref`:

```yaml
jobs:
  plan:
    uses: luca-sia/.github/.github/workflows/change-plan.yml@<commit> # v1.0.0
    with:
      map: .github/ci-map.json
      plan-ref: <commit>
```

The plan output has `full`, `owners`, `jobs`, `matrices`, `pages`, `messages` and the repository outputs named in the map. A map output cannot replace `plan`, `full`, `changed`, `owners`, `jobs`, `matrices`, `pages` or `messages`. A diff that cannot be read always means full validation.

A caller can gate a job or step on a selected job id without a map output:

```yaml
if: contains(fromJSON(needs.plan.outputs.jobs), 'x')
```

A job that the plan did not select is skipped before it asks for a runner, and the repository verdict job treats a skipped job as passed.
