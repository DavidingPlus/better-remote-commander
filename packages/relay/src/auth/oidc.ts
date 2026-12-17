import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type JsonWebKey, type KeyObject } from 'node:crypto';
import type { SqliteStore } from '../store/sqlite.js';

export const OPENID_SCOPE = 'openid';
export const ID_TOKEN_ALG = 'RS256';
const ID_TOKEN_TTL_S = 300;

type Identity = { clientId: string; userId: string; authenticatedAt: number; nonce?: string };

export class OpenIdTokens {
  private signingKey?: { privateKey: KeyObject; jwk: JsonWebKey & { kid: string; use: 'sig'; alg: string } };

  constructor(private readonly store: SqliteStore, private readonly issuer: string) {}

  private key() {
    if (this.signingKey) return this.signingKey;
    const pem = this.store.oidcSigningKey(this.issuer, () => generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey);
    const privateKey = createPrivateKey(pem);
    const publicKey = createPublicKey(privateKey).export({ format: 'jwk' });
    const jwk = {
      ...publicKey,
      kid: createHash('sha256').update(JSON.stringify({ e: publicKey.e, kty: publicKey.kty, n: publicKey.n })).digest('base64url'),
      use: 'sig' as const, alg: ID_TOKEN_ALG,
    };
    return this.signingKey = { privateKey, jwk };
  }

  jwks() {
    return { keys: [this.key().jwk] };
  }

  issue({ clientId, userId, authenticatedAt, nonce }: Identity): string {
    const { privateKey, jwk } = this.key();
    const now = Math.floor(Date.now() / 1000);
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = encode({ alg: ID_TOKEN_ALG, kid: jwk.kid, typ: 'JWT' });
    const claims = encode({
      iss: this.issuer, sub: userId, aud: clientId, iat: now, exp: now + ID_TOKEN_TTL_S,
      auth_time: Math.floor(authenticatedAt / 1000), nonce,
    });
    const input = header + '.' + claims;
    return input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
  }
}
