import { defineAuth, secret } from '@aws-amplify/backend';

export const auth = defineAuth({
  loginWith: {
    email: true,
    externalProviders: {
      google: {
        clientId: secret('GOOGLE_CLIENT_ID'),
        clientSecret: secret('GOOGLE_CLIENT_SECRET'),
        scopes: ['email', 'profile', 'openid'],
        attributeMapping: {
          email: 'email',
          fullname: 'name',
          profilePicture: 'picture'
        }
      },
      callbackUrls: [
        'http://localhost:5173',
        'https://main.d1irn4a9zj5ty0.amplifyapp.com'
      ],
      logoutUrls: [
        'http://localhost:5173',
        'https://main.d1irn4a9zj5ty0.amplifyapp.com'
      ]
    }
  }
});
