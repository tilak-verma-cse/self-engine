# Self Engine v1.0.0

Open-source distributed **BYO-Account** AI software-building swarm orchestration layer with **Antigravity** as Coordinator (CTO), autonomous **Department Managers**, and pooled **Zero-Trust Workers** running locally or across contributor devices.

---

## Architecture

Self Engine organizes multi-agent software development into a strict **3-tier hierarchy** over a central HTTP/WebSocket Hub:

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Tier 1: Antigravity CTO (Coordinator)                                   │
│ • Stdio MCP Server (@self-engine/mcp-server — 19 tools + Worktrees)     │
│ • Owns repository root, Shared Brain docs, governance, and Git merges   │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ HTTP / REST + Bearer Auth
┌───────────────────────────────▼─────────────────────────────────────────┐
│ Swarm Hub (@self-engine/backend — HubServer)                            │
│ • Dual Backends: LocalBackend (SQLite WAL) | SupabaseBackend (RLS+RPCs) │
│ • BlobStores: LocalFsStore | SupabaseBlobStore | GDriveBlobStore        │
│ • WS Dispatch Loop (/ws), Lease Reaper, Auto-Quarantine, Dashboard UI   │
└──────────────┬────────────────────────────────────────┬─────────────────┘
               │ WS /ws (zero-trust context + blobs)    │ WS /ws/dashboard
┌──────────────▼──────────────────────────┐  ┌──────────▼────────────────────────────────┐
│ Tier 2: Department Managers             │  │ Mission Control Dashboard                 │
│ • Target: @mgr:<dept> (frontier tier)   │  │ (@self-engine/dashboard)                  │
│ • Output: DecompositionPlan (DAG tasks) │  │ • Pool, One Mind, ⌘K, Stage (collapsible) │
└──────────────┬──────────────────────────┘  └───────────────────────────────────────────┘
               │ Subtasks (@dept:..., @role:..., @worker)
┌──────────────▼──────────────────────────────────────────────────────────┐
│ Tier 3: Pooled Zero-Trust Workers (@self-engine/worker)                 │
│ • Never read local repo disk — fetch ONLY scoped ContextBundle via API  │
│ • Execute local adapters (gemini-cli, gemini-api, openai-compat,        │
│   web-relay, mock) using contributor's own accounts/keys/hardware       │
│ • Return typed Deliverables (git_patch, spec_doc, review, report)       │
└─────────────────────────────────────────────────────────────────────────┘
```

### Zero-Trust Guardrails
- **Scoped Context Bundles**: Remote workers receive only `brainKeys` and repo files matching `task.allowedPaths` (or department `ownedPaths`), excluding `.git`, `node_modules`, `dist`, `.self-engine`, symlinks, and `.env*` files (capped at 50 files / 256 KB).
- **Path-Ownership Enforcement**: Every `git_patch` deliverable is validated against `allowedPaths` via `validatePatchPaths()` before storage/acceptance and again in `WorktreeManager.applyPatch()` before touching `git`.
- **Immediate Auto-Quarantine**: Any path-traversal or out-of-bounds patch violation immediately quarantines the offending worker (`status = 'quarantined'`), posts an `@cto` escalation message to the Board, and re-queues the task for a healthy worker.
- **429 Cooldown & Lease Recovery**: Upstream rate limits (`RateLimitError`) transition workers to `cooldown` without burning task `maxRetries`, while dropped WebSocket connections are reclaimed automatically by `reapExpiredLeases()` once `leaseExpiresAt` passes.

---

## Monorepo Packages

| Package | Name | Purpose |
| --- | --- | --- |
| `packages/protocol` | `@self-engine/protocol` | Zod schemas, wire protocol types, One Mind contracts, `@mention` / `@target` parser, and path/DAG guardrails |
| `packages/storage` | `@self-engine/storage` | Content-addressed `BlobStore` (`sha256:<hex>`) for Local FS, Supabase Storage, and Google Drive |
| `packages/backend` | `@self-engine/backend` | `HubServer` (HTTP + WS), One Mind service & Discovery Engine, `GeminiDecisionsAdapter`, `ScopedToolBridge`, `LocalBackend` (Node 22 `node:sqlite` WAL), `SupabaseBackend`, and auth |
| `packages/mcp-server` | `@self-engine/mcp-server` | Stdio MCP server exposing 19 CTO tools, `ToolBridge`, and isolated `WorktreeManager` (`git worktree`) |
| `packages/worker` | `@self-engine/worker` | `WorkerRunner` WS/HTTP client, prompt compiler, CLI (`login`, `join`, `profiles`, `mcp-config`), and 5 provider adapters |
| `packages/dashboard` | `@self-engine/dashboard` | Vite + React Monochrome Obsidian Mission Control UI served by Hub or Vite dev server |
| `packages/desktop` | `@self-engine/desktop` | Electron desktop shell (`ContainerManager`, `SmartBridge`, IPC preload, `<webview partition="persist:container-<id>">`) |

---

## Dual Backends & BlobStores

### Backends (`SwarmBackend`)
1. **`LocalBackend`** (`packages/backend/src/local/local-backend.ts`)
   - Uses Node.js 22 built-in `node:sqlite` (`DatabaseSync`) with `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, and `PRAGMA foreign_keys = ON`.
   - Zero external services required; stores state in `.self-engine/hub-data/self-engine.sqlite` by default.
2. **`SupabaseBackend`** (`packages/backend/src/supabase/supabase-backend.ts` + `supabase/migrations/20261217000001_init_self_engine.sql`)
   - Strict Row-Level Security (`TO authenticated`, `(select auth.uid())` checked via `project_members`, `USING` + `WITH CHECK` on `UPDATE`, and `storage.objects` policies).
   - Atomic Postgres RPCs `claim_next_task(p_project_id, p_worker_id)` (`FOR UPDATE SKIP LOCKED` with DAG dependency & tier/target matching) and `reap_expired_leases(p_project_id)` with `SECURITY DEFINER SET search_path = ''`.

### BlobStores (`@self-engine/storage`)
- **`LocalFsStore`** (`kind: 'local'`): Stores content-addressed blobs on disk under `SELF_ENGINE_DATA_DIR`.
- **`SupabaseBlobStore`** (`kind: 'supabase'`): Stores blobs in private bucket `self-engine-blobs` (`blobs/<sha256>`).
- **`GDriveBlobStore`** (`kind: 'gdrive'`): Stores blobs in a Google Drive folder using `drive.file` scope.

---

## One Mind Orchestration, Reflex Adapter & Scoped Tools

Self Engine includes **One Mind** (`@self-engine/backend`), a persisted pool-first orchestration layer backed by SQLite WAL (`one_mind_*` and `discovery_missions` tables in `LocalBackend`, with in-memory fallback when `backend.mode !== 'local'`).

### Dynamic Pool & Just-in-Time (JIT) Seat Router
- **Pool-First Lifecycle**: Web AI seats (`Gemini`, `Claude`, `ChatGPT`, `Perplexity`, `NotebookLM`, `Grok`) start in the Available Pool with no permanent role lock (`ready`, `busy`, `cooldown`, `needs_login`). Default seats and `run-1` are seeded once per project.
- **JIT Assignment & Automatic Release**: As each mission step begins, One Mind automatically picks the highest-scoring ready seat for the step's `requiredCapability`, assigns its temporary role/persona, and returns the seat to `ready` once the step completes.
- **Manual Override & Cooldown Sweep**: Steps support pinning a specific seat (`PATCH /api/onemind/missions/:id/steps/:stepId/seat`), and expired `cooldownUntil` timestamps are automatically swept back to `ready`.
- **4-Check Stage Detection**: Evaluates `loginClear`, `captchaClear`, `botCheckClear`, and `readyClear` (`"4/4 checks clear"`) on seat stage snapshots (`POST /api/onemind/seats/:id/check-stage`) and queues a Needs You item if user intervention is required.

### Gemini Decisions API Reflex Adapter (`packages/backend/src/decisions-adapter.ts`)
`GeminiDecisionsAdapter` powers One Mind's fast reflex telemetry:
- **Optional Gemini API Mode**: When `GEMINI_API_KEY` is set, calls the Google Gemini REST API (`GEMINI_DECISIONS_MODEL`, defaulting to `gemini-2.5-flash`) with strict JSON-mode and Zod schema validation/clamping.
- **Deterministic Local Fallback (Default when `GEMINI_API_KEY` is unset)**: If `GEMINI_API_KEY` is omitted — or if a Gemini request errors, times out (`4000ms`), or fails schema validation — `GeminiDecisionsAdapter` transparently runs deterministic local rules (`source: 'local-fallback'`) across all 4 reflexes:
  1. **Seat Routing (`routeSeat`)**: Honors pinned manual overrides (`0.99` confidence), otherwise ranks ready candidates by capability match, `tierRank`, and web/citation fit (`0.72..0.98` confidence + measured `latencyMs`, e.g. `94% · 180ms`).
  2. **4-Check Screen State (`evaluateScreenState`)**: Checks login URLs/text, CAPTCHA widgets, bot-check gates, and seat readiness; deterministic safety patterns always take precedence even when Gemini is enabled.
  3. **Evidence Rubric (`scoreEvidenceRubric`)**: Computes a `1.0..5.0` rubric score (`Rubric X.X/5`) from evidence confidence, item count, contradictions, and summary depth.
  4. **Tool Safety (`checkToolSafety`)**: Marks `read` tools safe without approval, requires approval for `write`/`exec` tools, and flags sensitive paths (`.env*`, `.git/`) and destructive shell commands (`rm -rf`, `sudo`, `curl | sh`, `wget | sh`, `mkfs`, `dd if=`, `git push --force`) as high-risk.

### Discovery Engine & Results Drawer Integration
- Discovery missions (`/api/discovery/*`) are persisted via `SqliteDiscoveryStore` and linked to One Mind runs.
- `ResultsDrawer` renders the mission summary, verified evidence claims, detected contradictions, and live `EvidenceRubric` (`Rubric X.X/5`).
- **Save to Knowledge Base** (`POST /api/onemind/missions/:id/save-kb`): Persists the synthesized markdown report, evidence, contradictions, and rubric to Shared Brain under `discovery-<missionId>`.
- **Hand off to Army to Build** (`POST /api/onemind/missions/:id/handoff`): Idempotently ensures the `software-company` workflow pack (`architecture` department) exists, creates a Swarm mission task, and spawns a linked `build` One Mind mission.

### Scoped Tool Approvals & Unified Needs You Queue
- **`ScopedToolBridge` (`packages/backend/src/tool-bridge.ts`)**: Enforces `allowedRoots` path containment and persists requests in `one_mind_tool_approvals`.
  - **Read tier (auto-executed)**: `list_files`, `read_file`, `search_files`, `git_status`, `git_diff`.
  - **Write / Exec tiers (approval required)**: `write_file`, `git_commit`, `run_command`.
- **Unified Needs You Queue**: Pending seat logins, CAPTCHA/bot checks, Swarm task approvals/escalations, and local write/exec tool requests surface in `FloatingActionPill` (`GET /api/onemind/needs-you`, `POST /api/onemind/needs-you/:id/resolve`) with 1-click approve/reject. Pending tool approvals from `@self-engine/mcp-server` (`swarm_local_tool` / `swarm_approve_tool`) also sync best-effort to the Hub queue.

### One Mind, Discovery & Scoped Tool REST/WS Endpoints
| Group | Endpoints |
| --- | --- |
| **State & Pool** | `GET /api/onemind/state`, `GET/POST /api/onemind/seats`, `PATCH/DELETE /api/onemind/seats/:id`, `POST /api/onemind/seats/:id/release`, `POST /api/onemind/seats/:id/cooldown`, `POST /api/onemind/seats/:id/check-stage`, `POST /api/onemind/seats/route` |
| **Missions** | `GET/POST /api/onemind/missions`, `GET /api/onemind/missions/:id`, `POST /api/onemind/missions/:id/advance`, `POST /api/onemind/missions/:id/stream`, `PATCH /api/onemind/missions/:id/steps/:stepId/seat`, `POST /api/onemind/missions/:id/handoff`, `POST /api/onemind/missions/:id/save-kb` |
| **Needs You & Tools** | `GET/POST /api/onemind/needs-you`, `POST /api/onemind/needs-you/:id/resolve`, `GET /api/tools/approvals`, `POST /api/tools/invoke`, `POST /api/tools/approvals/:id/resolve` |
| **Discovery Engine** | `GET/POST /api/discovery/missions`, `GET /api/discovery/missions/:id`, `POST /api/discovery/missions/:id/stage`, `POST /api/discovery/missions/:id/docs`, `POST /api/discovery/missions/:id/evidence`, `PATCH /api/discovery/missions/:id/evidence/:evidenceId`, `POST /api/discovery/missions/:id/report`, `POST /api/discovery/missions/:id/handoff` |
| **WebSocket (`/ws/dashboard`)** | Sends `snapshot` + `onemind:snapshot` on connect; streams `onemind:seat_updated`, `onemind:seat_removed`, `onemind:mission_updated`, `onemind:step_stream`, `onemind:needs_you_updated` alongside `worker:updated`, `task:updated`, `board:message`, `brain:updated`, and `project:updated` |

---

## Governance Modes

Switchable at runtime via the Dashboard header, `PATCH /api/project/governance`, or `swarm_set_governance`:

| Mode | New Mission / Task | Manager Plan (`decomposition_plan`) | Worker Deliverable |
| --- | --- | --- | --- |
| `autonomous` | `queued` | Mission `verified`; subtasks spawned as `queued` | Auto-`verified` if guardrails pass |
| `supervised` | `queued` | Mission `submitted`; subtasks spawned as `pending_approval` until CTO approves | `submitted` awaiting CTO `verify` |
| `gatekeeper` | `pending_approval` | Requires explicit CTO approval before dispatch & for spawned subtasks | `submitted` awaiting CTO `verify` |

---

## Workflow Packs

Self Engine v1.0.0 ships with built-in **Workflow Packs** that bootstrap departments, role hierarchies, and Shared Brain conventions in one step via `swarm_apply_pack`:

- **`software-company`**: Full-stack engineering org (`architecture`, `backend`, `frontend`, `qa`, `security`, `docs`) with scoped `ownedPaths` and `git_patch` / `review` workflows.
- **`discovery-lab`**: Research and experimentation org (`research`, `prototype`, `evaluation`, `synthesis`) tuned for `research_report` and `spec_doc` deliverables.

---

## CTO MCP Server (`@self-engine/mcp-server`)

The stdio MCP server connects Antigravity (or any MCP client) to the Hub and manages isolated Git worktrees (`self-engine/<taskId>` under `.self-engine/worktrees/<taskId>`).

### 19 Registered MCP Tools
1. `swarm_status` — Project summary, governance mode, worker/task counts, departments, active missions
2. `swarm_roster` — List workers filtered by `department`, `status`, or `role`
3. `swarm_set_governance` — Switch between `autonomous`, `supervised`, and `gatekeeper`
4. `swarm_department_create` — Create/update a department with `ownedPaths` globs
5. `swarm_apply_pack` — Apply a built-in Workflow Pack (`software-company` or `discovery-lab`) to bootstrap departments and Brain docs
6. `swarm_brain_read` — Read a versioned Shared Brain document by `key`
7. `swarm_brain_write` — Write/update a Shared Brain document by `key`
8. `swarm_post` — Post a message to the Swarm Board (supports `@mentions`)
9. `swarm_board_read` — Read Board messages filtered by `room` and `limit`
10. `swarm_assign_mission` — Dispatch a high-level `decomposition_plan` mission (default `@mgr:<dept>`)
11. `swarm_assign_task` — Dispatch a concrete subtask (`git_patch`, `spec_doc`, `review`, `research_report`)
12. `swarm_approve` — Approve or reject `pending_approval` tasks or `submitted` mission plans
13. `swarm_wait` — Poll tasks until settled (`verified`, `submitted`, `rejected`, `escalated`, `cancelled`)
14. `swarm_inspect_deliverable` — Fetch task record and resolve its deliverable payload from `BlobStore`
15. `swarm_apply_worktree` — Enforce `validatePatchPaths`, create an isolated git worktree, and apply patch
16. `swarm_verify_result` — Submit pass/fail verification status and notes for a task to the Hub
17. `swarm_run_verification` — Execute a verification command inside a task's worktree with an optional **Podman sandbox** (`--network=none`, isolated rootfs) and record the result
18. `swarm_local_tool` — Invoke a scoped local tool within `allowedRoots`; read tools auto-execute, while `write`/`exec` tools queue for approval and sync best-effort to Hub Needs You
19. `swarm_approve_tool` — List, approve, or reject queued local tool approvals (syncing resolution to the Hub)

### Generate Antigravity MCP Configuration
Use `self-engine-worker mcp-config` to print a ready-to-paste `mcp_config.json` snippet pointing to `packages/mcp-server/dist/index.js`:

```bash
npx self-engine-worker mcp-config \
  --hub http://127.0.0.1:4040 \
  --token <coordinator-token> \
  --repo /path/to/your/repo
```

### Example MCP Client Configuration
```json
{
  "mcpServers": {
    "self-engine": {
      "command": "node",
      "args": ["packages/mcp-server/dist/index.js"],
      "env": {
        "SELF_ENGINE_HUB_URL": "http://127.0.0.1:4040",
        "SELF_ENGINE_COORDINATOR_TOKEN": "",
        "SELF_ENGINE_REPO_ROOT": "/path/to/your/repo"
      }
    }
  }
}
```

---

## Worker CLI & Adapters (`@self-engine/worker`)

Contributors keep API keys, CLI tools, and models on their own devices.

### CLI Commands & Multi-Profile Credentials
```bash
# 1. Authenticate and store a named profile (saved with 0600 permissions at ~/.self-engine/profiles/<name>.json)
npx self-engine-worker login --profile work --hub http://127.0.0.1:4040 --name alice
# Or with Google OAuth / explicit token / legacy auth.json (omit --profile):
npx self-engine-worker login --profile google-prod --hub https://hub.example.com --google
npx self-engine-worker login --hub http://127.0.0.1:4040 --token <bearer-token>

# 2. List saved credential profiles
npx self-engine-worker profiles

# 3. Join the swarm using a saved profile
npx self-engine-worker join \
  --profile work \
  --department backend \
  --roles engineer \
  --tier standard \
  --adapter gemini-cli

# 4. Generate a ready-to-paste Antigravity mcp_config.json snippet
npx self-engine-worker mcp-config --profile work --repo /path/to/your/repo
```

### Connecting to Vercel / Serverless Hubs & Browser Seats
When connecting to a serverless Hub (such as Vercel, where WebSocket `/ws` upgrades are unavailable), workers automatically fall back to HTTPS polling (`--transport auto`) or can force HTTPS polling explicitly:

```bash
# Connect a remote worker to a serverless HTTPS Hub
npx self-engine-worker join \
  --hub https://your-hub.vercel.app \
  --transport auto \
  --poll-ms 2500 \
  --department backend \
  --roles engineer \
  --adapter gemini-cli
```

Contributors can also join directly from the **Browser Dashboard** without installing a CLI: sign in, click **+ Join as Employee** in the Roster or Web-Relay Inbox tab to register a `web-relay` browser seat, and claim/submit tasks directly from the browser.

### Supported Adapters
| Adapter | Flag | Backing Runtime |
| --- | --- | --- |
| `gemini-cli` | `--adapter gemini-cli` | Local `GEMINI_CLI_BIN` (`gemini`) subprocess |
| `gemini-api` | `--adapter gemini-api` | Google `@google/genai` SDK (`GEMINI_API_KEY`) |
| `openai-compat` | `--adapter openai-compat` | OpenAI-compatible `/chat/completions` (Ollama, OpenRouter, Groq, OpenAI) |
| `web-relay` | `--adapter web-relay` | Human-in-the-loop prompt relay via Dashboard Web-Relay Inbox (`/api/relay/*`) |
| `mock` | `--adapter mock` | Deterministic generator for unit tests and load/chaos testing |

---

## Mission Control Dashboard (`@self-engine/dashboard`)

Built with Vite + React (`packages/dashboard/dist`), served automatically by `HubServer` at `http://127.0.0.1:4040` (or via the Vite dev server on `http://localhost:5173` proxying `/api` and `/ws` to `http://127.0.0.1:4040`):

- **Monochrome Obsidian Workspace**: Calm topbar (`Pool`, `One Mind`, `⌘K`, `Stage`) with side panes collapsed by default, Command Palette (`⌘K`), `FloatingActionPill` for the unified Needs You queue, and `ResultsDrawer` for Discovery evidence, contradictions, rubric score, Knowledge Base export, and Swarm handoff.
- **Live Hub Sync + Graceful Local Fallback**: On mount, `MissionControlTab` hydrates from `/api/onemind/state` and subscribes to `/ws/dashboard` (`snapshot`, `worker:updated`, `task:updated`, `board:message`, and `onemind:*` live events). When no Hub is running, it continues operating in local fallback mode without a login wall.
- **Electron Bridge Support**: When running inside Electron (`window.selfEngineDesktop` present), resolves `file://` API/WS requests against `SELF_ENGINE_HUB_URL` (`http://127.0.0.1:4040` by default) and drives `<webview partition="persist:container-<id>">` stages, live snapshots, and login flows.

---

## Electron Desktop Shell (`@self-engine/desktop`)

`@self-engine/desktop` (`ContainerManager`, `SmartBridge`, `main.ts`, `preload.ts`) wraps the Mission Control dashboard in a Monochrome Obsidian Electron window (`#0B0C0E`, `contextIsolation: true`, `nodeIntegration: false`, `webviewTag: true`) with persistent isolated Web AI session partitions (`persist:container-<id>`).

- **Hub URL Configuration**: Set `SELF_ENGINE_HUB_URL` (default `http://127.0.0.1:4040`) so `preload.ts` exposes `window.selfEngineDesktop.hubUrl` and the dashboard resolves REST/WS calls over `file://`. Optionally set `SELF_ENGINE_HUB_CALLBACK_URL` for `SmartBridge` task callbacks.
- **IPC Channels**: Exposes `containers:list|create|ensure|update|remove|clear-cooldown|select-best|release|open-login|mark-ready|check-stage`, `bridge:stage-task|start-task|resume-task|complete-task|fail-task|list-tasks|status|list-needs-you|resolve-needs-you`, `webview:snapshot`, and `onStagePrompt` / `onSubmitPrompt` / `onOpenSeatLogin` event subscriptions.
- **Optional Electron Dependency**: `electron` (`>=30.0.0`) is declared as an optional peer dependency of `@self-engine/desktop`; install Electron before launching the desktop window.

---

## Quick Start

### Prerequisites
- **Node.js >= 22.0.0** (uses built-in `node:sqlite`)
- **npm** (workspaces)
- **Git** (for isolated `WorktreeManager` operations)
- **Electron >= 30.0.0** (optional, only needed to launch `@self-engine/desktop`)

### Install & Build
```bash
npm install
npm run build
npm -w @self-engine/desktop run build
npx tsc -p packages/desktop/tsconfig.json --noEmit
```

### 1. Run Local Hub (`@self-engine/backend`)
```bash
cp .env.example .env
# Optional: set GEMINI_API_KEY in .env to enable Gemini Decisions API mode
# (omit it to use deterministic local fallback rules)
npm run dev:hub
# Hub & built Dashboard listening on http://127.0.0.1:4040
```
You can also run the built Hub binary directly with optional flags:
```bash
node packages/backend/dist/local/cli.js start \
  --port 4040 \
  --host 127.0.0.1 \
  --data-dir .self-engine/hub-data \
  --repo-root .
```

### 2. Run Mission Control Dashboard (`@self-engine/dashboard`)
- **With Local Hub**: Open `http://127.0.0.1:4040` after `npm run build` and `npm run dev:hub`.
- **Standalone / HMR Dev Mode**: Run the Vite dev server on port `5173` (proxies `/api` and `/ws` to `http://127.0.0.1:4040`):
```bash
npm -w @self-engine/dashboard run dev
```

### 3. Run Electron Desktop (`@self-engine/desktop`)
Ensure `npm run build` (which builds `packages/dashboard/dist`) and `npm -w @self-engine/desktop run build` have succeeded, and that `electron` (`>=30.0.0`) is installed:
```bash
SELF_ENGINE_HUB_URL=http://127.0.0.1:4040 npm -w @self-engine/desktop run start
# Or directly via npx electron:
SELF_ENGINE_HUB_URL=http://127.0.0.1:4040 npx electron packages/desktop/dist/main.js
```

### Connect Workers (in separate terminals)
```bash
# Department Manager (tier=frontier)
node packages/worker/dist/cli.js join \
  --department backend --roles manager --tier frontier --adapter gemini-api

# Pool Engineer (e.g., local Ollama via openai-compat)
node packages/worker/dist/cli.js join \
  --department backend --roles engineer --tier standard \
  --adapter openai-compat --base-url http://127.0.0.1:11434/v1 --model qwen2.5-coder:7b
```

---

### Podman / Docker Container Deployment
Build and run the Hub + built Dashboard using the multi-stage `Containerfile` (Node 22-alpine, non-root `node` user, port `4040`) and `compose.yaml` (persistent `self_engine_data` volume + `.env` configuration):

```bash
cp .env.example .env
podman compose up -d --build
# Or with Docker:
docker compose up -d --build
```

---

## Cloud Setup: Supabase Cloud, Google OAuth & Google Drive

### 1. Supabase Cloud (`SupabaseBackend` + `SupabaseBlobStore`)
1. Create a Supabase project and apply `supabase/migrations/20261217000001_init_self_engine.sql` via the SQL Editor or `supabase db push`.
2. Create a private storage bucket named `self-engine-blobs`.
3. Set `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` (or `SUPABASE_SERVICE_ROLE_KEY` for server-side Hub), `VITE_SUPABASE_URL`, and `VITE_SUPABASE_PUBLISHABLE_KEY` in `.env`, with `SELF_ENGINE_BACKEND=supabase` and `SELF_ENGINE_BLOB_STORE=supabase`.

### 2. Google OAuth 2.0 (Local Hub Sign-In)
1. Create an OAuth 2.0 Web Client in Google Cloud Console with redirect URI `http://127.0.0.1:4040/api/auth/google/callback` (or your public Hub URL).
2. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`.
3. Contributors can then sign in via the Dashboard or `npx self-engine-worker login --google --profile <name>`.

### 3. Google Drive BlobStore (`GDriveBlobStore`)
1. Obtain an OAuth access token with the `https://www.googleapis.com/auth/drive.file` scope and create a target folder in Google Drive.
2. Set `SELF_ENGINE_BLOB_STORE=gdrive`, `GDRIVE_FOLDER_ID`, and `GDRIVE_ACCESS_TOKEN` in `.env`.

---

## Environment Variables (`.env.example`)

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `4040` | Hub HTTP/WebSocket listen host and port |
| `SELF_ENGINE_DATA_DIR` | `.self-engine/hub-data` | SQLite DB and LocalFsStore root directory |
| `SELF_ENGINE_BACKEND` | auto (`local` or `supabase`) | Backend mode override (`local` / `supabase`) |
| `SELF_ENGINE_BLOB_STORE` | `local` | BlobStore implementation (`local`, `supabase`, `gdrive`) |
| `SELF_ENGINE_REQUIRE_AUTH` | `false` | Force Bearer/session auth even on localhost |
| `SELF_ENGINE_COORDINATOR_TOKEN` | _(empty)_ | Static coordinator Bearer token (enables auth when set) |
| `SELF_ENGINE_AUTH_SECRET` | _(random)_ | HMAC secret for local/Google session JWTs |
| `SELF_ENGINE_REPO_ROOT` | `.` | Repository root for scoped ContextBundles, `ScopedToolBridge`, and worktrees |
| `SELF_ENGINE_HUB_URL` | `http://127.0.0.1:4040` | Hub URL used by MCP server, Worker CLI, and Electron Desktop (`window.selfEngineDesktop.hubUrl`) |
| `SELF_ENGINE_HUB_CALLBACK_URL` | _(unset)_ | Optional default Hub callback URL for Desktop `SmartBridge` |
| `GEMINI_API_KEY` | _(unset)_ | Optional Google Gemini key for One Mind `GeminiDecisionsAdapter` (deterministic local fallback when unset) and Worker `gemini-api` adapter |
| `GEMINI_DECISIONS_MODEL` | `gemini-2.5-flash` | Gemini model used by `GeminiDecisionsAdapter` when `GEMINI_API_KEY` is set |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | _(unset)_ | Optional Google OAuth 2.0 credentials for Local Hub Sign-In |
| `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY` | _(unset)_ | Supabase project URL and key for Cloud mode |
| `VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY` | _(unset)_ | Frontend Vite env vars for Supabase Auth in Dashboard |
| `GDRIVE_FOLDER_ID` / `GDRIVE_ACCESS_TOKEN` | _(unset)_ | Google Drive BlobStore target folder and OAuth token |
| `GEMINI_CLI_BIN` | `gemini` | Local worker binary for `gemini-cli` adapter |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL` | Ollama defaults | Local worker settings for OpenAI-compatible endpoints |

---

## Verification & Chaos Load Test

Run the full build, Electron desktop typecheck, Vitest workspace suite, and 120-worker chaos load test:

```bash
# 1. Clean workspace install
npm install

# 2. Build all 6 core workspace packages (protocol, storage, backend, mcp-server, worker, dashboard)
npm run build

# 3. Build & typecheck Electron desktop shell
npm -w @self-engine/desktop run build
npx tsc -p packages/desktop/tsconfig.json --noEmit

# 4. Run all Vitest unit & integration tests across workspace packages
npm test

# 5. Run the 120-worker chaos load test
#    (4 Tier-2 managers + 116 Tier-3 workers, 8 missions, 200 subtasks,
#     injected 429 cooldowns, dropped WS lease recovery, rogue path auto-quarantine)
npm run load-test
```

---

## License

[MIT](LICENSE)

