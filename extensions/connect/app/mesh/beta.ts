import { isConnectLoginSite } from '@keewebx/connect-sdk/mesh/provider';

// Never grant the hosted demo access to credentials for the app.
export const betaOrigin = 'https://beta.keewebx.app';
export const betaDemo = betaOrigin + '/connect/demo.html';
export const acceptsSite = (origin: string) => origin === betaOrigin || isConnectLoginSite(origin);
