import { HttpError } from '@edgetime/http';
import type { Middleware } from '@edgetime/router';

/** Who a request was authenticated as. Authentication middleware stores it as the `auth` var. */
export interface AuthInfo {
  subject: string;
  scopes: readonly string[];
  claims: Readonly<Record<string, unknown>>;
}

/** Extracts the credential from `Authorization: Bearer <token>`. */
export function bearerToken(request: Request): string | undefined {
  const header = request.headers.get('authorization');
  if (header === null) return undefined;
  return /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i.exec(header)?.[1];
}

export interface BearerChallenge {
  /** URL of the protected-resource metadata document (RFC 9728). */
  resourceMetadata?: string;
  error?: 'invalid_request' | 'invalid_token' | 'insufficient_scope';
  errorDescription?: string;
  scope?: string;
  realm?: string;
}

function quoted(value: string): string {
  // A header value carries printable ASCII only; anything else would make the header invalid.
  return `"${value.replace(/[^\x20-\x7e]/g, ' ').replace(/[\\"]/g, '\\$&')}"`;
}

/** Builds a `WWW-Authenticate: Bearer` value (RFC 6750). */
export function bearerChallenge(challenge: BearerChallenge = {}): string {
  const params: string[] = [];
  if (challenge.realm !== undefined) params.push(`realm=${quoted(challenge.realm)}`);
  if (challenge.error !== undefined) params.push(`error=${quoted(challenge.error)}`);
  if (challenge.errorDescription !== undefined) {
    params.push(`error_description=${quoted(challenge.errorDescription)}`);
  }
  if (challenge.scope !== undefined) params.push(`scope=${quoted(challenge.scope)}`);
  if (challenge.resourceMetadata !== undefined) {
    params.push(`resource_metadata=${quoted(challenge.resourceMetadata)}`);
  }
  return params.length === 0 ? 'Bearer' : `Bearer ${params.join(', ')}`;
}

/** A 401 carrying a bearer challenge. */
export function unauthorized(challenge: BearerChallenge = {}, detail?: string): HttpError {
  return new HttpError(401, {
    ...(detail === undefined ? {} : { detail }),
    headers: { 'www-authenticate': bearerChallenge(challenge) },
  });
}

/** The path where a resource server publishes its metadata. */
export const PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';

export interface ProtectedResource {
  /** The resource identifier clients request tokens for. */
  resource: string;
  authorizationServers: readonly string[];
  scopesSupported?: readonly string[];
  /** Further RFC 9728 members, in their wire (snake_case) names. */
  extra?: Record<string, unknown>;
}

/** The OAuth protected-resource metadata response (RFC 9728) that tells clients where to sign in. */
export function protectedResourceMetadata(metadata: ProtectedResource): Response {
  const body: Record<string, unknown> = {
    ...metadata.extra,
    resource: metadata.resource,
    authorization_servers: metadata.authorizationServers,
  };
  if (metadata.scopesSupported) body.scopes_supported = metadata.scopesSupported;
  return new Response(JSON.stringify(body), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'public, max-age=3600',
    },
  });
}

/** Reads granted scopes from the `scope` (space-delimited) or `scp` claim. */
export function scopesOf(claims: Readonly<Record<string, unknown>>): string[] {
  const { scope, scp } = claims;
  if (typeof scope === 'string') return scope.split(' ').filter(Boolean);
  if (Array.isArray(scp)) return scp.filter((item): item is string => typeof item === 'string');
  if (typeof scp === 'string') return scp.split(' ').filter(Boolean);
  return [];
}

/**
 * Requires every listed scope on the authenticated caller. It answers 401 when nothing upstream
 * authenticated the request and 403 with an `insufficient_scope` challenge otherwise.
 */
export function requireScopes(...required: string[]): Middleware<{ vars: { auth: AuthInfo } }> {
  // A scope is a token from RFC 6749: printable ASCII except space, `"` and `\`.
  for (const scope of required) {
    if (typeof scope !== 'string' || !/^[\x21\x23-\x5b\x5d-\x7e]+$/.test(scope)) {
      throw new TypeError(`requireScopes takes scope names, received ${JSON.stringify(scope)}`);
    }
  }
  return (c, next) => {
    const auth = c.get('auth') as AuthInfo | undefined;
    if (!auth) throw unauthorized();
    if (!required.every((scope) => auth.scopes.includes(scope))) {
      throw new HttpError(403, {
        detail: 'Insufficient scope',
        headers: {
          'www-authenticate': bearerChallenge({
            error: 'insufficient_scope',
            scope: required.join(' '),
          }),
        },
      });
    }
    return next();
  };
}
