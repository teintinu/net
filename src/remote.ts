import { spawn } from "node:child_process";
import type { ManagedNode } from "./node.ts";
import {
  hasManagedSshPrivateKey,
  knownHostsPath,
  sshIdentityArguments,
  sshMultiplexingArguments,
} from "./ssh.ts";

export type RemoteRunner = (
  node: ManagedNode,
  script: string,
  timeoutMs?: number,
) => Promise<string>;

export class RemoteCommandError extends Error {
  /** "connect": falhou antes de executar (seguro repetir); "execute"/"timeout": já rodou. */
  phase: "connect" | "execute" | "timeout";

  constructor(message: string, phase: "connect" | "execute" | "timeout" = "execute") {
    super(message);
    this.name = "RemoteCommandError";
    this.phase = phase;
  }
}

const defaultTimeoutMs = 30_000;
const maximumStdoutBytes = 64_000;
const connectRetries = 3;
const connectRetryDelayMs = 1_200;
const maximumConcurrentSessions = 4;

let activeSessions = 0;
const waiters: Array<() => void> = [];

async function acquireSessionSlot(): Promise<void> {
  if (activeSessions < maximumConcurrentSessions) {
    activeSessions += 1;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
  activeSessions += 1;
}

function releaseSessionSlot(): void {
  activeSessions = Math.max(0, activeSessions - 1);
  const next = waiters.shift();
  if (next) next();
}

/** Falhas que acontecem antes do comando rodar podem ser repetidas com segurança. */
function isConnectFailure(message: string): boolean {
  return /connection timed out|operation timed out|connection reset|kex_exchange_identification|banner exchange|connection closed by remote host|no route to host|network is unreachable|could not resolve hostname|temporary failure in name resolution/i.test(message);
}

/**
 * Executa um script fixo no VPS via OpenSSH em modo não interativo.
 * O script é enviado pela entrada padrão (nunca por argumento) e o canal
 * stderr é reduzido à última linha para não vazar conteúdo sensível.
 */
export async function runRemoteScript(
  node: ManagedNode,
  script: string,
  timeoutMs = defaultTimeoutMs,
): Promise<string> {
  if (!await hasManagedSshPrivateKey()) {
    throw new RemoteCommandError("SSH_IDENTITY_NOT_GENERATED", "connect");
  }
  await acquireSessionSlot();
  try {
    let lastError: unknown;
    for (let attempt = 1; attempt <= connectRetries; attempt += 1) {
      try {
        return await runRemoteOnce(node, script, timeoutMs);
      } catch (error) {
        lastError = error;
        const phase = error instanceof RemoteCommandError ? error.phase : "execute";
        // Só repete quando a conexão nem chegou a executar o script.
        if (phase !== "connect" || attempt === connectRetries) throw error;
        await new Promise((resolve) => setTimeout(resolve, connectRetryDelayMs * attempt));
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Falha desconhecida no SSH.");
  } finally {
    releaseSessionSlot();
  }
}

function runRemoteOnce(
  node: ManagedNode,
  script: string,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const remoteShell = `if [ "$(id -u)" -eq 0 ]; then exec sh -s; elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then exec sudo -n sh -s; else echo "É necessário acesso root ou sudo sem interação." >&2; exit 77; fi`;
    const process = spawn(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", `UserKnownHostsFile=${knownHostsPath}`,
        "-o", "GlobalKnownHostsFile=/dev/null",
        ...sshIdentityArguments(),
        ...sshMultiplexingArguments(),
        "-o", "ConnectTimeout=10",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=8",
        "-p", String(node.port),
        `${node.user}@${node.host}`,
        remoteShell,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timer = setTimeout(() => {
      process.kill("SIGTERM");
      finish(new RemoteCommandError(
        "O comando excedeu o tempo de espera no servidor.",
        "timeout",
      ));
    }, timeoutMs);

    process.stdout.setEncoding("utf8");
    process.stderr.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => {
      stdout = `${stdout}${chunk}`.slice(-maximumStdoutBytes);
    });
    process.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4_000);
    });
    process.stdin.once("error", (error) => {
      finish(new RemoteCommandError(`Não foi possível enviar a etapa ao VPS: ${error.message}`, "connect"));
    });
    process.stdin.end(script);
    process.once("error", (error) => {
      finish(new RemoteCommandError(`Não foi possível iniciar SSH: ${error.message}`, "connect"));
    });
    process.once("close", (code) => {
      if (code === 0) {
        finish();
        return;
      }
      const detail = stderr.trim().split("\n").at(-1);
      const message = detail || `SSH terminou com código ${String(code)}.`;
      finish(new RemoteCommandError(message, isConnectFailure(message) ? "connect" : "execute"));
    });
  });
}
