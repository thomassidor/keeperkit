import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SqliteDatabase } from './auth.js';
import type { TrustProxy } from './http.js';

/** What onAuthorize gets: show the client's name and redirectHost (with a warning when loopback), and the scopes. */
export interface AuthorizationRequest {
  id: string;
  scopes: { name: string; description: string }[];
  resource: string;
  client: {
    id: string;
    name: string;
    /** registered: by dynamic registration; metadata: a client id that is the URL of its metadata (CIMD). */
    kind: 'registered' | 'metadata';
    /** For a metadata client, the host its document is on (who it really is). */
    host: string | null;
    redirectUri: string;
    redirectHost: string;
    /** Goes back to a program on the person's own machine (Claude Code). */
    loopback: boolean;
  };
  expiresAt: string;
}

export interface OAuthCaller {
  grantId: number;
  subject: string;
  scopes: string[];
  client: { id: string; name: string | null };
  label: string | null;
  expiresAt: string;
}

export interface OAuthGrant {
  id: number;
  clientId: string;
  clientName: string | null;
  redirectHost: string | null;
  subject: string;
  scopes: string[];
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  active: boolean;
}

export interface OAuth {
  issuer: string;
  /** The protected resource: issuer + resourcePath. */
  resource: string;
  scopes: string[];
  resourceMetadataUrl: string;
  /** Answers the metadata and /oauth/* requests (not the consent form's POST): true when it did. */
  handle(req: IncomingMessage & { body?: unknown }, res: ServerResponse, options?: { /** when a framework has read it already (Fastify's request.body) */ body?: unknown }): Promise<boolean>;
  /** A waiting request by id, or null. */
  request(id: string): AuthorizationRequest | null;
  /** Allowed: where the browser goes next, with the code. */
  approve(id: string, grant: { subject: string; scopes?: string[] | string; label?: string | null }): { redirect: string };
  /** Declined: back to the client with access_denied. */
  deny(id: string): { redirect: string };
  /** The caller of a request with a Bearer token, or null. A scope that is given but undefined, no token has. */
  verify(req: IncomingMessage, options?: { scope?: string }): OAuthCaller | null;
  /** The 401 that makes a client sign in. */
  challenge(res: ServerResponse, options?: { error?: string; description?: string; scope?: string }): true;
  /** challenge(), with error=invalid_token when the request had a token. */
  unauthorized(req: IncomingMessage, res: ServerResponse): true;
  /** A 403 for a token without the scope needed. */
  insufficientScope(res: ServerResponse, scope: string): true;
  grants(options?: { subject?: string; includeRevoked?: boolean }): OAuthGrant[];
  revokeGrant(id: number): OAuthGrant;
  /** Every grant of a subject, and codes not exchanged yet. How many grants ended. */
  revokeAll(subject: string): number;
  metadata: { resource(): Record<string, unknown>; server(): Record<string, unknown> };
}

export function canonicalResource(uri: string): string;

export function createOAuth(db: SqliteDatabase, options: {
  /** The app's origin, like https://app.example.com (http only on localhost). */
  issuer: string;
  /** Where the protected API is, '/mcp' by default. */
  resourcePath?: string;
  resourceName?: string;
  /** name -> what it allows, as the consent page says it. */
  scopes?: Record<string, string>;
  /** The app's page: sign in if needed, then Allow (approve) or Deny (deny), posting request.id back. */
  onAuthorize(req: IncomingMessage, res: ServerResponse, request: AuthorizationRequest): unknown;
  /** 60 */ accessMinutes?: number;
  /** 30, from each refresh */ refreshDays?: number;
  /** 5 */ codeMinutes?: number;
  /** 10: how long a sign-in may wait for Allow */ requestMinutes?: number;
  /** 60: a refresh token used again within this gets a new pair; later, the grant ends */ refreshLeewaySeconds?: number;
  /** The longest a grant lasts from Allow, however often it is refreshed: then the client signs in again. null (the default): no end. */
  grantDays?: number | null;
  /** Dynamic client registration (true). */
  registration?: boolean;
  /** 20 per address (an IPv6 one as its /64) */ registrationsPerHour?: number;
  /** 500 */ maxClients?: number;
  /** Hosts whose client metadata documents (CIMD) are fetched: ['claude.ai'], '*' for any public name, [] for none. */
  clientMetadataHosts?: string[] | '*';
  /** 'oauth': the tables are oauth_clients, oauth_grants, oauth_tokens. */
  table?: string;
  /** 'kk': tokens look like kk_at_…, kk_rt_…. */
  tokenPrefix?: string;
  /** For the registration limit's caller address. */
  trustProxy?: TrustProxy;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): OAuth;
