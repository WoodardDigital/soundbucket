import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";

/**
 * A software WebAuthn authenticator for tests: real key pairs (ES256, EdDSA, RS256), authenticator
 * data and attestation objects built by hand, client data with a chosen origin. It produces the
 * JSON a browser (or Android's Credential Manager) would send.
 */
export type CoseAlg = -7 | -8 | -257;

export interface SoftCredential {
  id: Buffer;
  alg: CoseAlg;
  privateKey: KeyObject;
  cose: Uint8Array;
  counter: number;
  /** base64url user handle from the registration options. */
  userHandle: string;
  rpId: string;
}

export interface SoftOptions {
  origin: string;
  alg?: CoseAlg;
  /** Backup eligible (a synced passkey): the BE flag, and BS when `backedUp`. */
  backupEligible?: boolean;
  backedUp?: boolean;
  /** Counter step per use; 0 models synced passkeys, which always report 0. */
  counterStep?: number;
}

interface CeremonyOverrides {
  origin?: string;
  rpId?: string;
  /** User verification performed (default true). */
  uv?: boolean;
  challenge?: string;
  type?: string;
}

const b64u = (b: Uint8Array | Buffer) => Buffer.from(b).toString("base64url");
const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest();

function coseKey(alg: CoseAlg, pub: KeyObject): Uint8Array {
  const jwk = pub.export({ format: "jwk" }) as Record<string, string>;
  const bytes = (s: string | undefined) => new Uint8Array(Buffer.from(s ?? "", "base64url"));
  const m = new Map<number, number | Uint8Array>();
  if (alg === -7) {
    m.set(1, 2).set(3, -7).set(-1, 1).set(-2, bytes(jwk.x)).set(-3, bytes(jwk.y));
  } else if (alg === -8) {
    m.set(1, 1).set(3, -8).set(-1, 6).set(-2, bytes(jwk.x));
  } else {
    m.set(1, 3).set(3, -257).set(-1, bytes(jwk.n)).set(-2, bytes(jwk.e));
  }
  return isoCBOR.encode(m);
}

function keyPair(alg: CoseAlg) {
  if (alg === -7) return generateKeyPairSync("ec", { namedCurve: "P-256" });
  if (alg === -8) return generateKeyPairSync("ed25519");
  return generateKeyPairSync("rsa", { modulusLength: 2048 });
}

export class SoftAuthenticator {
  readonly credentials: SoftCredential[] = [];
  constructor(readonly opts: SoftOptions) {}

  private flags(uv: boolean, attested: boolean): number {
    let f = 0x01; // UP
    if (uv) f |= 0x04;
    if (this.opts.backupEligible) f |= 0x08;
    if (this.opts.backupEligible && this.opts.backedUp) f |= 0x10;
    if (attested) f |= 0x40;
    return f;
  }

  private clientData(type: string, challenge: string, origin: string): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  /** Answer `navigator.credentials.create` options; the new credential is remembered. */
  // biome-ignore lint/suspicious/noExplicitAny: options are the server's loose JSON
  register(options: any, o: CeremonyOverrides & { reuse?: SoftCredential } = {}) {
    const alg = o.reuse?.alg ?? this.opts.alg ?? -7;
    let privateKey: KeyObject;
    let cose: Uint8Array;
    if (o.reuse) {
      privateKey = o.reuse.privateKey;
      cose = o.reuse.cose;
    } else {
      const pair = keyPair(alg);
      privateKey = pair.privateKey;
      cose = coseKey(alg, pair.publicKey);
    }
    const id = o.reuse?.id ?? randomBytes(16);
    const rpId = o.rpId ?? (options.rp.id as string);
    const counter = this.opts.counterStep === 0 ? 0 : 1;
    const head = Buffer.alloc(37);
    sha256(rpId).copy(head, 0);
    head[32] = this.flags(o.uv ?? true, true);
    head.writeUInt32BE(counter, 33);
    const idLen = Buffer.alloc(2);
    idLen.writeUInt16BE(id.length);
    const authData = Buffer.concat([head, Buffer.alloc(16), idLen, id, Buffer.from(cose)]);
    const attestation = isoCBOR.encode(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", new Uint8Array(authData)],
      ]) as never,
    );
    const cred: SoftCredential = {
      id,
      alg,
      privateKey,
      cose,
      counter,
      userHandle: options.user.id as string,
      rpId,
    };
    this.credentials.push(cred);
    const clientDataJSON = this.clientData(
      o.type ?? "webauthn.create",
      o.challenge ?? options.challenge,
      o.origin ?? this.opts.origin,
    );
    return {
      id: b64u(id),
      rawId: b64u(id),
      type: "public-key" as const,
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(clientDataJSON),
        attestationObject: b64u(attestation),
        transports: ["internal", "hybrid"],
      },
    };
  }

  /**
   * Answer `navigator.credentials.get` options with a remembered credential (the last one, or
   * `credential`). `counter` overrides the next counter value; `userHandle: null` leaves it out.
   */
  // biome-ignore lint/suspicious/noExplicitAny: options are the server's loose JSON
  authenticate(
    options: any,
    o: CeremonyOverrides & {
      credential?: SoftCredential;
      counter?: number;
      userHandle?: string | null;
    } = {},
  ) {
    const cred = o.credential ?? this.credentials.at(-1);
    if (!cred) throw new Error("no credential registered");
    const step = this.opts.counterStep ?? 1;
    const counter = o.counter ?? (step === 0 ? 0 : cred.counter + step);
    cred.counter = counter;
    const authData = Buffer.alloc(37);
    sha256(o.rpId ?? options.rpId ?? cred.rpId).copy(authData, 0);
    authData[32] = this.flags(o.uv ?? true, false);
    authData.writeUInt32BE(counter, 33);
    const clientDataJSON = this.clientData(
      o.type ?? "webauthn.get",
      o.challenge ?? options.challenge,
      o.origin ?? this.opts.origin,
    );
    const data = Buffer.concat([authData, sha256(clientDataJSON)]);
    const signature = sign(cred.alg === -8 ? null : "sha256", data, cred.privateKey);
    const userHandle = o.userHandle === undefined ? cred.userHandle : o.userHandle;
    return {
      id: b64u(cred.id),
      rawId: b64u(cred.id),
      type: "public-key" as const,
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64u(clientDataJSON),
        authenticatorData: b64u(authData),
        signature: b64u(signature),
        ...(userHandle !== null ? { userHandle } : {}),
      },
    };
  }
}
