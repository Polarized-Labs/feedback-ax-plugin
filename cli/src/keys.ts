import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { ed25519Signer, generateEd25519, type Signer } from "../core/sign.ts";
import { ensureDir, paths, readJson, writeAtomic } from "./paths.ts";

export type DeviceInfo = { alg: "ed25519"; key_id: string; public_key: string; key_type: "software"; created_at: string };

export function ensureDeviceKey(): DeviceInfo {
  const info = readJson<DeviceInfo>(paths.deviceInfo());
  if (info && existsSync(paths.deviceKey())) return info;
  ensureDir(paths.keysDir());
  const { privatePem } = generateEd25519();
  writeAtomic(paths.deviceKey(), privatePem);
  const s = ed25519Signer(privatePem);
  const created: DeviceInfo = { alg: "ed25519", key_id: s.keyId, public_key: s.publicKey, key_type: "software", created_at: new Date().toISOString() };
  writeAtomic(paths.deviceInfo(), JSON.stringify(created, null, 2) + "\n");
  return created;
}

export function loadSigner(): Signer {
  ensureDeviceKey();
  return ed25519Signer(readFileSync(paths.deviceKey(), "utf8"));
}

export function hmacKey(): Buffer {
  try {
    return readFileSync(paths.hmacKey());
  } catch {
    ensureDir(paths.keysDir());
    const k = randomBytes(32);
    writeFileSync(paths.hmacKey(), k, { mode: 0o600 });
    return k;
  }
}
