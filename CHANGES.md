# Community changes

Based on installed upstream plugin metadata version 0.7.7. This package adds project write routing, isolated session cursors, configurable per-directory single/combined reads, source-aware MCP reads, and filtering of directly injected retrieval content. No OpenViking server code is included or changed.

Modified/added runtime and test files:

- `codex-memory-plugin/scripts/auto-recall.mjs`
- `codex-memory-plugin/scripts/auto-recall.test.mjs`
- `codex-memory-plugin/scripts/capture-utils.mjs`
- `codex-memory-plugin/scripts/combined-capture.test.mjs`
- `codex-memory-plugin/scripts/combined-read-hooks.test.mjs`
- `codex-memory-plugin/scripts/config.mjs`
- `codex-memory-plugin/scripts/ov-credentials.mjs`
- `codex-memory-plugin/scripts/project-config.mjs`
- `codex-memory-plugin/scripts/project-config.test.mjs`
- `codex-memory-plugin/scripts/project-routing.integration.test.mjs`
- `codex-memory-plugin/scripts/read-routing.mjs`
- `codex-memory-plugin/scripts/read-routing.test.mjs`
- `codex-memory-plugin/scripts/session-start-commit.mjs`
- `codex-memory-plugin/scripts/session-state.mjs`
- `codex-memory-plugin/scripts/shared/profile-inject.mjs`
- `codex-memory-plugin/scripts/shared/recall-core.mjs`
- `codex-memory-plugin/servers/combined-read.mjs`
- `codex-memory-plugin/servers/combined-read.test.mjs`
- `codex-memory-plugin/servers/mcp-proxy.mjs`

Package metadata and installation documentation are community-specific. Upstream notices are retained; see NOTICE.md.

npm 0.4.5 / plugins 0.7.7-project.15 (2026-12-30):
Comprehensive reliability, timeout architecture, redaction, and installer
hardening across Codex, Antigravity / T3 Code, and Claude Code:
- Fix Antigravity retrieval redaction bypass: strip `Created At`/`Completed At`
  tool metadata headers, handle `Encountered error in step execution:` prefixes,
  reset `pendingToolCalls` across turns, and redact all multi-page `read_file`
  and `run_command` reads of OpenViking `.system_generated/steps/*/output.txt`
  spillover files.
- Reclaim abandoned dead-PID (`ESRCH`) and aged corrupt session locks safely
  with atomic `link` creation and inode-checked `.reclaim` serialization; add
  `SIGTERM` -> 3s grace -> `SIGKILL` shutdown and internal capture deadlines.
- Separate MCP tool call timeout (`OPENVIKING_MCP_TIMEOUT_MS=30000`) from hook
  budgets; unify MCP discovery timeout to `5000` ms with lazy re-discovery on
  `callTool`; move harness defaults (`timeoutMs=8000`, `recallTimeoutMs=12000`,
  `profileTimeoutMs=8000`, `recallCompress=false`) into `config.mjs` so
  `ovcli.conf` `plugin.<harness>` overrides are respected and adapter wrapper
  kill timers follow the resolved config.
- Adopt two-stage fast reachability probes (`OPENVIKING_HEALTH_TIMEOUT_MS=2000`)
  plus relaxed work budgets, per-source atomic cooldown files, isolated
  `profile` cooldown (never blocking capture), budget-clipped timeout detection,
  automatic `query_expansion: "off"` downgrade under 7s remaining, `exclude_uris`
  forwarding, URI-only stub and T3 delegated-wakeup filtering, progressive 413
  batch halving/compaction, and `</openviking-read-source>` spoofing defense.
- Fix `install-antigravity` T3 MCP deduplication so sibling MCP servers are
  preserved and destinations are validated before writes; make global
  `npm install -g` `--postinstall` succeed cleanly when `codex` CLI is absent;
  fix `project-config.mjs` symlink `cwd`, subpath trailing slashes, and
  `OPENVIKING_CREDENTIAL_SOURCE=env`; keep machine paths out of project
  `.codex/config.toml` and clean legacy paths in `setup-wizard`; fix Windows
  Claude hook quoting/dedup, GUI version-manager discovery in `run-node.sh`,
  and `ov-memory-doctor` TOML/routing error handling; include all 20 standalone
  Codex test suites in `npm test` (358 tests) and enforce entrypoint executable
  bits in `verify-package.mjs`.

npm 0.4.4 / plugins 0.7.7-project.14 (2026-12-18):
Eliminate multi-second hook and MCP stalls when one OpenViking library is
unreachable (packet drop / VPN offline):
- Flush stdout and call `process.exit(0)` in `session-start-commit.mjs` and
  `auto-recall.mjs` so aborted undici TCP sockets no longer hold hook processes
  open for 6-10 extra seconds.
- Separate short `/health` probe timeouts (`OPENVIKING_HEALTH_TIMEOUT_MS`,
  default `1500` ms) from capture/search timeouts, skip already-failed primary
  sources during combined `SessionStart` profile fallback, and stop redundant
  `/recall` fallback after a context-search timeout.
- Add shared timeout-only circuit-breaker cooldown (`OPENVIKING_SOURCE_COOLDOWN_MS`,
  default `60000` ms, stored under `<stateDir>/source-health/cooldown.json`)
  with separate `health` and `search` scopes so subsequent hooks skip timed-out
  sources in 0 ms while preserving immediate recovery for fast errors.
- Add timeout cooldown to combined MCP discovery and runtime tool calls in
  `combined-read.mjs` (plus `OPENVIKING_MCP_DISCOVERY_TIMEOUT_MS`, default
  `2500` ms in Antigravity/Claude adapters) so `tools/list` no longer re-stalls
  immediately after startup discovery.

npm 0.4.3 / plugins 0.7.7-project.13 (2026-12-18):
Rewrite `README.md` for clearer GitHub and npm readability with a streamlined
3-step quick start, unified Codex / Antigravity / Claude Code overview tables,
recall tuning reference, and collapsible manual/source installation sections.

npm 0.4.2 / plugins 0.7.7-project.13 (2026-12-18):
Unify smart auto-recall gating, digest purification, cross-turn URI dedup,
30-day stale `recall-dedup/` pruning, and tighter combined-read timeouts
(`3500` / `6000` ms) across Codex, Antigravity / T3 Code, and Claude Code via
shared `codex-memory-plugin/scripts/shared/recall-guard.mjs`. Switch
Antigravity and Claude Code `servers/mcp-proxy.mjs` launchers to in-process
single-Node execution (halving idle MCP processes/memory), prevent empty Turn-1
outages from prematurely locking `recalledOnce`, normalize `package.json` `bin`
paths and `+x` permissions for zero-warning npm publishing, and document all
recall env vars in `README.md`.

npm 0.4.1 / antigravity-memory-plugin 0.7.7-project.12 (2026-12-17):
Optimize Antigravity `PreInvocation` auto-recall latency and context hygiene:
add `isLowSignalRecallPrompt` to skip short acknowledgements and generic
follow-ups (opt-out via `OPENVIKING_RECALL_SKIP_LOW_SIGNAL=0`) while
preserving prompts with concrete recall signals; deduplicate consecutive
identical prompts per session (`recall-dedup/<sessionId>.json`) so async
subagent/background-task wakeups that reset `invocationNum` to `0` do not
repeat recall; and tighten default combined-read budgets
(`OPENVIKING_TIMEOUT_MS=3500`, `OPENVIKING_RECALL_TIMEOUT_MS=6000`).

npm 0.4.0 / claude-memory-plugin 0.7.7-project.11 (2026-12-17):
Add `claude-memory-plugin/` and `openviking-project-memory install-claude` for
full Claude Code support (including standalone Claude Code CLI and T3 Code's
Claude Agent). Reuses the bundled `codex-memory-plugin` project write routing,
single/combined multi-library reads, MCP proxy, and all 4 lifecycle hooks
(`SessionStart`, `UserPromptSubmit`, async detached `Stop`, and `PreCompact`)
with isolated Claude session state (`~/.openviking/claude-plugin-state`) and
logs (`~/.openviking/logs/claude-hooks.log`). The Claude transcript adapter
filters `isMeta`, `isSidechain`, and `thinking` blocks, strips T3 Code and
Claude `<system-reminder>` wrappers, and preserves retrieval-omission filters
for `mcp__openviking-memory__*` tool outputs. `install-claude` merges hooks into
`~/.claude/settings.json` without disturbing existing user hooks, links all 4
skills into `~/.claude/skills/`, and registers the stdio MCP server in
`~/.claude.json` with atomic `0600` backups.

npm 0.3.0 / antigravity-memory-plugin 0.7.7-project.10 (2026-12-17):
Add `antigravity-memory-plugin/` and `openviking-project-memory install-antigravity`
to bring the full project write routing, single/combined multi-library reads,
skills, MCP proxy, auto-recall, and auto-capture lifecycle to standalone
Antigravity (`agy`) and T3 Code. The Antigravity adapter translates strict
protojson hook contracts (`SessionStart`, `PreInvocation` gated on
`invocationNum === 0`, and async detached `Stop`), forwards workspace `cwd` from
hook stdin so project routing works even though Antigravity spawns hooks from
the plugin root, strips T3 Code and Antigravity user-prompt envelopes,
normalizes Antigravity `transcript_full.jsonl` into OpenViking capture turns
while keeping retrieval-omission filters active, and isolates Antigravity
session state (`~/.openviking/antigravity-plugin-state`) and logs from Codex.
`install-antigravity` registers the plugin and stdio MCP server with private
`0600` backups and deduplicates symlinked T3 Code `mcp_config.json` when T3 Code
already configures `openviking-memory` globally. Existing Codex configuration,
credentials, and `codex-memory-plugin` behavior remain unchanged.

npm 0.2.1 / plugin 0.7.7-project.9 (2026-11-16):
`openviking-project-memory setup` offers reconfigure libraries and defaults,
adjust project rules without re-entering connections or changing the default
read mode, preserve and exit, or cancel. The project-only entry can still
change global activation. Personal-only and team-only setups support all projects or selected
projects. Dual-library setups choose a personal default, a team default, or
default-off with explicit projects. Library roles describe usage rather than
deployment location; team-only setup requires no personal library. Keys are
hidden on input. Configuring two libraries does not enable combined reads:
read scope is chosen separately and defaults to the current write library.
Full setup with default-off requires at least one explicitly enabled project.

Multiple project paths can select a saved personal/team library, follow the
default, use a custom connection, disable memory, or preserve existing rules.
Shared selections use user-level read-routing.json writeDirectories roles and
sourceUrls approvals, without project Key copies or new registry entries.
Custom connections retain project ovcli.conf and registry approval, Git ignore
checks and local info/exclude updates; tracked credentials are refused and
invalid connections fail closed. Returning to a shared library backs up and
removes the project connection and its approval. Directory inheritance uses
the nearest parent rule; existing user-level rules can be preserved or cleared.
Unlisted projects keep their own explicit switches and independent connections.

Setup shows the complete plan before a final save confirmation, writes private
0600 configuration files and backups (centralized under user setup-backups
with an original-path manifest), and rolls back written files on failure
(reporting any incomplete restoration). Installation still preserves existing
connection files or environment configuration and points to setup for changes;
first interactive installation without a connection opens the complete wizard.
New registrations leave the plugin and independent MCP disabled until setup
confirms activation; reinstallations retain existing switches. CI and missing
terminals skip questions. Chinese postinstall messages explain registration,
preserved connections, manual setup, cancellation and restart requirements;
setup errors do not print exception secrets. Connection formats and routing
are validated without network or Key-permission probes, and environment
connection/identity overrides must be removed before changes. Manual
configuration examples remain reference material; real memory-service validation
is separate from the isolated regression suite.

Wizard wording consistently distinguishes global defaults from project settings,
and explicitly labels separate and combined reads. Combined MCP discovery gives
each source a shared five-second deadline across initialization and tool listing;
a stalled source cannot block the healthy source at startup or on tools/list.
Reads skip sources still awaiting successful discovery, preserve healthy source
results, and report a tool error only when all selected sources fail. Failed
discovery is retried by tools/list; writes remain pinned to the primary source.
Regression coverage includes either source offline or stalled, multi-stage
discovery timeouts, both sources offline, recovery, and automatic recall.

npm distribution (0.1.0 / plugin 0.7.7-project.5): publish as
`@haowux/openviking-project-memory`; global installation registers the local
marketplace and plugin, configures independent stdio MCP with absolute paths,
and enables new installations globally. Reinstallation preserves existing
disabled settings. The installer backs up Codex configuration with private
permissions, preserves unrelated settings, and restores the prior plugin
enabled setting on failure. `openviking-project-memory install` retries
registration; `openviking-project-memory setup` reuses the connection wizard.
Installation tests cover configuration merging, old-path migration, failure
recovery and npm lifecycle behavior. Plugin identifiers remain compatible;
connection, routing and memory files are not changed by registration.

npm 0.1.1 / plugin 0.7.7-project.6: global installation and manual registration
offer connection setup through the controlling terminal, so npm's captured
lifecycle output no longer hides the first-run wizard. Existing connection
files and environment credentials are preserved. CI and installations without
an interactive terminal skip questions; cancelled or failed connection setup
can be retried with the existing setup command. No dependency is added.

Package-only adaptation: doctor marketplace identity and its reference skill text use `openviking-project`; original upstream installers remain reference files and are not the installation method for this package.

Version 0.7.7-project.3 adds scripts/ov-memory.mjs, scripts/ov-memory.test.mjs, shared resolver exports, skills/ov-memory/SKILL.md and the package root command launcher. Read/write routing behavior and credentials are preserved.

Documentation synchronization (2026-11-05): use generic Experience search/read
tools consistently; replace the legacy v0.6.0 verification SOP with current
package checks and live-verification boundaries; document connection-scoped
state paths; mark the retained upstream README as historical; align the root
README's core verification command. No runtime behavior changes.
Doctor documentation also follows local community installation, scoped state,
project-aware credentials and independent MCP disablement.

Version 0.7.7-project.4 fixes the full-package review findings:
HTTP redirects are rejected; approved project configuration is parsed once;
request and session state share fixed identities; Stop, PreCompact and cleanup
serialize session mutations and persist each successful batch; unassigned or
corrupt cursors are preserved; single-source MCP validates configuration before
tool requests; combined tools rediscover previously unavailable sources;
capture limits apply to uploaded text parts; doctor understands project-only
activation and avoids upstream installer advice; tests isolate user settings;
hook paths are quoted; package validation checks complete file coverage and
runtime references. Regression tests use synthetic data and local mock services.

Repository distribution: use a fixed openviking-project-memory directory and AEALab GitHub repository; ignore Git metadata during source verification. Plugin runtime behavior is unchanged.

SessionStart lock isolation: a busy or abandoned session lock is logged and
skipped during initialization, orphan commit and cursor cleanup, so other
sessions can still be processed. Locked state and lock files remain intact;
other errors retain their existing failure behavior. Regression tests cover
recent, idle, expired-cursor and current-session locks.

Narrow defensive checks: configuration paths no longer count as connection
identity; capture filters confirmed retrieval results before truncation while
preserving ordinary tool examples; session archive routing checks URI fields
instead of search text; status can read configuration symlinks while mutations
still refuse them; secondary actor reads without a configured peer return a
source error instead of widening to all peers. Identity and enrollment checks,
primary-only writes and existing session locks remain in place.

Combined read tools no longer advertise the upstream output schema after their
results are wrapped by source; direct write tools retain their original schema.
Connection comparisons normalize equivalent URL spellings, including host case
and default ports, while preserving endpoint path differences. Verified legacy
routes gain a canonical identity without moving cursors or locks; unverified
legacy bindings remain blocked. Initial routes are published atomically without
overwriting another connection's binding, and diagnostics include legacy state
directories.
