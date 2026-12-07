---
name: caveman-stacks
description: >
  Declare a whole agent system (Drives, computer pools, Rooms, Listeners, Apps,
  Workflows, Deployments) as files in Git and run it with `cvm stack`: plan
  against live state with a taint and spend proof, apply all or nothing, hold
  widening changes for a person, and roll back by revision.
---

# Caveman Agent Stacks

Infrastructure as code for agent systems. One `caveman.stack.v1` manifest (a
file, or a folder of files) declares the primitives a system uses and how
events flow between them. `cvm stack plan` diffs it against live state and
proves it safe before anything changes; `cvm stack apply` makes every change in
one transaction or none.

## 1. 30-second start

```sh
cvm stack export support --out ./stack   # graduate what you already built
cvm stack plan ./stack                   # diff + taint and spend proof, no side effects
cvm stack apply ./stack                  # all or nothing; writes caveman-lock.json
cvm stack status support                 # live conditions and pool demand
```

## 2. Layout

```text
stack/
  caveman.yaml              # schema: caveman.stack.v1, name, environment, policies
  drives/kb.yaml            # one file per resource; the file name is its key
  pools/triage.yaml
  rooms/triage.yaml
  listeners/urgent-tickets.yaml
  deployments/triager.yaml  # also apps/ and workflows/
```

Files are `.yaml`, `.json`, or `.md` with YAML frontmatter. Wire resources by
relative path (`target: ../rooms/triage.yaml`,
`warm_follow: ["room:../rooms/triage.yaml"]`); the CLI resolves each to a name
and refuses a path to the wrong kind. Schema:
`https://app.caveman.so/schemas/stack-manifest.schema.json`.

## 3. Commands

- `cvm stack plan [PATH] [--env ENV] [--prune] [--out plan.json]`: exits 4 when blocked.
- `cvm stack apply [PATH|plan.json] [--prune] [--propose] [--approve-widening]`
- `cvm stack approve NAME REVISION`, `cvm stack rollback NAME --to REVISION`
- `cvm stack status NAME` (exits 1 until Ready), `cvm stack list`, `cvm stack revisions NAME`
- `cvm stack pause NAME --reason TEXT`, `cvm stack resume NAME`
- `cvm stack export NAME [--drives a,b] [--rooms ...] [--deployments ...] [--out DIR]`

## 4. What a plan proves

- **Taint.** Everything reached from a `webhook`, `connector_poll`, `sse` or
  `kafka_bridge` listener is untrusted. A deployment it reaches must declare
  `tolerates: [untrusted]`, run on a pool with `taint_isolation: isolated` and
  `network: none`, write Drives only with `review: true`, and set write
  connectors to `after_untrusted: approve` or `deny`. A violation blocks the
  plan and prints the flow path and the field to change.
- **Spend.** Listener and deployment budgets add up; an event cycle multiplies
  them by `policies.max_event_hops`. Over `policies.max_budget_usd` blocks. A
  cycle without listener budgets and TTLs blocks.
- **Ownership.** One stack manages a resource. `external: true` references an
  existing one without claiming it.

## 5. Rules

- People start risk; machines stop it. A widening change (internet egress,
  larger or warmer pools, public Apps or new write scopes, new external
  listeners, unreviewed writes, higher budgets), any apply by an agent or
  service account, and `--propose` are held for a person, who approves in the
  Inbox or with `cvm stack approve`. Never pass `--approve-widening` for them:
  propose, then report the revision.
- A stack binds deployments; it does not deploy them. Run `cvm deploy` first.
- Removing a resource detaches it and keeps its data. `--prune` archives
  removed listeners, Apps and pools; Drives, Rooms and Workflows are never
  deleted.
- Commit `caveman-lock.json`. Apply refuses a stack that moved since your plan
  or lock: re-plan instead of forcing.
- `cvm stack pause` stops applies, approvals and rollbacks until `resume`; it
  does not stop running sessions.
- Manifests never hold secret values. Rollback re-applies an old manifest as a
  new revision; it does not rewind Drive data.
