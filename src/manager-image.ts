import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ManagedNode } from "./node.ts";
import { runRemoteScript, type RemoteRunner } from "./remote.ts";
import { ImageStreamError, streamImageToContainerd } from "./image-stream.ts";

export const managerImageDefault = "kube-node-manager:runtime";
const managerNamespace = "net";
const managerDeployment = "manager";
const buildTimeoutMs = 20 * 60_000;
const importTimeoutMs = 45 * 60_000;
const verifyTimeoutMs = 60_000;
const restartTimeoutMs = 6 * 60_000;

export interface ManagerImageConfig {
  /** Pasta com Dockerfile, package.json e bun.lock usada como contexto de build. */
  contextPath: string;
  /** Socket do Docker do host, montado no container do app. */
  socketPath: string;
  /** Tag usada pelo deployment do gerenciador. */
  image: string;
}

export interface ManagerImageCapability {
  available: boolean;
  image: string;
  contextPath: string | null;
  /** Texto de "Como resolver" quando o build automático não está disponível. */
  reason: string;
}

export type ManagerImageStepId = "image-build" | "image-import" | "image-verify" | "image-restart";

export interface ManagerImageProgress {
  stepId: ManagerImageStepId;
  state: "running" | "completed" | "skipped" | "failed";
  message: string;
}

export interface ManagerImageBuildResult {
  image: string;
  imageId: string | null;
  builtAt: string;
  imported: boolean;
  restarted: boolean;
  detail: string;
}

export class ManagerImageError extends Error {
  code: string;
  recovery: string;
  status: number;

  constructor(code: string, message: string, recovery: string, status = 502) {
    super(message);
    this.name = "ManagerImageError";
    this.code = code;
    this.recovery = recovery;
    this.status = status;
  }
}

export const managerImageUnavailableRecovery =
  "Rode o app pelo docker compose local: o compose monta o repositório em /workspace e o socket do Docker no container. No app publicado dentro do cluster não existe Docker nem código-fonte, então ele reaproveita a imagem já importada.";

const unavailableRecovery = managerImageUnavailableRecovery;

export function resolveManagerImageConfig(
  env: Record<string, string | undefined> = process.env,
): ManagerImageConfig | null {
  const contextPath = env.KUBE_NODE_MANAGER_BUILD_CONTEXT?.trim();
  if (!contextPath) return null;
  return {
    contextPath,
    socketPath: env.KUBE_NODE_MANAGER_DOCKER_SOCKET?.trim() || "/var/run/docker.sock",
    image: env.KUBE_NODE_MANAGER_MANAGER_IMAGE?.trim() || managerImageDefault,
  };
}

export function managerImageCapability(
  config: ManagerImageConfig | null,
  fileExists: (path: string) => boolean = existsSync,
): ManagerImageCapability {
  if (!config) {
    return {
      available: false,
      image: managerImageDefault,
      contextPath: null,
      reason: "O app não recebeu a pasta do projeto para construir a imagem do gerenciador.",
    };
  }
  for (const file of ["Dockerfile", "package.json", "bun.lock"]) {
    if (!fileExists(join(config.contextPath, file))) {
      return {
        available: false,
        image: config.image,
        contextPath: config.contextPath,
        reason: `A pasta de build ${config.contextPath} não contém ${file}.`,
      };
    }
  }
  if (!fileExists(config.socketPath)) {
    return {
      available: false,
      image: config.image,
      contextPath: config.contextPath,
      reason: `O socket do Docker (${config.socketPath}) não está montado no app.`,
    };
  }
  return { available: true, image: config.image, contextPath: config.contextPath, reason: "" };
}

/** Arquitetura do nó → plataforma aceita pelo `docker build --platform`. */
export function containerPlatform(machine: string): string | null {
  const value = machine.trim().toLowerCase();
  if (value === "x86_64" || value === "amd64") return "linux/amd64";
  if (value === "aarch64" || value === "arm64") return "linux/arm64";
  if (value === "armv7l" || value === "armv7") return "linux/arm/v7";
  return null;
}

export function dockerEnvironment(
  config: ManagerImageConfig,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return { ...env, DOCKER_HOST: `unix://${config.socketPath}` };
}

export function assertManagerImageReference(image: string): void {
  if (!/^[a-z0-9][a-z0-9._/-]*(:[a-zA-Z0-9._-]+)?$/.test(image)) {
    throw new ManagerImageError(
      "IMAGE_REFERENCE_INVALID",
      `A referência de imagem '${image}' é inválida.`,
      "Use o formato nome:tag, por exemplo kube-node-manager:runtime.",
      400,
    );
  }
}

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type CommandRunner = (
  command: string[],
  options: { env?: NodeJS.ProcessEnv; timeoutMs?: number },
) => Promise<CommandResult>;

export const runCommand: CommandRunner = (command, options) =>
  new Promise((resolve, reject) => {
    const [program, ...args] = command;
    if (!program) {
      reject(new ManagerImageError("IMAGE_COMMAND_INVALID", "Comando vazio.", "Repita a preparação.", 500));
      return;
    }
    const child = spawn(program, args, {
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error, result?: CommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else if (result) resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(new ManagerImageError(
        "IMAGE_COMMAND_TIMEOUT",
        `O comando ${program} excedeu o tempo de espera.`,
        "Verifique se o Docker do host está saudável e repita a preparação. Nada foi alterado no cluster.",
        504,
      ));
    }, options.timeoutMs ?? buildTimeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout = `${stdout}${chunk}`.slice(-16_000);
    });
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-16_000);
    });
    child.once("error", (error) => {
      finish(new ManagerImageError(
        "IMAGE_COMMAND_FAILED",
        `Não foi possível executar ${program}: ${error.message}`,
        "Este app precisa do CLI do Docker e do socket do host para construir a imagem. Rode pelo docker compose local.",
        502,
      ));
    });
    child.once("close", (code) => {
      finish(undefined, { exitCode: code ?? 1, stdout, stderr });
    });
  });

export type ManagerImageImporter = (
  node: ManagedNode,
  image: string,
  config: ManagerImageConfig,
  platform: string | null,
) => Promise<void>;

export interface BuildManagerImageOptions {
  config?: ManagerImageConfig | null;
  capability?: ManagerImageCapability;
  run?: CommandRunner;
  importImage?: ManagerImageImporter;
  runCommandRemote?: RemoteRunner;
  now?: () => Date;
  onProgress?: (progress: ManagerImageProgress) => void;
  /** ID (docker image inspect) da última imagem importada com sucesso. */
  lastImportedImageId?: string | null;
}

/**
 * Verifica → executa → verifica o pipeline da imagem do gerenciador:
 * build local, importação no containerd e reinício do deployment quando ele já existe.
 */
export async function buildManagerImage(
  node: ManagedNode,
  options: BuildManagerImageOptions = {},
): Promise<ManagerImageBuildResult> {
  const config = options.config === undefined ? resolveManagerImageConfig() : options.config;
  const capability = options.capability ?? managerImageCapability(config);
  if (!config || !capability.available) {
    throw new ManagerImageError(
      "IMAGE_BUILD_UNAVAILABLE",
      capability.reason || "O build automático da imagem não está disponível.",
      unavailableRecovery,
      409,
    );
  }
  assertManagerImageReference(config.image);
  const run = options.run ?? runCommand;
  const importImage = options.importImage ?? importImageFromDocker;
  const runRemote = options.runCommandRemote ?? runRemoteScript;
  const now = options.now ?? (() => new Date());
  const progress = (update: ManagerImageProgress) => options.onProgress?.(update);

  // A imagem precisa ter a mesma arquitetura do nó do control plane; construir
  // no Mac (arm64) e implantar num VPS amd64 gera "no match for platform".
  const machine = await runRemote(node, "uname -m", 30_000).catch(() => "");
  const platform = containerPlatform(machine);
  progress({
    stepId: "image-build",
    state: "running",
    message: `Construindo ${config.image}${platform ? ` para ${platform}` : ""} a partir de ${config.contextPath}.`,
  });
  const build = await run(
    [
      "docker", "build",
      ...(platform ? ["--platform", platform] : []),
      "--provenance=false",
      "--progress=plain", "--tag", config.image, config.contextPath,
    ],
    { env: dockerEnvironment(config), timeoutMs: buildTimeoutMs },
  );
  if (build.exitCode !== 0) {
    throw new ManagerImageError(
      "IMAGE_BUILD_FAILED",
      `O docker build falhou (código ${build.exitCode}).`,
      lastLine(build.stderr) || lastLine(build.stdout) || "Confira o log do build e repita a preparação.",
      502,
    );
  }
  progress({ stepId: "image-build", state: "completed", message: `Imagem ${config.image} construída com o código atual.` });

  const imageId = await inspectImageId(run, config);
  const lookup = config.image.replace(/^docker\.io\//, "");
  const remoteTagPresent = async (): Promise<boolean> => {
    const output = await runRemote(node, `set -eu
if /usr/local/bin/k3s ctr images ls -q 2>/dev/null | grep -q '${lookup}'; then echo "IMAGE_PRESENT"; else echo "IMAGE_MISSING"; fi`, verifyTimeoutMs);
    return output.includes("IMAGE_PRESENT");
  };

  progress({ stepId: "image-verify", state: "running", message: "Verificando se a imagem já está importada no containerd." });
  const alreadyImported = Boolean(
    imageId && options.lastImportedImageId && imageId === options.lastImportedImageId && await remoteTagPresent(),
  );
  let imported = false;
  if (alreadyImported) {
    progress({
      stepId: "image-import",
      state: "skipped",
      message: "A imagem gerada é idêntica à última importada; envio ignorado.",
    });
    progress({ stepId: "image-verify", state: "completed", message: `Tag ${config.image} presente com a mesma imagem.` });
  } else {
    progress({ stepId: "image-import", state: "running", message: "Enviando a imagem para o containerd do control plane por SSH." });
    await importImage(node, config.image, config, platform);
    imported = true;
    progress({ stepId: "image-import", state: "completed", message: "Imagem importada no containerd do control plane." });
    progress({ stepId: "image-verify", state: "running", message: "Confirmando a tag da imagem no containerd." });
    if (!await remoteTagPresent()) {
      throw new ManagerImageError(
        "IMAGE_VERIFY_FAILED",
        `A imagem ${config.image} não apareceu no containerd após a importação.`,
        "Confirme o espaço em disco do control plane e repita a preparação. O app não alterou o deployment.",
        502,
      );
    }
    progress({ stepId: "image-verify", state: "completed", message: `Tag ${config.image} presente no containerd.` });
  }

  if (!imported) {
    progress({
      stepId: "image-restart",
      state: "skipped",
      message: "A imagem não mudou; o deployment atual já usa este conteúdo.",
    });
    return {
      image: config.image,
      imageId,
      builtAt: now().toISOString(),
      imported: false,
      restarted: false,
      detail: `Imagem ${config.image} já estava importada com o mesmo conteúdo; nenhum envio foi necessário.`,
    };
  }

  progress({ stepId: "image-restart", state: "running", message: "Verificando se o deployment do gerenciador já existe." });
  const restart = await runRemote(node, `set -eu
K() { if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi; }
if K -n ${managerNamespace} get deployment ${managerDeployment} >/dev/null 2>&1; then
  # Garante o rolling update mesmo quando o build é disparado isoladamente:
  # o pod novo passa em /ready antes de o antigo ser encerrado.
  K -n ${managerNamespace} patch deployment ${managerDeployment} --type=merge \\
    -p '{"spec":{"strategy":{"type":"RollingUpdate","rollingUpdate":{"maxUnavailable":0,"maxSurge":1}}}}' >/dev/null 2>&1 || true
  K -n ${managerNamespace} set image deployment/${managerDeployment} app='${config.image}' >/dev/null 2>&1 || true
  # A tag pode ser a mesma: o restart é obrigatório para o pod pegar a imagem recém-importada.
  K -n ${managerNamespace} rollout restart deployment/${managerDeployment} >/dev/null 2>&1 || true
  K -n ${managerNamespace} rollout status deployment/${managerDeployment} --timeout=300s >/dev/null 2>&1 || true
  ready="$(K -n ${managerNamespace} get deployment ${managerDeployment} -o jsonpath='{.status.readyReplicas}' 2>/dev/null || true)"
  updated="$(K -n ${managerNamespace} get deployment ${managerDeployment} -o jsonpath='{.status.updatedReplicas}' 2>/dev/null || true)"
  available="$(K -n ${managerNamespace} get deployment ${managerDeployment} -o jsonpath='{.status.availableReplicas}' 2>/dev/null || true)"
  printf 'MANAGER_RESTARTED=%s\\nMANAGER_UPDATED=%s\\nMANAGER_AVAILABLE=%s\\n' \
    "\${ready:-0}" "\${updated:-0}" "\${available:-0}"
else
  echo "MANAGER_ABSENT"
fi`, restartTimeoutMs);
  const restarted = restart.includes("MANAGER_RESTARTED=");
  if (restarted) {
    const ready = Number(restart.match(/MANAGER_RESTARTED=(\d+)/)?.[1] ?? "0");
    const updated = Number(restart.match(/MANAGER_UPDATED=(\d+)/)?.[1] ?? ready);
    const available = Number(restart.match(/MANAGER_AVAILABLE=(\d+)/)?.[1] ?? ready);
    if (!Number.isFinite(ready) || ready < 1 || updated < 1 || available < 1) {
      throw new ManagerImageError(
        "IMAGE_RESTART_FAILED",
        "A imagem foi importada, mas o deployment do gerenciador não ficou pronto após o reinício.",
        "O app repete a publicação automaticamente. Se persistir, confira os eventos do deployment manager no namespace net.",
        502,
      );
    }
    progress({ stepId: "image-restart", state: "completed", message: "Deployment reiniciado e respondendo com a imagem nova." });
  } else {
    progress({ stepId: "image-restart", state: "skipped", message: "O deployment ainda não existe; a publicação cria com a imagem nova." });
  }

  const builtAt = now().toISOString();
  return {
    image: config.image,
    imageId,
    builtAt,
    imported: true,
    restarted,
    detail: restarted
      ? `Imagem ${config.image} reconstruída, importada no containerd e deployment reiniciado.`
      : `Imagem ${config.image} reconstruída e importada no containerd.`,
  };
}

async function inspectImageId(
  run: CommandRunner,
  config: ManagerImageConfig,
): Promise<string | null> {
  try {
    const result = await run(
      ["docker", "image", "inspect", "--format", "{{.Id}}", config.image],
      { env: dockerEnvironment(config), timeoutMs: 60_000 },
    );
    return result.exitCode === 0 ? result.stdout.trim() || null : null;
  } catch {
    return null;
  }
}

async function importImageFromDocker(
  node: ManagedNode,
  image: string,
  config: ManagerImageConfig,
  platform: string | null,
): Promise<void> {
  assertManagerImageReference(image);
  // O envio é a etapa mais lenta (uplink do usuário). Salvar e validar o arquivo
  // antes evita descobrir um build truncado só depois de dezenas de minutos.
  const directory = mkdtempSync(join(tmpdir(), "knm-manager-image-"));
  const archive = join(directory, "image.tar.gz");
  try {
    await saveCompressedImage(config, image, archive, platform);
    if (statSync(archive).size === 0) {
      throw new ManagerImageError(
        "IMAGE_SAVE_FAILED",
        "O arquivo da imagem ficou vazio.",
        "Repita a preparação. Nada foi alterado no cluster.",
        502,
      );
    }
    await streamImageToContainerd(node, createReadStream(archive), { timeoutMs: importTimeoutMs });
  } catch (error) {
    if (error instanceof ImageStreamError) {
      throw new ManagerImageError(error.code, error.message, error.recovery, error.status);
    }
    throw error;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function saveCompressedImage(
  config: ManagerImageConfig,
  image: string,
  archive: string,
  platform: string | null,
): Promise<void> {
  return new Promise((resolve, reject) => {
    // Argumentos posicionais evitam interpolação: a referência e a plataforma
    // vêm de valores validados. Sem --platform, o docker save de uma imagem
    // multi-plataforma gera um índice com blobs ausentes e o ctr recusa.
    const saveCommand = `docker save ${platform ? `--platform ${platform} ` : ""}"$1" | gzip -6 > "$2"`;
    const save = spawn("sh", ["-c", saveCommand, "knm-image", image, archive], {
      env: dockerEnvironment(config),
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    let stderr = "";
    let settled = false;
    const finish = (error?: ManagerImageError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      try {
        if (save.pid) process.kill(-save.pid, "SIGKILL");
      } catch {
        save.kill("SIGKILL");
      }
      finish(new ManagerImageError(
        "IMAGE_SAVE_TIMEOUT",
        "O arquivo da imagem não ficou pronto dentro do tempo de espera.",
        "Confirme que o Docker do host está saudável e repita a preparação. Nada foi alterado no cluster.",
        504,
      ));
    }, 15 * 60_000);
    save.stderr.setEncoding("utf8");
    save.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4_000);
    });
    save.once("error", (error) => finish(new ManagerImageError(
      "IMAGE_SAVE_FAILED",
      `Não foi possível executar o docker save: ${error.message}`,
      "Confirme que o CLI do Docker está instalado no app e que o socket do host está montado.",
      502,
    )));
    save.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        finish(new ManagerImageError(
          "IMAGE_SAVE_FAILED",
          `O docker save falhou (código ${String(code)}).`,
          lastLine(stderr) ?? "Repita a preparação. Nada foi alterado no cluster.",
          502,
        ));
        return;
      }
      void verifyImageArchive(archive).then((valid) => {
        if (!valid) {
          finish(new ManagerImageError(
            "IMAGE_SAVE_FAILED",
            "O arquivo da imagem ficou incompleto.",
            "Repita a preparação: o app gera e confere o arquivo antes de enviar. Nada foi alterado no cluster.",
            502,
          ));
          return;
        }
        finish();
      });
    });
  });
}

function verifyImageArchive(archive: string): Promise<boolean> {
  return new Promise((resolve) => {
    // `tar -tzf` percorre o arquivo inteiro e falha se o stream foi truncado.
    const check = spawn("tar", ["-tzf", archive], { stdio: ["ignore", "ignore", "ignore"] });
    check.once("error", () => resolve(false));
    check.once("close", (code) => resolve(code === 0));
  });
}

function lastLine(value: string): string | null {
  const line = value.trim().split(/\r?\n/).filter(Boolean).at(-1);
  return line ? line.slice(0, 300) : null;
}
