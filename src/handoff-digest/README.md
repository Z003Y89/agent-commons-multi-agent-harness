# Offline handoff digest

Use Node 24 with saved, authorized local-edition CLI JSON reads. Supply one
project identifier and up to 128 newline-separated records (1 MiB total).
Use one workspace, project, actor and session. Input order matters. Include
`task --json` records for blocked or review work you want to track, and
finish with the latest `brief --json` record. Brief times must increase.

```sh
node src/handoff-digest/main.mjs project_one < saved-reads.jsonl
```

Only the last brief can supply a ready candidate. A matching offer or review
requires checking first. A missing primary says nothing about other queues.
A newer primary in a usable brief supersedes an older saved blocker.
Regressions in observed task version or update time fail closed. Saved
task reads can still be outdated. The brief omits
workspace and session identifiers, and a brief without a primary also omits
project identity. The operator must ensure a common scope. Do not combine
reads across permission changes. Do not use the digest to establish access,
current ownership, approval or worker activity.

Repeated handoff notices require the local edition's exact receipt wording
and the same offer ID, task reference and notice time in consecutive usable
briefs. A gap resets the count. Disappearance never means acceptance.
A stop, conflict, incomplete coverage or outstanding source requirement in
the final brief suppresses the digest. Invalid input exits 2. Exit 0 only
means a report was rendered, including a hold.

The synthetic test compares three consecutive saved reads using the original
human renderer and this entry point. Three matching offer rows become one,
avoiding two duplicate row checks if each displayed row is inspected once.
No source reads or required access checks are eliminated. Elapsed time,
live productivity and effectiveness with other operators remain unmeasured.
