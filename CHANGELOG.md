# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added

- **Per-job `fresh_session`: a new agent session for every run.** An isolated
  job keeps one OpenClaw session across all runs, so a job that runs more often
  than the Gateway's idle reset never starts over and its session grows until
  it overflows. With `fresh_session: true` each run uses
  `agent:<agent>:scheduler:<job_id>:run:<run_id>`; retries and crash replays of
  a run keep that run's session. Earlier sessions are never deleted or reset by
  the scheduler, so background work can still report to them. Off by default,
  and refused for main, shell, watchdog and handoff v4 jobs and together with
  `preferred_session_key`. See UPGRADING.md for the rollback note.

- **Per-job `payload_tools` tool grants, updatable in place.** Jobs may
  declare the tool names their agent turn requires; `jobs update` modifies
  the grant without deleting and re-adding the job. The grant is
  declarative: the prompt notes it and the agent reports missing tools, as
  the gateway chat-completions contract carries no per-request tool list.
  See UPGRADING.md for the rollback note.

- **Silent replies: a job that ends with the `NO_REPLY` control token
  announces nothing.** OpenClaw treats a final reply of only `NO_REPLY` as
  authored silence and delivers nothing, but the chat-completions lane the
  scheduler dispatches through resolves reply text verbatim, so the token
  reached channels as literal text: on 2026-12-19 a CI watcher's pending tick
  posted "…Checks still pending… NO_REPLY" to its group. The scheduler now
  honors the token at delivery assembly: an announce whose delivered body is
  only the token (trimmed, upper-cased — the gateway's exact
  `isSilentReplyText` rule) is skipped like any other skipped delivery, and
  the log line `Silent reply (NO_REPLY): no delivery for <job>` records it.
  Prose with a token appended, a report that mentions the token, empty
  replies, and the gateway's empty-reply notice all deliver exactly as
  before, matching the gateway's classification. A failed or errored run is
  never silenced, so a broken job stays visible. The raw reply is checked
  before `delivery_from` (a silent run logs no missing-marker warning) and a
  marker-selected token-only report is silent too; a successful announce
  whose `deliveryOverride` resolves to only the token (shell `delivery_from`
  included) is silent as well. Shell jobs are silent when the raw command
  output is only the token — checked before attachment-marker stripping —
  and the suppression is revoked if post-run verification or credential
  cleanup later fails the job, so the failure notification still goes out. A
  cancel during verification keeps its own skip.

### Fixed

- **Delivery summarizer no longer truncates at a fixed 300-token output
  cap.** The summary chat completion sent `max_tokens: 300`, so any
  summary longer than 300 output tokens ended with `stop_reason=length`
  and the channel posted a mid-sentence cut plus the "reply is incomplete"
  notice.
  The cap is removed: the routed model's own output limit applies, and the
  existing 30s timeout still bounds a slow model (fail-open to raw content
  on abort, as before). The prompt, input truncation, model routing, and
  loopback guard are unchanged.

## [0.6.13] -- 2026-11-25

### Added

- **Per-job `delivery_from` marker: deliver an agent's report without the
  step narration ahead of it.** An isolated agent job's text is every reply
  payload of the run joined with a blank line (the gateway's
  `/v1/chat/completions` final text), so narration the model writes between
  tool calls was delivered first: on 2026-11-13/14 the AILY daily status
  delivery began with 177 characters ("Fetching git + GitHub state.", "All
  data in. Updating checkpoint, then sending ...") before its
  `**AILY daily status**` heading, even with a prompt line telling the model
  not to narrate. The scheduler cannot tell a payload boundary from a
  paragraph break, so the new optional job field names the report's first
  line instead. When a line starts with the marker (after optional leading
  whitespace), only the text from the last such line to the end is
  delivered; a marker later in a line does not count. When no line matches,
  the full text is delivered and one `delivery_from marker not found ...
  delivering the full text` warning is logged, so a delivery is never dropped
  or cut short because of the marker. An unset (`NULL`) field delivers
  exactly what it did before. The marker is applied to announce and
  announce-always deliveries before `delivery_summary`, so a summary is made
  from the report only, and below the `Job soft-failed` / `Shell job failed`
  headers, which are kept. Shell jobs apply it to their announced output.
  Evidence hashes and child trigger conditions use the full text. The run
  keeps its normal summary and writes the original reply as an `agent-output`
  artifact when summarization replaces it or marker selection omits text
  outside the stored summary. `jobs add`, `jobs update` and `jobs validate` accept the
  field (one line, 1 to 200 characters, no control characters; `null`
  clears it), `jobs get` and `jobs list --json` show it, and `schema jobs`
  describes it. Handoff v4 jobs reject it with
  `HANDOFF_V4_DELIVERY_FROM_UNSUPPORTED` and the dispatcher ignores it for
  them, because like `delivery_summary` it is outside the v4 artifact binding
  contract. Existing installs get the nullable `jobs.delivery_from` column
  from the consolidation migration on the next start; the schema version
  stays 31, so an older release can still open the database.

### Fixed

- **Preserve approvals when upgrading existing jobs.** A migrated unset
  marker keeps the original approval binding. Changing the marker
  invalidates approval for the previous delivery rules. (#96)
- **Finish dispatch with a verified `done` call.** Dispatch prompts make
  `done` the final tool call. An interrupted worker whose report is complete
  and verified records completion without redoing the work. (#98)

### Changed

- Removed the automatic repository mirror workflow and its manual shadow.

## [0.6.12] -- 2026-11-13

### Fixed

- **Provider-aborted dispatch sessions are classified `interrupted`, not `stalled` (PR #84, 5b9faa6).** During the 2026-06-27 kebab-rtx6000/qwen3.6-27b provider outage, in-flight model requests were aborted fleet-wide; surviving worker transcripts end with a successful tool write, then an assistant entry `content=[] / stopReason="aborted" / errorMessage="Request was aborted"` plus an `openclaw:prompt-error` custom entry. `dispatch/watcher.mjs` `entryHasTurnAborted()` only recognized `type===turn_aborted` and user-role `<turn_aborted>` markers, so those sessions skipped the turn-abort path and fell through to the stall path (stalled/error instead of interrupted/redispatchable). The watcher now recognizes the provider-abort signature via `entryHasProviderAbort()` and routes such sessions to the interrupt path.

### Changed

- **Release line = 0.6.11 version-guard line + origin/main.** Branch `release/0.6.12` merges origin/main (PR #84) into the 0.6.11 CLI/daemon version-guard line (PR #83 commits); guard behavior unchanged.

## [0.6.11] -- 2026-10-18

### Changed

- **Version guard is enabled by default for every install layout, including
  git-clone.** The 0.6.10 path heuristic disabled the guard for every
  non-`node_modules` install, which silently excluded the documented
  git-clone production layouts (README "Upgrading"). The guard now runs
  everywhere except in-memory test DBs and processes that set
  `SCHEDULER_VERSION_GUARD_DEV` (any value) - the explicit opt-out for
  development and test checkouts. `SCHEDULER_VERSION_GUARD_FORCE` is a
  no-op alias of the new default (enabled) behavior, kept so existing
  docs and tests keep working.

### Fixed

- **The daemon publishes its version only after acquiring the dispatcher
  lease, and removes the record on shutdown.** 0.6.10 wrote
  `daemon-version.json` at startup, before `dispatcherRuntime.start()`; a
  newly upgraded dispatcher that lost the lease to the old one published a
  false-match record and then exited. The write now happens after the
  lease is acquired. Each tick renews ownership before refreshing the
  record and again after awaited Gateway health I/O, before materializing
  schedules. Shutdown
  (SIGTERM/SIGINT) or a fatal startup error removes the record only if this
  process published it (checked against the recorded PID), so a stopped
  daemon reads as "unknown" (stopped) and a lease loser never deletes the
  live daemon's record.
- **Stale daemon version records expire.** A record older than 2 minutes
  (the refresh interval is 1 minute), or a record whose PID is provably
  dead, is treated as "daemon stopped / unknown" (warning), never as a
  match or a hard mismatch. This covers the upgrade-while-stopped case:
  the CLI no longer hard-fails against a record left behind by a stopped
  daemon.
- **The version record is written atomically.** The daemon now writes a
  temp file in the same directory and renames it over the record, so a
  concurrent CLI reader sees either the complete old or the complete new
  JSON - never a truncated file that 0.6.10 parsed as "unknown" and let
  through.
- **The record carries the daemon install path.** `package_path` names the
  daemon copy's directory, so a mismatch error identifies both installs
  ("CLI ... vs daemon ... (recorded at ...; daemon install ...)") instead
  of telling the operator to upgrade "the other install" without naming it.
- **Mismatch remediation is platform-appropriate.** The restart
  instruction now branches on `process.platform`: `launchctl kickstart -k
  gui/$(id -u)/ai.openclaw.scheduler` on macOS, `systemctl --user restart
  openclaw-scheduler` on Linux, neutral wording elsewhere. The unknown-
  record branch uses the same instruction.
- **`doctor --deep --no-version-guard` (any flag order) initializes the
  database.** `commandRequiresDb` no longer returns false for doctor with
  `--no-version-guard`; the guard-skip is reported in the output
  (`version_guard.skipped`) without skipping `initDb()`.
- **The daemon reports observed unversioned dispatches.** `enqueue` now stamps
  its own version (`clientVersion`) into the labels ledger row it writes.
  The daemon scans the ledger each tick and logs an ERROR line (to the
  scheduler log, once per label per daemon lifetime) naming its version
  and the label for a running/awaiting-spawn row without a client stamp.
  This is a diagnostic after dispatch, not an enforcement boundary: old
  clients call Gateway directly and can still enqueue. A short-lived row
  may finish between scans. Before relying on the guard, a rollout must
  replace every CLI entrypoint with the matching version, including global
  installs and configured dispatch wrappers. Cross-version rejection of
  arbitrary legacy clients requires enforcement on their Gateway path.
- **Guard home paths are validated.** `SCHEDULER_HOME` /
  `OPENCLAW_SCHEDULER_HOME` must be absolute; the resolved
  `daemon-version.json` path must stay inside the home (rejects `../`
  traversal and relative values). An invalid value makes the guard a no-op
  instead of touching an unexpected file.

### Added

- **Long delivery bodies are summarized by default (explicit `none` opt-out).**
  `delivery_summary` now defaults to `llm` for non-handoff-v4 jobs that never
  set the field, so long announce bodies are summarized out of the box. The
  default lives at write time (`jobs add` stores `llm`), not as a DB migration:
  pre-existing rows that stored `none` under the old default keep it, and a
  stored `none` is always the explicit opt-out. Handoff v4 jobs always store
  `none` — summarization is outside the v4 artifact binding contract — and the
  `HANDOFF_V4_DELIVERY_SUMMARY_UNSUPPORTED` gate now fires only when the caller
  explicitly sets `llm` (raw input presence), so a v4 create/update that never
  mentions the field is unaffected. The fail-open contract is unchanged: a
  failed or timed-out model call delivers the raw body, nothing is dropped, and
  `skipDelivery` still short-circuits. No schema change.

- **Opt-in LLM summarization of long delivery bodies.** A new `delivery_summary`
  job field (`none` | `llm`; since the v32 default-flip entry above, `llm` is
  the default for non-v4 jobs that never set it) asks the OpenClaw gateway to
  summarize a job's output into 2-4 plain-English sentences before it is posted
  to the channel. Only bodies longer than ~400 characters are summarized; short
  output is delivered verbatim. The summary uses the gateway's existing
  chat-completions endpoint and the job's agent routing model, so no extra API
  key or config is required. It is fail-open: if the model call fails, times
  out (30s bound), or returns nothing usable, the original output is delivered
  instead and the delivery is never dropped. The full raw output is always
  retained in the run record, and the outbox row records which path produced
  the posted body in `summary_source` (`llm` or `raw-fallback`). Schema bumped
  to v31 (`jobs.delivery_summary`, `delivery_outbox.summary_source`). `jobs
  add`/`update` accept the new field.

- **Completion-delivery safety net for `done` labels whose watcher was lost
  (`dispatch/completion-safety-net.mjs`).** The one-shot delivery watcher job
  (`<brand>-deliver:<label>`, `delete_after_run` + `ttl_hours: 48`) was the
  only path that delivered a dispatch completion: if it was deleted, expired,
  or lost on a scheduler/gateway restart, a `done` label with
  `completionDeliveredAt` still null was never delivered and its
  `completion_debts` row stayed open forever (2 stale open debts from
  2026-08-26, plus the 2026-10-23 `watcher-abort-stall-fix` incident that had
  to be delivered manually). The new periodic script (mirrors
  `529-recovery.mjs`, registered the same way: `*/10 * * * *` shell job,
  `alert-gate.sh` wrapper on this host) scans `labels.json` for `done` labels
  with a recorded delivery target and no `completionDeliveredAt`, skips labels
  with a live watcher run, re-derives the completion from the transcript with
  the same conservative logic as `result` (only a clean terminal assistant
  reply or the recorded structured completion counts -- never a fabricated
  one), re-enqueues through the durable outbox (the
  `dispatch-completion:<scope>:<routeHash>` idempotency key makes repeated
  runs a no-op dedupe). Debt stays pending until every outbox part is confirmed
  delivered; only then does recovery stamp `completionDeliveredAt` under the
  labels lock against the original completion scope. Labels are bounded by a 48h
  age window (overridable via `COMPLETION_SAFETY_NET_MAX_AGE_MS`), a
  per-completion-scope retry cap of 3, and a 5-minute minimum between attempts.

### Fixed

- **Dispatcher no longer stalls past its lease on a large dispatch history.**
  `getDispatchBacklogCount` counted a job's active dispatches through
  `idx_dispatch_queue_job (job_id)` and read every historical row of the job
  to test `status`, and `job_dispatch_queue` was never pruned. On one
  production host the table held 225,000 `done` rows (41,164 for a single
  every-2-minutes job), the count took 4.7 s with a cold cache, and a 121 s
  stall inside that statement outlived the 30 s dispatcher lease, so the
  daemon exited on "Dispatcher lease lost" about 40 times a day. Two changes:
  - New partial covering index `idx_dispatch_queue_job_active` on
    `job_dispatch_queue(job_id, status) WHERE status IN ('pending', 'claimed',
    'awaiting_approval')`. It serves the backlog count, the dispatch-family
    reaper guard, the cancel update and the active-dispatch `NOT EXISTS`
    checks in job pruning; the backlog count now takes under 1 ms on that
    host's data. Net-new installs get it from `schema.sql`; existing installs
    get it from the consolidation migration on the next start, which now
    requires it, checks its columns and `WHERE` clause, and rebuilds a
    same-named index with another definition. The schema version stays 31,
    so an older release can still open the database. A database where the
    index was created by hand with this exact definition is left unchanged.
  - The hourly prune pass deletes terminal (`done`, `failed`, `cancelled`)
    dispatch rows processed more than `SCHEDULER_DISPATCH_RETENTION_DAYS`
    (default 14, range 1 to 3650) days ago, using `created_at` for rows never
    processed. It runs at most 25 batches of 2,000 rows per pass and yields to
    the event loop between batches (about 80 ms per batch on a synthetic
    300,000-row table); batches advance a cursor past candidates already
    examined, so a row kept by a protection predicate is examined at most
    once per pass. It never deletes a row bound to a handoff v4
    artifact, a row still referenced by a run that has not finished (or is
    `recovery_blocked`), a row referenced by a pending, approved or
    dispatching approval, or the scheduled occurrence its job is still due
    on (a one-shot at occurrence stops being due once the job's `last_run_at`
    has caught up to its `schedule_at`, matching `getDueAtJobs`). Passes that
    delete rows log `Pruned N terminal dispatch queue row(s)`. Deleting a
    row also clears the `dispatch_queue_id` references in `runs` and
    `approvals` in the same transaction, which upgraded databases need (their
    reference columns predate the `ON DELETE SET NULL` foreign keys).

- **Handoff v4 jobs reject `delivery_summary=llm` (contract gap).** The
  `delivery_summary` field was writable on handoff v4 jobs but absent from the
  v4 bound-field contract (`HANDOFF_V4_BOUND_FIELDS` /
  `schedulerJobExecutionProjection`), so a plain update could enable model
  processing and change the delivered output without replacing the immutable
  artifact while artifact validation still succeeded. Rather than bind the
  field (which would invalidate every existing v4 artifact and force a full
  re-attestation), the safer choice is to reject opting v4 jobs into LLM
  summarization with `HANDOFF_V4_DELIVERY_SUMMARY_UNSUPPORTED` until the v4
  contract carries the field. A create with `llm` or an explicit update to
  `llm` is refused; the field otherwise keeps its current value.

- **Summarized long isolated-agent replies now persist a complete copy.**
  When an isolated agent job replies with a body longer than 5000 characters
  and `delivery_summary=llm` replaces the delivery body with the summary, the
  full raw response is offloaded to a run artifact (`agent-output`) before the
  replacement, with its path, sha256, and byte count recorded in the run's
  `context_summary.agent_delivery`. Previously the run record only kept the
  5000-char `runs.summary` truncation plus hashes, so the outbox summary would
  have been the only surviving copy.

- **Summary requests are skipped when no delivery will be posted.** A
  successful shell/agent job in announce mode sets `skipDelivery` (only errors
  announce); the LLM summary is now only requested when a delivery will
  actually post, so long output no longer incurs a model request and up to the
  30s finalization delay for nothing.

- **Gateway token path for delivery summaries follows the credential-root
  allowlist.** The summarizer now resolves the gateway token through
  `resolveGatewayTokenPath()` (honoring `OPENCLAW_GATEWAY_TOKEN_PATH` with the
  no-symlink / allowed-root checks) instead of reading a hard-coded path, so a
  symlink can no longer point the Authorization header at an arbitrary file.

- **Consolidation migration adds `summary_source` to the fallback outbox
  table.** Databases that predate `delivery_outbox` skip the
  `ALTER TABLE ... ADD COLUMN summary_source` (table absent) and get the table
  from the fallback `CREATE TABLE`, which now includes `summary_source TEXT
  DEFAULT NULL` so delivery INSERTs succeed even with summarization disabled.

## [0.6.10] -- 2026-10-18

### Added

- **CLI/daemon version guard: a split deploy can no longer hide.** On the
  2026-10-10 deploy of 0.6.9, only the launchd service copy was updated on
  mac-mini and rh-bot; the global CLI copy stayed at 0.6.7. Because `enqueue`
  builds the completion template from the CLI copy, every dispatch for 8 days
  rendered with the old template and nobody noticed until a notification
  arrived unreadable. The dispatcher now writes its own version (plus a
  startup timestamp) to `$SCHEDULER_HOME/daemon-version.json` at startup and
  refreshes it every minute (immediately if the file is missing). Every CLI
  command that talks to the daemon -- and every dispatch subcommand except
  read-only `list` -- compares its own copy against that record and fails
  loudly on mismatch: non-zero exit with a stderr message naming BOTH
  versions and BOTH install paths, plus the remediation steps. `doctor`
  reports the guard state in its output (`version_guard`) and exits non-zero
  on mismatch; `doctor --no-version-guard` reports state without tripping the
  hard exit. A missing record (daemon stopped, or a pre-0.6.10 daemon) is a
  warning, not a failure, so operators can still inspect state. Set
  `SCHEDULER_VERSION_GUARD=1` to downgrade a mismatch to a stderr warning
  while remediating. Development and test checkouts set
  `SCHEDULER_VERSION_GUARD_DEV` to opt out (0.6.11 made the guard the
  default for all install layouts, including git-clone; the 0.6.10
  `SCHEDULER_VERSION_GUARD_FORCE` env var remains as a no-op alias). In-memory test DBs
  do not trip the guard.

## [0.6.9] -- 2026-10-08

### Changed

- **Completion signals now require a plain-English lead in `--summary`.**
  `buildCompletionSignalInstructions()` previously told the child agent to
  pass `--summary "<human-readable summary of what you actually did>"` with no
  format instruction, so agents wrote dense technical summaries ("Diagnosed
  weak base power-model ratings: root cause is NBA PRESEASON...") and the
  humanizer -- which correctly detects those as technical and delivers them
  verbatim -- produced notifications with no human-readable lead. The template
  now instructs the agent to LEAD with 2-4 plain-English sentences a
  non-technical reader can follow (what changed, why it matters, what was
  verified), followed by the technical detail on a new line, keeping the whole
  summary under ~3,000 UTF-8 bytes (delivery budget 3,400 bytes) so it fits one Telegram message. This is a
  prompt-template fix only: the humanizer's detection and verbatim paths
  (`isLikelyHumanFinalReport`, the 0.6.6 boilerplate-removal behavior, #72) are
  unchanged. Tests cover the new template instruction and confirm both a
  format-following summary and a dense technical summary still deliver their
  actual content un-rewritten.

## [0.6.8] -- 2026-10-07

### Fixed

- **`enqueue` refuses a fresh spawn on a label that still has a live run
  (#77).** Two processes enqueuing the same label each started a fresh
  session; on 2026-10-05 two sessions ran on one label and worktree for 25+
  minutes. Both spawn routes now check the label's row first and exit `4`
  with a `refused: "in-flight"` JSON payload while that row is live: a
  heartbeat within 3 minutes, a run that never pings within its gateway
  timeout plus 3 minutes, or an `awaiting-spawn` row under 15 minutes old.
  Stale rows and first-ever labels are not refused. The Gateway route
  reserves the label before the `agent` call and records the run only if it
  still holds that reservation; a definite Gateway rejection or a local
  refusal restores the row the reservation replaced, and a refused tool-route
  enqueue leaves no task file behind. `--force-retry` takes over a live row
  and stamps `forcedRetryAt` on that run only; the interrupted-run respawn,
  the 529 fresh fallback and the gateway-restart respawn pass it.

- **The enqueue cleanup deletes only its own task files (#77).** When a
  tool-route enqueue is refused or fails, it removes the task file it wrote.
  That delete now resolves the path and refuses anything outside
  `spawn-tasks/` in the dispatch state directory. This resolves CodeQL
  `js/path-injection` alert #207.

## [0.6.7] -- 2026-10-05

### Fixed

- **Completion notifications no longer open with generic filler (#72).** The
  humanized lead replaced technical completion summaries with themed sentences
  such as "The requested fix is in place." and "That should make the workflow
  more reliable." The lead is now built from the summary's own clauses.
  Summaries stored with the old filler are still recognized as rewrites, so
  the full report is delivered in their place.

- **Deliver the full report when the lead is a rewrite of it (#76).** After
  #72, a prose report with one verb-led clause, such as "update md5 ...", went
  out as a 280-char rewritten lead plus a cut detail line instead of the
  1,626-char report. Replaying the 351 stored completions on two hosts, 11
  that 0.6.6 delivered in full were not. The producer now records which leads
  it rewrote and the done path prefers the report over them; payloads stored
  by the #72 build are still recognized. A commit-style summary leads with a
  clause, not the raw summary or its `fix(...)` prefix, and a later check or
  status clause ("verified in Safari") no longer leads. Technical detail lines
  stay whole while the delivery fits the 3,400-byte bound a promoted report
  has (machine output stays cut), a lead the humanizer cut that starts a whole
  detail line is sent once instead of repeated, and `Human summary:` labels no
  longer show. The checks line (tests, pushed sha) is kept on every path; a
  report passed through from the agent's last reply gets it only when it
  carries a sha the report does not already name.

### Security

- **`ssh` evidence verifies only against allowed-signers files the operator
  trusts (#74).** Re-verification of handoff v4 `ssh` evidence took the
  allowed-signers path from the evidence row ahead of
  `AGENTCLI_ALLOWED_SIGNERS`, so anyone who could write the scheduler database
  chose the trust file a row was checked against, and a self-consistent row
  signed by their own key verified. Signing and re-verification now use the
  file `AGENTCLI_ALLOWED_SIGNERS` names in the verifying process. A path the
  database records or declares is used only when the operator lists it in the
  new `SCHEDULER_TRUSTED_ALLOWED_SIGNERS` (absolute paths separated by `:`).
  `AGENTCLI_ALLOWED_SIGNERS` must be absolute; a relative value counts as
  not configured, since it would let the working directory choose the trust
  file. Relative list entries are ignored with a warning that names their
  position, not their value, and a listed file is trusted for every key in
  it, so list only files you created and still fully trust.
  With neither, `ssh` evidence fails closed with
  `EVIDENCE_TRUST_NOT_CONFIGURED`, which points at `AGENTCLI_ALLOWED_SIGNERS`;
  `doctor` counts those rows as `trust_not_configured` with its own warning,
  and every `invalid_samples` entry now carries its error `code`.
  `runs evidence` reports `integrity.trust_source` (`operator`,
  `operator-listed-recorded-path`, or `provider` for plugins). Plugin evidence
  is unchanged. No schema change. Hosts with `ssh` evidence must set
  `AGENTCLI_ALLOWED_SIGNERS` wherever `runs evidence` or `doctor` runs, not
  only in the service; see UPGRADING.md.

## [0.6.6] -- 2026-10-03

### Fixed

- **Deliver the agent's own completion report, not a lossy summary stub (#53).**
  On the done path the completion notification used `summary_human`, which
  cut a 1,909-char report to a 198-char stub and split decimals ("0. 00s").
  When `summary_human` is a cut-down copy or a synthetic rewrite of a prose
  report, the report itself is now delivered, with its checks line (tests,
  pushed sha), if it fits one Telegram part (3,400 UTF-8 bytes) and is not
  logs, JSON, a traceback or other machine output. Otherwise delivery is
  unchanged. Sentences no longer split at a decimal point. Reports carrying
  a cue word are still unbounded (#65).

- **Split completion prose only at sentence ends (#69).** The humanized
  lead ended a sentence at any period not followed by a digit, so file
  names, URLs and closing quotes came out split, as in `nhl-power-model. py`
  and `"Done. "`. A sentence now ends at `. ! ?` plus any closing quotes or
  brackets, where whitespace follows, so a shortened lead is always the
  start of the report as written. The split stays linear on long runs of
  closing quotes.

- **Plugin-signed handoff v4 evidence re-verifies from the CLI, including
  after its run and job are pruned (#68).** Only the dispatcher loaded
  `SCHEDULER_PROVIDER_PATH`, so `runs evidence` and `doctor` reported an
  envelope signed by an evidence plugin as `Unknown evidence provider`. The
  CLI now loads that directory once, and only before it verifies v4 evidence,
  with the dispatcher's world-writable refusal. Loader diagnostics go to
  stderr, so `--json` stdout stays one JSON document, and a command that
  tried to load plugins exits after flushing its output even if a plugin
  leaves a timer open. `verify()` now also receives the run's declared
  `provider_config` as `options.providerConfig` (`{}` for agentcli-compiled
  jobs, which persist only its hash). A provider that is neither a loaded
  plugin nor an agentcli built-in fails closed with
  `EVIDENCE_PROVIDER_NOT_LOADED`, naming `SCHEDULER_PROVIDER_PATH` and why
  it did not load; a plugin directory the CLI cannot read no longer stops
  built-in providers from verifying. `runs evidence` reports a signer's
  `principal` and `key_fingerprint` only when the provider's `verify()`
  returns them, not from unsigned envelope fields. Plugins carry public
  verification material in the envelope and must pin trust outside the
  scheduler database; the gateway contract documents why, and what that does
  not cover. No schema change.

- **Stop polling Gateway sessions when no task-tracker agent can use them (#62).**
  The dispatcher's message-delivery pass (about every 20s by default) posted
  `sessions_list` to the Gateway's `/tools/invoke` on every pass to refresh
  task-tracker heartbeats, even with no trackers at all, and discarded every
  result. On a bot host with an empty `task_tracker` table that was about
  4,300 calls a day and 42% of Gateway log lines. The pass now polls only
  while an active tracker has a pending or running agent with a registered
  session key. Dead-agent detection, group completion and summary delivery
  are unchanged.

## [0.6.5] -- 2026-09-29

### Added

- **TTL reaper for orphaned enabled dispatch-deliver watcher jobs (#58).**
  A delivery watcher that keeps ticking (skipped/ok every minute) stays
  enabled forever and never expires, so it is invisible to the TTL pruning
  that only deletes disabled jobs. The new
  `jobs.pruneOrphanedDeliveryWatchers()` deletes an ENABLED dispatch-deliver
  job once its `ttl_hours` window has passed AND the watched dispatch label
  is terminal (`done`/`error`/`interrupted`) or no longer present in the
  labels ledger. The reaper runs on the scheduler's maintenance tick. It
  reuses the dispatch path resolver's state-dir logic and containment
  checks, so a relative `DISPATCH_LABELS_PATH` resolves beneath
  `DISPATCH_STATE_DIR` and an escaping override fails closed (no reaping).
  The job/label safety checks run inside the same immediate transaction as
  the delete, so a concurrent enqueue or child creation cannot be cascade-
  removed, and a full `:handoff:<digits>` suffix is preferred when it exists
  as a ledger key so a user label like `foo:handoff:123` is watched under
  its own key.

### Fixed

- **Origin-default delivery for completion + failure paths (#60).** A
  dispatch run whose request source (origin) was recorded but which had no
  explicit `--deliver-to` resolved to `deliverTo=null`, so the completion
  payload was recorded (status done) but the durable outbox enqueue was
  skipped and the requester was never announced the result. The origin is
  now the programmatic default delivery target for BOTH the completion and
  failure paths; an explicit `--deliver-to` always wins. Applied at enqueue
  (origin-default target resolution + `ORIGIN_CHAT_ID`), arming (watcher
  job `delivery_to` + watchdog alert target), watcher-handoff, and the done
  signal / watcher deliver paths.
- **Delivery response-surface consistency (#60).** `activateDispatchRun`
  armed the watcher/watchdog with the effective target but the activation
  response still built `delivery` and the message from the raw nullable
  `deliverTo`, so an origin-only label scheduled delivery successfully yet
  reported `delivery.status:"missing"` / "Delivery target missing". The
  response surface and activation message now report the effective target
  (explicit `--deliver-to`, else the recorded origin); an explicit opt-out
  (`deliveryDisabled`) keeps its disabled surface. The done path was checked
  and already resolves its effective target.

## [0.6.4] -- 2026-09-27

### Fixed

- **Hand dispatch spawns to `sessions_spawn` from OpenClaw 2026.9.6+ agent shells.**
  OpenClaw 2026.9.6 refuses Gateway `agent` turns from agent exec shells
  (`OPENCLAW_SHELL=exec`) because they would lose inter-session attribution, so
  `enqueue`, `send`, and `steer` failed whenever an agent ran them (observed
  2026-09-25). In a marked shell `enqueue` now validates as before, records the
  label as `awaiting-spawn`, and prints the `sessions_spawn` call (or
  `sessions_send` for `--mode reuse`) for the agent to make, with the full task
  in a private file. The new `adopt` subcommand records the returned child
  session key and registers the same delivery watcher and watchdog, and is a
  no-op when repeated. `send` and `steer` print a `sessions_send` call. The new
  `--spawn-via` and `--send-via` flags (`auto|gateway|tool`) select the route;
  a refused explicit Gateway route exits 3 with `ATTRIBUTED_SPAWN_REQUIRED` and
  records nothing. Terminals, the scheduler daemon, and watcher, 529, and
  stuck-detector redispatch keep the Gateway path, which scheduler-originated
  redispatch now requests explicitly. `status` shows `awaiting-spawn` labels
  with their age and marks them stale after 15 minutes. `sessions_send` plans
  set `timeoutSeconds: 0` so the requesting agent does not wait for, and
  receive, the child's reply. `adopt` records its arming steps, so a repeat
  after a partial failure registers only the missing jobs. A child that calls
  `done` before `adopt` is delivered once, and a delivery watcher left from an
  earlier run no longer delivers that run's reply while a continuation awaits
  `adopt`. Every new run of a label drops the previous run's handoff state, and
  a tool-route `--mode reuse` applies an explicit `--model` or `--thinking`
  with `sessions.patch` before printing the `sessions_send` call. Each prepared
  run gets its own id and records one completion scope, which `done` (before
  or after `adopt`, and on a retry), `adopt`, and the watcher all claim under,
  so each run of a label is delivered once. The id also stands in for an
  omitted `--run-id`, and a later `--run-id` does not replace a recorded run
  id. `done` for an adopted run measures its minimum-runtime
  guard from preparation, so a `done` after a late `adopt` is no longer
  rejected as too short.

## [0.6.3] -- 2026-09-23

### Fixed

- **Auto-redispatch interrupted sessions with a per-label budget (#49, #50).**
  A long dispatch can die mid-task with terminal status `interrupted`
  (transcript readable, no terminal reply); the watcher classified it
  interrupted and stopped, so nothing retried the work until a human noticed.
  The watcher now re-dispatches interrupted terminal resolutions via
  `dispatch enqueue --mode reuse` with a continuation prompt, up to
  `DISPATCH_INTERRUPT_RETRIES` times (default 2; 0 disables), tracking a
  separate `interruptRetryCount` in labels.json and backing off
  `60s * retryCount` between attempts. The label stays non-terminal while a
  retry is pending so check-in announcements remain accurate, and the counter
  resets on a clean done. The artifact branch no longer marks terminal and
  exits before reaching the redispatch decision (observed: sm-round8-fix died
  that way 2026-09-23 and sat unmonitored); it now surfaces the artifact
  summary to stderr, falls through to the same redispatch decision, and
  preserves the artifact summary when the budget is exhausted. Redispatch
  carries the label's persisted `--agent` and `--verify-cmd` so non-main-agent
  labels and post-completion verification survive the retry.

- **Prefer lastReply over summary_human in completion delivery (#51).**
  Two bugs mangled real agent completion reports into a 1-line fragment plus
  boilerplate filler: `resolveCompletionDelivery` tried structured candidates
  (`summary_human` first) before `lastReply`, and `isLikelyHumanFinalReport`
  required standalone heading lines that real reports (bold-label sections
  like `**Root cause:** ...`) never match. A deliverable `lastReply` that
  passes the human-final-report gate now wins with source `lastReply`, with
  structured candidates as fallback; the gate accepts bold-label sections as
  an alternate signal; and the technical-details section no longer duplicates
  the report body when it is the same (compacted) text.

## [0.6.2] -- 2026-09-21

### Fixed

- **Classify OpenClaw core's `upstream provider timeout/error/overloaded` strings as transient.**
  The gateway's provider-failover layer emits exactly these three strings
  (e.g. `Chat completions stream error: upstream provider timeout`), but no
  `TRANSIENT_ERROR_PATTERNS` entry covered the provider-prefix form — so an
  isolated agent-turn job that hit a genuine upstream blip soft-failed with
  no retry (observed: rh-bot, Morning Daily Brief, 2026-09-09, 2 occurrences).
  The new pattern matches the phrase only inside the scheduler's own
  `Chat completions stream error:` / `Chat completions failed (NNN):` envelope
  prefix (the gateway client's error wrapper), so report prose such as
  "Upstream provider error rate fell to 0.1%" or "the upstream provider was
  down" stays unflagged; verified 0 false-positives across all 1,740
  historical ok-run summaries in the prod scheduler DB, and it matches all
  three distinct prod error strings recorded today (stream + 408 + 504
  envelopes). Regression tests use the exact observed strings plus prose
  negatives.

- **Stop the transient-error scanner from false-positiving on report prose.**
  `detectTransientError` scanned the first 500 chars of an agent reply for
  transport-notice phrases; the pattern
  `/\bretry\s+(?:after|later|in\s+\d)\b/i` matched the prose
  "the retry after this morning's interrupted attempt"
  inside a successful Daily Brief (run `60c3cebf`, 2026-09-08), flipping the
  completed run to `status=error`, firing a spurious failure alert, and
  arming a redundant 300s transient retry of an already-delivered report.
  "retry after" / "retry in" now require a number followed by a word boundary
  (`\d+\b` — gateway notices say "retry after 30 seconds" / surface a
  Retry-After value; prose does not), preserving the original pattern's
  trailing boundary so e.g. "retry in 2FA" does not match, while
  "retry later" keeps its current matching. Regression tests added using the
  exact observed strings plus the boundary cases.

## [0.6.1] -- 2026-09-08

### Changed

- **Prepare explicit model/profile selections through a bounded receipt-checked RPC.**
  Scheduler agent and model/profile selections are now validated and prepared
  through authenticated `sessions.patch` / `sessions.describe` calls (a
  matching receipt is required before dispatch) instead of being forwarded to
  the gateway unvalidated. Inherited profiles resolve through the exact
  same-agent main session key; uncertain writes, cancellations and expired
  deadlines prevent a retry. The replacement preparation APIs are exposed in
  the public TypeScript declarations. (#42)

- **Stream agent turns over SSE instead of buffering one JSON completion.**
  Isolated agent turns POSTed to `/v1/chat/completions` with `stream: false`;
  the gateway buffered the entire multi-step turn behind the HTTP headers, so
  any turn longer than undici's default 300s `headersTimeout` died with a
  bare `fetch failed` and no detail (observed: a 302.9s run with 12+ model
  calls, all HTTP 200). Both fetch sites (`runAgentTurn`,
  `runAgentTurnWithActivityTimeout`) now send `stream: true` +
  `stream_options.include_usage` and accumulate `delta.content` frames, with
  in-band stream errors surfacing the upstream message instead of a transport
  kill. The result shape (`ok`, `content`, `usage`, `sessionKey`, `raw`) is
  unchanged; a gateway that answers with a buffered JSON body still parses
  with the legacy mapping and the original completion object preserved in
  `raw`. `docs/gateway-contract.md` is updated to the streaming contract.

### Fixed

- **Stop transport-deadline kills of long agent turns at the fetch layer.**
  Undici's default 300s `headersTimeout` / `bodyTimeout` aborted the
  `/v1/chat/completions` fetch for any agent turn that went quiet for five
  minutes between headers or streamed body chunks (observed: a `terminated`
  run at 301,784ms during legitimate tool work, and a `fetch failed` run at
  302,938ms while the gateway buffered the whole turn). Both fetch sites now
  send requests through a per-request dispatcher that sets
  `headersTimeout: 0` / `bodyTimeout: 0` and forwards to the current global
  dispatcher, so the job's own absolute / activity / caller
  `AbortController`s own the deadline instead of an opaque transport timer.
  Regression tests use a real loopback server to prove the override protects
  both the streaming and buffered-JSON paths. (#43)

- **Do not abort a streaming agent turn on a non-object `data:` frame.** The
  SSE reader read `obj.error` on every parsed frame; a valid-JSON but
  non-object frame (`data: null`, `data: 42`, `data: "x"`) threw
  `TypeError: Cannot read properties of null` and failed the whole turn over
  one malformed frame. Non-object frames are now skipped, matching the
  parser's handling of unparseable frames. Regression test added.
- **Reject a streaming completion that ends without `data: [DONE]`.** The
  gateway terminates every chat-completion stream with the `[DONE]` sentinel
  (success and error paths). A clean stream close without it means the body
  was truncated (gateway crash, connection drop); the reader now fails with a
  descriptive error instead of returning partial content as `ok: true`
  (the legacy `stream: false` path failed closed on partial bodies). The
  sentinel requirement is documented in `docs/gateway-contract.md`. Regression
  test added.

## [0.6.0] -- 2026-09-06

### Fixed

- **Stop false activity-timeout aborts of isolated agent-turn jobs.** The
  activity monitor polled `sessions_list` with a `kinds` filter
  (`main`/`subagent`/`isolated`) that the gateway does not recognise and
  silently returns an empty list for, so a run's own session was omitted
  from every poll and each isolated `agentTurn` job was aborted after 2x the
  idle window ("Session idle for 240s -- aborted (activity-based timeout)")
  regardless of real activity or run length. The monitor now polls an
  unfiltered active list and matches the exact session key. Regression test
  asserts the poll never sends a `kinds` argument. (#38)

- **Preserve one transient retry and commit failure alerts atomically.**
  Isolated agent-turn jobs get one conservative retry for transient LLM
  failures (5xx / gateway timeout / aborted-class), booked in the same
  completion-transaction as delivery validation so a later validation error
  rolls the retry and its counters back together. `retry_count` propagates
  from the failed run to the retry run so the at-most-one-retry guard holds.
  Failure alerts require an explicit operator destination (a well-formed
  Telegram chat id), are enqueued only after completion bookkeeping commits,
  and are suppressed (never sent) while an outer transaction is open. (#39)

- **Stop false terminal states in dispatch label watching.** A cross-process
  lock (`dispatch/label-lock.mjs`) serializes labels-ledger read-modify-write
  so concurrent enqueue / watcher / status / result processes no longer
  clobber fields another just wrote (observed: a label lost its
  sessionKey/delivery fields mid-enqueue, cascading into a false "terminal
  failure (unknown)" alarm on the next tick). Stale-lock recovery now
  re-checks the inode and owner pid immediately before unlinking, so it never
  removes a replacement live owner's lock. The done-gate requires an
  observable terminal reply in the transcript: a session whose turn ended
  without one is reported interrupted, not completed. The lock module is
  included in the published package `files`. Genuinely-concurrent regression
  test (4 real OS processes x 200 locked increments). (#36)

- Treat missing `sessions.json` as a no-op override write instead of an
  error, for gateways on the SQLite-only session store. (#34)

- Forward job `payload_model` selections to the gateway via the
  `x-openclaw-model` header on the chat-completions dispatch. The gateway
  rejects concrete `provider/model` refs in the request body (routing ids
  only), so `payload_model` values (e.g. `example/gpt-4o`) previously
  never took effect on gateways without the legacy `sessions.json` store
  (SQLite-only). `splitModelOverride` routes provider/model refs into the
  header and keeps a valid routing id in the body; routing ids are sent
  unchanged. The legacy `sessions.json` override write remains as a dual
  path. Regression tests added (`tests/model-forwarding.test.mjs`); the
  legacy contract test (`test.js`) updated to assert the model is
  forwarded. Requires owner-equivalent HTTP auth for the model override
  (the shared-secret gateway token qualifies).

- Pin explicit `agentId` on bare-`main` `/tools/invoke` request bodies
  (durable outbox delivery, CHECK_IN template, starting-notification) so
  delivery works on multi-agent gateways instead of 400ing with
  `session key "main" has no explicit owner`. The owner is derived from the
  session key (`agentIdFromSessionKey`), matching the existing fallback
  contract. Regression test added (`tests/durable-delivery-agentid.test.mjs`).
  Note: dispatched agents keep their embedded CHECK_IN template until
  re-dispatched; already-running prompts carry the pre-fix template.

### Changed

- Delivery route inference: a bare numeric target with a NULL channel resolves
  to telegram only for well-formed chat ids (digits with an optional single
  leading minus, surrounding whitespace trimmed). Malformed values (embedded
  whitespace, leading `+`) are rejected with an incomplete-route error
  instead of being enqueued to the delivery outbox. (#39)

- Bump dev dependency `@humanfs/node` 0.16.7 -> 0.16.8. (#37)

### Added

- Completion-lifecycle tests import the same bookkeeping factory the
  dispatcher uses (no execution of extracted source text); the
  database-isolation child pins TAP output so its strict two-test assertion
  holds across Node 22-26. (#39)

- WritHub mirror hardening: destination credentials are confined to the exact
  host/repository via a validating askpass; source/local git receives no
  destination credentials or askpass variables; the CLI reads deletion state
  from a scalar env flag instead of the GitHub event file; full
  reconciliation only through an explicit manual input. (#39)

### Docs

- Note the agentId owner-pinning contract on `invokeGatewayTool`. (#33)

- Correct routing-model-id examples to the accepted `agent:<agentId>` colon
  form (the slash form is only valid for `openclaw/<agentId>`) and remove
  internal host names from public comments, docs, and test fixtures. (#40)

## [0.5.2] -- 2026-08-19

### Changed

- dispatch session liveness reads the OpenClaw agent SQLite store
  (`openclaw-agent.sqlite`: session_nodes + transcript_events) first, with the
  legacy sessions.json / JSONL paths retained as a fallback fast-path for older
  OpenClaw. Fixes four evidenced regressions after OpenClaw 2026.8.1 deprecated
  the file store: spawn canary false-negatives, completion detection stuck
  forever, stuck-detector false alerts, and unrecoverable terminal replies.

### Added

- `dispatch/session-store.mjs` (read-only, WAL-safe SQLite-first compatibility
  layer) and `dispatch/gateway-rpc.mjs` (gateway CLI/RPC envelope parsing)
- regression tests T1-T4 (canary / completion / stuck / terminal reply) in
  `tests/dispatch-session-store.test.mjs`
- `REVIEW-NOTES.md` (per-path coverage audit)

### Security

- new identifier validation helpers (`assertValidAgentId`,
  `assertValidSessionId`, `assertContainedPath`) confine every store path and
  transcript file lookup; all SQL is parameterized (CodeQL path-injection
  alerts on this change audited as false positives, threads resolved with
  the audit on the PR record).
## [0.5.1] -- 2026-08-15

### Added

- authoritative dispatch `--source-context` envelopes with channel, target,
  message, and optional thread/topic identifiers persisted in the labels ledger,
  schema v30 watcher/watchdog jobs, completion metadata, and status/result/route
  JSON for safe post-completion follow-up
- `dispatch route --label <label>` for retrieving the stored source route without
  relying on remembered chat maps

### Security

- chat-triggered dispatches now fail closed with argument exit code 2 when an
  explicit origin or delivery route conflicts with the authoritative inbound
  source, before Gateway spawn, label mutation, watcher creation, or notification
- completion enqueue, retry, and watcher-handoff paths preserve and revalidate
  authoritative source identifiers; source envelopes reject unknown fields so
  message content and secrets cannot enter routing metadata

## [0.5.0] -- 2026-07-18

### Added

- AgentCLI scheduler handoff v4 with versioned canonical artifacts, complete
  scheduler execution bindings, immutable digest propagation, and schema v29
- artifact-bound JWT, detached-signature, and certificate proof verification
  with replay, revocation, validity, issuer, subject, audience, key, nonce, and
  cross-artifact transplant enforcement
- exact source-run delegation, artifact-scoped provider session recovery and
  rotation, capability-negotiated credential presentation, cleanup recovery,
  and append-only runtime events
- signed or provider-verified evidence generation and persisted
  cryptographic re-verification through `runs evidence`
- shared positive and negative conformance fixtures plus a public fresh-DB,
  restart-backed E2E covering schedule, one-shot, manual, chain, and retry work

### Changed

- v4 job replacement retains both immutable artifacts, applies explicit null
  clears, and atomically cancels queued work and approvals bound to the old
  digest
- preparation failures now commit a terminal run and an operator-visible
  quarantine event without rewriting immutable v4 job state
- capabilities now advertise handoff v4 and signed evidence while preserving
  the distinct legacy checksum evidence capability and handoff 1 through 3
- CI uses Actions checkout 7, setup-node 6, and TypeScript 7

### Security

- no raw credential, proof, environment, stdin, or provider session secret is
  persisted in artifacts, events, presentations, evidence, or run summaries
- required proof, authorization, credential, delegation, postcondition, and
  evidence controls fail closed before delivery or child dispatch

## [0.4.3] -- 2026-07-18

### Changed

- report a distinct configuration error when `DISPATCH_LABELS_PATH` names the
  state directory itself instead of a ledger file beneath it

## [0.4.2] -- 2026-07-18

### Security

- canonicalize the dispatch labels ledger beneath `DISPATCH_STATE_DIR` before
  any filesystem access, reject traversal and absolute-path escapes, and reject
  symbolic-link parents that resolve outside the configured state root
- propagate the validated dispatch state root to watcher and watchdog child
  commands so every labels-ledger reader applies the same containment boundary

## [0.4.1] -- 2026-07-18

### Security

- replaced native regular-expression evaluation for user-authored
  `trigger_condition` values with the exact-pinned, linear-time RE2JS engine;
  unsupported legacy patterns now fail closed and regex input is bounded
- rejected unsafe agent identifiers and session keys at job, dispatch, Gateway,
  registry, and filesystem boundaries, with lexical and canonical containment
  checks protecting OpenClaw session stores from traversal and symlink escapes
- encoded persisted session keys as a single Gateway URL path segment so label
  metadata cannot redirect an authenticated activity check to another endpoint
- replaced interpolated installer shell commands with argv-based process
  execution and hardened systemd value encoding against quote, backslash, and
  control-character injection; launchd service files that may contain Gateway
  credentials are now created with owner-only permissions
- made dispatcher timing, lease, queue, batch, and boolean environment settings
  use exact, safe-integer, bounded parsing so malformed or overflowing values
  fail startup instead of creating hot loops or unbounded runtime settings

### Changed

- kept GitHub as the release authority for tag-triggered npm OIDC publication
  while mirroring GitHub branches and tags to WritHub with a repository-scoped
  credential, repository-configured mirror target, and non-force atomic ref
  updates
- made maintenance timeout recovery commit terminal evidence and job or retry
  bookkeeping in one transaction, and reconcile already-terminal schedule rows
  whose job schedule update was interrupted
- normalize the legacy `announce-on-output` delivery mode to the current
  output-preserving `announce-always` contract and fail closed on unknown
  persisted delivery modes
- bounded session IDs so the `.jsonl` transcript suffix remains within the
  portable 255-byte filename-component limit
- reject raw whitespace anywhere in configured Gateway base URLs
- invalid persisted dispatch/session metadata now reports a deterministic error
  and fails closed without accessing paths outside the configured OpenClaw roots
- malformed existing dispatch label ledgers remain byte-for-byte intact and
  reject every mutating command until an operator repairs the ledger
- malformed or unsupported persisted trigger regexes no longer crash or block
  the dispatcher and cannot trigger child jobs

## [0.4.0] -- 2026-07-13

### Added

- schema v28 handoff fields for approval risk/scope, structured output,
  delegation results, immutable evidence, and run-scoped completion delivery
- approval gates for every durable dispatch kind, including scheduled,
  one-shot, manual, chain, and retry work, with SHA-256 execution bindings and
  OS-authenticated bare/exact, local-user, UID, or local-principal scopes
- `json`, `ndjson`, and `text` output contracts with persisted validation state
  plus byte counts, SHA-256 digests, and artifact references for large values
- post-success shell verification with bounded execution, fenced cancellation,
  `error` or `warn` policies, digest-only audit metadata, and terminal evidence
- provider-backed `authorization_ref` resolution, provider-independent
  delegation-chain validation, and immutable `json-sort-v1` SHA-256 evidence
  records that exclude raw credentials
- immutable per-run execution, evidence-declaration, and reference snapshots so
  evidence remains bound to the configuration that actually started even when
  a job is later edited or deleted
- terminal evidence coverage for normal completion, cancellation, timeout,
  authorization rejection, crash recovery, and recovery quarantine, with
  retention tombstones and corruption-aware pruning
- fail-closed evidence validation for unsupported external providers such as
  `ssh` or `none`, non-SHA-256 methods, and required signature verification;
  the built-in backend is checksum-only
- Gateway capability discovery through explicit JSON capability metadata from
  `GET /v1/info` or `GET /health`, with bounded parsing and a per-Gateway cache
- forced Gateway capability refresh before every credential-bearing isolated
  request, so a restart or downgrade cannot reuse stale positive capability
  metadata; current OpenClaw Gateway 2026.6.11 advertises no capabilities and
  therefore fails closed for task-scoped environment injection
- per-request Gateway token-file reads so bearer-token rotation no longer
  requires restarting the scheduler process
- capability-negotiated task credential injection for isolated agent jobs using
  `chat-completions-env-inject-v1` and `x-openclaw-env-inject`
- scheduler capability flags `gateway_capability_discovery` and
  `gateway_env_injection_negotiation` for handoff v3 consumers
- run-scoped completion ownership, durable per-part delivery checkpoints, and
  capability flags `completion_delivery_scope: "run"` and
  `multipart_delivery_checkpoints: true`
- handoff v3 capability declarations for `root_approval_gate`,
  `structured_output_format`,
  `delegation_validation`, and `authorization_ref_resolution`; the runtime
  advertises `approval_scope_enforcement: false` so agentcli scoped manifests
  fail negotiation instead of partially accepting unsupported domain scopes,
  honestly advertises `evidence_generation: false` for agentcli evidence plus
  `checksum_evidence_generation: true` and
  `evidence_integrity: "checksum-sha256-v3"` for its native evidence records
- required hosted compatibility jobs against exact public agentcli commits for
  handoff v3 (`f1fed6d7d451196bda316b82d6567b174012a4ba`) and backward-compatible
  handoff v2 (`317cc0eea8b4c65bc3213f5f329124a45c958bd3`)
- a release-gating black-box test against the signed and attested published
  `@amittell/agentcli@0.4.1` package, including task working-directory and
  sanitized runtime-environment parity for post-success verification
- full upstream handoff v3 integration coverage without excluded assertions,
  plus producer-to-terminal approval tests for schedule, one-shot, manual,
  chain, and retry dispatches

### Changed

- malformed JSON or NDJSON now records a nonfatal structured-output warning
  and null parsed value while preserving successful execution and child flow
- approval bindings include immutable dispatch and lineage identity, approved
  work rechecks OS-authenticated scope at consumption, and execution runs retain
  the approval-use snapshot; pending approvals from earlier binding versions
  must be retriggered after upgrade
- approval creation, consumption, and crash recovery now correlate job, run,
  dispatch, and exact approval identity before mutating or resuming work
- manual execution now rejects disabled jobs before queueing, matching every
  other dispatch kind and preventing a disabled job from bypassing governance
- `doctor` bounds ordinary evidence verification to the newest 500 records and
  reports incomplete coverage; `doctor --deep` verifies the complete set
- native evidence payloads use checksum contract v3 and bind structured-output
  and verification metadata while retaining v2 verification compatibility
- `identity.presentation` and `credential_handoff` may materialize credentials
  for shell jobs locally and for isolated agent jobs through a capable Gateway;
  main-session agent jobs continue to reject credential materialization
- approval decisions now use the invoking OS account through
  `approvals approve/reject APPROVAL_ID`; caller-supplied approver identity and
  domain scopes are rejected, while legacy job-ID commands resolve only the
  current pending gate
- legacy or current Gateways that do not advertise environment injection now
  fail closed with `GATEWAY_ENV_INJECT_UNSUPPORTED` before a credential-bearing
  agent request is sent; auth-profile-only isolated turns remain compatible
- isolated dispatch leaves auth-store ownership with the running Gateway and
  no longer copies credential files between agent scopes, avoiding obsolete
  file-store warnings and unsafe OAuth refresh-token duplication
- Gateway token-file paths are canonicalized before every read and accepted
  only beneath `~/.openclaw/credentials`, `/run/secrets`, or
  `/var/run/secrets`; paths outside those roots and symlink escapes are rejected
- Windows support is consistently WSL2-only across setup, install, upgrade, and
  uninstall guidance
- GitHub Actions are pinned to immutable action commits, and npm publication is
  performed only by the tag-triggered provenance workflow after confirming the
  tagged commit is contained in `origin/main`
- dispatch spawn confirmation now inspects an already-present session before
  waiting for retry intervals while preserving the complete 30-second failure
  window, reducing enqueue latency and repeated local/CI test time
- the npm tarball includes the complete lint, typecheck, test, documentation,
  coverage, and verification harness referenced by its published scripts
- package verification now installs the packed tarball into an isolated
  production consumer, type-checks its public declarations with library checks
  enabled, and verifies the installed CLI version
- public TypeScript declarations no longer require consumers to install
  `better-sqlite3` or ambient Node types merely to type-check scheduler APIs
- dispatch completion from both `done` and routed watchers now enters only the
  delivery outbox; routed watchers emit `WATCHER_ALREADY_DELIVERED` with no
  delivery body on stdout, while route-less watchers retain stdout
  compatibility. The marker prevents wrapper duplication but is not a channel
  delivery receipt
- a completion debt remains open after durable enqueue and closes only after
  every outbox part is actually delivered
- completion claim-store failures fail closed as
  `COMPLETION_CLAIM_UNAVAILABLE`, and legacy completion schemas reserve the
  active run so a stale run cannot take its delivery claim
- multipart output uses independently retryable outbox rows with deterministic
  `:part:i/N` idempotency keys and queryable delivery checkpoints
- ordinary scheduler announcements use the same durable multipart rows and
  enforce predecessor ordering even through direct outbox claim APIs
- successful watcher completion resets both overload and Gateway-restart retry
  counters, including completion observed exactly at the deadline
- dispatch prompts include a literal checkpoint command without claiming that
  a `CHECKPOINT_NOTIFY_CMD` environment variable exists
- updated `better-sqlite3` to 12.11.1, ESLint to 10.7.0, and `globals` to 17.7.0
  while retaining TypeScript 5
- Dependabot now proposes weekly npm and GitHub Actions updates

### Migration Notes

- migration 28 transactionally rebuilds legacy `completion_debts` rows with a
  derived delivery scope, creates `evidence_records`, adds multipart
  `delivery_group_id`/`part_index`/`part_count` coordinates and indexes to the
  outbox, preserves existing data, and records schema version 28
- rerunning migration 28 repairs any missing required correctness index instead
  of treating a version marker alone as proof that the schema is complete
- run `openclaw-scheduler doctor --json` after upgrade and use
  `openclaw-scheduler runs evidence RUN_ID --json` to verify generated evidence

## [0.3.0] -- 2026-07-11

### Added

- schema v27 dispatcher leases, fencing tokens, run ownership, durable cancellation fields, leased dispatch claims, atomic approval audit fields, a transactional delivery outbox, and durable attachment integrity metadata
- bounded dispatcher worker ownership so one long run does not block scheduler maintenance or unrelated dispatches
- independent lease renewal during slow gateway, delivery, provider, and recovery operations
- process-group identity tracking and confirmed termination for shell timeout, cancellation, and crash recovery, plus OpenClaw `chat.abort` confirmation for active agent sessions
- fail-closed `recovery_blocked` quarantine when crash recovery cannot prove the original process or agent turn stopped
- execution-time governance decisions and a minimal-by-default shell environment; migrated jobs retain explicit `shell_env_policy: "inherit"`
- `doctor` and expanded `status` diagnostics for live lease, queue, outbox, approval, cancellation, cleanup debt, SQLite integrity, foreign keys, and schema state
- job JSON input through `--file` or `--stdin`
- a current OpenClaw CLI importer with structured dry-run reports, exact cron and one-shot preservation, explicit legacy JSON mode, and opt-in interval approximation

### Changed

- repositioned the project as an OpenClaw continuity and governed-workflow sidecar; native OpenClaw remains the default for ordinary cron, command, history, retry, Task Flow, and approval needs
- database schema and consolidation failures now stop initialization
- external delivery is separated from agent prompt messages and committed through the outbox
- delivery claims heartbeat throughout slow chunked sends; idempotency collisions are rejected unless payloads are equivalent
- terminal delivery and attachment retention is bounded, including filesystem artifact cleanup and outer-transaction rollback safety
- run completion, job state, and child dispatch enqueue are committed atomically
- cancellation closes claimed dispatches atomically before run creation, while preparing runs are protected from concurrent health finalization
- approval resolution uses versioned atomic transitions and rechecks disabled or cancelled state before dispatch
- credential cleanup is retried, persisted as an operator-visible failure on exhaustion, and disables the affected job without repeating user work
- `npm test` now runs the legacy suite, every focused test file sequentially with isolated databases, documentation validation, and sibling `agentcli` integration when available
- package and documentation references use `@amittell/agentcli`

### Migration Notes

- the default job importer now calls `openclaw cron list/get --json`; pass `--legacy-json` only for an old export
- interval schedules that five-field cron cannot represent exactly fail unless `--allow-inexact-every` is explicitly selected
- run `openclaw-scheduler doctor --json` after upgrading and before restarting destructive workflows
- keep a pre-upgrade database backup until scheduler and rollback verification are complete

## [0.2.17] -- 2026-07-04

### Fixed
- fix(gateway): detect in-band tool failures (`result.isError` / `ok:false`) on message delivery so a failed send is recorded as a failed attempt and retried instead of being silently acked; normalize non-Error throws and keep failure detection to the verified gateway contract
- feat(messages): idempotent completion enqueue via a deterministic `idempotency_key` (schema v26) so a crash-retry or a second delivery path for the same run's completion collapses to one message row instead of a duplicate announce

## [0.2.16] -- 2026-07-03

### Fixed
- fix(dispatch): treat gateway terminal session status (`timeout`/`failed`/`killed`) as authoritative for liveness so interrupted sessions resolve immediately instead of waiting out the watcher heartbeat ceiling; a clean `done` status is left to the normal completion path
- fix(dispatch): preserve the agent-authored completion summary via `summaryStyle` so archived status/result/list views keep the real words while delivery still leads with a humanized summary
- fix(dispatch): guarantee a completion announce from the done payload through the post-office, backed by a durable `completion_debts` table and an atomic single-writer delivery claim so the done-path and watcher never double-deliver
- fix(dispatch): define `completion_debts` in the canonical schema and migration (schema v25) so completion-debt tracking works on fresh and upgraded installs instead of silently no-oping
- fix(gateway): detect in-band tool failures (`result.isError` / `ok:false`) on message delivery so a failed send is recorded as a failed attempt and retried instead of being silently acked
- fix: prefer the runtime scheduler DB path
- fix(dispatch): classify aborted watcher artifacts

## [0.2.15] -- 2026-06-29

### Fixed
- Ensure npm install scripts run for the scheduler package so native dependencies such as `better-sqlite3` build correctly during host installs.

## [0.2.14] -- 2026-06-28

### Fixed
- fix(dispatch): honor configured dispatch default models from wrapper config, `DISPATCH_DEFAULT_MODEL`, and OpenClaw agent defaults before falling back to the static default
- fix(dispatch): verify interrupted sessions before marking watcher failures
- fix(dispatch): prefer human completion summaries in delivery flows

### Changed
- chore: upgrade coord to v0.35.0
- docs(dispatch): retire old chilisaus fork paths and document migrated dispatch configuration

## [0.2.13] -- 2026-06-24

### Fixed
- fix(dispatch): prefer structured completion payloads for chilisaus status/result/list summaries before falling back to generic label summaries or transcript text

## [0.2.12] -- 2026-06-23

### Changed
- docs(dispatch): document that `dispatch done` must run from the originating local dispatch shell and that terminal-output watcher fallback requires strict clean completion evidence

## [0.2.11] -- 2026-06-23

### Fixed
- fix(dispatch): clarify that completion markers must run in the originating local dispatch shell, and allow watcher delivery from clean terminal `stop_reason=end_turn` replies without broadening plain `lastReply` success detection
- fix(watcher): use the fatal idle threshold for stalled-session errors while keeping quiet high-thinking sessions pending at the probe threshold

## [0.2.5] -- 2026-04-27

### Fixed
- fix(dispatch): make completion prompts task-aware so `dispatch done` no longer implies `tests_passed:true` / `pushed:true` for tasks that explicitly should not push or do not require tests
- fix(dispatch): recover completion text conservatively from terminal assistant turns instead of treating arbitrary mid-task chatter as the final delivery payload
- fix(watcher): surface real missed-`done` final reports as interrupted diagnostics instead of silently timing out without useful delivery context
- fix(dispatch): prefer structured, human-readable completion summaries and suppress generic/internal completion noise in announce flows
- fix(dispatch): preserve embedded completion summaries, prefer explicit delivery targets for origin detection, and normalize dispatched completion delivery behavior
- fix(dispatch): harden literal-safe prompt input handling and watcher SIGTERM handoff during delivery/recovery paths

### Added
- feat(dispatch): prefer structured human completion summaries in dispatch delivery flows
- feat(dispatch): add inbox watcher delivery guardrail to catch broken packaged-layout consumer wiring earlier

## [0.2.4] -- 2026-04-18

### Fixed
- fix(package): include dispatch/completion.mjs in the published npm tarball so dispatch CLI and watcher startup no longer crash with ERR_MODULE_NOT_FOUND in installed deployments

## [0.2.3] -- 2026-04-16

### Fixed
- fix(cli): harden runtime DB path resolution so installed package layouts prefer `~/.openclaw/scheduler/scheduler.db` instead of a repo-local checkout DB
- fix(cli): refuse validation-only commands (`jobs validate`, `jobs add --dry-run`) when a source checkout detects an existing runtime DB mismatch
- test(cli): add installed-package and repo/runtime mismatch coverage for DB path hardening

### Changed
- docs: bump minimum supported Node.js version from 20 to 22 to match the package engine requirement

## [0.2.2] -- 2026-04-15

### Fixed
- fix(dispatch): make completion delivery deterministic
- fix(dispatch): suppress junk completion fallbacks
- fix(package): include provider registry in npm tarball
- fix(scheduler): canonicalize isolated session auth overrides
- fix(dispatch): delete watchdog jobs on disarm instead of disable to prevent accumulation

### Added
- feat(watcher): add stop_reason-based early delivery (Path 2a)
- feat(dispatch): auto-inject ORIGIN_CHAT_ID from deliverTo into prompt
- fix(dispatch): prefer group sessions over DM in auto-detected origin

### Changed
- ci: upgrade checkout and setup-node actions to v5
- docs: align packaged runtime path with host layout
- docs: document local npm pack install and upgrade flow
- test: remove dead locals in watcher coverage

## [0.2.1] -- 2026-04-01

### Fixed
- fix(watcher): exit cleanly when session status=done (PR #1)
- fix(watchdog): prevent auto-resolving active sessions with heartbeat + hard ceiling (PR #2)
- fix(gateway): reset idle timer while fetch is in flight (PR #3)
- fix(watcher): prevent premature kill of active subagent sessions with JSONL activity signal (PR #7)
- fix(db): add SQLite busy_timeout (5s) to prevent SQLITE_BUSY on CLI + dispatcher contention
- fix(approvals): prevent double-dispatch race on auto-approved jobs
- fix(watcher): cap deadline extension at min(timeout, 4h) to prevent zombie watchers
- fix(runs): preserve empty string summary/error_message (use ?? instead of ||)
- fix(runs): guard getTimedOutRuns against NULL run_timeout_ms on legacy rows
- fix(gateway): use byte length for Telegram message chunking (4096-byte limit)
- fix(jobs): validate schedule_tz as real IANA timezone via Intl.DateTimeFormat
- fix(dispatcher): wrap delete_after_run cleanup in transaction
- fix(dispatch): remove 4000-char truncation in formatMessageForDelivery
- fix(dispatch): add retry exception path delivery announcement
- fix(dispatch): fix dispatch CLI subcommand routing in bin wrapper

### Added
- feat: v0.2 runtime with identity/trust/authorization/evidence/credential handoff (PR #4)
- feat: x-openclaw-env-inject header for agent task credentials (PR #5)
- feat: [IMAGE:path] marker protocol for shell job image attachments
- feat: auto-delete watcher and watchdog jobs after completion (delete_after_run)
- feat(jobs): add durable payload_model_fallback/auth_profile_fallback fields with same-run fallback retry
- feat: enforce delivery_to as required field on job INSERT
- feat: multi-platform CI (Linux, macOS, Windows)
- docs: trust architecture, multi-agent gateway routing, agent adoption files
- docs: AGENTS.md, CONTEXT.md, JOB-QUICK-REF.md for agent adoption

### Changed
- chore: replace non-ASCII characters with ASCII equivalents (PR #6)
- chore: bump output_excerpt_limit and output_summary_limit defaults to 64KB

## [0.2.0] -- 2026-03-11

### Added
- Strategy pattern refactor: decomposed 614-line `dispatchJob` closure into explicit `DispatchContext` + strategy functions (`prepareDispatch`, `executeStrategy`, `finalizeDispatch`) in new `dispatcher-strategies.js`
- Auth profile resolution for isolated agent turns: `auth_profile` field on jobs supports `'inherit'` (looks up main session profile) or explicit `'provider:label'`
- Drain-error retry: transient infrastructure errors (HTTP 529) bypass normal retry ladder and re-enqueue immediately
- One-shot `at`-style scheduling via `schedule_kind: 'at'` and `schedule_at` fields (schema v18)
- Complete TypeScript type coverage: 26 previously missing function signatures, 4 corrected return types, 51 missing schema columns added to `index.d.ts`
- Expanded type smoke tests from 23 to 192+ lines exercising all typed APIs
- 5 new test coverage areas: dispatcher-utils, dispatch-queue lifecycle, approval timeout/prune/count, run session/context, prompt-context edge cases
- `idempotency`, `taskTracker`, and `teamAdapter` modules now exported from `index.js` for programmatic consumers

### Fixed
- `updateJobAfterRun` null guard prevents crash when job is deleted mid-dispatch
- Shell timeout and retry exhaustion handling corrected
- Boolean job flags normalized for SQLite writes
- Numeric enabled flags treated as disabled on create
- Child jobs can no longer self-fire as autonomous one-shot schedules; due selectors are root-only
- Disabled future one-shot jobs are no longer pruned before they ever run
- Consolidation migration now backfills partial legacy message/task-tracker tables without noisy fallback errors

### Changed
- Default `schedule_tz` changed from `America/New_York` to `UTC` in schema, validation, and setup
- `--json` mode wired through all CLI subcommands (msg, tasks, team, queue, idem) via `emit()`/`fail()` helpers
- Dispatch subsystem portability: `process.execPath` replaces bare `node`, `__dirname`-relative paths replace hardcoded install paths
- Dispatcher reduced from ~1200 lines to ~850 lines; `dispatchJob` is now a 5-line orchestrator (strategy code lives in `dispatcher-strategies.js`)
- `buildDispatchDeps()` wires 36+ dependencies via dependency injection
- Full validation gate moved into local verification commands (`npm run verify:local` / `npm run verify:smoke`); GitHub Actions now runs a single lightweight smoke job
- Test baseline updated to 1410 passed
- Schema baseline is now v23

## [0.1.0] -- 2026-03-08

First public release.

### Added
- Watchdog job type for long-running task monitoring, including dedicated watchdog fields, CLI support, dispatcher handling, and config example scaffolding
- Durable dispatch queue for manual runs, retries, and chain-triggered executions, with persisted run causality via `dispatch_queue_id` and `triggered_by_run`
- Structured shell result persistence on runs: exit code, signal, timeout flag, stdout, and stderr
- Richer shell-failure context for triggered follow-up jobs and agent triage flows
- CLI improvements for machine use and release readiness, including `--json`, `jobs validate`, schema introspection, and improved npm-install defaults
- Safe typed root exports for programmatic tooling (`index.js` + `index.d.ts`)

### Fixed
- Shell timeouts are now classified correctly as `timeout`, with `shell_timed_out` persisted on runs
- Shell retries now exhaust correctly and fire failure children only after the retry ladder is complete
- Consolidated migration skip logic now checks for actual column presence instead of relying on version markers alone
- Runtime startup version logging now reads from `package.json` instead of a stale hardcoded string
- Public-facing docs/examples no longer include private hostnames or deployment-specific Telegram identifiers
- Node 20 compatibility by removing runtime dependence on `node:sqlite` and JSON import attributes

### Changed
- Schema baseline is now `v14`
- Added execution-intent fields, queue / approval / fan-out caps, shell-output offloading, and runtime budget visibility
- Tightened ESLint rules, added TypeScript declaration smoke tests, and enforced global coverage floors
- Extracted dispatcher approvals, delivery, maintenance, and shell helpers into dedicated modules
- Versioning reset to `0.1.0` as the first public release
- Updated verification baseline to `581 passed, 0 failed`

## Pre-release

Internal development versions consolidated into 0.1.0. See git history for details.
