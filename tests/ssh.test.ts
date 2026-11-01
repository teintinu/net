import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  generateManagedSshKeyPair,
  inspectHostKey,
  isKnownHost,
  trustHostKey,
} from "../src/ssh.ts";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) =>
    rm(directory, { recursive: true, force: true }),
  ));
});

async function createKnownHostsPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "kube-ssh-test-"));
  temporaryDirectories.push(directory);
  return join(directory, ".ssh", "known_hosts");
}

describe("host key trust", () => {
  test("treats a missing known_hosts file as an untrusted host", async () => {
    const knownHostsPath = await createKnownHostsPath();

    await expect(
      isKnownHost("node.example.com", knownHostsPath),
    ).resolves.toBe(false);
  });

  describe("managed SSH identity", () => {
    test("generates a private Ed25519 key with restricted permissions and does not overwrite it", async () => {
      const directory = await mkdtemp(join(tmpdir(), "kube-ssh-identity-test-"));
      temporaryDirectories.push(directory);
      const identityPath = join(directory, "ssh", "id_ed25519");

      const publicKey = await generateManagedSshKeyPair(identityPath);
      const privateKey = await readFile(identityPath, "utf8");
      const privateKeyMode = (await stat(identityPath)).mode & 0o777;
      const secondPublicKey = await generateManagedSshKeyPair(identityPath);

      expect(publicKey).toMatch(/^ssh-ed25519 /);
      expect(privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
      expect(privateKeyMode).toBe(0o600);
      expect(secondPublicKey).toBe(publicKey);
    });
  });

  test("recognizes a host entry in known_hosts", async () => {
    const knownHostsPath = await createKnownHostsPath();
    await Bun.write(
      knownHostsPath,
      "node.example.com ssh-ed25519 AQIDBA==\n",
    );

    await expect(
      isKnownHost("node.example.com", knownHostsPath),
    ).resolves.toBe(true);
  });

  test("inspects and displays a fingerprint without saving it", async () => {
    const knownHostsPath = await createKnownHostsPath();
    const inspection = await inspectHostKey(
        { host: "node.example.com", port: 22 },
        {
          knownHostsPath,
          tools: {
            async isKnownHost() {
              return false;
            },
            async scanHostKeys() {
              return "node.example.com ssh-ed25519 AQIDBA==\n";
            },
          },
        },
      );

    expect(inspection.trusted).toBe(false);
    if (inspection.trusted) throw new Error("Expected an untrusted key");
    expect(inspection.fingerprints).toHaveLength(1);
    const fingerprint = inspection.fingerprints[0];
    if (!fingerprint) throw new Error("Expected a fingerprint");
    await expect(readFile(knownHostsPath, "utf8")).rejects.toThrow();
    await trustHostKey(
      { host: "node.example.com", port: 22 },
      fingerprint,
      {
        knownHostsPath,
        tools: {
          async isKnownHost() {
            return false;
          },
          async scanHostKeys() {
            return "node.example.com ssh-ed25519 AQIDBA==\n";
          },
        },
      },
    );
    expect(await readFile(knownHostsPath, "utf8")).toContain("node.example.com");
  });

  test("rejects a host key if the scanned fingerprint changes", async () => {
    await expect(
      trustHostKey(
        { host: "node.example.com", port: 22 },
        "SHA256:incorrect",
        {
          knownHostsPath: await createKnownHostsPath(),
          tools: {
            async isKnownHost() {
              return false;
            },
            async scanHostKeys() {
              return "node.example.com ssh-ed25519 AQIDBA==\n";
            },
          },
        },
      ),
    ).rejects.toThrow("fingerprint SSH mudou");
  });
});
