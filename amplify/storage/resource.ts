import { defineStorage } from '@aws-amplify/backend';

export const storage = defineStorage({
  name: 'selfEngineBlobs',
  access: (allow) => ({
    'blobs/*': [
      allow.authenticated.to(['read', 'write', 'delete'])
    ]
  })
});
