import { browserScope, isConnectLoginSite } from '@keewebx/connect-sdk/mesh/provider';
export { browserScope };

// Never grant the hosted demo access to credentials for the app.
export const betaOrigin = 'https://beta.keewebx.app';
export const betaDemo = betaOrigin + '/connect/demo.html';
export const acceptsSite = (scope: string) => scope === browserScope || scope === betaOrigin || isConnectLoginSite(scope);
