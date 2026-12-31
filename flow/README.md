# Idea to done flow

`.github/workflows/flow.yml` is the reusable workflow every Lucasia repository calls. It carries out CS-23 to CS-31 of the change standard:

- On a pull request it sets the `app:`, `area:`, `comp:` and `ver:` tags and names every missed step (ticket, branch, ready, auto merge, `Closes LV-n`, new copies).
- When a pull request closes it removes the branch and its transfer branch.
- Nightly it removes branches that hold nothing and lists those without a pull request.
- On a push to the default branch it gives every changed component its next `<component>-vX.Y.Z` tag.

Nothing blocks until the repository variable `FLOW_ENFORCE` is set:

| Value | Blocks |
| --- | --- |
| a UTC time, for example `2026-12-31T14:00:00Z` | pull requests opened from then on |
| `on` | every pull request, and a nightly sweep that finds stray branches |
| anything else, or unset | nothing |

A failed check stops a merge only where `flow / flow` is a required status check.

## Caller

```yaml
name: Flow
on:
  pull_request:
    types: [opened, edited, synchronize, reopened, ready_for_review, converted_to_draft, auto_merge_enabled, auto_merge_disabled, labeled, unlabeled, closed]
  push:
    branches: [main]
  schedule:
    - cron: '17 3 * * *'
permissions:
  contents: write
  issues: write
  pull-requests: write
concurrency:
  # A close is never dropped by a later label event, nor a tag run by the nightly sweep.
  group: flow-${{ github.event_name }}-${{ github.event.action == 'closed' }}-${{ github.event.pull_request.number || github.ref }}
jobs:
  flow:
    uses: luca-sia/.github/.github/workflows/flow.yml@<commit>
    with:
      flow-ref: <commit>
```

## `.github/flow.json`

All keys are optional.

| Key | Meaning | Default |
| --- | --- | --- |
| `apps` | `[{ "prefix": "apps/web/", "app": "ls-mk" }]`, first match wins | none |
| `defaultApp` | app tag of every other path | `ls-app` |
| `components` | folders whose children are components | `apps`, `packages` |
| `modulesFile` | a module list, as lucaversia's `config/release/modules.json`, used instead of folders | none |
| `baselines` | first version of a component that has no tag | `0.1.0` |
| `exemptBranches` | generated branches that need no ticket | none |
| `keepBranches` | more branches never removed | long lived names |
| `queueLabels` | labels that stand in for auto merge, for example `merge-train` | none |
| `warnOnly` | steps that are named but never fail the check: `auto-merge` (where a review gate turns it on after approval), `closes` (the `Closes LV-n` line) | none |

The settings of a pull request check are read from its base. The check looks at the form of the ticket id only, not at the ticket on the board. Version tags need squash merges, whose subject ends `(#N)`.

`dependabot[bot]` and `renovate[bot]` are exempt. `keepBranches` adds names or `prefix/*` patterns that are never removed. Long lived names such as `develop`, `staging` and `archive/*` are kept already. A transfer branch is removed only when merging it into its pull request would change nothing. `exemptBranches` names a repository's own generated branches, for example `bot/translations-*`, that have no ticket. A `keep-branch` label on any closed pull request of the same commit keeps the branch.

Labels people set: `semver:minor`, `semver:major`, `do-not-merge` (holds), `keep-branch` (keeps the branch after close), `keep-copy` (allows one explained copy).

A repository that already tags its own versions does not call this on push.

A repository with `modulesFile` gets module labels but no version tags from this flow, it releases its modules itself.
