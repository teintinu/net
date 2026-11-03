import { spawn } from "node:child_process";
import { validateNodeInput, type ManagedNode } from "./node.ts";
import {
  hasManagedSshPrivateKey,
  knownHostsPath,
  sshIdentityArguments,
} from "./ssh.ts";
import { clusterApiHostname } from "./cluster.ts";

export interface PreparationResult {
  mode: "control-plane" | "worker" | "already-prepared";
  message: string;
}

export interface PreparationProgress {
  stepId?: "ssh-access" | "system-check" | "firewall" | "k3s-install" | "cluster-ready";
  state?: "running" | "completed" | "skipped" | "failed";
  phase: string;
  message: string;
}

export interface PreparationErrorData {
  code: string;
  message: string;
  recovery: string;
  status: number;
}

export class PreparationError extends Error implements PreparationErrorData {
  code: string;
  recovery: string;
  status: number;

  constructor(data: PreparationErrorData) {
    super(data.message);
    this.name = "PreparationError";
    this.code = data.code;
    this.recovery = data.recovery;
    this.status = data.status;
  }
}

type RemoteRunner = (
  node: ManagedNode,
  script: string,
  timeoutMs?: number,
) => Promise<string>;

const defaultTimeoutMs = 30_000;
const installTimeoutMs = 15 * 60_000;
const serviceRecoveryTimeoutMs = 90_000;

export interface PreparationOptions {
  /** URL usada no ingresso de workers; padrão é o endpoint comum do cluster. */
  joinUrl?: string;
}

export async function prepareKubernetesNode(
  node: ManagedNode,
  nodes: ManagedNode[],
  onProgress: (progress: PreparationProgress) => void = () => {},
  runRemote: RemoteRunner = runRemoteScript,
  options: PreparationOptions = {},
): Promise<PreparationResult> {
  // Revalida os dados do inventário antes de qualquer mutação remota: os scripts são montados
  // a partir destes valores e não aceitam conteúdo arbitrário.
  validateNodeInput({ host: node.host, user: node.user, port: node.port, role: node.role });
  reportStep(onProgress, "ssh-access", "running", "Validando a chave pública e a conexão SSH.");
  let targetState = await inspectTarget(node, runRemote);
  let recoveredK3sService = false;
  reportStep(onProgress, "ssh-access", "skipped", "Acesso SSH já configurado e validado; etapa manual pulada.");
  reportStep(
    onProgress,
    "system-check",
    "completed",
    "Linux, systemd, arquitetura, curl e privilégio administrativo validados.",
  );
  if (targetState === "server-stopped" && node.role !== "control-plane") {
    throw roleMismatchError("control plane", "worker");
  }
  if (targetState === "agent-stopped" && node.role !== "worker") {
    throw roleMismatchError("worker", "control plane");
  }
  if (node.role === "worker" && (targetState === "agent-stopped" || targetState === "agent")) {
    const controlPlane = nodes.find(
      (candidate) => candidate.host !== node.host && candidate.role === "control-plane",
    );
    const desiredJoinUrl = options.joinUrl ?? `https://${clusterApiHostname}:6443`;
    const configuredJoinUrl = await inspectAgentJoinUrl(node, runRemote);
    reportStep(
      onProgress,
      "k3s-install",
      "running",
      configuredJoinUrl === null
        ? `Agente K3s existente sem URL de ingresso legível; usando ${desiredJoinUrl}.`
        : `URL de ingresso configurada no agente: ${configuredJoinUrl} (esperada: ${desiredJoinUrl}).`,
    );
    if (controlPlane && configuredJoinUrl !== null && configuredJoinUrl !== desiredJoinUrl) {
      await repairAgentJoinUrl(node, controlPlane, desiredJoinUrl, onProgress, runRemote);
      targetState = "agent";
      recoveredK3sService = true;
    }
  }
  if (targetState === "server-stopped" || targetState === "agent-stopped") {
    const service = targetState === "server-stopped" ? "k3s" : "k3s-agent";
    await recoverStoppedService(node, service, onProgress, runRemote);
    recoveredK3sService = true;
    targetState = targetState === "server-stopped" ? "server" : "agent";
  }
  if (targetState === "server") {
    if (node.role !== "control-plane") {
      throw roleMismatchError("control plane", "worker");
    }
    reportStep(
      onProgress,
      "k3s-install",
      recoveredK3sService ? "completed" : "skipped",
      recoveredK3sService
        ? "Serviço K3s control plane retomado; instalação existente preservada."
        : "K3s control plane já está instalado e ativo.",
    );
    await configureClusterFirewalls(node, [node], onProgress, runRemote);
    reportStep(onProgress, "cluster-ready", "running", "Validando o control plane existente.");
    await runRemote(node, buildControlPlaneVerifyScript(), defaultTimeoutMs);
    reportStep(onProgress, "cluster-ready", "completed", "Control plane respondeu ao kubectl e está Ready.");
    return {
      mode: "already-prepared",
      message: recoveredK3sService
        ? `O serviço K3s do control plane ${node.host} foi retomado e validado; a instalação existente foi preservada.`
        : `O control plane ${node.host} já tem K3s ativo; o firewall foi configurado e o cluster não foi reinstalado.`,
    };
  }
  if (targetState === "agent") {
    if (node.role !== "worker") {
      throw roleMismatchError("worker", "control plane");
    }
    const controlPlane = nodes.find(
      (candidate) => candidate.host !== node.host && candidate.role === "control-plane",
    );
    if (!controlPlane) {
      throw preparationError(
        "K3S_CONTROL_PLANE_NOT_FOUND",
        "O worker já tem K3s ativo, mas não há control plane cadastrado para validar sua participação.",
        "Cadastre o control plane correto e tente novamente.",
        409,
      );
    }
    try {
      await configureClusterFirewalls(node, nodes, onProgress, runRemote);
      reportStep(
        onProgress,
        "k3s-install",
        recoveredK3sService ? "completed" : "skipped",
        recoveredK3sService
          ? "Serviço K3s agent retomado; instalação existente preservada."
          : "Serviço K3s agent já está instalado e ativo.",
      );
      reportStep(onProgress, "cluster-ready", "running", `Validando ${node.host} no cluster.`);
      await runRemote(controlPlane, buildWorkerVerifyScript(node.host), defaultTimeoutMs);
      reportStep(onProgress, "cluster-ready", "completed", `${node.host} já aparece Ready no cluster.`);
    } catch (error) {
      throw mapRemotePreparationFailure(error, "verificação do worker existente");
    }
    return {
      mode: "already-prepared",
      message: recoveredK3sService
        ? `O serviço K3s agent de ${node.host} foi retomado e sua participação no cluster foi validada.`
        : `O worker ${node.host} já tem K3s ativo; firewall configurado e membership validado.`,
    };
  }
  if (targetState === "stopped" || targetState === "partial") {
    throw preparationError(
      "K3S_SERVICE_STOPPED",
      "Foi detectada uma instalação K3s parada ou incompleta, mas o app não conseguiu identificar com segurança qual serviço corresponde a este nó.",
      "O app não alterou a instalação. Confira os serviços k3s e k3s-agent e corrija a inconsistência; depois, o app poderá retomar a preparação sem reinstalar o K3s.",
      409,
    );
  }

  if (node.role === "control-plane") {
    await configureClusterFirewalls(node, nodes, onProgress, runRemote);
    reportStep(onProgress, "k3s-install", "running", "Instalando o K3s como control plane do cluster.");
    try {
      await runRemote(
        node,
        buildControlPlaneInstallScript(node.host),
        installTimeoutMs,
      );
      reportStep(onProgress, "k3s-install", "completed", "Instalação do K3s concluída.");
      reportStep(onProgress, "cluster-ready", "running", "Aguardando o nó ficar Ready no Kubernetes.");
      await runRemote(node, buildControlPlaneVerifyScript(), defaultTimeoutMs);
      reportStep(onProgress, "cluster-ready", "completed", "Control plane respondeu ao kubectl e está Ready.");
    } catch (error) {
      throw mapRemotePreparationFailure(error, "control plane");
    }
    return {
      mode: "control-plane",
      message: `K3s instalado e validado em ${node.host} como control plane. Este cluster começa com um único nó.`,
    };
  }

  const controlPlane = nodes.find(
    (candidate) => candidate.host !== node.host && candidate.role === "control-plane",
  );
  if (!controlPlane) {
    throw preparationError(
      "K3S_CONTROL_PLANE_NOT_FOUND",
      "Não há outro nó definido como control plane para ingressar este worker.",
      "Prepare primeiro um nó como control plane e confirme que ele está acessível por SSH.",
      409,
    );
  }

  await configureClusterFirewalls(node, nodes, onProgress, runRemote);
  reportStep(onProgress, "k3s-install", "running", `Validando cluster no control plane ${controlPlane.host}.`);
  let token: string;
  try {
    token = (await runRemote(controlPlane, buildJoinTokenScript(), defaultTimeoutMs)).trim();
  } catch (error) {
    throw mapRemotePreparationFailure(error, "control plane");
  }
  if (!isValidJoinToken(token)) {
    throw preparationError(
      "K3S_JOIN_TOKEN_UNAVAILABLE",
      `Não foi possível obter um token de ingresso válido em ${controlPlane.host}.`,
      "Confirme que o serviço K3s está ativo no control plane e tente novamente. O token não é exibido nem salvo pelo app.",
      409,
    );
  }

  const joinUrl = options.joinUrl ?? `https://${clusterApiHostname}:6443`;
  reportStep(
    onProgress,
    "k3s-install",
    "running",
    `Ingressando ${node.host} no cluster como worker via ${joinUrl}.`,
  );
  try {
    await runRemote(
      node,
      buildWorkerInstallScript(joinUrl, node.host, token),
      installTimeoutMs,
    );
    reportStep(onProgress, "k3s-install", "completed", "Instalação do K3s agent concluída.");
    reportStep(onProgress, "cluster-ready", "running", "Aguardando o worker aparecer como Ready no cluster.");
    await runRemote(
      controlPlane,
      buildWorkerVerifyScript(node.host),
      defaultTimeoutMs,
    );
    reportStep(onProgress, "cluster-ready", "completed", `${node.host} está Ready no cluster.`);
  } catch (error) {
    throw mapRemotePreparationFailure(error, "ingresso do worker");
  }
  return {
    mode: "worker",
    message: `K3s instalado em ${node.host} e o worker foi validado no cluster.`,
  };
}

async function configureClusterFirewalls(
  target: ManagedNode,
  nodes: ManagedNode[],
  onProgress: (progress: PreparationProgress) => void,
  runRemote: RemoteRunner,
): Promise<void> {
  const controlPlane = nodes.find((candidate) => candidate.role === "control-plane");
  // Só o nó que está sendo preparado e o control plane participam: nós offline não bloqueiam o ingresso.
  // O control plane vem primeiro para que as regras dele existam antes do ingresso do worker.
  const participants = target.role === "control-plane"
    ? [target]
    : [...(controlPlane && controlPlane.host !== target.host ? [controlPlane] : []), target];
  if (!controlPlane && target.role !== "control-plane") {
    throw preparationError(
      "K3S_CONTROL_PLANE_NOT_FOUND",
      "Não há control plane cadastrado para configurar as regras de firewall do cluster.",
      "Defina e prepare primeiro um control plane.",
      409,
    );
  }

  for (const participant of participants) {
    const peers = nodes.filter((candidate) => candidate.host !== participant.host);
    reportStep(onProgress, "firewall", "running", `Validando firewall em ${participant.host}.`);
    try {
      const validation = await runRemote(
        participant,
        buildUfwValidationScript(participant, peers),
        defaultTimeoutMs,
      );
      if (validation.trim().endsWith("FIREWALL_CONFIGURED")) {
        reportStep(onProgress, "firewall", "skipped", `Firewall de ${participant.host} já tem as regras necessárias.`);
        continue;
      }
      if (validation.trim().endsWith("FIREWALL_UNSUPPORTED")) {
        throw preparationError(
          "K3S_FIREWALL_UNSUPPORTED",
          `Não foi possível configurar o firewall de ${participant.host}: UFW não está disponível e este Linux não permite instalá-lo com apt.`,
          "O app não desativará outro firewall. Em Ubuntu/Debian, confirme que firewalld está parado e apt-get está disponível; em outras distribuições, configure as regras manualmente antes de tentar novamente.",
          422,
        );
      }
      const output = await runRemote(
        participant,
        buildUfwConfigurationScript(participant, peers),
        installTimeoutMs,
      );
      if (output.trim().endsWith("FIREWALL_UNSUPPORTED")) {
        throw preparationError(
          "K3S_FIREWALL_UNSUPPORTED",
          `Não foi possível configurar o firewall de ${participant.host}: UFW não está disponível e este Linux não permite instalá-lo com apt.`,
          "O app não desativará outro firewall. Em Ubuntu/Debian, confirme que firewalld está parado e apt-get está disponível; em outras distribuições, configure as regras manualmente antes de tentar novamente.",
          422,
        );
      }
      if (output.trim().endsWith("FIREWALL_PEER_DNS_FAILED")) {
        throw preparationError(
          "K3S_FIREWALL_PEER_DNS_FAILED",
          `Não foi possível resolver o hostname de um nó cadastrado a partir de ${participant.host}.`,
          "Verifique se os hostnames dos nós resolvem publicamente para os IPs atuais antes de preparar o cluster. Nenhuma regra de cluster foi aplicada nesta máquina.",
          422,
        );
      }
      if (!output.trim().endsWith("FIREWALL_CONFIGURED")) {
        throw preparationError(
          "K3S_FIREWALL_CONFIGURATION_FAILED",
          `A configuração UFW em ${participant.host} não pôde ser confirmada.`,
          "Confira o estado com `sudo ufw status verbose`. O acesso SSH foi autorizado antes da ativação, mas regras podem ter sido parcialmente aplicadas.",
          502,
        );
      }
      reportStep(onProgress, "firewall", "completed", `Firewall de ${participant.host} configurado e validado.`);
    } catch (error) {
      if (error instanceof PreparationError) throw error;
      throw mapRemotePreparationFailure(error, `configuração do firewall em ${participant.host}`);
    }
  }
}

async function inspectTarget(
  node: ManagedNode,
  runRemote: RemoteRunner,
): Promise<"new" | "server" | "agent" | "server-stopped" | "agent-stopped" | "stopped" | "partial"> {
  let output: string;
  try {
    output = await runRemote(node, targetInspectionScript, defaultTimeoutMs);
  } catch (error) {
    throw mapRemotePreparationFailure(error, "verificação inicial");
  }
  const state = output.trim().split("\n").at(-1);
  if (state === "K3S_SERVER_ACTIVE") return "server";
  if (state === "K3S_AGENT_ACTIVE") return "agent";
  if (state === "K3S_SERVER_STOPPED") return "server-stopped";
  if (state === "K3S_AGENT_STOPPED") return "agent-stopped";
  if (state === "K3S_STOPPED") return "stopped";
  if (state === "K3S_PARTIAL_INSTALLATION") return "partial";
  if (state === "READY_FOR_K3S") return "new";
  if (state === "UNSUPPORTED_OS") {
    throw preparationError(
      "K3S_UNSUPPORTED_OS",
      "A preparação exige um servidor Linux.",
      "Confirme o sistema operacional do VPS. Nenhuma instalação foi iniciada.",
      422,
    );
  }
  if (state === "UNSUPPORTED_INIT") {
    throw preparationError(
      "K3S_UNSUPPORTED_INIT",
      "Este Linux não usa systemd, que é necessário para esta preparação.",
      "Use uma distribuição com systemd, como Ubuntu Server, Debian, AlmaLinux ou Rocky Linux.",
      422,
    );
  }
  if (state === "UNSUPPORTED_ARCH") {
    throw preparationError(
      "K3S_UNSUPPORTED_ARCH",
      "A arquitetura do VPS não está entre as suportadas por esta preparação.",
      "O app oferece suporte a x86_64 e ARM64.",
      422,
    );
  }
  if (state === "CURL_MISSING") {
    throw preparationError(
      "K3S_CURL_MISSING",
      "O comando curl não está instalado no VPS.",
      "Instale curl no servidor e tente novamente.",
      422,
    );
  }
  if (state === "SUDO_UNAVAILABLE") {
    throw preparationError(
      "SSH_PRIVILEGE_REQUIRED",
      "O usuário SSH não tem acesso administrativo não interativo.",
      "Use root ou configure sudo sem interação para as etapas de instalação.",
      403,
    );
  }
  throw preparationError(
    "K3S_PREFLIGHT_FAILED",
    "Não foi possível confirmar os pré-requisitos deste Linux.",
    "Confirme que o VPS usa Linux com systemd, arquitetura x86_64 ou ARM64, curl instalado e privilégios root ou sudo sem interação.",
    422,
  );
}

const targetInspectionScript = `set -eu
if [ "$(uname -s)" != "Linux" ]; then
  echo "UNSUPPORTED_OS"
  exit 0
fi
if [ ! -d /run/systemd/system ]; then
  echo "UNSUPPORTED_INIT"
  exit 0
fi
case "$(uname -m)" in
  x86_64|aarch64|arm64) ;;
  *) echo "UNSUPPORTED_ARCH"; exit 0 ;;
esac
if ! command -v curl >/dev/null 2>&1; then
  echo "CURL_MISSING"
  exit 0
fi
if [ "$(id -u)" -ne 0 ] && { ! command -v sudo >/dev/null 2>&1 || ! sudo -n true >/dev/null 2>&1; }; then
  echo "SUDO_UNAVAILABLE"
  exit 0
fi
server_unit="$(systemctl show --property=LoadState --value k3s 2>/dev/null || true)"
agent_unit="$(systemctl show --property=LoadState --value k3s-agent 2>/dev/null || true)"
if systemctl is-active --quiet k3s; then echo "K3S_SERVER_ACTIVE"; exit 0; fi
if systemctl is-active --quiet k3s-agent; then echo "K3S_AGENT_ACTIVE"; exit 0; fi
if [ -x /usr/local/bin/k3s ]; then
  if [ "$server_unit" = loaded ] && [ "$agent_unit" != loaded ]; then
    echo "K3S_SERVER_STOPPED"
  elif [ "$agent_unit" = loaded ] && [ "$server_unit" != loaded ]; then
    echo "K3S_AGENT_STOPPED"
  else
    echo "K3S_STOPPED"
  fi
  exit 0
fi
if [ "$server_unit" = loaded ] || [ "$agent_unit" = loaded ]; then
  echo "K3S_PARTIAL_INSTALLATION"
  exit 0
fi
echo "READY_FOR_K3S"`;

/** Lê a URL de ingresso configurada no agente existente (somente leitura). */
async function inspectAgentJoinUrl(
  node: ManagedNode,
  runRemote: RemoteRunner,
): Promise<string | null> {
  const output = await runRemote(node, `set -eu
if [ ! -f /etc/systemd/system/k3s-agent.service.env ]; then exit 0; fi
grep -h '^K3S_URL=' /etc/systemd/system/k3s-agent.service.env | head -n 1 | cut -d= -f2-`, defaultTimeoutMs)
    .catch(() => "");
  // O arquivo de ambiente pode citar o valor com aspas simples ou duplas.
  const value = output.trim().replace(/^["']+/, "").replace(/["']+$/, "");
  return value.startsWith("https://") ? value : null;
}

/**
 * Corrige um k3s-agent já instalado cuja URL de ingresso não corresponde ao endpoint
 * atual (causa de "activating" eterno quando o hostname público não resolve para o
 * control plane). Reescreve apenas K3S_URL/K3S_TOKEN e reinicia o agente — sem reinstalar
 * o K3s nem apagar dados do nó.
 */
async function repairAgentJoinUrl(
  node: ManagedNode,
  controlPlane: ManagedNode,
  joinUrl: string,
  onProgress: (progress: PreparationProgress) => void,
  runRemote: RemoteRunner,
): Promise<void> {
  reportStep(
    onProgress,
    "k3s-install",
    "running",
    `Ajustando a URL de ingresso do agente existente para ${joinUrl} e reiniciando o serviço.`,
  );
  let token: string;
  try {
    token = (await runRemote(controlPlane, buildJoinTokenScript(), defaultTimeoutMs)).trim();
  } catch (error) {
    throw mapRemotePreparationFailure(error, "obtenção do token de ingresso");
  }
  if (!isValidJoinToken(token)) {
    throw preparationError(
      "K3S_JOIN_TOKEN_UNAVAILABLE",
      `Não foi possível obter um token de ingresso válido em ${controlPlane.host}.`,
      "Confirme que o serviço K3s está ativo no control plane. O token não é exibido nem salvo pelo app.",
      409,
    );
  }
  const tokenBase64 = Buffer.from(token, "utf8").toString("base64");
  let output: string;
  try {
    output = await runRemote(node, buildAgentRepairScript(joinUrl, tokenBase64), installTimeoutMs);
  } catch (error) {
    throw mapRemotePreparationFailure(error, "correção do agente K3s");
  }
  if (!output.includes("K3S_AGENT_ACTIVE")) {
    throw preparationError(
      "K3S_AGENT_REPAIR_FAILED",
      "O agente K3s não ficou ativo mesmo após a correção da URL de ingresso.",
      "A instalação existente foi preservada. Verifique no VPS o resultado do serviço e a conectividade TCP/6443 com o control plane; o app repete a correção automaticamente.",
      502,
    );
  }
  reportStep(
    onProgress,
    "k3s-install",
    "completed",
    `Agente K3s reconfigurado para ${joinUrl} e ativo; instalação existente preservada.`,
  );
}

function buildAgentRepairScript(joinUrl: string, tokenBase64: string): string {
  return `set -eu
umask 077
cat > /etc/systemd/system/k3s-agent.service.env <<ENV
K3S_URL=${joinUrl}
K3S_TOKEN=$(printf '%s' '${tokenBase64}' | base64 -d)
ENV
chmod 0600 /etc/systemd/system/k3s-agent.service.env
systemctl daemon-reload
systemctl restart k3s-agent >/dev/null 2>&1 || true
attempts=0
while [ "$attempts" -lt 30 ]; do
  if systemctl is-active --quiet k3s-agent; then echo "K3S_AGENT_ACTIVE"; exit 0; fi
  sleep 2
  attempts=$((attempts + 1))
done
echo "K3S_AGENT_REPAIR_FAILED"
exit 0`;
}

async function recoverStoppedService(
  node: ManagedNode,
  service: "k3s" | "k3s-agent",
  onProgress: (progress: PreparationProgress) => void,
  runRemote: RemoteRunner,
): Promise<void> {
  reportStep(
    onProgress,
    "k3s-install",
    "running",
    `Tentando retomar o serviço ${service} existente, sem reinstalar o K3s.`,
  );
  let output: string;
  try {
    output = await runRemote(
      node,
      buildServiceRecoveryScript(service),
      serviceRecoveryTimeoutMs,
    );
  } catch (error) {
    throw mapRemotePreparationFailure(error, `retomada do serviço ${service}`);
  }
  if (output.trim().endsWith(`K3S_SERVICE_ACTIVE=${service}`)) {
    reportStep(
      onProgress,
      "k3s-install",
      "completed",
      `Serviço ${service} retomado e validado; a instalação existente foi preservada.`,
    );
    return;
  }
  const details = output.trim().split(/\r?\n/).at(-1);
  throw preparationError(
    "K3S_SERVICE_RECOVERY_FAILED",
    `O app tentou iniciar ${service}, mas o serviço não ficou ativo${details?.startsWith("K3S_SERVICE_START_FAILED=") ? ` (${details.slice("K3S_SERVICE_START_FAILED=".length)})` : ""}.`,
    "A instalação não foi reinstalada nem removida. Corrija a causa indicada no estado do serviço e execute Preparar nó novamente; o app repetirá a validação antes de qualquer alteração.",
    502,
  );
}

function buildServiceRecoveryScript(service: "k3s" | "k3s-agent"): string {
  return `set -eu
if ! systemctl show --property=LoadState --value '${service}' 2>/dev/null | grep -Fxq loaded; then
  echo "K3S_SERVICE_START_FAILED=unit-not-loaded"
  exit 0
fi
systemctl start '${service}' >/dev/null 2>&1 || true
if systemctl is-active --quiet '${service}'; then
  echo "K3S_SERVICE_ACTIVE=${service}"
  exit 0
fi
active_state="$(systemctl show --property=ActiveState --value '${service}' 2>/dev/null || echo unknown)"
sub_state="$(systemctl show --property=SubState --value '${service}' 2>/dev/null || echo unknown)"
result="$(systemctl show --property=Result --value '${service}' 2>/dev/null || echo unknown)"
exit_status="$(systemctl show --property=ExecMainStatus --value '${service}' 2>/dev/null || echo unknown)"
printf 'K3S_SERVICE_START_FAILED=active:%s,sub:%s,result:%s,exit:%s\\n' "$active_state" "$sub_state" "$result" "$exit_status"`;
}

function roleMismatchError(existingRole: "control plane" | "worker", expectedRole: "control plane" | "worker"): PreparationError {
  return preparationError(
    "K3S_ROLE_MISMATCH",
    `Este nó já tem um serviço K3s de ${existingRole}, mas está marcado como ${expectedRole} no inventário.`,
    "Corrija a função no inventário ou resolva a instalação remota manualmente antes de tentar novamente. O app não converte automaticamente uma instalação existente.",
    409,
  );
}

function buildControlPlaneInstallScript(host: string): string {
  return `set -eu
INSTALL_K3S_EXEC="server --tls-san ${clusterApiHostname} --tls-san ${host} --node-name ${host}" sh -c 'curl -sfL https://get.k3s.io | sh -'`;
}

function buildControlPlaneVerifyScript(): string {
  return `set -eu
systemctl is-active --quiet k3s
/usr/local/bin/k3s kubectl wait --for=condition=Ready node --all --timeout=180s`;
}

function buildJoinTokenScript(): string {
  return `set -eu
token=$(/usr/local/bin/k3s kubectl get nodes --no-headers >/dev/null && cat /var/lib/rancher/k3s/server/node-token)
printf '%s' "$token"`;
}

function buildWorkerInstallScript(joinUrl: string, nodeHost: string, token: string): string {
  const tokenBase64 = Buffer.from(token, "utf8").toString("base64");
  if (!/^https:\/\/[a-z0-9.-]+:6443$/i.test(joinUrl)) {
    throw new PreparationError({
      code: "K3S_JOIN_URL_INVALID",
      message: "A URL de ingresso do worker é inválida.",
      recovery: "Cadastre o control plane e verifique o endpoint do cluster; nenhuma alteração foi feita.",
      status: 500,
    });
  }
  return `set -eu
K3S_URL="${joinUrl}"
K3S_TOKEN="$(printf '%s' '${tokenBase64}' | base64 -d)"
INSTALL_K3S_EXEC="agent --node-name ${nodeHost}"
export K3S_URL K3S_TOKEN INSTALL_K3S_EXEC
sh -c 'curl -sfL https://get.k3s.io | sh -'`;
}

function buildWorkerVerifyScript(nodeHost: string): string {
  return `set -eu
/usr/local/bin/k3s kubectl wait --for=condition=Ready node ${shellQuote(nodeHost)} --timeout=180s`;
}

function buildUfwConfigurationScript(node: ManagedNode, peers: ManagedNode[]): string {
  const resolvePeers = peers.map((peer, index) => {
    const number = index + 1;
    return `peer_addresses_${number}="$(getent ahostsv4 ${shellQuote(peer.host)} | awk '{print $1}' | sort -u)"
if [ -z "$peer_addresses_${number}" ]; then
  echo "FIREWALL_PEER_DNS_FAILED"
  exit 0
fi
for peer_ip in $peer_addresses_${number}; do
  ufw allow from "$peer_ip" to any port 8472 proto udp comment 'kube-node-manager-k3s-flannel' >/dev/null
  ${node.role === "control-plane" ? `ufw allow from "$peer_ip" to any port 6443 proto tcp comment 'kube-node-manager-k3s-api' >/dev/null` : ":"}
done`;
  }).join("\n");

  return `set -eu
if systemctl is-active --quiet firewalld 2>/dev/null; then
  echo "FIREWALL_UNSUPPORTED"
  exit 0
fi
if ! command -v ufw >/dev/null 2>&1; then
  if ! command -v apt-get >/dev/null 2>&1; then
    echo "FIREWALL_UNSUPPORTED"
    exit 0
  fi
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y ufw >/dev/null
fi
ufw allow ${node.port}/tcp comment 'kube-node-manager-ssh' >/dev/null
${resolvePeers}
ufw allow from 10.42.0.0/16 to any comment 'kube-node-manager-k3s-pods' >/dev/null
ufw allow from 10.43.0.0/16 to any comment 'kube-node-manager-k3s-services' >/dev/null
ufw --force enable >/dev/null
ufw status | grep -q '^Status: active$'
echo "FIREWALL_CONFIGURED"`;
}

function buildUfwValidationScript(node: ManagedNode, peers: ManagedNode[]): string {
  const peerChecks = peers.map((peer, index) => {
    const number = index + 1;
    const apiRule = node.role === "control-plane"
      ? `printf '%s\\n' "$firewall_status" | grep -F "$peer_ip" | grep -Fq '6443/tcp' || exit 0`
      : ":";
    return `peer_addresses_${number}="$(getent ahostsv4 ${shellQuote(peer.host)} | awk '{print $1}' | sort -u)"
if [ -z "$peer_addresses_${number}" ]; then
  echo "FIREWALL_NEEDS_CONFIGURATION"
  exit 0
fi
for peer_ip in $peer_addresses_${number}; do
  printf '%s\\n' "$firewall_status" | grep -F "$peer_ip" | grep -Fq '8472/udp' || { echo "FIREWALL_NEEDS_CONFIGURATION"; exit 0; }
  ${apiRule}
done`;
  }).join("\n");
  return `set -eu
if systemctl is-active --quiet firewalld 2>/dev/null; then
  echo "FIREWALL_UNSUPPORTED"
  exit 0
fi
if ! command -v ufw >/dev/null 2>&1; then
  echo "FIREWALL_NEEDS_CONFIGURATION"
  exit 0
fi
firewall_status="$(ufw status 2>/dev/null || true)"
printf '%s\\n' "$firewall_status" | grep -q '^Status: active$' || { echo "FIREWALL_NEEDS_CONFIGURATION"; exit 0; }
printf '%s\\n' "$firewall_status" | grep -Fq '${node.port}/tcp' || { echo "FIREWALL_NEEDS_CONFIGURATION"; exit 0; }
printf '%s\\n' "$firewall_status" | grep -Fq '10.42.0.0/16' || { echo "FIREWALL_NEEDS_CONFIGURATION"; exit 0; }
printf '%s\\n' "$firewall_status" | grep -Fq '10.43.0.0/16' || { echo "FIREWALL_NEEDS_CONFIGURATION"; exit 0; }
${peerChecks}
echo "FIREWALL_CONFIGURED"`;
}

function reportStep(
  onProgress: (progress: PreparationProgress) => void,
  stepId: NonNullable<PreparationProgress["stepId"]>,
  state: Exclude<NonNullable<PreparationProgress["state"]>, "failed">,
  message: string,
): void {
  onProgress({ stepId, state, phase: stepId, message });
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isValidJoinToken(token: string): boolean {
  return token.length > 0 && token.length <= 4096 && !/[\r\n\0]/.test(token);
}

function preparationError(
  code: string,
  message: string,
  recovery: string,
  status: number,
): PreparationError {
  return new PreparationError({ code, message, recovery, status });
}

function mapRemotePreparationFailure(error: unknown, stage: string): Error {
  if (error instanceof RemoteCommandError) {
    if (/SSH_IDENTITY_NOT_GENERATED/.test(error.message)) {
      return preparationError(
        "SSH_IDENTITY_NOT_GENERATED",
        "A chave SSH própria do app ainda não foi gerada.",
        "Abra Configurar acesso SSH, gere a chave e instale a chave pública nas authorized_keys deste VPS.",
        409,
      );
    }
    if (/permission denied|authentication failed|connection refused|timed out|no route to host|host key verification failed|getaddrinfo/i.test(error.message)) {
      return error;
    }
    return preparationError(
      "K3S_REMOTE_STEP_FAILED",
      `A etapa de ${stage} falhou no servidor remoto.`,
      "Nenhuma etapa posterior foi executada. Consulte o estado do serviço no VPS e tente novamente; o app não remove nem sobrescreve uma instalação existente.",
      502,
    );
  }
  if (error instanceof Error) return error;
  return preparationError(
    "K3S_REMOTE_STEP_FAILED",
    `A etapa de ${stage} falhou no servidor remoto.`,
    "Confira a conectividade SSH e tente novamente.",
    502,
  );
}

class RemoteCommandError extends Error {}

async function runRemoteScript(
  node: ManagedNode,
  script: string,
  timeoutMs = defaultTimeoutMs,
): Promise<string> {
  if (!await hasManagedSshPrivateKey()) {
    throw new RemoteCommandError("SSH_IDENTITY_NOT_GENERATED");
  }
  return new Promise((resolve, reject) => {
    const destination = `${node.user}@${node.host}`;
    const remoteShell = `if [ "$(id -u)" -eq 0 ]; then exec sh -s; elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then exec sudo -n sh -s; else echo "É necessário acesso root ou sudo sem interação." >&2; exit 77; fi`;
    const process = spawn(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", `UserKnownHostsFile=${knownHostsPath}`,
        "-o", "GlobalKnownHostsFile=/dev/null",
        ...sshIdentityArguments(),
        "-o", "ConnectTimeout=10",
        "-o", "ServerAliveInterval=10",
        "-o", "ServerAliveCountMax=3",
        "-p", String(node.port),
        destination,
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
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timeout = setTimeout(() => {
      process.kill("SIGTERM");
      finish(new RemoteCommandError("SSH operation timed out"));
    }, timeoutMs);

    process.stdout.setEncoding("utf8");
    process.stderr.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => {
      stdout = `${stdout}${chunk}`.slice(-16_000);
    });
    process.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-4_000);
    });
    process.stdin.once("error", (error) => {
      finish(new RemoteCommandError(`Não foi possível enviar a etapa ao VPS: ${error.message}`));
    });
    process.stdin.end(script);
    process.once("error", (error) => {
      finish(new RemoteCommandError(`Não foi possível iniciar SSH: ${error.message}`));
    });
    process.once("close", (code) => {
      if (code === 0) {
        finish();
      } else {
        const detail = stderr.trim().split("\n").at(-1);
        finish(new RemoteCommandError(detail || `SSH terminou com código ${String(code)}.`));
      }
    });
  });
}
