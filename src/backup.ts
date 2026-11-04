import { createCipheriv, createDecipheriv, randomBytes, scrypt } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { getDefaultDatabasePath } from "./inventory.ts";
import { knownHostsPath, sshIdentityPath } from "./ssh.ts";

export interface BackupPaths {
  database: string;
  sshIdentity: string;
  knownHosts: string;
}

export interface BackupManifest {
  version: 1;
  createdAt: string;
  files: Array<{
    path: string;
    /** Caminho relativo usado na restauração. */
    slot: "database" | "ssh-identity" | "known-hosts";
    bytes: number;
    sha256: string;
  }>;
  secrets: {
    /** Contagens apenas; os valores nunca aparecem em claro no manifesto. */
    zones: string[];
    dnsServiceStatuses: number;
    tsigSecretIncluded: boolean;
  };
}

export interface BackupPayload {
  manifest: BackupManifest;
  files: Partial<Record<BackupManifest["files"][number]["slot"], Uint8Array>>;
}

const magic = Buffer.from("KNMBACKUP1", "utf8");
const minimumPasswordLength = 12;
const saltLength = 16;
const ivLength = 12;
const tagLength = 16;
const scryptOptions = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export function assertBackupPassword(password: string): void {
  if (typeof password !== "string" || password.length < minimumPasswordLength) {
    throw new BackupPasswordError(
      `A senha do backup precisa ter pelo menos ${minimumPasswordLength} caracteres.`,
    );
  }
  if (password.length > 512) {
    throw new BackupPasswordError("A senha do backup é longa demais (máximo 512 caracteres).");
  }
}

export class BackupPasswordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupPasswordError";
  }
}

export class BackupFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupFormatError";
  }
}

export function defaultBackupPaths(): BackupPaths {
  return {
    database: getDefaultDatabasePath(),
    sshIdentity: sshIdentityPath,
    knownHosts: knownHostsPath,
  };
}

export interface BackupInventoryView {
  listDnsZoneFiles(): Array<{ zone: string }>;
  listDnsServiceStatuses(): Array<{ host: string }>;
  getTsigSecret(name: string): string | null;
}

export async function exportEncryptedBackup(
  password: string,
  inventory: BackupInventoryView,
  paths: BackupPaths = defaultBackupPaths(),
  now: () => Date = () => new Date(),
): Promise<{ bytes: Uint8Array; manifest: BackupManifest }> {
  assertBackupPassword(password);
  const files: BackupPayload["files"] = {};
  const manifestFiles: BackupManifest["files"] = [];
  const slots: Array<[BackupManifest["files"][number]["slot"], string]> = [
    ["database", paths.database],
    ["ssh-identity", paths.sshIdentity],
    ["known-hosts", paths.knownHosts],
  ];
  for (const [slot, path] of slots) {
    let contents: Uint8Array;
    try {
      contents = new Uint8Array(await readFile(path));
    } catch {
      if (slot === "known-hosts") continue;
      throw new BackupFormatError(
        `O arquivo ${path} não está disponível para o backup (${slot}).`,
      );
    }
    files[slot] = contents;
    manifestFiles.push({
      slot,
      path,
      bytes: contents.byteLength,
      sha256: new Bun.CryptoHasher("sha256").update(contents).digest("hex"),
    });
  }
  if (!files.database) {
    throw new BackupFormatError("O banco do inventário não foi encontrado para o backup.");
  }
  const tsigSecret = inventory.getTsigSecret("dns-transfer");
  const zones = inventory.listDnsZoneFiles().map(({ zone }) => zone);
  const manifest: BackupManifest = {
    version: 1,
    createdAt: now().toISOString(),
    files: manifestFiles,
    secrets: {
      zones,
      dnsServiceStatuses: inventory.listDnsServiceStatuses().length,
      tsigSecretIncluded: tsigSecret !== null,
    },
  };
  const payload: BackupPayload = { manifest, files };
  return { bytes: await encryptPayload(payload, password), manifest };
}

export async function readEncryptedBackup(
  bytes: Uint8Array,
  password: string,
): Promise<BackupPayload> {
  assertBackupPassword(password);
  const buffer = Buffer.from(bytes);
  const headerLength = magic.length + saltLength + ivLength + tagLength;
  if (buffer.byteLength <= headerLength || !buffer.subarray(0, magic.length).equals(magic)) {
    throw new BackupFormatError("Este arquivo não é um backup do kube-node-manager.");
  }
  const salt = buffer.subarray(magic.length, magic.length + saltLength);
  const iv = buffer.subarray(magic.length + saltLength, magic.length + saltLength + ivLength);
  const tag = buffer.subarray(
    magic.length + saltLength + ivLength,
    magic.length + saltLength + ivLength + tagLength,
  );
  const ciphertext = buffer.subarray(headerLength);
  const key = await deriveKey(password, salt);
  let plaintext: Buffer;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new BackupFormatError(
      "Não foi possível descriptografar o backup: senha incorreta ou arquivo alterado.",
    );
  }
  let parsed: {
    manifest?: BackupManifest;
    files?: Record<string, string>;
  };
  try {
    parsed = JSON.parse(plaintext.toString("utf8"));
  } catch {
    throw new BackupFormatError("O conteúdo do backup está corrompido.");
  }
  if (parsed.manifest?.version !== 1 || !parsed.files) {
    throw new BackupFormatError("O backup usa uma versão de formato não suportada.");
  }
  const files: BackupPayload["files"] = {};
  for (const entry of parsed.manifest.files) {
    const encoded = parsed.files[entry.slot];
    if (typeof encoded !== "string") {
      throw new BackupFormatError(`O backup não contém o arquivo ${entry.slot}.`);
    }
    const contents = new Uint8Array(Buffer.from(encoded, "base64"));
    const digest = new Bun.CryptoHasher("sha256").update(contents).digest("hex");
    if (digest !== entry.sha256) {
      throw new BackupFormatError(`A soma de verificação de ${entry.slot} não confere.`);
    }
    files[entry.slot] = contents;
  }
  return { manifest: parsed.manifest, files };
}

export async function restoreEncryptedBackup(
  payload: BackupPayload,
  paths: BackupPaths = defaultBackupPaths(),
): Promise<BackupManifest["files"]> {
  if (!payload.files.database) {
    throw new BackupFormatError("O backup não contém o banco do inventário.");
  }
  const targets: Array<[BackupManifest["files"][number]["slot"], string]> = [
    ["database", paths.database],
    ["ssh-identity", paths.sshIdentity],
    ["known-hosts", paths.knownHosts],
  ];
  const restored: BackupManifest["files"] = [];
  for (const [slot, target] of targets) {
    const contents = payload.files[slot];
    if (!contents) continue;
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.restore-${randomBytes(4).toString("hex")}`;
    await writeFile(temporary, contents, { mode: slot === "known-hosts" ? 0o644 : 0o600 });
    await rename(temporary, target);
    await chmod(target, slot === "known-hosts" ? 0o644 : 0o600);
    restored.push(
      payload.manifest.files.find((entry) => entry.slot === slot) ?? {
        slot,
        path: target,
        bytes: contents.byteLength,
        sha256: "",
      },
    );
  }
  return restored;
}

/** Criptografa qualquer conteúdo com o mesmo esquema do backup (AES-256-GCM + scrypt). */
export async function encryptBackupPayload(payload: unknown, password: string): Promise<Uint8Array> {
  assertBackupPassword(password);
  return encryptSerialized(JSON.stringify(payload), password);
}

async function encryptPayload(payload: BackupPayload, password: string): Promise<Uint8Array> {
  const serialized = JSON.stringify({
    manifest: payload.manifest,
    files: Object.fromEntries(
      Object.entries(payload.files).map(([slot, contents]) => [
        slot,
        Buffer.from(contents).toString("base64"),
      ]),
    ),
  });
  return encryptSerialized(serialized, password);
}

async function encryptSerialized(serialized: string, password: string): Promise<Uint8Array> {
  const salt = randomBytes(saltLength);
  const iv = randomBytes(ivLength);
  const key = await deriveKey(password, salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(serialized, "utf8"), cipher.final()]);
  return new Uint8Array(Buffer.concat([magic, salt, iv, cipher.getAuthTag(), ciphertext]));
}

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Uint8Array,
  keyLength: number,
  options: typeof scryptOptions,
) => Promise<Buffer>;

async function deriveKey(password: string, salt: Uint8Array): Promise<Buffer> {
  return scryptAsync(password.normalize("NFKC"), salt, 32, scryptOptions);
}
