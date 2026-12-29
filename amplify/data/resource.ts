import { a, defineData, type ClientSchema } from '@aws-amplify/backend';

const schema = a.schema({
  Project: a
    .model({
      name: a.string().required(),
      governanceMode: a.string().required(),
      maxSubtasksPerMission: a.integer().default(12),
      quarantineAfterFailures: a.integer().default(3),
      defaultLeaseTtlSec: a.integer().default(300)
    })
    .authorization((allow) => [allow.authenticated()]),

  Department: a
    .model({
      projectId: a.string().required(),
      name: a.string().required(),
      description: a.string(),
      ownedPaths: a.string().array(),
      managerWorkerId: a.string()
    })
    .authorization((allow) => [allow.authenticated()]),

  Mission: a
    .model({
      projectId: a.string().required(),
      title: a.string().required(),
      department: a.string().required(),
      status: a.string().required(),
      brief: a.string().required(),
      createdBy: a.string()
    })
    .authorization((allow) => [allow.authenticated()]),

  Subtask: a
    .model({
      projectId: a.string().required(),
      parentTaskId: a.string(),
      title: a.string().required(),
      department: a.string().required(),
      target: a.string().required(),
      status: a.string().required(),
      assigneeId: a.string(),
      leaseExpiresAt: a.string(),
      attempts: a.integer().default(0),
      maxRetries: a.integer().default(3),
      deliverableRef: a.string(),
      deliverableJson: a.string()
    })
    .authorization((allow) => [allow.authenticated()]),

  Worker: a
    .model({
      projectId: a.string().required(),
      name: a.string().required(),
      deviceId: a.string(),
      ownerLabel: a.string(),
      ownerEmail: a.string(),
      department: a.string().required(),
      roles: a.string().array(),
      tier: a.integer().default(1),
      provider: a.string().required(),
      model: a.string(),
      status: a.string().required(),
      cooldownUntil: a.string(),
      activeTaskId: a.string(),
      consecutiveFailures: a.integer().default(0),
      lastHeartbeatAt: a.string()
    })
    .authorization((allow) => [allow.authenticated()]),

  Escalation: a
    .model({
      projectId: a.string().required(),
      taskId: a.string().required(),
      reason: a.string().required(),
      status: a.string().required()
    })
    .authorization((allow) => [allow.authenticated()]),

  Artifact: a
    .model({
      projectId: a.string().required(),
      taskId: a.string(),
      blobRef: a.string().required(),
      contentType: a.string(),
      sizeBytes: a.integer()
    })
    .authorization((allow) => [allow.authenticated()]),

  AuditLog: a
    .model({
      projectId: a.string().required(),
      actor: a.string().required(),
      action: a.string().required(),
      detail: a.string()
    })
    .authorization((allow) => [allow.authenticated()]),

  DiscoveryMission: a
    .model({
      title: a.string().required(),
      prompt: a.string().required(),
      stage: a.string().required(),
      status: a.string().required(),
      payloadJson: a.string().required(),
      handoffMissionId: a.string()
    })
    .authorization((allow) => [allow.authenticated()])
});

export type Schema = ClientSchema<typeof schema>;

export const data = defineData({
  schema,
  authorizationModes: {
    defaultAuthorizationMode: 'userPool'
  }
});
