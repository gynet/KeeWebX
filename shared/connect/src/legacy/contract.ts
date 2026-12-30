/** Legacy Connect wire envelopes. Both hosts can add fields for a specific action. */
export interface ProtocolRequest {
    action: string;
    clientID?: string;
    nonce?: string;
    message?: string;
    publicKey?: string;
    version?: string;
    triggerUnlock?: boolean;
    kwConnect?: string;
    [key: string]: unknown;
}

export interface ProtocolResponse {
    action?: string;
    kwConnect?: string;
    success?: string;
    version?: string;
    keeWebConnectError?: string;
    error?: string;
    errorCode?: number | string;
    [key: string]: unknown;
}

// Preserve the existing browser client API.
export type KeeWebConnectRequest = ProtocolRequest;
export type KeeWebConnectResponse = ProtocolResponse;

export interface KeeWebConnectEncryptedRequest extends KeeWebConnectRequest {
    message: string;
    nonce: string;
    clientID: string;
}

export interface KeeWebConnectRequestKey {
    id: string;
    key: string;
}

export interface KeeWebConnectEncryptedResponse extends KeeWebConnectResponse {
    message: string;
    nonce: string;
}

// ping

export interface KeeWebConnectPingRequest extends KeeWebConnectRequest {
    action: 'ping';
    data: string;
}

export interface KeeWebConnectPingResponse extends KeeWebConnectResponse {
    data: string;
}

// change-public-keys

export interface KeeWebConnectChangePublicKeysRequest extends KeeWebConnectRequest {
    action: 'change-public-keys';
    extensionName: string;
    version: string;
    publicKey: string;
    nonce: string;
    clientID: string;
}

export interface KeeWebConnectChangePublicKeysResponse extends KeeWebConnectResponse {
    action: 'change-public-keys';
    appName: string;
    publicKey: string;
    nonce: string;
}

// get-databasehash

export interface KeeWebConnectGetDatabaseHashRequestPayload extends KeeWebConnectRequest {
    action: 'get-databasehash';
}

export interface KeeWebConnectGetDatabaseHashResponsePayload extends KeeWebConnectResponse {
    hash: string;
}

// generate-password

export interface KeeWebConnectGeneratePasswordRequest extends KeeWebConnectRequest {
    action: 'generate-password';
    nonce: string;
    clientID: string;
}

export interface KeeWebConnectGeneratedPassword {
    password: string;
}

export interface KeeWebConnectGeneratePasswordResponsePayload extends KeeWebConnectResponse {
    entries: KeeWebConnectGeneratedPassword[];
}

// lock-database

export interface KeeWebConnectLockDatabaseRequestPayload extends KeeWebConnectRequest {
    action: 'lock-database';
}

// get-logins

export interface KeeWebConnectGetLoginsRequestPayload extends KeeWebConnectRequest {
    action: 'get-logins';
    url: string;
    submitUrl?: string;
    httpAuth?: string;
    keys?: KeeWebConnectRequestKey[];
}

export interface KeeWebConnectGetLoginsResponseEntry {
    group: string;
    login: string;
    name: string;
    password: string;
    uuid: string;
}

export interface KeeWebConnectGetLoginsResponsePayload extends KeeWebConnectResponse {
    count: number;
    entries: KeeWebConnectGetLoginsResponseEntry[];
    hash: string;
}

// get-totp-by-url

export interface KeeWebConnectGetTotpByUrlRequestPayload extends KeeWebConnectRequest {
    action: 'get-totp-by-url';
    url: string;
    title: string;
}

export interface KeeWebConnectGetTotpByUrlResponsePayload extends KeeWebConnectResponse {
    totp: string;
}

// get-any-field

export interface KeeWebConnectGetAnyFieldRequestPayload extends KeeWebConnectRequest {
    action: 'get-any-field';
    url: string;
    title: string;
}

export interface KeeWebConnectGetAnyFieldResponsePayload extends KeeWebConnectResponse {
    field: string;
    value: string;
}

export interface KeeWebXFeatures {
    features: string[];
    locked: boolean;
    paired: boolean;
    canList: boolean;
    websiteOrigin?: string;
}

export interface KeeWebXEntry {
    handle: string;
    title: string;
    user: string;
    url: string;
    icon: string | null;
    customIcon: string | null;
    hasOtp: boolean;
}

export interface KeeWebXEntryList {
    locked: boolean;
    suggested: KeeWebXEntry[];
    items: KeeWebXEntry[];
}
