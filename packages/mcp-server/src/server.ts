import { execFile as execFileCb } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  BoardMessageKindSchema,
  CapabilityTierSchema,
  GovernanceModeSchema,
  OutputKindSchema,
  WorkerRoleSchema,
  WorkerStatusSchema,
  type Deliverable,
  type TaskRecord,
  type TaskStatus
} from '@self-engine/protocol';
import { z } from 'zod';
import { HubApiError, HubClient, type WorkflowPackId } from './hub-client.js';
import { runVerificationCommand } from './sandbox.js';
import { ToolBridge, type ApprovalStatus } from './tool-bridge.js';
import {
  validateUnifiedDiffStrict,
  WorktreeManager,
  type VerifyWorktreeResult
} from './worktree.js';

const execFile = promisify(execFileCb);
const WorkflowPackIdSchema = z.enum(['software-company', 'discovery-lab']);
const LocalToolNameSchema = z.enum([
  'list_files',
  'read_file',
  'search_files',
  'git_status',
  'git_diff',
  'write_file',
  'run_command',
  'git_commit'
]);
const ApprovalStatusSchema = z.enum(['pending', 'approved', 'rejected']);

const SETTLED_TASK_STATUSES = new Set<TaskStatus>([
  'verified',
  'submitted',
  'rejected',
  'escalated',
  'cancelled'
]);

export interface CreateMcpServerOptions {
  hubUrl?: string;
  coordinatorToken?: string;
  repoRoot?: string;
  hubClient?: HubClient;
  worktreeManager?: WorktreeManager;
  toolBridge?: ToolBridge;
  allowedRoots?: string[];
  preApprovedTools?: string[];
}

export interface SwarmToolContext {
  hub: HubClient;
  worktree: WorktreeManager;
  toolBridge?: ToolBridge;
  preApprovedTools?: string[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toToolResult(payload: unknown) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(payload, null, 2)
      }
    ]
  };
}

function toToolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: message
      }
    ]
  };
}

export function createSwarmHandlers(ctx: SwarmToolContext) {
  const { hub, worktree } = ctx;
  const toolBridge =
    ctx.toolBridge ?? new ToolBridge({ allowedRoots: [worktree.repoRoot] });
  const preApprovedSet = new Set(ctx.preApprovedTools ?? []);

  async function inspectDeliverable(taskId: string): Promise<{
    task: TaskRecord;
    deliverable: Deliverable | null;
  }> {
    const res = await hub.getTask(taskId);
    if (res.deliverable) {
      return { task: res.task, deliverable: res.deliverable };
    }
    if (res.task.deliverableRef) {
      const deliverable = await hub.getDeliverable(res.task.deliverableRef);
      return { task: res.task, deliverable };
    }
    return { task: res.task, deliverable: null };
  }

  return {
    async swarmStatus() {
      const state = await hub.getState();
      const workerCounts: Record<string, number> = {};
      for (const w of state.workers) {
        workerCounts[w.status] = (workerCounts[w.status] ?? 0) + 1;
      }
      const taskCounts: Record<string, number> = {};
      for (const t of state.tasks) {
        taskCounts[t.status] = (taskCounts[t.status] ?? 0) + 1;
      }
      const activeMissions = state.tasks
        .filter((t) => t.kind === 'mission' && t.status !== 'verified' && t.status !== 'cancelled')
        .map((m) => ({
          id: m.id,
          title: m.title,
          department: m.department,
          status: m.status,
          assignedWorkerId: m.assignedWorkerId,
          updatedAt: m.updatedAt
        }));

      return {
        project: state.project,
        governanceMode: state.project.governanceMode,
        counts: {
          departments: state.departments.length,
          workersTotal: state.workers.length,
          workersByStatus: workerCounts,
          tasksTotal: state.tasks.length,
          tasksByStatus: taskCounts,
          brainKeys: state.brainKeys.length,
          boardMessages: state.messages.length
        },
        departments: state.departments.map((d) => ({
          id: d.id,
          name: d.name,
          ownedPaths: d.ownedPaths,
          managerWorkerId: d.managerWorkerId
        })),
        activeMissions
      };
    },

    async swarmRoster(args: {
      department?: string;
      status?: z.infer<typeof WorkerStatusSchema>;
      role?: z.infer<typeof WorkerRoleSchema>;
    }) {
      const { workers } = await hub.listWorkers();
      const filtered = workers.filter((w) => {
        if (args.department && w.department !== args.department) return false;
        if (args.status && w.status !== args.status) return false;
        if (args.role && !w.roles.includes(args.role)) return false;
        return true;
      });
      return { count: filtered.length, workers: filtered };
    },

    async swarmSetGovernance(args: { mode: z.infer<typeof GovernanceModeSchema> }) {
      return hub.setGovernance({ mode: args.mode });
    },

    async swarmDepartmentCreate(args: {
      name: string;
      description?: string;
      ownedPaths?: string[];
      managerWorkerId?: string;
    }) {
      return hub.createDepartment({
        name: args.name,
        description: args.description,
        ownedPaths: args.ownedPaths,
        managerWorkerId: args.managerWorkerId ?? null
      });
    },

    async swarmBrainRead(args: { key: string }) {
      return hub.readBrain(args.key);
    },

    async swarmBrainWrite(args: { key: string; content: string }) {
      return hub.writeBrain(args.key, args.content, 'cto');
    },

    async swarmPost(args: {
      body: string;
      room?: string;
      kind?: z.infer<typeof BoardMessageKindSchema>;
      taskId?: string;
    }) {
      return hub.postBoard({
        author: 'cto',
        body: args.body,
        room: args.room,
        kind: args.kind,
        taskId: args.taskId ?? null
      });
    },

    async swarmBoardRead(args: { room?: string; limit?: number }) {
      return hub.readBoard({ room: args.room, limit: args.limit });
    },

    async swarmAssignMission(args: {
      title: string;
      department: string;
      brief: string;
      target?: string;
      minTier?: z.infer<typeof CapabilityTierSchema>;
      brainKeys?: string[];
      allowedPaths?: string[];
      leaseTtlSec?: number;
    }) {
      return hub.createTask({
        kind: 'mission',
        outputKind: 'decomposition_plan',
        title: args.title,
        department: args.department,
        target: args.target ?? `@mgr:${args.department}`,
        brief: args.brief,
        minTier: args.minTier,
        brainKeys: args.brainKeys,
        allowedPaths: args.allowedPaths,
        leaseTtlSec: args.leaseTtlSec,
        createdBy: 'cto'
      });
    },

    async swarmAssignTask(args: {
      title: string;
      department: string;
      target: string;
      brief: string;
      outputKind?: z.infer<typeof OutputKindSchema>;
      minTier?: z.infer<typeof CapabilityTierSchema>;
      parentTaskId?: string;
      brainKeys?: string[];
      allowedPaths?: string[];
      dependsOnTaskIds?: string[];
      leaseTtlSec?: number;
    }) {
      return hub.createTask({
        kind: 'subtask',
        outputKind: args.outputKind ?? 'git_patch',
        title: args.title,
        department: args.department,
        target: args.target,
        brief: args.brief,
        minTier: args.minTier,
        parentTaskId: args.parentTaskId ?? null,
        brainKeys: args.brainKeys,
        allowedPaths: args.allowedPaths,
        dependsOnTaskIds: args.dependsOnTaskIds,
        leaseTtlSec: args.leaseTtlSec,
        createdBy: 'cto'
      });
    },

    async swarmApprove(args: { taskId: string; approved: boolean; notes?: string }) {
      return hub.approveTask(args.taskId, args.approved, args.notes);
    },

    async swarmWait(args: {
      taskIds?: string[];
      timeoutSec?: number;
      pollIntervalMs?: number;
    }) {
      const timeoutMs = Math.max(100, (args.timeoutSec ?? 60) * 1000);
      const pollMs = Math.max(50, args.pollIntervalMs ?? 500);
      const deadline = Date.now() + timeoutMs;
      const watchedSet = args.taskIds && args.taskIds.length > 0 ? new Set(args.taskIds) : null;

      while (true) {
        const { tasks } = await hub.listTasks();
        const relevant = watchedSet ? tasks.filter((t) => watchedSet.has(t.id)) : tasks;

        const allDone = watchedSet
          ? relevant.length === watchedSet.size &&
            relevant.every((t) => SETTLED_TASK_STATUSES.has(t.status))
          : relevant.every((t) => SETTLED_TASK_STATUSES.has(t.status));

        if (allDone) {
          return { completed: true, timedOut: false, tasks: relevant };
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0) {
          return { completed: false, timedOut: true, tasks: relevant };
        }
        await sleep(Math.min(pollMs, remainingMs));
      }
    },

    async swarmInspectDeliverable(args: { taskId: string }) {
      return inspectDeliverable(args.taskId);
    },

    async swarmApplyWorktree(args: { taskId: string; baseRef?: string }) {
      const { task, deliverable } = await inspectDeliverable(args.taskId);
      if (!deliverable || !deliverable.patch || !deliverable.patch.trim()) {
        throw new Error(`Task ${args.taskId} has no unified diff patch deliverable to apply.`);
      }

      let effectiveAllowedPaths = task.allowedPaths;
      if (effectiveAllowedPaths.length === 0) {
        const { departments } = await hub.listDepartments();
        const dept = departments.find(
          (d) => d.name === task.department || d.id === task.department
        );
        effectiveAllowedPaths = dept?.ownedPaths ?? [];
      }

      const preCheck = validateUnifiedDiffStrict(deliverable.patch, effectiveAllowedPaths);
      if (!preCheck.ok) {
        const reasons: string[] = [];
        if (preCheck.errors.length > 0) reasons.push(preCheck.errors.join('; '));
        if (preCheck.violations.length > 0) {
          reasons.push(`violations: ${preCheck.violations.join(', ')}`);
        }
        throw new Error(`Patch validation failed before worktree creation; ${reasons.join('; ')}`);
      }

      const { worktreePath, branch } = await worktree.createWorktree(
        args.taskId,
        args.baseRef ?? 'HEAD'
      );

      try {
        const applied = await worktree.applyPatch(
          worktreePath,
          deliverable.patch,
          effectiveAllowedPaths
        );
        return {
          worktreePath,
          branch,
          touchedPaths: applied.touchedPaths,
          diffStat: applied.diffStat
        };
      } catch (err) {
        await worktree.removeWorktree(args.taskId).catch(() => {});
        throw err;
      }
    },

    async swarmVerifyResult(args: {
      taskId: string;
      worktreePath?: string;
      command?: string;
      passed?: boolean;
      notes?: string;
      merge?: boolean;
    }) {
      let verification: VerifyWorktreeResult | undefined;
      if (args.command) {
        const targetPath = args.worktreePath ?? worktree.getWorktreePath(args.taskId);
        verification = await worktree.verifyWorktree(targetPath, args.command);
      }

      const effectivePassed = args.passed ?? (verification ? verification.exitCode === 0 : true);
      let effectiveNotes = args.notes;
      if (!effectiveNotes && verification) {
        const outputPreview = [verification.stdout.trim(), verification.stderr.trim()]
          .filter(Boolean)
          .join('\n')
          .slice(0, 1000);
        effectiveNotes = `Command "${args.command}" exited with ${verification.exitCode}${
          outputPreview ? `\n${outputPreview}` : ''
        }`;
      }

      const verifyResponse = await hub.verifyTask(args.taskId, effectivePassed, effectiveNotes);

      let merged = false;
      let mergedBranch: string | null = null;
      if (args.merge && effectivePassed) {
        const targetPath = args.worktreePath ?? worktree.getWorktreePath(args.taskId);
        const branch = worktree.getBranchName(args.taskId);
        const statusRes = await execFile('git', ['-C', targetPath, 'status', '--porcelain']);
        if (statusRes.stdout.trim().length > 0) {
          await execFile('git', ['-C', targetPath, 'add', '-A']);
          await execFile('git', [
            '-C',
            targetPath,
            '-c',
            'user.name=Self Engine CTO',
            '-c',
            'user.email=cto@self-engine.local',
            'commit',
            '-m',
            `chore(self-engine): apply verified task ${args.taskId}`
          ]);
        }
        await execFile('git', [
          '-C',
          worktree.repoRoot,
          'merge',
          '--no-ff',
          branch,
          '-m',
          `Merge verified task ${args.taskId}`
        ]);
        await worktree.removeWorktree(args.taskId).catch(() => {});
        merged = true;
        mergedBranch = branch;
      }

      return {
        verification: verification ?? null,
        merged,
        branch: mergedBranch,
        ...verifyResponse
      };
    },

    async swarmApplyPack(args: { packId: WorkflowPackId; overwrite?: boolean }) {
      return hub.applyPack(args.packId, args.overwrite);
    },

    async swarmRunVerification(args: {
      taskId: string;
      command: string;
      args?: string[];
      usePodman?: boolean;
      image?: string;
      timeoutMs?: number;
    }) {
      const worktreePath = worktree.getWorktreePath(args.taskId);
      if (!existsSync(worktreePath)) {
        throw new Error(
          `Worktree for task ${args.taskId} does not exist at ${worktreePath}. Run swarm_apply_worktree first.`
        );
      }
      const result = await runVerificationCommand({
        cwd: worktreePath,
        command: args.command,
        args: args.args,
        usePodman: args.usePodman,
        image: args.image,
        timeoutMs: args.timeoutMs
      });
      return {
        taskId: args.taskId,
        worktreePath,
        ...result
      };
    },

    async swarmLocalTool(args: {
      tool: z.infer<typeof LocalToolNameSchema>;
      args?: Record<string, unknown>;
      reason?: string;
    }) {
      const tier = toolBridge.getToolTier(args.tool);
      if (tier === 'read' || preApprovedSet.has(args.tool)) {
        return toolBridge.invoke(args.tool, args.args ?? {}, args.reason);
      }

      if (typeof hub.invokeLocalTool === 'function') {
        try {
          const hubRes = await hub.invokeLocalTool(
            args.tool,
            args.args ?? {},
            args.reason
          );
          return {
            status: hubRes.status,
            tool: hubRes.tool,
            tier: hubRes.tier,
            ...(hubRes.result !== undefined ? { result: hubRes.result } : {}),
            ...(hubRes.approval !== undefined ? { approval: hubRes.approval } : {})
          };
        } catch (err) {
          if (err instanceof HubApiError && err.status !== 404) {
            throw err;
          }
          // Fall back to standalone local ToolBridge when Hub is unreachable or lacks One Mind routes
        }
      }

      return toolBridge.invoke(args.tool, args.args ?? {}, args.reason);
    },

    async swarmApproveTool(args: {
      action: 'list' | 'approve' | 'reject';
      id?: string;
      status?: ApprovalStatus;
      note?: string;
    }) {
      if (args.action === 'list') {
        const localApprovals = toolBridge.listApprovals(args.status);
        if (typeof hub.listToolApprovals === 'function') {
          try {
            const hubRes = await hub.listToolApprovals(args.status);
            const seen = new Set(hubRes.approvals.map((a) => a.id));
            const merged = [
              ...hubRes.approvals,
              ...localApprovals.filter((a) => !seen.has(a.id))
            ];
            return { count: merged.length, approvals: merged };
          } catch (err) {
            if (err instanceof HubApiError && err.status !== 404) {
              throw err;
            }
          }
        }
        return { count: localApprovals.length, approvals: localApprovals };
      }
      if (!args.id) {
        throw new Error(`swarm_approve_tool action "${args.action}" requires an "id"`);
      }

      const localApproval = toolBridge.listApprovals().find((a) => a.id === args.id);
      if (localApproval) {
        const approval =
          args.action === 'approve'
            ? await toolBridge.approve(args.id)
            : toolBridge.reject(args.id, args.note);
        return { approval };
      }

      if (typeof hub.resolveToolApproval === 'function') {
        const res = await hub.resolveToolApproval(
          args.id,
          args.action === 'approve',
          args.note
        );
        return { approval: res.approval };
      }

      const approval =
        args.action === 'approve'
          ? await toolBridge.approve(args.id)
          : toolBridge.reject(args.id, args.note);
      return { approval };
    }
  };
}

export function createMcpServer(options: CreateMcpServerOptions = {}): McpServer {
  const hub =
    options.hubClient ??
    new HubClient({
      baseUrl: options.hubUrl,
      token: options.coordinatorToken
    });
  const worktree =
    options.worktreeManager ??
    new WorktreeManager(options.repoRoot ?? process.env.SELF_ENGINE_REPO_ROOT ?? process.cwd());
  const toolBridge =
    options.toolBridge ??
    new ToolBridge({
      allowedRoots: options.allowedRoots ?? [worktree.repoRoot],
      preApprovedTools: options.preApprovedTools
    });

  const handlers = createSwarmHandlers({
    hub,
    worktree,
    toolBridge,
    preApprovedTools: options.preApprovedTools
  });

  const server = new McpServer({
    name: 'self-engine-mcp',
    version: '0.1.0'
  });

  function wrap<TArgs>(fn: (args: TArgs) => Promise<unknown>) {
    return async (args: TArgs) => {
      try {
        return toToolResult(await fn(args));
      } catch (err) {
        return toToolError(err);
      }
    };
  }

  server.registerTool(
    'swarm_status',
    {
      description: 'Get summary of the swarm project, governance mode, worker/task counts, departments, and active missions.',
      inputSchema: z.object({})
    },
    wrap(() => handlers.swarmStatus())
  );

  server.registerTool(
    'swarm_roster',
    {
      description: 'List workers in the swarm roster, optionally filtered by department, status, or role.',
      inputSchema: z.object({
        department: z.string().optional().describe('Filter by department name'),
        status: WorkerStatusSchema.optional().describe('Filter by worker status'),
        role: WorkerRoleSchema.optional().describe('Filter by worker role')
      })
    },
    wrap((args) => handlers.swarmRoster(args))
  );

  server.registerTool(
    'swarm_set_governance',
    {
      description: 'Set project governance mode (autonomous, supervised, or gatekeeper).',
      inputSchema: z.object({
        mode: GovernanceModeSchema.describe('Governance mode to apply')
      })
    },
    wrap((args) => handlers.swarmSetGovernance(args))
  );

  server.registerTool(
    'swarm_department_create',
    {
      description: 'Create a new department with owned repository path globs.',
      inputSchema: z.object({
        name: z.string().min(1).describe('Department name'),
        description: z.string().optional().describe('Department description'),
        ownedPaths: z.array(z.string()).optional().describe('Allowed repo path globs owned by this department'),
        managerWorkerId: z.string().optional().describe('Optional manager worker ID')
      })
    },
    wrap((args) => handlers.swarmDepartmentCreate(args))
  );

  server.registerTool(
    'swarm_brain_read',
    {
      description: 'Read a shared Brain document by key.',
      inputSchema: z.object({
        key: z.string().min(1).describe('Brain document key')
      })
    },
    wrap((args) => handlers.swarmBrainRead(args))
  );

  server.registerTool(
    'swarm_brain_write',
    {
      description: 'Write or update a shared Brain document by key.',
      inputSchema: z.object({
        key: z.string().min(1).describe('Brain document key'),
        content: z.string().describe('Document content')
      })
    },
    wrap((args) => handlers.swarmBrainWrite(args))
  );

  server.registerTool(
    'swarm_post',
    {
      description: 'Post a message to the Swarm Board (supports @mentions).',
      inputSchema: z.object({
        body: z.string().min(1).describe('Message body'),
        room: z.string().optional().describe('Board room (defaults to general)'),
        kind: BoardMessageKindSchema.optional().describe('Message kind'),
        taskId: z.string().optional().describe('Optional linked task ID')
      })
    },
    wrap((args) => handlers.swarmPost(args))
  );

  server.registerTool(
    'swarm_board_read',
    {
      description: 'Read messages from the Swarm Board.',
      inputSchema: z.object({
        room: z.string().optional().describe('Board room filter'),
        limit: z.number().int().positive().optional().describe('Max number of messages to return')
      })
    },
    wrap((args) => handlers.swarmBoardRead(args))
  );

  server.registerTool(
    'swarm_assign_mission',
    {
      description: 'Assign a high-level mission (decomposition_plan) to a department manager.',
      inputSchema: z.object({
        title: z.string().min(1).describe('Mission title'),
        department: z.string().min(1).describe('Target department'),
        brief: z.string().min(1).describe('Mission specification brief'),
        target: z.string().optional().describe('Target mention (defaults to @mgr:<department>)'),
        minTier: CapabilityTierSchema.optional().describe('Minimum worker capability tier'),
        brainKeys: z.array(z.string()).optional().describe('Brain doc keys to include in scoped context'),
        allowedPaths: z.array(z.string()).optional().describe('Allowed repo path globs'),
        leaseTtlSec: z.number().int().positive().optional().describe('Task lease TTL in seconds')
      })
    },
    wrap((args) => handlers.swarmAssignMission(args))
  );

  server.registerTool(
    'swarm_assign_task',
    {
      description: 'Assign a concrete subtask to a worker, role, department, or manager.',
      inputSchema: z.object({
        title: z.string().min(1).describe('Task title'),
        department: z.string().min(1).describe('Department name'),
        target: z.string().min(1).describe('Target (@worker, @role:..., @dept:..., @mgr:...)'),
        brief: z.string().min(1).describe('Task brief'),
        outputKind: OutputKindSchema.optional().describe('Expected deliverable outputKind'),
        minTier: CapabilityTierSchema.optional().describe('Minimum worker capability tier'),
        parentTaskId: z.string().optional().describe('Parent mission task ID'),
        brainKeys: z.array(z.string()).optional().describe('Brain doc keys for scoped context'),
        allowedPaths: z.array(z.string()).optional().describe('Allowed repo path globs'),
        dependsOnTaskIds: z.array(z.string()).optional().describe('Task IDs that must be verified first'),
        leaseTtlSec: z.number().int().positive().optional().describe('Task lease TTL in seconds')
      })
    },
    wrap((args) => handlers.swarmAssignTask(args))
  );

  server.registerTool(
    'swarm_approve',
    {
      description: 'Approve or reject a pending_approval task or submitted mission decomposition plan.',
      inputSchema: z.object({
        taskId: z.string().min(1).describe('Task ID to approve or reject'),
        approved: z.boolean().describe('Whether to approve (true) or reject/cancel (false)'),
        notes: z.string().optional().describe('Optional approval notes')
      })
    },
    wrap((args) => handlers.swarmApprove(args))
  );

  server.registerTool(
    'swarm_wait',
    {
      description: 'Poll Hub tasks until watched tasks reach a settled status (verified, submitted, rejected, escalated, cancelled) or timeout.',
      inputSchema: z.object({
        taskIds: z.array(z.string()).optional().describe('Specific task IDs to wait for (defaults to all tasks)'),
        timeoutSec: z.number().positive().optional().describe('Timeout in seconds (default 60)'),
        pollIntervalMs: z.number().int().positive().optional().describe('Polling interval in ms (default 500)')
      })
    },
    wrap((args) => handlers.swarmWait(args))
  );

  server.registerTool(
    'swarm_inspect_deliverable',
    {
      description: 'Fetch a task and resolve its submitted deliverable payload from the Hub blob store.',
      inputSchema: z.object({
        taskId: z.string().min(1).describe('Task ID to inspect')
      })
    },
    wrap((args) => handlers.swarmInspectDeliverable(args))
  );

  server.registerTool(
    'swarm_apply_worktree',
    {
      description: 'Validate a task git_patch deliverable against allowedPaths (falling back to department ownedPaths), create an isolated git worktree, and apply the patch.',
      inputSchema: z.object({
        taskId: z.string().min(1).describe('Task ID whose patch deliverable should be applied'),
        baseRef: z.string().optional().describe('Git base ref for the worktree branch (default HEAD)')
      })
    },
    wrap((args) => handlers.swarmApplyWorktree(args))
  );

  server.registerTool(
    'swarm_verify_result',
    {
      description: 'Optionally run a verification command inside a worktree, submit pass/fail verification to the Hub, and optionally merge the verified branch.',
      inputSchema: z.object({
        taskId: z.string().min(1).describe('Task ID to verify'),
        worktreePath: z.string().optional().describe('Worktree directory in which to run command'),
        command: z.string().optional().describe('Optional shell command to run for verification'),
        passed: z.boolean().optional().describe('Explicit verification outcome (defaults to command exitCode === 0, or true)'),
        notes: z.string().optional().describe('Verification notes'),
        merge: z.boolean().optional().describe('Merge the verified task worktree branch into the main repository when passed is true')
      })
    },
    wrap((args) => handlers.swarmVerifyResult(args))
  );

  server.registerTool(
    'swarm_apply_pack',
    {
      description: 'Apply a built-in Workflow Pack (software-company or discovery-lab) to bootstrap departments and Brain templates.',
      inputSchema: z.object({
        packId: WorkflowPackIdSchema.describe('Workflow pack ID to apply'),
        overwrite: z.boolean().optional().describe('Overwrite existing Brain docs if true (default false)')
      })
    },
    wrap((args) => handlers.swarmApplyPack(args))
  );

  server.registerTool(
    'swarm_run_verification',
    {
      description: 'Run a verification command safely inside a task isolated Git worktree (with optional rootless Podman sandbox and local fallback).',
      inputSchema: z.object({
        taskId: z.string().min(1).describe('Task ID whose worktree should be verified'),
        command: z.string().min(1).describe('Executable command to run (no shell interpolation)'),
        args: z.array(z.string()).optional().describe('Arguments to pass to the command'),
        usePodman: z.boolean().optional().describe('Attempt rootless podman run --rm --network=none (falls back to local if unavailable/offline)'),
        image: z.string().optional().describe('Container image for Podman mode (default node:22-alpine)'),
        timeoutMs: z.number().int().positive().optional().describe('Strict execution timeout in milliseconds (default 60000)')
      })
    },
    wrap((args) => handlers.swarmRunVerification(args))
  );

  server.registerTool(
    'swarm_local_tool',
    {
      description: 'Invoke a scoped local laptop tool within allowed workspace roots. Read-only tools auto-execute; write/exec tools are queued for 1-click CEO approval unless pre-approved.',
      inputSchema: z.object({
        tool: LocalToolNameSchema.describe('Local tool name to invoke'),
        args: z.record(z.unknown()).optional().describe('Tool arguments object'),
        reason: z.string().optional().describe('Reason for requesting write/exec tool execution')
      })
    },
    wrap((args) => handlers.swarmLocalTool(args))
  );

  server.registerTool(
    'swarm_approve_tool',
    {
      description: 'List pending/decided local tool approvals, approve a queued ApprovalRequest to execute it, or reject it.',
      inputSchema: z.object({
        action: z.enum(['list', 'approve', 'reject']).describe('Approval queue action'),
        id: z.string().optional().describe('ApprovalRequest ID (required for approve/reject)'),
        status: ApprovalStatusSchema.optional().describe('Optional status filter when listing approvals'),
        note: z.string().optional().describe('Optional note when rejecting an approval')
      })
    },
    wrap((args) => handlers.swarmApproveTool(args))
  );

  return server;
}
