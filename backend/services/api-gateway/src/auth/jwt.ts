import crypto from 'node:crypto';
import {
  exportJWK,
  generateKeyPair,
  importPKCS8,
  importSPKI,
  jwtVerify,
  SignJWT,
  type JWK,
  type KeyLike,
} from 'jose';
import { AuthClaimsSchema, type AuthClaims, type Role } from '@pariksha/contracts';
import type { Clock } from '@pariksha/shared-config';

export interface JwtConfig {
  issuer: string;
  audience: string;
  accessTtlSeconds: number;
  privateKeyPem?: string;
  publicKeyPem?: string;
  allowEphemeralDevKey: boolean;
}

export class JwtService {
  private readonly kid = 'pariksha-gw-rs256-1';

  private constructor(
    private readonly privateKey: KeyLike,
    private readonly publicKey: KeyLike,
    private readonly publicJwk: JWK,
    private readonly config: JwtConfig,
    private readonly clock: Clock,
  ) {}

  static async create(config: JwtConfig, clock: Clock): Promise<JwtService> {
    let privateKey: KeyLike;
    let publicKey: KeyLike;

    if (config.privateKeyPem && config.publicKeyPem) {
      const priv = config.privateKeyPem.replace(/\\n/g, '\n');
      const pub = config.publicKeyPem.replace(/\\n/g, '\n');
      privateKey = await importPKCS8(priv, 'RS256');
      publicKey = await importSPKI(pub, 'RS256');
    } else if (config.allowEphemeralDevKey) {
      const generated = await generateKeyPair('RS256', { modulusLength: 2048 });
      privateKey = generated.privateKey;
      publicKey = generated.publicKey;
    } else {
      throw new Error('Missing RS256 keypair PEMs and ephemeral dev key generation is disabled.');
    }

    const jwk = await exportJWK(publicKey);
    jwk.kid = 'pariksha-gw-rs256-1';
    jwk.alg = 'RS256';
    jwk.use = 'sig';

    return new JwtService(privateKey, publicKey, jwk, config, clock);
  }

  async signAccessToken(input: {
    sub: string;
    role: Role;
    candidateId?: string;
    departmentId?: string;
  }): Promise<string> {
    const issuedAtSec = Math.floor(this.clock.nowMs() / 1000);
    const expiresAtSec = issuedAtSec + this.config.accessTtlSeconds;

    return new SignJWT({
      role: input.role,
      ...(input.candidateId ? { candidateId: input.candidateId } : {}),
      ...(input.departmentId ? { departmentId: input.departmentId } : {}),
    })
      .setProtectedHeader({ alg: 'RS256', kid: this.kid })
      .setSubject(input.sub)
      .setIssuer(this.config.issuer)
      .setAudience(this.config.audience)
      .setJti(crypto.randomUUID())
      .setIssuedAt(issuedAtSec)
      .setExpirationTime(expiresAtSec)
      .sign(this.privateKey);
  }

  async verifyAccessToken(token: string): Promise<AuthClaims> {
    const { payload } = await jwtVerify(token, this.publicKey, {
      issuer: this.config.issuer,
      audience: this.config.audience,
      algorithms: ['RS256'],
      currentDate: this.clock.now(),
    });
    return AuthClaimsSchema.parse(payload);
  }

  getJwks(): { keys: JWK[] } {
    return { keys: [this.publicJwk] };
  }
}
