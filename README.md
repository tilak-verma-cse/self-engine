# Self Engine v1.0.0

Open-source distributed **BYO-Account** AI software-building swarm orchestration layer with **Antigravity** as Coordinator (CTO), autonomous **Department Managers**, and pooled **Zero-Trust Workers** running locally or across contributor devices.

---

## Architecture

Self Engine organizes multi-agent software development into a strict **3-tier hierarchy** over a central HTTP/WebSocket Hub:

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Tier 1: Antigravity CTO (Coordinator)                                   │
│ • Stdio MCP Server (@self-engine/mcp-server — 17 tools + Worktrees)     │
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
┌──────────────▼──────────────────────────┐  ┌──────────▼─────────────────┐
│ Tier 2: Department Managers             │  │ Swarm Dashboard            │
│ • Target: @mgr:<dept> (frontier tier)   │  │ (@self-engine/dashboard)   │
│ • Output: DecompositionPlan (DAG tasks) │  │ • Header + 5 live tabs     │
└──────────────┬──────────────────────────┘  └────────────────────────────┘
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
| `packages/protocol` | `@self-engine/protocol` | Zod schemas, wire protocol types, `@mention` / `@target` parser, and path/DAG guardrails |
| `packages/storage` | `@self-engine/storage` | Content-addressed `BlobStore` (`sha256:<hex>`) for Local FS, Supabase Storage, and Google Drive |
| `packages/backend` | `@self-engine/backend` | `HubServer` (HTTP + WS), `LocalBackend` (Node 22 `node:sqlite` WAL), `SupabaseBackend`, and auth |
| `packages/mcp-server` | `@self-engine/mcp-server` | Stdio MCP server exposing 17 CTO tools and isolated `WorktreeManager` (`git worktree`) |
| `packages/worker` | `@self-engine/worker` | `WorkerRunner` WS client, prompt compiler, CLI (`login`, `join`, `profiles`, `mcp-config`), and 5 provider adapters |
| `packages/dashboard` | `@self-engine/dashboard` | Vite + React dark-mode Swarm control plane UI served by Hub or Vite dev server |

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

### 17 Registered MCP Tools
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

## Swarm Dashboard (`@self-engine/dashboard`)

Built with Vite + React (`packages/dashboard/dist`), served automatically by `HubServer` at `http://127.0.0.1:4040` with live `/ws/dashboard` updates:

- **Header**: Live WS connection badge, worker/mission/approval/escalation counters, **Governance Mode switcher** (`autonomous` | `supervised` | `gatekeeper`), and **Sign in with Google / Local Dev Sign-In** auth controls.
- **5 Tabs**:
  1. **Org & Missions**: 3-tier hierarchy (CTO → Department Managers → Workers; Missions → Subtasks), Approve/Reject actions, **CEO Escalation Cards** for escalated tasks and quarantined workers (Unquarantine / Re-queue), plus Create Department & Assign Mission forms.
  2. **Board**: Live chat/event stream with `@mention` highlighting, room filter, message composer, and inline `DiffViewer` for deliverable blobs.
  3. **100+ Roster**: High-density filterable roster (search, department, status, tier, provider/model, pass/fail counters, cooldown/quarantine badges).
  4. **Shared Brain & Files**: Versioned Brain document editor (`PUT /api/brain/:key`) and deliverable/blob inspector.
  5. **Web-Relay Inbox**: Lists pending `web-relay` tasks (`GET /api/relay/pending`), displays compiled context prompts with one-click copy, and submits responses (`POST /api/relay/submit`).

---

## Quick Start

### Prerequisites
- **Node.js >= 22.0.0** (uses built-in `node:sqlite`)
- **npm** (workspaces)
- **Git** (for isolated `WorktreeManager` operations)

### Install & Build
```bash
npm install
npm run build
```

### Start Local Hub + Dashboard
```bash
cp .env.example .env
npm run dev:hub
# Hub & Dashboard listening on http://127.0.0.1:4040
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
| `PORT` | `4040` | Hub HTTP/WebSocket listen port |
| `SELF_ENGINE_DATA_DIR` | `.self-engine/hub-data` | SQLite DB and LocalFsStore root directory |
| `SELF_ENGINE_BACKEND` | auto (`local` or `supabase`) | Backend mode override (`local` / `supabase`) |
| `SELF_ENGINE_BLOB_STORE` | `local` | BlobStore implementation (`local`, `supabase`, `gdrive`) |
| `SELF_ENGINE_REQUIRE_AUTH` | `false` | Force Bearer/session auth even on localhost |
| `SELF_ENGINE_COORDINATOR_TOKEN` | _(empty)_ | Static coordinator Bearer token (enables auth when set) |
| `SELF_ENGINE_AUTH_SECRET` | _(random)_ | HMAC secret for local/Google session JWTs |
| `SELF_ENGINE_REPO_ROOT` | `.` | Repository root for scoped ContextBundles and worktrees |
| `SELF_ENGINE_HUB_URL` | `http://127.0.0.1:4040` | Hub URL used by MCP server and Worker CLI |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | _(unset)_ | Optional Google OAuth 2.0 credentials for Local Hub Sign-In |
| `SUPABASE_URL` / `SUPABASE_PUBLISHABLE_KEY` | _(unset)_ | Supabase project URL and key for Cloud mode |
| `VITE_SUPABASE_URL` / `VITE_SUPABASE_PUBLISHABLE_KEY` | _(unset)_ | Frontend Vite env vars for Supabase Auth in Dashboard |
| `GDRIVE_FOLDER_ID` / `GDRIVE_ACCESS_TOKEN` | _(unset)_ | Google Drive BlobStore target folder and OAuth token |
| `GEMINI_API_KEY` / `GEMINI_CLI_BIN` | _(unset)_ / `gemini` | Local worker credentials for Gemini adapters |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL` | Ollama defaults | Local worker settings for OpenAI-compatible endpoints |

---

## Verification & Chaos Load Test

Run the full build, unit/integration suite, and 120-worker chaos load test:

```bash
# 1. Clean workspace install
npm install

# 2. Build all 6 workspace packages (protocol, storage, backend, mcp-server, worker, dashboard)
npm run build

# 3. Run all unit & integration tests (protocol, storage, backend, worktree, worker)
npm test

# 4. Run the 120-worker chaos load test
#    (4 Tier-2 managers + 116 Tier-3 workers, 8 missions, 200 subtasks,
#     injected 429 cooldowns, dropped WS lease recovery, rogue path auto-quarantine)
npm run load-test
```

---

## License

[MIT](LICENSE)

