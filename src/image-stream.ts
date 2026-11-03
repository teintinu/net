import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import type { ManagedNode } from "./node.ts";
import { knownHostsPath, sshIdentityArguments } from "./ssh.ts";

export class ImageStreamError extends Error {
  code: string;
  recovery: string;
  status: number;

  constructor(code: string, message: string, recovery: string, status = 502) {
    super(message);
    this.name = "ImageStreamError";
    this.code = code;
    this.recovery = recovery;
    this.status = status;
  }
}

const defaultTimeoutMs = 45 * 60_000;

/**
 * Envia um tar de imagem (por exemplo, o stdout de `docker save`) direto para
 * `k3s ctr images import -` no nó, sem gravar arquivo no servidor.
 */
export function streamImageToContainerd(
  node: ManagedNode,
  source: Readable,
  options: { timeoutMs?: number } = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  return new Promise((resolve, reject) => {
    const command = `if [ "$(id -u)" -eq 0 ]; then exec /usr/local/bin/k3s ctr images import -; else exec sudo -n /usr/local/bin/k3s ctr images import -; fi`;
    const child = spawn(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", `UserKnownHostsFile=${knownHostsPath}`,
        "-o", "GlobalKnownHostsFile=/dev/null",
        ...sshIdentityArguments(),
        // Um canal multiplexado limita transferências grandes (~3x mais lento);
        // o upload da imagem usa uma conexão SSH dedicada.
        "-o", "ControlMaster=no",
        "-o", "ControlPath=none",
        "-o", "ConnectTimeout=15",
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=40",
        "-p", String(node.port),
        `${node.user}@${node.host}`,
        command,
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
      source.destroy();
      if (error) reject(error);
      else resolve(stdout);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new ImageStreamError(
        "IMAGE_IMPORT_TIMEOUT",
        "A importação da imagem excedeu o tempo de espera.",
        "Verifique a conexão com o control plane e tente novamente. Nada foi aplicado no cluster.",
        504,
      ));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = `${stdout}${chunk}`.slice(-8_000);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4_000);
    });
    source.once("error", (error) => {
      child.stdin.destroy();
      child.kill("SIGTERM");
      finish(new ImageStreamError(
        "IMAGE_STREAM_FAILED",
        `Não foi possível ler o arquivo da imagem: ${error.message}`,
        "Verifique o build local e tente novamente. Nada foi alterado no cluster.",
        502,
      ));
    });
    child.stdin.once("error", (error) => {
      child.kill("SIGTERM");
      finish(new ImageStreamError(
        "IMAGE_IMPORT_FAILED",
        `Não foi possível enviar a imagem: ${error.message}`,
        "Tente novamente. Nada foi alterado no cluster.",
        502,
      ));
    });
    child.once("error", (error) => {
      finish(new ImageStreamError(
        "IMAGE_IMPORT_FAILED",
        `Não foi possível iniciar o SSH: ${error.message}`,
        "Confirme a conectividade com o control plane.",
        502,
      ));
    });
    child.once("close", (code) => {
      if (code === 0) {
        finish();
        return;
      }
      finish(new ImageStreamError(
        "IMAGE_IMPORT_FAILED",
        `O containerd recusou a imagem (código ${String(code)}).`,
        stderr.trim().split("\n").at(-1)?.slice(0, 200) ?? "Verifique o log do K3s e tente novamente.",
        502,
      ));
    });
    source.pipe(child.stdin);
  });
}
