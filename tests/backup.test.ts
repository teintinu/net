import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BackupFormatError,
  BackupPasswordError,
  exportEncryptedBackup,
  readEncryptedBackup,
  restoreEncryptedBackup,
  type BackupPaths,
} from "../src/backup.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "knm-backup-"));
  temporaryDirectories.push(directory);
  const paths: BackupPaths = {
    database: join(directory, "state", "inventory.sqlite"),
    sshIdentity: join(directory, "state", "ssh", "id_ed25519"),
    knownHosts: join(directory, "state", "ssh", "known_hosts"),
  };
  await mkdir(join(directory, "state", "ssh"), { recursive: true });
  await writeFile(paths.database, "SQLite format 3\0conteudo do inventario");
  await writeFile(paths.sshIdentity, "-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----\n");
  await writeFile(paths.knownHosts, "host.example.com ssh-ed25519 AAAA\n");
  const inventory = {
    listDnsZoneFiles: () => [
      { zone: "hoda5.com" as const },
      { zone: "teintinu.com" as const },
    ],
    listDnsServiceStatuses: () => [{ host: "ns1.example.com" }],
    getTsigSecret: () => "c2VncmVkbw==",
  };
  return { directory, paths, inventory };
}

describe("encrypted backup", () => {
  test("round-trips the database, SSH identity and known_hosts", async () => {
    const { paths, inventory } = await fixture();
    const { bytes, manifest } = await exportEncryptedBackup("senha-muito-segura-123", inventory, paths);

    expect(manifest.version).toBe(1);
    expect(manifest.files.map(({ slot }) => slot).sort()).toEqual([
      "database",
      "known-hosts",
      "ssh-identity",
    ]);
    expect(manifest.secrets).toMatchObject({
      zones: ["hoda5.com", "teintinu.com"],
      dnsServiceStatuses: 1,
      tsigSecretIncluded: true,
    });
    expect(Buffer.from(bytes).includes(Buffer.from("senha-muito-segura-123"))).toBe(false);
    expect(Buffer.from(bytes).includes(Buffer.from("conteudo do inventario"))).toBe(false);

    const payload = await readEncryptedBackup(bytes, "senha-muito-segura-123");
    expect(payload.manifest.files.map(({ slot }) => slot).sort()).toEqual([
      "database",
      "known-hosts",
      "ssh-identity",
    ]);
    expect(new TextDecoder().decode(payload.files.database!)).toContain("conteudo do inventario");
  });

  test("rejects a wrong password and a tampered bundle", async () => {
    const { paths, inventory } = await fixture();
    const { bytes } = await exportEncryptedBackup("senha-muito-segura-123", inventory, paths);

    await expect(readEncryptedBackup(bytes, "senha-errada-123456")).rejects.toThrow(BackupFormatError);

    const tampered = new Uint8Array(bytes);
    tampered[tampered.length - 5] = tampered[tampered.length - 5]! ^ 0xff;
    await expect(readEncryptedBackup(tampered, "senha-muito-segura-123")).rejects.toThrow(BackupFormatError);

    const notBackup = new TextEncoder().encode("nao e um backup");
    await expect(readEncryptedBackup(notBackup, "senha-muito-segura-123")).rejects.toThrow(BackupFormatError);
  });

  test("requires a password with at least 12 characters", async () => {
    const { paths, inventory } = await fixture();
    await expect(exportEncryptedBackup("curta", inventory, paths)).rejects.toThrow(BackupPasswordError);
    await expect(readEncryptedBackup(new Uint8Array([1, 2, 3]), "curta")).rejects.toThrow(BackupPasswordError);
  });

  test("restores files with restrictive permissions and overwrites atomically", async () => {
    const { paths, inventory, directory } = await fixture();
    const { bytes } = await exportEncryptedBackup("senha-muito-segura-123", inventory, paths);
    const payload = await readEncryptedBackup(bytes, "senha-muito-segura-123");

    await writeFile(paths.database, "conteudo antigo");
    const restored = await restoreEncryptedBackup(payload, paths);

    expect(restored.map(({ slot }) => slot).sort()).toEqual([
      "database",
      "known-hosts",
      "ssh-identity",
    ]);
    expect(new TextDecoder().decode(await readFile(paths.database))).toContain("conteudo do inventario");
    const mode = (await import("node:fs/promises")).stat(paths.sshIdentity).then((stat) => stat.mode & 0o777);
    expect(await mode).toBe(0o600);
    expect(directory).toContain("knm-backup-");
  });

  test("keeps working when known_hosts does not exist yet", async () => {
    const { paths, inventory } = await fixture();
    await rm(paths.knownHosts);
    const { bytes, manifest } = await exportEncryptedBackup("senha-muito-segura-123", inventory, paths);
    expect(manifest.files.map(({ slot }) => slot).sort()).toEqual(["database", "ssh-identity"]);
    const payload = await readEncryptedBackup(bytes, "senha-muito-segura-123");
    expect(payload.files["known-hosts"]).toBeUndefined();
  });

  test("fails clearly when the database is missing", async () => {
    const { paths, inventory } = await fixture();
    await rm(paths.database);
    await expect(exportEncryptedBackup("senha-muito-segura-123", inventory, paths))
      .rejects.toThrow(BackupFormatError);
  });
});
