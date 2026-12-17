/**
 * Better Remote Commander (BRC) OAuth 2.0 provider for @modelcontextprotocol/sdk's mcpAuthRouter.
 * Authorization code + PKCE (S256), dynamic client registration, refresh tokens, revocation.
 * User login is a cookie session set by /auth/login (see sessions.ts); authorize() renders consent.
 */
import type { Response } from 'express';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { OAuthClientInformationFull, OAuthTokens, OAuthTokenRevocationRequest } from '@modelcontextprotocol/sdk/shared/auth.js';
import { InvalidGrantError, InvalidRequestError, InvalidScopeError, InvalidTargetError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { SqliteStore, randomToken, sha256 } from '../store/sqlite.js';
import { OPENID_SCOPE, OpenIdTokens } from './oidc.js';
import { validateRedirectUri } from './client-recovery.js';

export const SCOPES = ['mcp:tools'];
const AUTH_CODE_TTL_MS = 10 * 60_000;
const ACCESS_TTL_MS = 60 * 60_000;
const REFRESH_TTL_MS = 30 * 86_400_000;

export class RelayClientsStore implements OAuthRegisteredClientsStore {
  constructor(private readonly store: SqliteStore) {}

  getClient(clientId: string): OAuthClientInformationFull | undefined {
    const row = this.store.getClient(clientId);
    return row ? (JSON.parse(row.metadata) as OAuthClientInformationFull) : undefined;
  }

  registerClient(client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>): OAuthClientInformationFull {
    const full: OAuthClientInformationFull = {
      ...client,
      client_id: `cl_${randomToken(16)}`,
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    if (client.token_endpoint_auth_method !== 'none') full.client_secret = randomToken(32);
    this.store.insertClient({ client_id: full.client_id, client_secret: full.client_secret ?? null, metadata: JSON.stringify(full), created_at: Date.now() });
    return full;
  }
}

export interface ProviderDeps {
  store: SqliteStore;
  session: (res: Response) => BrowserSession | null;
  resource: string;
  renderConsent: (res: Response, pendingId: string, client: OAuthClientInformationFull, params: AuthorizationParams) => void;
  /** Render login page that returns to `returnTo` after success. */
  renderLogin: (res: Response, returnTo: string) => void;
  /** Canonical OAuth issuer. Returned in every authorization response (RFC 9207). */
  issuer: string;
}

type BrowserSession = { userId: string; authenticatedAt: number };
type OpenIdRequest = { nonce?: string; minAuthenticatedAt: number };

/** Authorization request parked between login/consent and code issuance (in memory; short-lived). */
export interface PendingAuth { client: OAuthClientInformationFull; params: AuthorizationParams; createdAt: number; identity?: OpenIdRequest }

export class RelayOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: RelayClientsStore;
  readonly openIdTokens: OpenIdTokens;
  private readonly pending = new Map<string, PendingAuth>();

  constructor(private readonly deps: ProviderDeps) {
    this.clientsStore = new RelayClientsStore(deps.store);
    this.openIdTokens = new OpenIdTokens(deps.store, deps.issuer);
    setInterval(() => {
      const cutoff = Date.now() - AUTH_CODE_TTL_MS;
      for (const [k, v] of this.pending) if (v.createdAt < cutoff) this.pending.delete(k);
    }, 60_000).unref();
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    // The SDK validates redirect_uri and PKCE before calling this method.
    const openid = params.scopes?.includes(OPENID_SCOPE);
    if (openid) {
      try { validateRedirectUri(params.redirectUri); }
      catch { res.status(400).json({ error: 'invalid_request', error_description: 'Invalid OpenID callback URL' }); return; }
    }
    if (params.resource && params.resource.href !== this.deps.resource) {
      res.redirect(this.callback(params, { error: 'invalid_target' }));
      return;
    }
    const createdAt = Date.now();
    let identity: OpenIdRequest | undefined;
    if (openid) {
      try {
        const input = res.req.method === 'POST' ? res.req.body : res.req.query;
        const read = (name: string): string | undefined => {
          const value: unknown = input[name];
          if (value === undefined) return undefined;
          if (typeof value !== 'string' || value === '') throw new InvalidRequestError('Invalid ' + name);
          return value;
        };
        const nonce = read('nonce');
        const maxAge = read('max_age');
        const prompt = read('prompt')?.split(' ') ?? [];
        if ((nonce && nonce.length > 512) ||
            (maxAge !== undefined && (!/^\d+$/.test(maxAge) || !Number.isSafeInteger(Number(maxAge) * 1000))) ||
            (prompt.includes('none') && prompt.length !== 1) ||
            prompt.some((value) => !['none', 'login', 'consent', 'select_account'].includes(value)) ||
            read('request') || read('request_uri') ||
            (read('response_mode') ?? 'query') !== 'query') {
          throw new InvalidRequestError('Unsupported or malformed OpenID authorization parameters');
        }
        if (params.scopes?.some((scope) => scope !== OPENID_SCOPE && !SCOPES.includes(scope))) {
          throw new InvalidScopeError('Unsupported OpenID scope');
        }
        const forceLogin = prompt.includes('login') || prompt.includes('select_account') || Number(maxAge) === 0;
        const minAuthenticatedAt = forceLogin ? createdAt : maxAge === undefined ? 0 : createdAt - Number(maxAge) * 1000;
        identity = { nonce, minAuthenticatedAt };
        if (prompt.includes('none')) {
          const session = this.deps.session(res);
          const error = session && session.authenticatedAt >= minAuthenticatedAt ? 'consent_required' : 'login_required';
          res.redirect(this.callback(params, { error }));
          return;
        }
      } catch (error) {
        if (!(error instanceof InvalidRequestError) && !(error instanceof InvalidScopeError)) throw error;
        res.redirect(this.callback(params, { error: error.errorCode, error_description: error.message }));
        return;
      }
    }

    const pendingId = randomToken(16);
    this.pending.set(pendingId, { client, params, createdAt, identity });
    const returnTo = '/auth/consent?pending=' + pendingId;
    const session = this.deps.session(res);
    if (!session || (identity && session.authenticatedAt < identity.minAuthenticatedAt)) {
      return this.deps.renderLogin(res, returnTo);
    }
    return this.deps.renderConsent(res, pendingId, client, params);
  }

  pendingRequest(pendingId: string): PendingAuth | undefined {
    const pending = this.pending.get(pendingId);
    if (pending && pending.createdAt + AUTH_CODE_TTL_MS > Date.now()) return pending;
    this.pending.delete(pendingId);
    return undefined;
  }

  private callback(params: AuthorizationParams, fields: Record<string, string>): string {
    const url = new URL(params.redirectUri);
    for (const [name, value] of Object.entries(fields)) url.searchParams.set(name, value);
    if (params.state) url.searchParams.set('state', params.state);
    url.searchParams.set('iss', this.deps.issuer);
    return url.href;
  }

  /** Called by the consent POST handler after the user approved. Returns the redirect URL. */
  issueCode(pendingId: string, session: BrowserSession): string {
    const p = this.pendingRequest(pendingId);
    if (!p || (p.identity && session.authenticatedAt < p.identity.minAuthenticatedAt)) {
      throw new InvalidRequestError('authorization request expired or requires a fresh login');
    }
    this.pending.delete(pendingId);
    const code = randomToken(32);
    this.deps.store.insertAuthCode({
      code, client_id: p.client.client_id, user_id: session.userId, code_challenge: p.params.codeChallenge,
      redirect_uri: p.params.redirectUri, scopes: (p.params.scopes ?? SCOPES).join(' '),
      resource: p.params.resource?.href ?? (p.identity ? this.deps.resource : null), expires_at: Date.now() + AUTH_CODE_TTL_MS,
    }, p.identity && { nonce: p.identity.nonce ?? null, authenticated_at: session.authenticatedAt });
    return this.callback(p.params, { code });
  }

  denyCode(pendingId: string): string | null {
    const p = this.pendingRequest(pendingId);
    if (!p) return null;
    this.pending.delete(pendingId);
    return this.callback(p.params, { error: 'access_denied' });
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const row = this.deps.store.peekAuthCode(authorizationCode);
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError('invalid authorization code');
    return row.code_challenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string, _codeVerifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const row = this.deps.store.takeAuthCode(authorizationCode, client.client_id);
    if (!row) throw new InvalidGrantError('invalid authorization code');
    if ((redirectUri || row.authenticated_at != null) && redirectUri !== row.redirect_uri) throw new InvalidGrantError('redirect_uri mismatch');
    const tokenResource = this.tokenResource(resource, row.resource);
    const scopes = row.scopes.split(' ');
    const idToken = row.authenticated_at == null ? undefined : this.openIdTokens.issue({
      clientId: client.client_id, userId: row.user_id, authenticatedAt: row.authenticated_at, nonce: row.nonce ?? undefined,
    });
    const tokens = this.mint(client.client_id, row.user_id, scopes, tokenResource);
    return idToken ? { ...tokens, id_token: idToken } : tokens;
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const row = this.deps.store.getToken(refreshToken, 'refresh');
    if (!row || row.client_id !== client.client_id) throw new InvalidGrantError('invalid refresh token');
    const tokenResource = this.tokenResource(resource, row.resource);
    this.deps.store.revokeToken(refreshToken);
    const granted = row.scopes.split(' ');
    const wanted = scopes?.length ? scopes.filter((s) => granted.includes(s)) : granted;
    return this.mint(client.client_id, row.user_id, wanted, tokenResource);
  }

  private tokenResource(requested: URL | undefined, granted: string | null): string | null {
    const canonical = this.deps.resource;
    if ((requested && requested.href !== canonical) || (granted && granted !== canonical)) {
      throw new InvalidTargetError('resource does not match this relay');
    }
    return requested?.href ?? granted;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (token.startsWith('brc_ak_') || token.startsWith('sesrdp_ak_')) {
      const key = this.deps.store.getApiKey(token);
      if (!key) throw new InvalidTokenError('invalid or revoked API key');
      return { token, clientId: `apikey:${key.name}`, scopes: SCOPES, expiresAt: Math.floor(Date.now() / 1000) + 3600, extra: { userId: key.user_id, apiKey: key.prefix } };
    }
    const row = this.deps.store.getToken(token, 'access');
    if (!row || (row.resource && row.resource !== this.deps.resource)) throw new InvalidTokenError('invalid access token for this resource');
    return {
      token, clientId: row.client_id, scopes: row.scopes.split(' '),
      expiresAt: row.expires_at ? Math.floor(row.expires_at / 1000) : undefined,
      resource: row.resource ? new URL(row.resource) : undefined,
      extra: { userId: row.user_id },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const row = this.deps.store.getToken(request.token, 'access') ?? this.deps.store.getToken(request.token, 'refresh');
    if (row && row.client_id === client.client_id) this.deps.store.revokeToken(request.token);
  }

  private mint(clientId: string, userId: string, scopes: string[], resource: string | null): OAuthTokens {
    const access = `brc_at_${randomToken(32)}`;
    const refresh = `brc_rt_${randomToken(32)}`;
    const now = Date.now();
    this.deps.store.insertToken({ token_hash: sha256(access), kind: 'access', client_id: clientId, user_id: userId, scopes: scopes.join(' '), resource, expires_at: now + ACCESS_TTL_MS, created_at: now, revoked: 0 });
    this.deps.store.insertToken({ token_hash: sha256(refresh), kind: 'refresh', client_id: clientId, user_id: userId, scopes: scopes.join(' '), resource, expires_at: now + REFRESH_TTL_MS, created_at: now, revoked: 0 });
    return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: scopes.join(' ') };
  }
}
