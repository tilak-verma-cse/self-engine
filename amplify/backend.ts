import { defineBackend } from '@aws-amplify/backend';
import { FunctionUrlAuthType } from 'aws-cdk-lib/aws-lambda';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { auth } from './auth/resource';
import { data } from './data/resource';
import { storage } from './storage/resource';
import { hubApi } from './functions/hub-api/resource';

const backend = defineBackend({
  auth,
  data,
  storage,
  hubApi
});

const customStack = backend.createStack('SelfEngineHubStack');

const hubTable = new Table(customStack, 'SelfEngineHubTable', {
  partitionKey: { name: 'PK', type: AttributeType.STRING },
  sortKey: { name: 'SK', type: AttributeType.STRING },
  billingMode: BillingMode.PAY_PER_REQUEST
});

const fn = backend.hubApi.resources.lambda;
hubTable.grantReadWriteData(fn);
backend.storage.resources.bucket.grantReadWrite(fn);

backend.hubApi.addEnvironment('DYNAMODB_TABLE_NAME', hubTable.tableName);
backend.hubApi.addEnvironment('S3_BUCKET_NAME', backend.storage.resources.bucket.bucketName);
backend.hubApi.addEnvironment('COGNITO_USER_POOL_ID', backend.auth.resources.userPool.userPoolId);
backend.hubApi.addEnvironment('COGNITO_CLIENT_ID', backend.auth.resources.userPoolClient.userPoolClientId);

const fnUrl = fn.addFunctionUrl({
  authType: FunctionUrlAuthType.NONE,
  cors: {
    allowedOrigins: ['https://main.d1irn4a9zj5ty0.amplifyapp.com', 'http://localhost:5173'],
    allowedMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as never,
    allowedHeaders: ['authorization', 'content-type'],
    allowCredentials: true
  }
});

backend.addOutput({
  custom: {
    hubApiUrl: fnUrl.url,
    hubTableName: hubTable.tableName
  }
});
