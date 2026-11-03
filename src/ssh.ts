import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, stat } from "node:fs/promises";
import { chmodSync, mkdirSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface SshHost {
  host: string;
  port: number;
}

export interface HostKeyTools {
  isKnownHost(hostIdentifier: string, knownHostsPath: string): Promise<boolean>;
  scanHostKeys(host: SshHost): Promise<string>;
}

export const knownHostsPath =
  process.env.KUBE_NODE_MANAGER_KNOWN_HOSTS ??
  join(homedir(), ".ssh", "known_hosts");
export const sshIdentityPath =
  process.env.KUBE_NODE_MANAGER_SSH_IDENTITY ??
  join(dirname(knownHostsPath), "id_ed25519");

let keyGeneration: Promise<string> | undefined;

export function sshIdentityArguments(): string[] {
  return ["-i", sshIdentityPath, "-o", "IdentitiesOnly=yes"];
}

let controlDirectory: string | undefined;

/**
 * Diretório privado dos sockets de multiplexação (0700). Reaproveitar uma conexão
 * por (usuário, host, porta) evita rajadas de handshake quando vários passos rodam
 * em sequência — foi a causa de timeouts intermitentes.
 */
export function sshControlDirectory(): string {
  if (controlDirectory) return controlDirectory;
  const base = process.env.KUBE_NODE_MANAGER_SSH_SOCKETS ?? join(dirname(sshIdentityPath), "sockets");
  try {
    mkdirSync(base, { recursive: true, mode: 0o700 });
    chmodSync(base, 0o700);
  } catch {
    // Sem diretório próprio, cai para o tmp do container.
    const fallback = join("/tmp", "knm-ssh-sockets");
    try {
      mkdirSync(fallback, { recursive: true, mode: 0o700 });
      controlDirectory = fallback;
      return controlDirectory;
    } catch {
      controlDirectory = "";
      return controlDirectory;
    }
  }
  controlDirectory = base;
  return controlDirectory;
}

/** Argumentos comuns de multiplexação; string vazia quando o diretório não está disponível. */
export function sshMultiplexingArguments(): string[] {
  const directory = sshControlDirectory();
  if (directory === "") return [];
  return [
    "-o", "ControlMaster=auto",
    "-o", `ControlPath=${join(directory, "%C")}`,
    "-o", "ControlPersist=120",
  ];
}

export async function hasManagedSshPrivateKey(): Promise<boolean> {
  return fileExists(sshIdentityPath);
}

export async function getManagedSshKeyStatus(): Promise<{
  generated: boolean;
  publicKey?: string;
}> {
  try {
    const publicKey = (await readFile(`${sshIdentityPath}.pub`, "utf8")).trim();
    if (!isEd25519PublicKey(publicKey)) {
      throw new Error("A chave pública SSH persistida está inválida.");
    }
    return { generated: true, publicKey };
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
    if (await fileExists(sshIdentityPath)) {
      throw new Error("A chave privada SSH existe, mas a chave pública correspondente não foi encontrada.");
    }
    return { generated: false };
  }
}

export async function generateManagedSshKeyPair(
  identityPath = sshIdentityPath,
): Promise<string> {
  if (identityPath === sshIdentityPath && keyGeneration) return keyGeneration;
  const generation = generateSshKeyPairAt(identityPath);
  if (identityPath !== sshIdentityPath) return generation;

  keyGeneration = generation;
  try {
    return await generation;
  } finally {
    keyGeneration = undefined;
  }
}

async function generateSshKeyPairAt(identityPath: string): Promise<string> {
  const publicKeyPath = `${identityPath}.pub`;
  if (await fileExists(identityPath) || await fileExists(publicKeyPath)) {
    const status = await getManagedSshKeyStatusFor(identityPath);
    if (status) return status;
    throw new Error("Já existe uma chave SSH incompleta; ela não será sobrescrita.");
  }

  await mkdir(dirname(identityPath), { recursive: true, mode: 0o700 });
  await chmod(dirname(identityPath), 0o700);
  await runSshKeygen(identityPath);
  await chmod(identityPath, 0o600);
  await chmod(publicKeyPath, 0o644);
  const publicKey = (await readFile(publicKeyPath, "utf8")).trim();
  if (!isEd25519PublicKey(publicKey)) {
    throw new Error("ssh-keygen não gerou uma chave pública Ed25519 válida.");
  }
  return publicKey;
}

async function getManagedSshKeyStatusFor(identityPath: string): Promise<string | null> {
  try {
    const publicKey = (await readFile(`${identityPath}.pub`, "utf8")).trim();
    return isEd25519PublicKey(publicKey) && await fileExists(identityPath)
      ? publicKey
      : null;
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
}

function runSshKeygen(identityPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const process = spawn(
      "ssh-keygen",
      ["-q", "-t", "ed25519", "-N", "", "-C", "kube-node-manager", "-f", identityPath],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    process.stderr.setEncoding("utf8");
    process.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-1_000);
    });
    process.once("error", (error) => reject(new Error(`Não foi possível gerar a chave SSH: ${error.message}`)));
    process.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `ssh-keygen terminou com código ${String(code)}.`));
    });
  });
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw new Error(`Não foi possível verificar o arquivo de chave SSH: ${errorMessage(error)}`);
  }
}

function isEd25519PublicKey(value: string): boolean {
  return /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: .+)?$/.test(value);
}

export type HostKeyInspection =
  | { trusted: true }
  | { trusted: false; fingerprints: string[] };

export async function inspectHostKey(
  host: SshHost,
  options: {
    knownHostsPath?: string;
    tools?: HostKeyTools;
  } = {},
): Promise<HostKeyInspection> {
  const filePath = options.knownHostsPath ?? knownHostsPath;
  const hostIdentifier = getHostIdentifier(host);
  const tools = options.tools ?? {
    isKnownHost: isKnownHost,
    scanHostKeys: scanHostKeys,
  };

  if (await tools.isKnownHost(hostIdentifier, filePath)) {
    return { trusted: true };
  }

  const keyLines = await scanHost(host, hostIdentifier, tools);
  return {
    trusted: false,
    fingerprints: [...new Set(keyLines.map(({ fingerprint }) => fingerprint))],
  };
}

export async function trustHostKey(
  host: SshHost,
  expectedFingerprint: string,
  options: {
    knownHostsPath?: string;
    tools?: HostKeyTools;
  } = {},
): Promise<void> {
  const filePath = options.knownHostsPath ?? knownHostsPath;
  const hostIdentifier = getHostIdentifier(host);
  const tools = options.tools ?? {
    isKnownHost: isKnownHost,
    scanHostKeys: scanHostKeys,
  };

  if (await tools.isKnownHost(hostIdentifier, filePath)) {
    throw new Error("O host já está em known_hosts; a chave recebida não será substituída.");
  }
  const keyLines = await scanHost(host, hostIdentifier, tools);
  const matchingLines = keyLines.filter(
    ({ fingerprint }) => fingerprint === expectedFingerprint,
  );
  if (matchingLines.length === 0) {
    throw new Error(
      "O fingerprint SSH mudou desde a confirmação. Verifique a identidade do servidor e tente novamente.",
    );
  }
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  let existing = "";
  try {
    existing = await readFile(filePath, "utf8");
  } catch (error) {
    if (!isMissingFileError(error)) {
      throw new Error(`Não foi possível ler known_hosts: ${errorMessage(error)}`);
    }
  }
  const separator = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  await appendFile(
    filePath,
    `${separator}${matchingLines.map(({ line }) => line).join("\n")}\n`,
    { encoding: "utf8", mode: 0o600 },
  );
}

async function scanHost(
  host: SshHost,
  hostIdentifier: string,
  tools: HostKeyTools,
): Promise<Array<{ line: string; fingerprint: string }>> {
  const keyLines = parseHostKeyLines(
    await tools.scanHostKeys(host),
    hostIdentifier,
  );
  if (keyLines.length === 0) {
    throw new Error(`Nenhuma host key SSH válida foi recebida de '${host.host}'.`);
  }
  return keyLines;
}

function getHostIdentifier(host: SshHost): string {
  return host.port === 22 ? host.host : `[${host.host}]:${host.port}`;
}

function parseHostKeyLines(
  output: string,
  expectedHost: string,
): Array<{ line: string; fingerprint: string }> {
  const result: Array<{ line: string; fingerprint: string }> = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const [host, algorithm, encodedKey, ...extra] = line.split(/\s+/);
    if (
      host !== expectedHost ||
      !algorithm?.startsWith("ssh-") && !algorithm?.startsWith("ecdsa-") ||
      !encodedKey ||
      extra.length > 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(encodedKey)
    ) {
      continue;
    }

    const key = Buffer.from(encodedKey, "base64");
    if (key.length === 0) continue;
    const digest = createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
    result.push({ line, fingerprint: `SHA256:${digest}` });
  }
  return result;
}

export async function isKnownHost(
  hostIdentifier: string,
  knownHostsPath: string,
): Promise<boolean> {
  try {
    await readFile(knownHostsPath);
  } catch (error) {
    if (isMissingFileError(error)) {
      return false;
    }
    throw new Error(`Não foi possível ler known_hosts: ${errorMessage(error)}`);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(
      "ssh-keygen",
      ["-F", hostIdentifier, "-f", knownHostsPath],
      { stdio: "ignore" },
    );
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve(true);
      } else if (code === 1) {
        resolve(false);
      } else {
        reject(new Error(`ssh-keygen terminou com código ${String(code)}.`));
      }
    });
  });
}

function scanHostKeys(host: SshHost): Promise<string> {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(
      "ssh-keyscan",
      ["-T", "5", "-p", String(host.port), host.host],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`Timeout ao consultar a host key de '${host.host}'.`));
    }, 7_000);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = `${stdout}${chunk}`.slice(-16_000);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-1_000);
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(new Error(`Não foi possível executar ssh-keyscan: ${error.message}`));
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      if (stdout.trim() !== "") {
        resolve(stdout);
      } else {
        const detail = stderr.trim().split("\n")[0];
        if (detail) {
          reject(new Error(detail));
        } else if (code === 1) {
          reject(new Error(`Timeout ao consultar a host key de '${host.host}'.`));
        } else {
          reject(new Error(`Não foi possível consultar a host key SSH (código ${String(code)}).`));
        }
      }
    });
  });
}

function isMissingFileError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "erro desconhecido";
}
