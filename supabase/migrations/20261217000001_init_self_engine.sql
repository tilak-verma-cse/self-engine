-- Self Engine v0.1 Initial Schema, Strict RLS, Storage Policies & Atomic RPCs

-- ============================================================================
-- 1. Tables & Constraints
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  governance_mode TEXT NOT NULL DEFAULT 'supervised'
    CHECK (governance_mode IN ('autonomous', 'supervised', 'gatekeeper')),
  max_subtasks_per_mission INTEGER NOT NULL DEFAULT 10
    CHECK (max_subtasks_per_mission BETWEEN 1 AND 50),
  quarantine_after_failures INTEGER NOT NULL DEFAULT 3
    CHECK (quarantine_after_failures BETWEEN 1 AND 20),
  default_lease_ttl_sec INTEGER NOT NULL DEFAULT 120
    CHECK (default_lease_ttl_sec BETWEEN 5 AND 3600),
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.project_members (
  project_id TEXT NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member'
    CHECK (role IN ('owner', 'cto', 'member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_project_members_user_project
  ON public.project_members(user_id, project_id);

CREATE OR REPLACE FUNCTION public.fn_projects_add_owner()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.created_by IS NOT NULL THEN
    INSERT INTO public.project_members (project_id, user_id, role)
    VALUES (NEW.id, NEW.created_by, 'owner')
    ON CONFLICT (project_id, user_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_projects_add_owner ON public.projects;
CREATE TRIGGER trg_projects_add_owner
  AFTER INSERT ON public.projects
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_projects_add_owner();

CREATE TABLE IF NOT EXISTS public.departments (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  owned_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
  manager_worker_id TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, name)
);

CREATE TABLE IF NOT EXISTS public.workers (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  user_id UUID NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  device_id TEXT NOT NULL DEFAULT 'local',
  owner_label TEXT NOT NULL DEFAULT 'local-user',
  owner_email TEXT NULL,
  avatar_url TEXT NULL,
  department TEXT NOT NULL,
  roles JSONB NOT NULL DEFAULT '[]'::jsonb,
  tier TEXT NOT NULL DEFAULT 'standard'
    CHECK (tier IN ('light', 'standard', 'frontier')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT 'default',
  max_context_tokens INTEGER NOT NULL DEFAULT 128000,
  status TEXT NOT NULL DEFAULT 'idle'
    CHECK (status IN ('idle', 'busy', 'cooldown', 'quarantined', 'offline')),
  active_task_id TEXT NULL,
  cooldown_until TIMESTAMPTZ NULL,
  pass_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (project_id, name)
);

CREATE INDEX IF NOT EXISTS idx_workers_project_status_dept
  ON public.workers(project_id, status, department);

CREATE TABLE IF NOT EXISTS public.tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('mission', 'subtask')),
  parent_task_id TEXT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  department TEXT NOT NULL,
  target TEXT NOT NULL,
  min_tier TEXT NOT NULL DEFAULT 'standard'
    CHECK (min_tier IN ('light', 'standard', 'frontier')),
  output_kind TEXT NOT NULL
    CHECK (output_kind IN ('decomposition_plan', 'git_patch', 'spec_doc', 'review', 'research_report')),
  brief TEXT NOT NULL,
  brain_keys JSONB NOT NULL DEFAULT '[]'::jsonb,
  context_bundle_ref TEXT NULL,
  allowed_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
  depends_on_task_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  lease_ttl_sec INTEGER NOT NULL DEFAULT 120,
  max_retries INTEGER NOT NULL DEFAULT 3,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('pending_approval', 'queued', 'leased', 'submitted', 'verified', 'rejected', 'escalated', 'cancelled')),
  assigned_worker_id TEXT NULL,
  lease_expires_at TIMESTAMPTZ NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  deliverable_ref TEXT NULL,
  verification_notes TEXT NULL,
  created_by TEXT NOT NULL DEFAULT 'cto',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tasks_project_status_created
  ON public.tasks(project_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_tasks_parent
  ON public.tasks(parent_task_id);

CREATE INDEX IF NOT EXISTS idx_tasks_lease_expiry
  ON public.tasks(status, lease_expires_at)
  WHERE status = 'leased';

CREATE TABLE IF NOT EXISTS public.brain_docs (
  project_id TEXT NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  content TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  updated_by TEXT NOT NULL DEFAULT 'cto',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, key)
);

CREATE TABLE IF NOT EXISTS public.board_messages (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  room TEXT NOT NULL DEFAULT 'general',
  author TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat'
    CHECK (kind IN ('chat', 'dispatch', 'deliverable', 'verification', 'escalation', 'approval')),
  mentions JSONB NOT NULL DEFAULT '[]'::jsonb,
  body TEXT NOT NULL,
  task_id TEXT NULL,
  deliverable_ref TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_board_messages_project_room_created
  ON public.board_messages(project_id, room, created_at);

CREATE TABLE IF NOT EXISTS public.relay_responses (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES public.projects(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL REFERENCES public.tasks(id) ON DELETE CASCADE,
  worker_id TEXT NOT NULL,
  raw_text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================================
-- 2. Security-Definer RLS Helpers
-- ============================================================================

CREATE OR REPLACE FUNCTION public.is_project_member(p_project_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.project_members pm
    WHERE pm.project_id = p_project_id
      AND pm.user_id = (select auth.uid())
  );
$$;

CREATE OR REPLACE FUNCTION public.is_project_admin(p_project_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.project_members pm
    WHERE pm.project_id = p_project_id
      AND pm.user_id = (select auth.uid())
      AND pm.role IN ('owner', 'cto')
  );
$$;

REVOKE ALL ON FUNCTION public.is_project_member(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_project_member(TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.is_project_admin(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_project_admin(TEXT) TO authenticated, service_role;

-- ============================================================================
-- 3. Strict Row-Level Security on All 8 Tables
-- ============================================================================

ALTER TABLE public.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.project_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.departments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.brain_docs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.board_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.relay_responses ENABLE ROW LEVEL SECURITY;

-- projects
CREATE POLICY projects_select ON public.projects
  FOR SELECT TO authenticated
  USING (
    created_by = (select auth.uid())
    OR EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = id AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY projects_insert ON public.projects
  FOR INSERT TO authenticated
  WITH CHECK (created_by = (select auth.uid()));

CREATE POLICY projects_update ON public.projects
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = id
        AND pm.user_id = (select auth.uid())
        AND pm.role IN ('owner', 'cto')
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = id
        AND pm.user_id = (select auth.uid())
        AND pm.role IN ('owner', 'cto')
    )
  );

CREATE POLICY projects_delete ON public.projects
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = id
        AND pm.user_id = (select auth.uid())
        AND pm.role = 'owner'
    )
  );

-- project_members
CREATE POLICY project_members_select ON public.project_members
  FOR SELECT TO authenticated
  USING (
    user_id = (select auth.uid())
    OR public.is_project_member(project_id)
  );

CREATE POLICY project_members_insert ON public.project_members
  FOR INSERT TO authenticated
  WITH CHECK (
    user_id = (select auth.uid())
    OR public.is_project_admin(project_id)
  );

CREATE POLICY project_members_update ON public.project_members
  FOR UPDATE TO authenticated
  USING (public.is_project_admin(project_id))
  WITH CHECK (public.is_project_admin(project_id));

CREATE POLICY project_members_delete ON public.project_members
  FOR DELETE TO authenticated
  USING (
    user_id = (select auth.uid())
    OR public.is_project_admin(project_id)
  );

-- departments
CREATE POLICY departments_select ON public.departments
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = departments.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY departments_insert ON public.departments
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = departments.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY departments_update ON public.departments
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = departments.project_id
        AND pm.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = departments.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY departments_delete ON public.departments
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = departments.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

-- workers
CREATE POLICY workers_select ON public.workers
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = workers.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY workers_insert ON public.workers
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = workers.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY workers_update ON public.workers
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = workers.project_id
        AND pm.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = workers.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY workers_delete ON public.workers
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = workers.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

-- tasks
CREATE POLICY tasks_select ON public.tasks
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = tasks.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY tasks_insert ON public.tasks
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = tasks.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY tasks_update ON public.tasks
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = tasks.project_id
        AND pm.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = tasks.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY tasks_delete ON public.tasks
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = tasks.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

-- brain_docs
CREATE POLICY brain_docs_select ON public.brain_docs
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = brain_docs.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY brain_docs_insert ON public.brain_docs
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = brain_docs.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY brain_docs_update ON public.brain_docs
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = brain_docs.project_id
        AND pm.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = brain_docs.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY brain_docs_delete ON public.brain_docs
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = brain_docs.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

-- board_messages
CREATE POLICY board_messages_select ON public.board_messages
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = board_messages.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY board_messages_insert ON public.board_messages
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = board_messages.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY board_messages_update ON public.board_messages
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = board_messages.project_id
        AND pm.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = board_messages.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY board_messages_delete ON public.board_messages
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = board_messages.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

-- relay_responses
CREATE POLICY relay_responses_select ON public.relay_responses
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = relay_responses.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY relay_responses_insert ON public.relay_responses
  FOR INSERT TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = relay_responses.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY relay_responses_update ON public.relay_responses
  FOR UPDATE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = relay_responses.project_id
        AND pm.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = relay_responses.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY relay_responses_delete ON public.relay_responses
  FOR DELETE TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.project_id = relay_responses.project_id
        AND pm.user_id = (select auth.uid())
    )
  );

-- ============================================================================
-- 4. Storage Bucket & Policies ('self-engine-blobs')
-- ============================================================================

INSERT INTO storage.buckets (id, name, public)
VALUES ('self-engine-blobs', 'self-engine-blobs', false)
ON CONFLICT (id) DO NOTHING;

CREATE POLICY self_engine_blobs_select ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'self-engine-blobs'
    AND EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY self_engine_blobs_insert ON storage.objects
  FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'self-engine-blobs'
    AND EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY self_engine_blobs_update ON storage.objects
  FOR UPDATE TO authenticated
  USING (
    bucket_id = 'self-engine-blobs'
    AND EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.user_id = (select auth.uid())
    )
  )
  WITH CHECK (
    bucket_id = 'self-engine-blobs'
    AND EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.user_id = (select auth.uid())
    )
  );

CREATE POLICY self_engine_blobs_delete ON storage.objects
  FOR DELETE TO authenticated
  USING (
    bucket_id = 'self-engine-blobs'
    AND EXISTS (
      SELECT 1 FROM public.project_members pm
      WHERE pm.user_id = (select auth.uid())
    )
  );

-- ============================================================================
-- 5. Atomic RPCs (SET search_path = '')
-- ============================================================================

CREATE OR REPLACE FUNCTION public.claim_next_task(p_project_id TEXT, p_worker_id TEXT)
RETURNS SETOF public.tasks
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_role TEXT;
  v_worker public.workers%ROWTYPE;
  v_task public.tasks%ROWTYPE;
  v_clean_target TEXT;
  v_worker_rank INTEGER;
  v_lease_expires TIMESTAMPTZ;
BEGIN
  v_caller_role := coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), current_user);
  IF v_caller_role <> 'service_role' THEN
    IF NOT public.is_project_member(p_project_id) THEN
      RAISE EXCEPTION 'Access denied: caller is not a member of project %', p_project_id;
    END IF;
  END IF;

  SELECT *
  INTO v_worker
  FROM public.workers
  WHERE id = p_worker_id
    AND project_id = p_project_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  IF v_worker.status = 'cooldown' AND v_worker.cooldown_until IS NOT NULL AND v_worker.cooldown_until <= now() THEN
    UPDATE public.workers
    SET status = 'idle',
        cooldown_until = NULL
    WHERE id = v_worker.id
    RETURNING * INTO v_worker;
  END IF;

  IF v_worker.status <> 'idle' THEN
    RETURN;
  END IF;

  v_worker_rank := CASE v_worker.tier
    WHEN 'frontier' THEN 3
    WHEN 'standard' THEN 2
    ELSE 1
  END;

  FOR v_task IN
    SELECT t.*
    FROM public.tasks t
    WHERE t.project_id = p_project_id
      AND t.status = 'queued'
    ORDER BY t.created_at ASC, t.id ASC
    FOR UPDATE OF t SKIP LOCKED
  LOOP
    IF v_worker_rank < (
      CASE v_task.min_tier
        WHEN 'frontier' THEN 3
        WHEN 'standard' THEN 2
        ELSE 1
      END
    ) THEN
      CONTINUE;
    END IF;

    v_clean_target := regexp_replace(trim(v_task.target), '^@', '');

    IF NOT (
      CASE
        WHEN v_clean_target LIKE 'mgr:%' THEN
          v_worker.department = substr(v_clean_target, 5)
          AND v_worker.roles ? 'manager'
        WHEN v_clean_target LIKE 'dept:%' THEN
          v_worker.department = substr(v_clean_target, 6)
        WHEN v_clean_target LIKE 'role:%' THEN
          v_worker.roles ? substr(v_clean_target, 6)
          AND (v_task.department = '*' OR v_task.department = v_worker.department)
        ELSE
          v_worker.id = v_clean_target OR v_worker.name = v_clean_target
      END
    ) THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM jsonb_array_elements_text(v_task.depends_on_task_ids) AS dep(dep_id)
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.tasks dt
        WHERE dt.id = dep.dep_id
          AND dt.status = 'verified'
      )
    ) THEN
      CONTINUE;
    END IF;

    v_lease_expires := now() + make_interval(secs => v_task.lease_ttl_sec);

    UPDATE public.tasks
    SET status = 'leased',
        assigned_worker_id = v_worker.id,
        lease_expires_at = v_lease_expires,
        attempt_count = attempt_count + 1,
        updated_at = now()
    WHERE id = v_task.id
    RETURNING * INTO v_task;

    UPDATE public.workers
    SET status = 'busy',
        active_task_id = v_task.id,
        last_heartbeat_at = now()
    WHERE id = v_worker.id;

    RETURN NEXT v_task;
    RETURN;
  END LOOP;

  RETURN;
END;
$$;

CREATE OR REPLACE FUNCTION public.reap_expired_leases(p_project_id TEXT DEFAULT NULL)
RETURNS TABLE(task_id TEXT, worker_id TEXT, new_status TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_role TEXT;
  v_task public.tasks%ROWTYPE;
  v_new_status TEXT;
BEGIN
  v_caller_role := coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), current_user);
  IF v_caller_role <> 'service_role' THEN
    IF p_project_id IS NULL OR NOT public.is_project_member(p_project_id) THEN
      RAISE EXCEPTION 'Access denied: caller must provide a project_id they belong to';
    END IF;
  END IF;

  FOR v_task IN
    SELECT t.*
    FROM public.tasks t
    WHERE t.status = 'leased'
      AND t.lease_expires_at IS NOT NULL
      AND t.lease_expires_at <= now()
      AND (p_project_id IS NULL OR t.project_id = p_project_id)
    ORDER BY t.lease_expires_at ASC
    FOR UPDATE OF t SKIP LOCKED
  LOOP
    v_new_status := CASE
      WHEN v_task.attempt_count >= v_task.max_retries THEN 'escalated'
      ELSE 'queued'
    END;

    UPDATE public.tasks
    SET status = v_new_status,
        assigned_worker_id = NULL,
        lease_expires_at = NULL,
        verification_notes = CASE
          WHEN v_new_status = 'escalated' THEN 'Lease expired after max retries'
          ELSE verification_notes
        END,
        updated_at = now()
    WHERE id = v_task.id;

    IF v_task.assigned_worker_id IS NOT NULL THEN
      UPDATE public.workers
      SET active_task_id = NULL,
          status = CASE WHEN status = 'busy' THEN 'idle' ELSE status END
      WHERE id = v_task.assigned_worker_id
        AND active_task_id = v_task.id;
    END IF;

    task_id := v_task.id;
    worker_id := v_task.assigned_worker_id;
    new_status := v_new_status;
    RETURN NEXT;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_next_task(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.claim_next_task(TEXT, TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.reap_expired_leases(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reap_expired_leases(TEXT) TO authenticated, service_role;
