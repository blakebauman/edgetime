import { createJwtVerifier, type JwtVerifier } from '@edgetime/auth/jwt';

export interface AccessOptions {
  /** `https://<team>.cloudflareaccess.com` */
  teamDomain: string;
  /** The Access application's audience (AUD) tag. */
  audience: string | string[];
}

/** The header Cloudflare Access adds to requests it has authenticated. */
export function accessToken(request: Request): string | undefined {
  return request.headers.get('cf-access-jwt-assertion') ?? undefined;
}

/**
 * The caller's identifier in an Access token: `sub` for a user and `common_name` for a service
 * token, whose `sub` is empty. Pass it to `jwtAuth` as `subject`.
 */
export function accessSubject(claims: Readonly<Record<string, unknown>>): string | undefined {
  const { sub, common_name: name } = claims;
  if (typeof sub === 'string' && sub !== '') return sub;
  return typeof name === 'string' && name !== '' ? name : undefined;
}

/** A verifier for Cloudflare Access application tokens, checked against the team's signing keys. */
export function createAccessVerifier(options: AccessOptions): JwtVerifier {
  // The origin alone: a trailing slash or path would make the issuer never match.
  const team = new URL(options.teamDomain).origin;
  return createJwtVerifier({
    keys: { jwksUrl: `${team}/cdn-cgi/access/certs` },
    issuer: team,
    audience: options.audience,
    algorithms: ['RS256'],
  });
}
