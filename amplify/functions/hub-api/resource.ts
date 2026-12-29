import { defineFunction } from '@aws-amplify/backend';

export const hubApi = defineFunction({
  name: 'hub-api',
  entry: './handler.ts',
  runtime: 22,
  timeoutSeconds: 30,
  memoryMB: 512
});
