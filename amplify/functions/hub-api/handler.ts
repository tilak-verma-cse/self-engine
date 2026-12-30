import { PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdirSync } from 'node:fs';
import {
  DynamoBackend,
  HubServer,
  LocalBackend,
  verifyCognitoJwt,
  type AuthUser,
  type DynamoCommandLike,
  type DynamoDocClientLike,
  type SwarmBackend
} from '@self-engine/backend';
import { createBlobStore, type BlobStore, type S3ClientLike, type S3CommandLike } from '@self-engine/storage';

interface APIGatewayProxyEventV2 {
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  body?: string | null;
  isBase64Encoded?: boolean;
  requestContext: {
    http: {
      method: string;
      path: string;
    };
  };
}

interface APIGatewayProxyResultV2 {
  statusCode: number;
  headers?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
}

const LOCAL_DATA_DIR = '/tmp/self-engine';
const LOCAL_DB_PATH = '/tmp/self-engine/self-engine.sqlite';

let hubPromise: Promise<HubServer> | null = null;

async function createAwsDynamoClient(): Promise<DynamoDocClientLike> {
  const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
  const ddbLib = await import('@aws-sdk/lib-dynamodb');
  const doc = ddbLib.DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const commandMap: Record<string, new (input: Record<string, unknown>) => unknown> = {
    PutCommand: ddbLib.PutCommand as unknown as new (input: Record<string, unknown>) => unknown,
    GetCommand: ddbLib.GetCommand as unknown as new (input: Record<string, unknown>) => unknown,
    QueryCommand: ddbLib.QueryCommand as unknown as new (input: Record<string, unknown>) => unknown,
    UpdateCommand: ddbLib.UpdateCommand as unknown as new (input: Record<string, unknown>) => unknown
  };
  return {
    send(command: DynamoCommandLike) {
      const Ctor = commandMap[command.commandName];
      if (!Ctor) throw new Error(`Unsupported Dynamo command: ${command.commandName}`);
      return doc.send(new Ctor(command.input) as never);
    }
  };
}

async function createAwsS3Client(): Promise<S3ClientLike> {
  const s3 = await import('@aws-sdk/client-s3');
  const client = new s3.S3Client({});
  const commandMap: Record<string, new (input: Record<string, unknown>) => unknown> = {
    PutObjectCommand: s3.PutObjectCommand as unknown as new (input: Record<string, unknown>) => unknown,
    GetObjectCommand: s3.GetObjectCommand as unknown as new (input: Record<string, unknown>) => unknown,
    HeadObjectCommand: s3.HeadObjectCommand as unknown as new (input: Record<string, unknown>) => unknown,
    DeleteObjectCommand: s3.DeleteObjectCommand as unknown as new (input: Record<string, unknown>) => unknown,
    ListObjectsV2Command: s3.ListObjectsV2Command as unknown as new (input: Record<string, unknown>) => unknown
  };
  return {
    send(command: S3CommandLike) {
      const Ctor = commandMap[command.commandName];
      if (!Ctor) throw new Error(`Unsupported S3 command: ${command.commandName}`);
      return client.send(new Ctor(command.input) as never);
    }
  };
}

async function createHubServer(): Promise<HubServer> {
  const tableName = process.env.DYNAMODB_TABLE_NAME;
  const bucketName = process.env.S3_BUCKET_NAME;
  const region = process.env.AWS_REGION || process.env.COGNITO_REGION;
  const userPoolId = process.env.COGNITO_USER_POOL_ID;
  const clientId = process.env.COGNITO_CLIENT_ID;

  let backend: SwarmBackend;
  let blobStore: BlobStore;
  let verifyExternalToken: ((token: string) => Promise<AuthUser | null>) | undefined;

  if (tableName) {
    const ddbClient = await createAwsDynamoClient();
    backend = new DynamoBackend({ client: ddbClient, tableName });
  } else {
    mkdirSync(LOCAL_DATA_DIR, { recursive: true });
    backend = new LocalBackend(LOCAL_DB_PATH);
  }

  if (bucketName) {
    const s3Client = await createAwsS3Client();
    blobStore = createBlobStore({ kind: 's3', client: s3Client, bucket: bucketName, prefix: 'blobs' });
  } else {
    mkdirSync(LOCAL_DATA_DIR, { recursive: true });
    blobStore = createBlobStore({ kind: 'local', rootDir: LOCAL_DATA_DIR });
  }

  if (region && userPoolId) {
    verifyExternalToken = (token: string) =>
      verifyCognitoJwt(token, { region, userPoolId, clientId });
  }

  const hub = new HubServer({ backend, blobStore, verifyExternalToken });
  await backend.ensureDefaultProject();

  const existingDepts = await backend.listDepartments();
  if (existingDepts.length === 0) {
    await hub.applyWorkflowPack('software-company');
  }

  return hub;
}

function getHubServer(): Promise<HubServer> {
  if (!hubPromise) {
    hubPromise = createHubServer().catch((err) => {
      hubPromise = null;
      throw err;
    });
  }
  return hubPromise;
}

export async function handler(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> {
  const method = event.requestContext.http.method.toUpperCase();
  if (method === 'OPTIONS') {
    return {
      statusCode: 204,
      headers: {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
        'access-control-allow-headers': 'authorization,content-type'
      },
      body: ''
    };
  }

  const hub = await getHubServer();
  const path = event.rawPath || event.requestContext.http.path || '/';
  const url = event.rawQueryString ? `${path}?${event.rawQueryString}` : path;

  const reqStream = new PassThrough() as PassThrough & IncomingMessage;
  reqStream.method = method;
  reqStream.url = url;
  reqStream.headers = Object.fromEntries(
    Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
  );
  if (event.body) {
    const buf = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64')
      : Buffer.from(event.body, 'utf8');
    reqStream.end(buf);
  } else {
    reqStream.end();
  }

  const responseHeaders: Record<string, string> = {};
  const chunks: Buffer[] = [];
  let statusCode = 200;

  await new Promise<void>((resolve, reject) => {
    const res = new PassThrough() as PassThrough & ServerResponse;
    res.statusCode = 200;
    res.setHeader = (name: string, value: number | string | readonly string[]) => {
      responseHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
      return res;
    };
    res.getHeader = (name: string) => responseHeaders[name.toLowerCase()];
    res.writeHead = (code: number, headers?: Record<string, unknown>) => {
      statusCode = code;
      if (headers) {
        for (const [k, v] of Object.entries(headers)) {
          if (v !== undefined) responseHeaders[k.toLowerCase()] = String(v);
        }
      }
      return res;
    };
    res.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    res.on('end', () => {
      if (statusCode === 200 && res.statusCode) statusCode = res.statusCode;
      resolve();
    });
    res.on('error', reject);

    hub.handleHttpRequest(reqStream, res).catch(reject);
  });

  // Lambda Function URL's built-in CORS config already injects Access-Control-Allow-* headers;
  // strip duplicates emitted by HubServer so browsers never see multiple values.
  for (const key of Object.keys(responseHeaders)) {
    if (key.startsWith('access-control-')) {
      delete responseHeaders[key];
    }
  }

  return {
    statusCode,
    headers: responseHeaders,
    body: Buffer.concat(chunks).toString('utf8')
  };
}
