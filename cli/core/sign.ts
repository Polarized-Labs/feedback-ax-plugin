import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { hex, sha256 } from "./hash.ts";
import { jcs } from "./jcs.ts";
import type { Commit } from "./types.ts";

export interface Signer {
  alg: "ed25519" | "es256";
  keyId: string;
  publicKey: string;
  keyType: "software" | "hardware";
  sign(data: Uint8Array): string;
}

export const keyIdOf = (publicKeyB64url: string) => hex(sha256(Buffer.from(publicKeyB64url, "base64url"))).slice(0, 32);

export function generateEd25519(): { privatePem: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  return { privatePem: privateKey.export({ format: "pem", type: "pkcs8" }) as string, publicKey: jwk.x };
}

export function ed25519Signer(privatePem: string): Signer {
  const key: KeyObject = createPrivateKey(privatePem);
  const jwk = createPublicKey(key).export({ format: "jwk" }) as { x: string };
  return {
    alg: "ed25519",
    keyId: keyIdOf(jwk.x),
    publicKey: jwk.x,
    keyType: "software",
    sign: (data) => sign(null, data, key).toString("base64"),
  };
}

export function verifyEd25519(publicKeyB64url: string, data: Uint8Array, sigB64: string): boolean {
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKeyB64url }, format: "jwk" });
    return verify(null, data, key, Buffer.from(sigB64, "base64"));
  } catch {
    return false;
  }
}

export function commitSigningBytes(commit: Commit): Buffer {
  const { sig: _sig, cosig: _cosig, ...rest } = commit;
  return Buffer.from(jcs(rest), "utf8");
}

export function signCommit(unsigned: Omit<Commit, "sig">, signer: Signer): Commit {
  const c = { ...unsigned, sig: "" } as Commit;
  c.sig = signer.sign(commitSigningBytes(c));
  return c;
}

export const verifyCommitSignature = (commit: Commit, publicKey: string) =>
  commit.alg === "ed25519" && verifyEd25519(publicKey, commitSigningBytes(commit), commit.sig);
