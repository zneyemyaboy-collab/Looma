# Agent Control Release Notes

> Plain-language English release notes for end users covering key additions, improvements, and fixes in each version. Keep this file in sync with `RELEASE_NOTES.md` whenever user-visible changes ship; the in-app "Version & Updates" modal loads it automatically for non-Chinese UI locales.

## v0.2.10 (2026-12-07) — 10s Manual LAN Direct Switch Timeout

Summary: Extended the manual Direct Switch watchdog timeout from 4.5s to 10s to better tolerate slow cross-node wireless Mesh connections.

### Added

- add config icon to scrollable provider tabs and hide unavailable agents by default
- add terminal drawer, ZCode & generic ACP CLIs, IQ Bench, usage analytics, and security hardening
- add pasted file upload, Flash dispatch planner, and unify RemoDeck branding
- add sprite fullscreen phone call, single-entry orchestration, and park updates
- add task tree, shared memory vault, skill sync, and hub bindings
- add cross-platform launchers, icons, and updater improvements
- pinned tickets with acceptance criteria, automation cards, follow-up context
- judge harvest and write answers with the model by default
- conversational assistant panel, park tour, HUD action badges, mobile drawer
- read-only Q&A, park signals, work-order cards, tour and alias memory
- butler sprite, sprite brain state machine, building signal badges
- realign clients after an upstream history rewrite
- allow auto-compact thresholds up to 900K
- Mermaid diagrams, unarchive actions, 3D factory and stats polish
- bilingual user-facing release notes in update panel
- detect Homebrew cask installs for CLI maintenance
- AGY auto-compact before send and archived-thread recovery
- opt-in shared memory vault with one-line session pointer
- add 14-second animated overview GIF to Chinese and English READMEs

### Improved

- unify sprite dispatch and confirmation flow onto server proposals
- extract shared NdjsonWorkerClient and harden test runner stability
- split sprite controller and assistant service by responsibility
- retire legacy voice call modal and coordinator

### Fixed

- extend manual LAN direct switch timeout to 10s
- disable unsolicited auto-LAN redirect and relax switch timeout to 4.5s
- use sliders settings icon for provider tabs config button
- sync hidden agent tabs, filter composer accounts, and fix npm/quota discovery
- wait for process exit and port release before restart
- avoid false launcher bootstrap when server is already running
- harden antigravity ACP lifecycle, scheduler labels, and relay switcher
- give the sprite conversation room while typing on mobile
- keep card actions working when a card changes type; flatten card buttons
- compact thread tails, evidence time budget, readable card lines
- keep full utterances, prefer whisper turbo with project hotwords, ask back on unresolved targets
- hide child console windows for git, sqlite3, codex, and voice spawns
- use env -u CLAUDE_CONFIG_DIR for default profile CLI login
- improve mobile layout responsiveness for Dream Factory list mode
- deduplicate Cockpit desktop dedicated CLI profiles during discovery
- brace REMOTE_MODE before full-width punctuation for macOS bash 3.2

### Notes

- refresh RemoDeck pain-point intro and 3D overview GIFs
- upgrade check-syntax with AST no-undef, ESM graph, and HTML invariants
- Merge branch 'feat/sa-c-panel' into feat/sprite-assistant
- Merge branch 'feat/sa-b-3d' into feat/sprite-assistant
- scaffold stylesheets for sprite assistant phase 1
- strip maintainer-specific data and add no-private-content rule
- rename project and repository links to RemoDeck
- switch license from AGPL-3.0-only to MIT
- revamp landing page, restore README.zh-CN.md, and use raw.githubusercontent install URLs
- refresh overview GIFs with upgraded 3D Dream Factory and Sprite Assistant UI
- use raw.githubusercontent.com URLs in English README

## v0.2.9 (2026-12-06) — Smarter LAN Direct Switch

Summary: Disabled unsolicited auto-redirect to LAN on shared WAN IPs in favor of the one-tap manual Direct Switch button, and relaxed the LAN switch timeout from 1.8s to 4.5s for wireless Mesh stability.

### Added

- add config icon to scrollable provider tabs and hide unavailable agents by default
- add terminal drawer, ZCode & generic ACP CLIs, IQ Bench, usage analytics, and security hardening
- add pasted file upload, Flash dispatch planner, and unify RemoDeck branding
- add sprite fullscreen phone call, single-entry orchestration, and park updates
- add task tree, shared memory vault, skill sync, and hub bindings
- add cross-platform launchers, icons, and updater improvements
- pinned tickets with acceptance criteria, automation cards, follow-up context
- judge harvest and write answers with the model by default
- conversational assistant panel, park tour, HUD action badges, mobile drawer
- read-only Q&A, park signals, work-order cards, tour and alias memory
- butler sprite, sprite brain state machine, building signal badges
- realign clients after an upstream history rewrite
- allow auto-compact thresholds up to 900K
- Mermaid diagrams, unarchive actions, 3D factory and stats polish
- bilingual user-facing release notes in update panel
- detect Homebrew cask installs for CLI maintenance
- AGY auto-compact before send and archived-thread recovery
- opt-in shared memory vault with one-line session pointer
- add 14-second animated overview GIF to Chinese and English READMEs

### Improved

- unify sprite dispatch and confirmation flow onto server proposals
- extract shared NdjsonWorkerClient and harden test runner stability
- split sprite controller and assistant service by responsibility
- retire legacy voice call modal and coordinator

### Fixed

- disable unsolicited auto-LAN redirect and relax switch timeout to 4.5s
- use sliders settings icon for provider tabs config button
- sync hidden agent tabs, filter composer accounts, and fix npm/quota discovery
- wait for process exit and port release before restart
- avoid false launcher bootstrap when server is already running
- harden antigravity ACP lifecycle, scheduler labels, and relay switcher
- give the sprite conversation room while typing on mobile
- keep card actions working when a card changes type; flatten card buttons
- compact thread tails, evidence time budget, readable card lines
- keep full utterances, prefer whisper turbo with project hotwords, ask back on unresolved targets
- hide child console windows for git, sqlite3, codex, and voice spawns
- use env -u CLAUDE_CONFIG_DIR for default profile CLI login
- improve mobile layout responsiveness for Dream Factory list mode
- deduplicate Cockpit desktop dedicated CLI profiles during discovery
- brace REMOTE_MODE before full-width punctuation for macOS bash 3.2

### Notes

- refresh RemoDeck pain-point intro and 3D overview GIFs
- upgrade check-syntax with AST no-undef, ESM graph, and HTML invariants
- Merge branch 'feat/sa-c-panel' into feat/sprite-assistant
- Merge branch 'feat/sa-b-3d' into feat/sprite-assistant
- scaffold stylesheets for sprite assistant phase 1
- strip maintainer-specific data and add no-private-content rule
- rename project and repository links to RemoDeck
- switch license from AGPL-3.0-only to MIT
- revamp landing page, restore README.zh-CN.md, and use raw.githubusercontent install URLs
- refresh overview GIFs with upgraded 3D Dream Factory and Sprite Assistant UI
- use raw.githubusercontent.com URLs in English README

## v0.2.8 (2026-12-05) — Desktop Launcher, Windows Restart & Account Filtering Stability

Summary: Fixed false desktop launcher bootstrap when already running, Windows upgrade/restart port conflicts, composer available-account filtering, and multi-Node CLI upgrades.

### Added

- add terminal drawer, ZCode & generic ACP CLIs, IQ Bench, usage analytics, and security hardening
- add pasted file upload, Flash dispatch planner, and unify RemoDeck branding
- add sprite fullscreen phone call, single-entry orchestration, and park updates
- add task tree, shared memory vault, skill sync, and hub bindings
- add cross-platform launchers, icons, and updater improvements
- pinned tickets with acceptance criteria, automation cards, follow-up context
- judge harvest and write answers with the model by default
- conversational assistant panel, park tour, HUD action badges, mobile drawer
- read-only Q&A, park signals, work-order cards, tour and alias memory
- butler sprite, sprite brain state machine, building signal badges
- realign clients after an upstream history rewrite
- allow auto-compact thresholds up to 900K
- Mermaid diagrams, unarchive actions, 3D factory and stats polish
- bilingual user-facing release notes in update panel
- detect Homebrew cask installs for CLI maintenance
- AGY auto-compact before send and archived-thread recovery
- opt-in shared memory vault with one-line session pointer
- add 14-second animated overview GIF to Chinese and English READMEs

### Improved

- unify sprite dispatch and confirmation flow onto server proposals
- extract shared NdjsonWorkerClient and harden test runner stability
- split sprite controller and assistant service by responsibility
- retire legacy voice call modal and coordinator

### Fixed

- sync hidden agent tabs, filter composer accounts, and fix npm/quota discovery
- wait for process exit and port release before restart
- avoid false launcher bootstrap when server is already running
- harden antigravity ACP lifecycle, scheduler labels, and relay switcher
- give the sprite conversation room while typing on mobile
- keep card actions working when a card changes type; flatten card buttons
- compact thread tails, evidence time budget, readable card lines
- keep full utterances, prefer whisper turbo with project hotwords, ask back on unresolved targets
- hide child console windows for git, sqlite3, codex, and voice spawns
- use env -u CLAUDE_CONFIG_DIR for default profile CLI login
- improve mobile layout responsiveness for Dream Factory list mode
- deduplicate Cockpit desktop dedicated CLI profiles during discovery
- brace REMOTE_MODE before full-width punctuation for macOS bash 3.2

### Notes

- refresh RemoDeck pain-point intro and 3D overview GIFs
- upgrade check-syntax with AST no-undef, ESM graph, and HTML invariants
- Merge branch 'feat/sa-c-panel' into feat/sprite-assistant
- Merge branch 'feat/sa-b-3d' into feat/sprite-assistant
- scaffold stylesheets for sprite assistant phase 1
- strip maintainer-specific data and add no-private-content rule
- rename project and repository links to RemoDeck
- switch license from AGPL-3.0-only to MIT
- revamp landing page, restore README.zh-CN.md, and use raw.githubusercontent install URLs
- refresh overview GIFs with upgraded 3D Dream Factory and Sprite Assistant UI
- use raw.githubusercontent.com URLs in English README

## Unreleased

### Added

- **Session "Follow-up" Flag & Topbar Auto-Summary**: Mark sessions that still need follow-up so they stand out across the sidebar, project board, task strip, overview, and top bar. Enabling follow-up automatically generates a concise background summary of what the session is waiting on (with deterministic local fallback when no lightweight model is available), and clicking the top-bar pill lets you edit the note, re-summarize, or mark it resolved—plus a sidebar filter when follow-up items exist.
- **Codex token import and refresh**: Import `auth.json` or automatically extract complete credentials from prose, code blocks, and wrapped JSON, then refresh OAuth tokens through Codex's native flow. Every replacement preserves the original file in that instance's credential inbox, with account labels, timestamps, and one-click restore. Restoring also preserves the outgoing credentials.
- **Built-in interactive terminal drawer (`Ctrl+\``)**: Open a real PTY shell right inside RemoDeck aligned with your active project directory—complete with multiple tabs, resizable/maximizable drawer, 1-click presets for detected CLIs (Codex, Claude, Agy, OpenCode, Gemini, Aider, Pi), "Insert output to AI", and mobile quick keys over relay-compatible HTTP/SSE.
- **First-run engine onboarding & in-app login**: New users can install and sign in to **Codex** (browser OAuth, device code, or API key), **Claude Code (API Supported)** (Claude.ai subscription, Console, or Anthropic-compatible API Key/Base URL presets for DeepSeek, Kimi, Zhipu GLM, MiniMax, Alibaba Bailian, Volcengine Ark, SiliconFlow, Anthropic API, or custom relays), **Antigravity (`agy`)**, Grok, Qoder, and ZCode directly inside RemoDeck without juggling external terminals or apps; Instance Manager also supports configuring and one-click probing Claude API endpoints (keys stay in native `settings.json` and are never echoed back).
- **ZCode (Z.AI) support**: Added native ZCode integration with automatic CLI and desktop-runtime discovery, read-only SQLite session history sync, in-app `zcode login` OAuth flow, dynamic model/thought-level switching, streaming tool/reasoning updates, permission and user-input approvals, and turn cancellation.
- **Auto-discover local ACP CLIs at startup & on-demand rescan**: Built a generic ACP provider base (`GenericAcpProvider`) that automatically detects and connects installed **Gemini CLI, OpenCode, Qwen Code, Kimi Code, CodeBuddy, iFlow CLI, Cline, Goose, Kiro CLI, Auggie, GitHub Copilot, and Mistral Vibe** binaries (including `~/.bun/bin`, `~/.volta/bin`, and `~/.cargo/bin`) with full structured chat, approval cards, `/goal`, execution stats, and search indexing—plus optional `<dataDir>/custom-clis.json` overrides and one-click hot rescan.
- **Universal cross-platform Computer Use skill (`remodeck-computer-use`)**: Added a cross-platform Accessibility-Tree desktop automation skill (`agent-desktop`) with multi-client skill sync and one-click runtime check/install in Settings and `remodeck skill`.
- **SVG IQ Bench & read-only share page**: Benchmark multiple agents, models, and reasoning efforts side-by-side on live animated SVG tasks—with live latency/speed metrics, blind reveal, clean-stage video recording, offline single-file HTML export, and shareable read-only web links that can mask local account labels.
- **Local Usage Analytics (`remodeck usage`)**: Privately track UI clicks and panel dwell funnels locally on disk (with zero prompts, titles, or local paths logged), inspect underused features or generate an AI declutter prompt in-app, or query via `remodeck usage`.
- **Local app desktop launch & read-only share links**: Launch installed local companion apps directly on your desktop when browsing locally (blocked remotely for safety), and create scoped, optional read-only relay share links per app with independent revocation.

### Improved

- **CLI version checks & auto-update across all engines**: Expanded CLI maintenance beyond Codex and Claude to **Grok, Qoder, Antigravity (`agy`), ZCode**, and auto-discovered ACP CLIs (Gemini CLI, OpenCode, Qwen Code, Cline, Auggie, Copilot), respecting each tool's real install source (npm, Homebrew, native self-update, or desktop-bundled runtime).
- **Attachment picker supports any file type**: The composer attach button (including mobile hold-to-talk mode) now accepts documents, PDFs, archives, audio/video, and any other file alongside images. Non-image files (and browser-undecodable images) are saved to the host temporary uploads folder and shown as previewable, removable attachment chips until sent.
- **Task tree grouped as Factory → Project → Main task → Subtask**: The tasks modal now folds tasks by factory, then by project, with open/total counts on each group. Tasks that belong to no factory go to "Standalone workspaces" (project named after the working directory) or "Misc".
- **Deterministic task placement rules**: A main task is placed by a fixed order: manual pin → longest working-directory match → project recorded at creation → project of a linked session → fallback group. The same work always lands in the same parent/child chain, and subtasks always follow their main task. Task details show which rule placed it.
- **Duplicate tasks merge automatically**: Asking for an open task with the same title in the same project (ignoring case, punctuation, and filler words like "please" or "continue") merges into the existing task and logs it in the timeline instead of creating a duplicate.
- **Pin a task to a project**: Change a main task's project from its details panel to pin it; choose "Auto (by rules)" to hand it back to the rules.
- **Dispatch split by project**: An instruction dispatched to several projects now creates one main task per project; only multiple routes within the same project become subtasks of one main task.
- **Upgraded Execution Statistics**: Added a plain-language model speed and reliability leaderboard, sortable metric columns, trend charts, and recent per-turn breakdowns to compare models and reasoning levels at a glance.
- **Weekly automatic memory compaction & snapshot rollback**: Shared memory now runs weekly rule and semantic cleanup with automatic snapshots before edits so you can inspect diffs or roll back any compaction safely.
- **LAN auto-switch, stateless Relay v2 & 24-concurrent app forwarding**: Automatically detects when your phone is on the same LAN as your host for one-tap direct switching (with automatic watchdog fallback), upgrades relay auth to stateless HMAC cookies, and supports 24 concurrent app requests / 6 SSE streams.
- **Cross-tab shared SSE & automatic thread-load retry**: Multiple browser tabs on the same origin share a single EventSource via Web Locks + BroadcastChannel and seamlessly promote a new leader when tabs close; transient thread read errors retry automatically.
- **3D Factory & Sprite simplification with WebGL context recovery**: Streamlined the 3D inspector and Sprite cards for clarity and added automatic WebGL context-lost recovery so the 3D view bounces back cleanly.
- **Directory preview, multi-select & skippable multi-question cards**: File previews now browse directory listings safely (hiding sensitive files and escaping symlinks), bulk thread selection is smoother, and multi-question approval cards support skipping individual prompts cleanly.

### Fixed

- **CLI upgrades targeting another installation**: Fixed npm-installed CLIs such as CodeBuddy on macOS / Linux reporting a successful update command while the active version stayed unchanged when multiple Node installations coexist. Upgrades now explicitly target the active CLI's installation directory.

## v0.2.7 (2026-11-27) — Sprite Upgrade: Real AI Assistant, Fullscreen Chat, and Live Voice Call

Summary: The sprite is no longer limited to rigid progress templates—chat freely, brainstorm plans with full awareness of your park, tickets, and memories, open fullscreen from any screen, or switch to a live full-screen voice call that can execute approvals, continuations, and dispatches.

### Added

- **Tree-structured Tasks & Cross-Session Linking**: Keep multi-session work organized in parent/child task trees instead of flat threads—pin any reply as a planning anchor (`Pin plan`) for one-click jump-back, spawn sibling or subtask sessions while the original session keeps running (with lazy draft creation and same-directory sibling warnings), attach external sessions, and track append-only progress timelines.
- **Built-in Shared Memory & `remodeck-memory` Skill**: Out-of-the-box shared memory and task CLI (`remodeck task`, `remodeck memory`, `remodeck skill`) with optional custom Obsidian vault path and one-click skill sync for Claude Code, Codex, and Antigravity.
- **Fullscreen AI assistant**: Tap "Sprite" in the top bar from any page (or the expand icon in 3D) for a clean full-screen chat with Markdown replies, live model switching, and confirmation cards before write actions; pauses background 3D rendering to save battery.
- **Full-screen live voice call**: Tap "Voice Call" for a glowing orb call screen with continuous listening, single-round-trip ASR + LLM + TTS, barge-in without clipping first words, mute/keyboard controls, call minimization without disconnecting, and a toggle between auto-run and ask-first for actions.
- **Browser paste & drop upload for any file**: Pasting or dropping non-image files (PDFs, docs, code) in the composer automatically uploads them locally and inserts clickable file links.

- **Butler robot look**: A larger butler robot replaces the old sprite. Its face screen changes with its state (patrol, thinking, good news, worry, listening, and more), it patrols buildings that need attention, and tapping its speech bubble takes you straight there.
- **Ask for progress in plain words**: Ask things like "how is the demo shop going" or "where is it stuck" in the sprite panel. It shows which threads, commits, and task cards it is checking, answers with where things stand first, then lists sources you can tap to open the thread or fly to the building. When a name is ambiguous it offers two candidates and remembers your pick.
- **Building signal badges and work orders**: Each building label shows its most urgent mark: `!` waiting on you, `$` ready to harvest, a construction sign for stalled. Inferred-only cases show a faint dashed "$ likely harvest". Tap a mark to open a work-order card: resume (sent back to the original thread, never a new one), harvest, remind me later (8 AM tomorrow), park, or mark done.
- **Park tour and catch-up**: On your first visit of the day, or after being away two hours or more, the sprite walks you through the buildings that need attention; if nothing does, it says one line and stays out of the way.
- **HUD action counters**: New "waiting / harvest / stalled" counters in the HUD fly you to each building in turn. Lv, likely-harvest, running staff, overclock, and the rest of the game layer are all kept.
- **Sprite memory**: Settings now list the line aliases the sprite has learned, with one-tap clear.
- **Pin a thread as a ticket, with acceptance criteria**: Tap "Pin as ticket" in the thread's More menu or on a reminder card. A model drafts a goal and 1–4 checkable acceptance criteria from the thread, and you can edit them any time. Harvest then lights gold only when every criterion is met, and the card says what is still missing. A ticket that goes 3 days without movement resurfaces. Resuming from a ticket card sends the goal and criteria along and runs in Goal mode until they are met. Say "my tickets" to the sprite to see where each one stands.
- **Scheduled-task results surface in the park**: A scheduled run that fails to start becomes a "!" card with the reason and a "Retry" button. Threads started by a scheduled task are labelled with that task. Results from tasks that run in your home folder, outside any line, get their own stop on the park tour.

### Improved

- **Unified RemoDeck branding**: Web UI, relay pages, and macOS / Windows / Linux desktop shells now consistently display **RemoDeck** and clean up legacy shortcuts during install/upgrade.
- **Faster smart-dispatch planning & tier routing**: Smart dispatch defaults to lightweight planning with automatic fallback across healthy providers, and keeps metrics/collection jobs on fast models.
- **Confirm-before-dispatch**: When you say "dispatch …", the sprite first restates who will do what on which line and only sends after you confirm; ordinary questions are no longer mistaken for dispatches.
- **Harvest is judged by a model**: After each round in a thread, the sprite asks a model (through the Gemini / Codex / Claude CLIs you are already signed in to) whether the work was delivered and actually verified. Gold "harvest" lights up only with hard evidence, and the card shows that evidence; claims without proof stay dark. Stage-based guesses still show "likely harvest", and the old wording rules are the fallback when no model is available.
- **Follow-ups keep their context**: When you follow up with "what about it" or "then what", the sprite passes the previous few turns to the model so it understands what you mean. The old "car mode" is now hands-free mode: the sprite panel header has a visible "Hands-free" button that listens, speaks replies, and lets you interrupt by talking.
- **Answers are written by a model by default**: Progress and history questions are condensed by a model into a few lines, each with a source; the template is only the fallback when no model answers or the answer lacks sources.
- **An opening line with a point of view**: Opening the panel tells you which line deserves a look right now with one suggested action; quick prompts adapt to the selected building.
- **Cleaner mobile layout**: The HUD fits on one row with quality, perspective, and stock-take tucked into "⋯"; the sprite opens as a bottom drawer that also holds the dispatch input.

### Fixed

- **No more stray background threads**: Internal threads used for automatic stock-takes and planning no longer show up in the thread list, search, or completion alerts, and don't count as running staff.

## v0.2.6 (2026-11-25) — Global Search, Human-Verify Panel, Codex Compatibility Mode, and Thread Polish

Summary: Adds cross-thread global search and a "needs you in person" verification panel, a compatibility mode for Codex accounts restricted to the official client, and fixes a batch of thread-history, quota-display, and paste issues.

### Added

- **Global thread search**: Search content across all Codex / Claude / Antigravity threads by keyword; hits show a context snippet and jump straight to the thread.
- **Human-verify panel**: When an automated flow hits a captcha, QR scan, or any step only you can do, a verification panel (plus a floating HUD on macOS) appears; finish it, submit, and the flow continues. Other projects can plug in through the generic API.
- **Folder picker for new threads**: Pick the working directory with the native folder dialog when starting a thread — macOS, Windows, and Linux.
- **Codex compatibility mode**: When an account is limited to the official client, you are prompted and can switch to a compatibility mode, and switch back to the default any time.
- **Tidier thread titles**: Titles follow a "subject｜topic" format; once locked they are no longer overwritten by drifting upstream titles, and forks inherit a clean title.

### Improved

- **More accurate quota**: Claude's 5-hour and weekly windows reflect real data, stale samples no longer masquerade as "plenty", and the last view is kept if a refresh fails.
- **Readable sleep state**: While Codex waits or sleeps, the activity panel says so and clears leftover hints when it ends.
- **Sturdier long-content preview**: Large-file preview, bare-URL linking (stops correctly at CJK punctuation and bold markers), and paths containing spaces are all more reliable.
- **3D factory and project board**: More interaction and styling polish, clearer project board information.
- **More complete Antigravity history**: Question cards, error steps, and retry state now show up in history.

### Fixed

- **Fork history no longer balloons**: Repeated refreshes do not duplicate turns; a new turn adds exactly one.
- **Reading position no longer jumps to the top**: Staying put or loading earlier history in a long thread no longer snaps back to the first turn, and collapsed state does not leak between turns.
- **Cleaner image paste**: Copying images from Lark, Finder, etc. strips the attached local path or filename while keeping your own text and normal links.
- **Messages sent while busy are kept**: When Codex is busy, text and images stay queued and are sent automatically once idle.

## v0.2.5 (2026-11-24) — In-Car Voice: Full Sentences, Accurate Project Names, Ask-Back

Summary: Fixed the issues that hurt voice use while driving most — sentences cut in half, misheard project names, and replies that ran too long.

### Added

- **"Heard you" chime**: Voice calls and the Sprite Assistant play a short chime when they catch the end of what you said, so you know it was received without looking.
- **Ask-back when a project isn't found**: Instead of reading out a technical error, voice now asks "A or B?" — just say the project name to continue.

### Improved

- **Sentences stay whole**: Pauses of up to 1.6 seconds no longer split one sentence into two, so you can think mid-sentence while driving.
- **Better project-name recognition**: Speech recognition now prefers the more accurate Whisper turbo model and is primed with your project names and common terms.
- **Clearer audio**: The microphone filter now keeps more high-frequency detail, which helps with sounds like "s" and "sh".
- **Shorter replies**: Spoken replies lead with the conclusion and stay within a sentence or two.

### Fixed

- **Nothing is lost while the AI is busy**: Extra sentences spoken while the AI was thinking or talking used to be dropped; they are now stitched together and sent in full.
- **Sprite barge-in keeps your first words**: Interrupting the Sprite while it speaks no longer loses the start of what you said.

## v0.2.4 (2026-11-21) — 3D Dream Factory Polish, LAN Switch & Anonymous Usage Ping

Summary: Upgraded the 3D Dream Factory overview and Sprite Assistant, added quick LAN access switching, improved file/image previewing, and introduced an opt-out anonymous startup ping.

### Added

- **Quick LAN Access Switching**: View and switch local network URLs directly so phones and tablets on the same Wi-Fi can connect effortlessly.
- **Opt-Out Anonymous Usage Ping**: Sends a lightweight startup/daily ping containing only a hashed instance ID, version, OS, arch, and Node major version; disable anytime via `AGENT_CONTROL_DISABLE_TELEMETRY=1` or `DO_NOT_TRACK=1`.

### Improved

- **3D Dream Factory & Sprite Assistant**: Enhanced 3D workspace visuals, mission overview sync, and sprite status feedback.
- **Higher AGY Auto-Compact Threshold**: Allows raising the Antigravity pre-send auto-compact threshold up to 900K tokens.
- **Markdown File Links & Image Preview**: Refined local file link resolution and image preview sizing inside chat replies.

### Fixed

- **Hide Background Console Windows on Windows**: Fixed `git`, `sqlite3`, `codex`, and voice worker spawns occasionally flashing blank console windows on Windows during overview, quota, or profile discovery refreshes.

## v0.2.3 (2026-11-19) — Inline Mermaid Diagrams, Unarchive & Clearer Execution Stats

Summary: Render Mermaid flowcharts inline in chat, unarchive archived Codex sessions in one click, read human-friendly model speed stats, and view dedicated user-facing release notes.

### Added

- **Auto-Compact AGY Context Before Sending**: When an Antigravity session's context has grown about 60K tokens since its last compaction (adjustable or off in Settings), it is compacted automatically right before your next message is sent, with nothing lost or re-queued, which saves a lot of weekly quota.
- **Inline Mermaid Diagram Rendering**: Flowcharts, sequence diagrams, and state diagrams in replies automatically render as crisp vector diagrams with fullscreen zoom and source-code toggle.
- **One-Click Codex Unarchive**: Unarchive an archived Codex thread directly from the composer banner or error bar without switching back to the native CLI.
- **Scheduled Task Auto-Unarchive Fallback**: Managed scheduled tasks automatically unarchive an archived target thread—or fall back to a fresh session when needed—so overnight automations keep running.
- **Dedicated User-Facing Release Notes**: The update modal highlights clear Added, Improved, and Fixed takeaways for end users while keeping raw git commits collapsible on demand.

### Improved

- **Plain-Language Execution Stats**: Summary cards surface fastest time-to-first-token, output speed (tok/s), fastest completion, and top model directly instead of obscure percentages.
- **Full Model Badge Labels**: Fixed truncation for long model names (Neon, 3.8 Flash, GPT-6.2-ASTRA) and custom multi-account labels inside status badges.
- **3D Dream Factory & Cross-Platform Desktops**: Supports natural-language Dream Factory layout reorg, system-matching light/dark desktop window themes, and smoother Windows / Linux installation and self-updates.
- **Daylight Contrast & Mobile Ergonomics**: Refined light-theme contrast, mobile long-press session menus, forked thread merging, and large history loading.

### Fixed

- **Token Speed Calibration**: Fixed legacy stats caches stuck on "No speed data" and filtered inflated throughput spikes caused by replayed historical messages.
- **Per-Thread `/goal` State Isolation**: Fixed switching between threads sharing stale `/goal` auto-continue composer state.

## v0.2.2 (2026-11-16) — Faster Voice Copilot Models & Stability Improvements

Summary: Sped up lightweight voice routing models, accelerated huge session loads, and added an in-modal Restart Service button.

### Added

- **In-Modal Service Restart**: Restart the managed background service directly from the update modal with clear inline error diagnostics if restart fails.
- **Cross-Agent Handoff & Qoder CLI**: Resume existing sessions with a different agent, pick models/reasoning levels freely, and manage local Qoder CLI sessions.

### Improved

- **Lower-Latency Voice Copilot**: Switched lightweight voice routing to Claude Sonnet / GPT-6.1 Terra low-reasoning modes to shorten back-and-forth pauses.
- **Large History Performance**: Significantly faster loading and pagination for multi-thousand-line transcripts.

### Fixed

- **Windows Self-Update & Path Compatibility**: Stopped self-updates from terminating the restart helper (`taskkill /T`) and fixed installs under usernames or paths containing spaces or non-ASCII characters.

## v0.2.0 (2026-11-16) — Auto-Update Panel & Unified Multi-Agent Monitor

Summary: Added cross-device update checks, idle auto-restart, fingerprint-tracked desktop app sync, and upgraded the 4-agent live monitor.

### Added

- **One-Click & Idle Auto-Update**: Check for remote updates from desktop or phone and automatically pull + restart cleanly when the working tree is clean and no turns are running.
- **Desktop Shell Sync**: Tracks native desktop wrapper version and source fingerprint so server updates automatically rebuild and sync the desktop app when needed.

### Improved

- **Multi-Agent HUD & Account Aliases**: Upgraded live status, queue counters, and automatic multi-account labels across Codex, Claude Code, Antigravity, and Grok.

## v0.1.0 (2026-11-16) — Initial Public Release

Summary: Introduced the unified local multi-agent console, zero-config QR mobile relay, and native macOS desktop shell.

### Added

- **Unified Multi-Agent Management**: Consolidated Codex, Claude Code, and Antigravity sessions with live streaming, interruption, turn queuing, and remote follow-ups.
- **QR Mobile Pairing & Desktop App**: Built-in Cloudflare Quick Tunnel QR pairing, self-hosted relay support, and a native macOS `Agent Control.app` wrapper.
