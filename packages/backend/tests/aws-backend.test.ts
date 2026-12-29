import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  DynamoBackend,
  clearCognitoJwksCache,
  verifyCognitoJwt,
  type DynamoCommandLike,
  type DynamoDocClientLike
} from '../src/index.js';

function createMockDynamoClient(): DynamoDocClientLike {
  const table = new Map<string, Map<string, Record<string, unknown>>>();

  const getBucket = (tableName: string) => {
    let b = table.get(tableName);
    if (!b) {
      b = new Map();
      table.set(tableName, b);
    }
    return b;
  };

  return {
    async send(command: DynamoCommandLike) {
      const tableName = String(command.input.TableName);
      const bucket = getBucket(tableName);

      switch (command.commandName) {
        case 'PutCommand': {
          const item = command.input.Item as Record<string, unknown>;
          bucket.set(`${item.PK}|${item.SK}`, structuredClone(item));
          return {};
        }
        case 'GetCommand': {
          const key = command.input.Key as Record<string, unknown>;
          const item = bucket.get(`${key.PK}|${key.SK}`);
          return { Item: item ? structuredClone(item) : undefined };
        }
        case 'QueryCommand': {
          const vals = command.input.ExpressionAttributeValues as Record<string, string>;
          const pk = vals[':pk'];
          const prefix = vals[':prefix'];
          const Items: Record<string, unknown>[] = [];
          for (const item of bucket.values()) {
            if (item.PK === pk && String(item.SK).startsWith(prefix)) {
              Items.push(structuredClone(item));
            }
          }
          return { Items };
        }
        case 'UpdateCommand': {
          const key = command.input.Key as Record<string, unknown>;
          const k = `${key.PK}|${key.SK}`;
          const existing = bucket.get(k);
          const vals = command.input.ExpressionAttributeValues as Record<string, unknown>;
          const expectedStatus = vals[':expectedStatus'];
          const existingData = existing?.data as Record<string, unknown> | undefined;
          if (!existing || !existingData || existingData.status !== expectedStatus) {
            const err = new Error('ConditionalCheckFailedException') as Error & { name: string };
            err.name = 'ConditionalCheckFailedException';
            throw err;
          }
          bucket.set(k, { ...existing, data: structuredClone(vals[':newData']) });
          return {};
        }
        default:
          throw new Error(`Unhandled Dynamo command: ${command.commandName}`);
      }
    }
  };
}

function makeSignedJwt(
  privateKeyPem: string,
  header: Record<string, unknown>,
  payload: Record<string, unknown>
): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKeyPem).toString('base64url');
  return `${h}.${p}.${sig}`;
}

describe('DynamoBackend', () => {
  it('supports project lifecycle, atomic claimNextTask, and reapExpiredLeases', async () => {
    const client = createMockDynamoClient();
    const backend = new DynamoBackend({ client, tableName: 'self-engine-test' });

    const project = await backend.ensureDefaultProject('Amplify Test');
    expect(project.name).toBe('Amplify Test');
    expect(backend.mode).toBe('dynamodb');

    await backend.createDepartment({ name: 'engineering', ownedPaths: ['src/'] });
    const w1 = await backend.registerWorker({
      name: 'worker-1',
      department: 'engineering',
      roles: ['engineer'],
      provider: 'gemini-cli'
    });
    const w2 = await backend.registerWorker({
      name: 'worker-2',
      department: 'engineering',
      roles: ['engineer'],
      provider: 'claude'
    });

    const task = await backend.createTask({
      title: 'Build S3 adapter',
      department: 'engineering',
      target: 'role:engineer',
      outputKind: 'git_patch',
      brief: 'Implement S3BlobStore',
      maxRetries: 2
    });

    const claimed1 = await backend.claimNextTask(project.id, w1.id);
    expect(claimed1?.id).toBe(task.id);
    expect(claimed1?.status).toBe('leased');
    expect(claimed1?.attemptCount).toBe(1);

    // Second worker cannot double-claim
    const claimed2 = await backend.claimNextTask(project.id, w2.id);
    expect(claimed2).toBeNull();

    // Force lease expiration and reap
    await client.send({
      commandName: 'PutCommand',
      input: {
        TableName: 'self-engine-test',
        Item: {
          PK: `PROJECT#${project.id}`,
          SK: `TASK#${task.id}`,
          entityType: 'Task',
          data: {
            ...claimed1!,
            leaseExpiresAt: new Date(Date.now() - 1000).toISOString()
          }
        }
      }
    });

    const reaped = await backend.reapExpiredLeases(project.id);
    expect(reaped).toHaveLength(1);
    expect(reaped[0].newStatus).toBe('queued');

    const snapshot = await backend.getStateSnapshot(project.id);
    expect(snapshot.departments).toHaveLength(1);
    expect(snapshot.workers).toHaveLength(2);
    expect(snapshot.tasks).toHaveLength(1);
  });
});

describe('verifyCognitoJwt', () => {
  it('accepts valid RS256 Cognito token and rejects expired or wrong-issuer tokens', async () => {
    clearCognitoJwksCache();
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid-1', alg: 'RS256', use: 'sig' };
    const privPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();

    const region = 'ap-south-1';
    const userPoolId = 'ap-south-1_TestPool';
    const clientId = 'test-client-id';
    const issuer = `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
    const nowSec = Math.floor(Date.now() / 1000);

    const mockFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });

    const validToken = makeSignedJwt(
      privPem,
      { alg: 'RS256', kid: 'test-kid-1' },
      {
        sub: 'user-123',
        email: 'tilak@example.com',
        name: 'Tilak Verma',
        iss: issuer,
        aud: clientId,
        token_use: 'id',
        exp: nowSec + 3600
      }
    );

    const user = await verifyCognitoJwt(validToken, {
      region,
      userPoolId,
      clientId,
      fetchImpl: mockFetch
    });
    expect(user).toMatchObject({
      id: 'user-123',
      email: 'tilak@example.com',
      name: 'Tilak Verma',
      provider: 'google'
    });

    const expiredToken = makeSignedJwt(
      privPem,
      { alg: 'RS256', kid: 'test-kid-1' },
      {
        sub: 'user-123',
        iss: issuer,
        aud: clientId,
        token_use: 'id',
        exp: nowSec - 10
      }
    );
    expect(
      await verifyCognitoJwt(expiredToken, { region, userPoolId, clientId, fetchImpl: mockFetch })
    ).toBeNull();

    const wrongIssuerToken = makeSignedJwt(
      privPem,
      { alg: 'RS256', kid: 'test-kid-1' },
      {
        sub: 'user-123',
        iss: 'https://evil.example.com',
        aud: clientId,
        token_use: 'id',
        exp: nowSec + 3600
      }
    );
    expect(
      await verifyCognitoJwt(wrongIssuerToken, { region, userPoolId, clientId, fetchImpl: mockFetch })
    ).toBeNull();
  });
});
