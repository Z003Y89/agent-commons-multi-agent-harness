# Offline first-result timing

On Node 24 run `node --test test/evaluation/first-result.test.mjs`.
Import `firstResults` from `first-result.ts` with a predeclared Trial array
and a complete replacement array of adjudicated Fact records. Results
follow plan order. Use opaque project IDs. A return fact takes the data
field of a successful next-ready JSON response. A queue observation cannot
establish admission, review, completion, worker activity or authority.

The custodian must independently authenticate admissions, reveal only
redacted metadata, verify distinct roles and bind every receipt to its exact
project, task, immutable subject, policy and admission. Use canonical IDs
and safe integer milliseconds on a common trusted clock. Predeclare one
target class per task. A reviewer must verify the exact artifact, runtime
effect or published reference against the agreed quality checks and retain
its evidence. A successful build does not imply publication. Withdrawn or
superseded results require a corrected full snapshot. A held decision may
be useful but cannot establish a verified release.

Use one snapshot across arms, up to 256 trials and 10,000 facts.
Repeated delivery of the same metric fields is idempotent. Changed
receipt bindings, reused proof IDs and duplicate project tasks fail
closed. Replace previous reports. Never sum reruns. The pure reducer
cannot detect renamed receipts, missing events or fabricated identities.

## Interpretation

Observe [admittedAt, cutoff). Stop at the earliest independent verification.
Report elapsed wall time, including review and waits. Without a result,
retain exposure through cutoff and mark censored. Missing admission
prevents measurement. Partial histories yield unknown timing and counts.

The observer attests dependency intervals only for documented external
blocks on the required path, with an independent dependency record and
clearance timestamp or explicit still-open status. Missing clearance
history means partial coverage. Merge overlaps and clip at the endpoint.
Time outside these waits includes ordinary delays and review. It cannot
be interpreted as working time or compute. Do not deduct waits from the
primary outcome or convert them into penalties.

Count observed empty next-ready reads outside documented waits, at most
once per millisecond. Repeats are consecutive empty observations after
the first, reset by available work or a dependency. Reads during a wait
are counted separately. Pulses supply no duration or credit. An empty
read is neither proof of inactivity nor evidence that all queues are empty.
