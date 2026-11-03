import { isIP } from "node:net";
import { spawn } from "node:child_process";
import type { ManagedNode } from "./node.ts";
import {
  hasManagedSshPrivateKey,
  knownHostsPath,
  sshIdentityArguments,
  sshMultiplexingArguments,
} from "./ssh.ts";

export interface SystemDiscovery {
  osId: string;
  osVersion: string;
  osName: string;
  kernel: string;
  architecture: string;
  cpuCores: number;
  memoryMiB: number;
  rootDiskGiB: number;
  rootDiskUsedGiB: number;
  rootDiskTotalGiB: number;
  initSystem: "systemd" | "other";
  curlInstalled: boolean;
  adminAccess: "root" | "sudo" | "none";
  k3sState: "server-active" | "agent-active" | "stopped" | "not-installed";
  interfaces: string[];
  routes: string[];
  listeningSockets: string[];
  firewall: {
    ufwInstalled: boolean;
    ufwActive: boolean | "unknown";
    firewalldActive: boolean;
    aptGetAvailable: boolean;
    relevantRules: string[];
  };
  wireguard: {
    installed: boolean;
    queryable: boolean;
    interfaces: string[];
    peers: number;
    peersWithRecentHandshake: number;
  };
}

export interface PreflightFinding {
  severity: "blocker" | "warning" | "info";
  code: string;
  message: string;
}

export interface SystemPreflight {
  ready: boolean;
  findings: PreflightFinding[];
}

export class SystemDiscoveryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SystemDiscoveryError";
  }
}

export function assessSystemDiscovery(
  discovery: SystemDiscovery,
  role: ManagedNode["role"],
): SystemPreflight {
  const findings: PreflightFinding[] = [];
  const add = (
    severity: PreflightFinding["severity"],
    code: string,
    message: string,
  ) => findings.push({ severity, code, message });

  if (discovery.initSystem !== "systemd") {
    add("blocker", "SYSTEMD_REQUIRED", "K3s requer systemd neste fluxo de preparação.");
  }
  if (!["x86_64", "aarch64", "arm64"].includes(discovery.architecture)) {
    add("blocker", "UNSUPPORTED_ARCHITECTURE", `Arquitetura não suportada: ${discovery.architecture}.`);
  }
  if (!discovery.curlInstalled) {
    add("blocker", "CURL_REQUIRED", "curl precisa estar instalado antes da preparação.");
  }
  if (discovery.adminAccess === "none") {
    add("blocker", "ADMIN_ACCESS_REQUIRED", "É necessário acesso root ou sudo não interativo.");
  }
  if (discovery.firewall.firewalldActive) {
    add("blocker", "FIREWALLD_ACTIVE", "firewalld está ativo; o app não o desativa nem o reconfigura.");
  } else if (!discovery.firewall.ufwInstalled && !discovery.firewall.aptGetAvailable) {
    add("blocker", "UFW_INSTALL_UNAVAILABLE", "UFW não está instalado e apt-get não está disponível para instalá-lo.");
  } else if (discovery.firewall.ufwActive === "unknown") {
    add("warning", "UFW_STATE_UNKNOWN", "Não foi possível confirmar se o UFW está ativo.");
  }
  if (discovery.k3sState === "stopped") {
    add(
      "warning",
      "K3S_SERVICE_STOPPED",
      "O serviço K3s está parado. Preparar nó tentará retomar o serviço correspondente sem reinstalar; se não for possível, apresentará o estado validado.",
    );
  }
  if (
    (role === "control-plane" && discovery.k3sState === "agent-active") ||
    (role === "worker" && discovery.k3sState === "server-active")
  ) {
    add("blocker", "K3S_ROLE_MISMATCH", "A função K3s existente não corresponde à função do nó no inventário.");
  }
  if (
    role === "control-plane" &&
    discovery.listeningSockets.some((socket) => /^(?:\*:|0\.0\.0\.0:|\[::\]:)6443$/.test(socket))
  ) {
    add(
      "warning",
      "K3S_API_WILDCARD_LISTENER",
      "A API K3s escuta em todas as interfaces; confirme que firewall e VPN restringem o acesso. O bind não confirma, sozinho, exposição pública.",
    );
  }
  if (
    discovery.firewall.ufwActive === true &&
    discovery.firewall.relevantRules.some((rule) =>
      /(?:^|\s)6443(?:\/tcp)?\s+ALLOW(?:\s+IN)?\s+Anywhere(?:\s|$)/i.test(rule),
    )
  ) {
    add(
      "warning",
      "UFW_API_ALLOWED_FROM_ANYWHERE",
      "O UFW ativo contém uma regra permitindo a porta 6443 de qualquer origem; restrinja-a à VPN e aos peers autorizados.",
    );
  }
  if (!discovery.wireguard.queryable || discovery.wireguard.interfaces.length === 0) {
    add(
      "warning",
      "WIREGUARD_NOT_CONNECTED",
      "Não foi detectada interface WireGuard ativa neste nó; o endpoint Kubernetes privado ainda não foi validado.",
    );
  } else if (discovery.wireguard.peers > 0 && discovery.wireguard.peersWithRecentHandshake === 0) {
    add(
      "warning",
      "WIREGUARD_NO_RECENT_HANDSHAKE",
      "WireGuard está configurado, mas nenhum peer teve handshake nos últimos 3 minutos.",
    );
  }
  if (role === "control-plane" && discovery.memoryMiB < 2_048) {
    add("warning", "LOW_CONTROL_PLANE_MEMORY", "Menos de 2 GiB de memória instalada para o control plane.");
  }
  if (discovery.cpuCores < 2) {
    add("warning", "LOW_CPU_RESOURCES", "Menos de 2 vCPU disponíveis; a capacidade do cluster pode ser limitada.");
  }
  if (discovery.rootDiskGiB < 20) {
    add("warning", "LOW_ROOT_DISK", "Menos de 20 GiB no filesystem raiz; monitore o espaço para imagens e dados.");
  }
  add("info", "OS_MATRIX_UNVERIFIED", "A matriz de distribuições Linux ainda não foi certificada por testes de integração.");
  if (findings.length === 1) {
    add("info", "PREFLIGHT_PASSED", "Pré-requisitos observados passaram nas verificações implementadas.");
  }

  return {
    ready: !findings.some((finding) => finding.severity === "blocker"),
    findings,
  };
}

type RemoteRunner = (
  node: ManagedNode,
  script: string,
  timeoutMs?: number,
) => Promise<string>;

const discoveryTimeoutMs = 30_000;

export async function resolveNodeIpv4FromPeer(
  target: ManagedNode,
  peer: ManagedNode,
  options: {
    hasSshIdentity?: typeof hasManagedSshPrivateKey;
    runRemote?: RemoteRunner;
  } = {},
): Promise<string> {
  if (target.host === peer.host) {
    throw new Error("A detecção de IPv4 exige dois nós diferentes.");
  }
  const hasSshIdentity = options.hasSshIdentity ?? hasManagedSshPrivateKey;
  if (!await hasSshIdentity()) {
    throw new Error("A chave SSH própria do app ainda não foi gerada.");
  }
  const runRemote = options.runRemote ?? runRemoteDiscovery;
  const result = await runRemote(peer, `set -eu
command -v getent >/dev/null 2>&1 || { echo "getent não está instalado no peer." >&2; exit 1; }
getent ahostsv4 ${shellQuote(target.host)} | awk '{ print $1 }' | sort -u`, 10_000);
  const addresses = [
    ...new Set(
      result.trim().split(/\s+/).filter((value) => isPublicIpv4(value)),
    ),
  ];
  if (addresses.length !== 1) {
    throw new Error(
      addresses.length === 0
        ? `O peer ${peer.host} não conseguiu resolver um IPv4 público para ${target.host}.`
        : `O peer ${peer.host} encontrou mais de um IPv4 para ${target.host}; não é seguro escolher automaticamente.`,
    );
  }
  return addresses[0]!;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isPublicIpv4(value: string): boolean {
  if (isIP(value) !== 4) return false;
  const octets = value.split(".").map(Number);
  const first = octets[0]!;
  const second = octets[1]!;
  const third = octets[2]!;
  return !(
    first === 0 ||
    first === 10 ||
    first === 127 ||
    (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && ((second === 0 && third === 0) || second === 168)) ||
    (first === 192 && second === 88 && third === 99) ||
    (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) ||
    (first === 203 && second === 0 && third === 113) ||
    first >= 224
  );
}

export async function discoverSystem(
  node: ManagedNode,
  options: {
    hasSshIdentity?: typeof hasManagedSshPrivateKey;
    runRemote?: RemoteRunner;
  } = {},
): Promise<SystemDiscovery> {
  const hasSshIdentity = options.hasSshIdentity ?? hasManagedSshPrivateKey;
  if (!await hasSshIdentity()) {
    throw new Error("A chave SSH própria do app ainda não foi gerada.");
  }
  const runRemote = options.runRemote ?? runRemoteDiscovery;
  const output = await runRemote(node, discoveryScript);
  try {
    return parseSystemDiscovery(output);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "resposta inválida";
    throw new SystemDiscoveryError(`Não foi possível validar o diagnóstico remoto: ${detail}`);
  }
}

function parseSystemDiscovery(output: string): SystemDiscovery {
  const values = new Map<string, string>();
  for (const line of output.trim().split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator);
    if (values.has(key)) {
      throw new Error(`O diagnóstico remoto repetiu o campo '${key}'.`);
    }
    values.set(key, line.slice(separator + 1).trim());
  }

  const required = (key: string): string => {
    const value = values.get(key);
    if (value === undefined || value.length === 0 || value.length > 2_048) {
      throw new Error(`O diagnóstico remoto não retornou um valor válido para '${key}'.`);
    }
    return value;
  };
  const list = (key: string): string[] => {
    const value = required(key);
    return value === "none" ? [] : [...new Set(value.split(";").filter(Boolean))];
  };
  const integer = (key: string): number => {
    const value = required(key);
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed)) {
      throw new Error(`O diagnóstico remoto retornou um valor inválido para '${key}'.`);
    }
    return parsed;
  };
  const enumValue = <T extends string>(key: string, choices: readonly T[]): T => {
    const value = required(key);
    if (!choices.includes(value as T)) {
      throw new Error(`O diagnóstico remoto retornou um estado inválido para '${key}'.`);
    }
    return value as T;
  };

  return {
    osId: required("OS_ID"),
    osVersion: required("OS_VERSION"),
    osName: required("OS_NAME"),
    kernel: required("KERNEL"),
    architecture: required("ARCHITECTURE"),
    cpuCores: integer("CPU_CORES"),
    memoryMiB: integer("MEMORY_MIB"),
    rootDiskGiB: integer("ROOT_DISK_GIB"),
    rootDiskUsedGiB: integer("ROOT_DISK_USED_GIB"),
    rootDiskTotalGiB: integer("ROOT_DISK_TOTAL_GIB"),
    initSystem: enumValue("INIT_SYSTEM", ["systemd", "other"]),
    curlInstalled: enumValue("CURL_INSTALLED", ["yes", "no"]) === "yes",
    adminAccess: enumValue("ADMIN_ACCESS", ["root", "sudo", "none"]),
    k3sState: enumValue("K3S_STATE", [
      "server-active",
      "agent-active",
      "stopped",
      "not-installed",
    ]),
    interfaces: list("INTERFACES"),
    routes: list("ROUTES"),
    listeningSockets: list("LISTENING_SOCKETS"),
    firewall: {
      ufwInstalled: enumValue("UFW_INSTALLED", ["yes", "no"]) === "yes",
      ufwActive: enumValue("UFW_ACTIVE", ["yes", "no", "unknown"]) === "unknown"
        ? "unknown"
        : values.get("UFW_ACTIVE") === "yes",
      firewalldActive: enumValue("FIREWALLD_ACTIVE", ["yes", "no"]) === "yes",
      aptGetAvailable: enumValue("APT_GET_AVAILABLE", ["yes", "no"]) === "yes",
      relevantRules: list("UFW_RELEVANT_RULES"),
    },
    wireguard: {
      installed: enumValue("WIREGUARD_INSTALLED", ["yes", "no"]) === "yes",
      queryable: enumValue("WIREGUARD_QUERYABLE", ["yes", "no"]) === "yes",
      interfaces: list("WIREGUARD_INTERFACES"),
      peers: integer("WIREGUARD_PEERS"),
      peersWithRecentHandshake: integer("WIREGUARD_RECENT_HANDSHAKES"),
    },
  };
}

const discoveryScript = `set -eu
LC_ALL=C
export LC_ALL
os_value() {
  sed -n "s/^$1=//p" /etc/os-release 2>/dev/null | head -n 1 | sed 's/^"//; s/"$//'
}
cpu_cores="$(getconf _NPROCESSORS_ONLN 2>/dev/null || printf '0')"
memory_mib="$(awk '/^MemTotal:/ { printf "%d", $2 / 1024 }' /proc/meminfo)"
root_disk="$(df -Pk / | awk 'NR == 2 { printf "%d|%d|%d", $4 / 1048576, $3 / 1048576, $2 / 1048576 }')"
root_disk_gib="$(printf '%s' "$root_disk" | cut -d '|' -f 1)"
root_disk_used_gib="$(printf '%s' "$root_disk" | cut -d '|' -f 2)"
root_disk_total_gib="$(printf '%s' "$root_disk" | cut -d '|' -f 3)"
if command -v ip >/dev/null 2>&1; then
  interfaces="$(ip -o addr show scope global | awk '{ print $2 "|" $3 "|" $4 }' | paste -sd ';' -)"
  routes="$( { ip route show table main; ip -6 route show table main; } | tr '\\n' ';' | sed 's/;*$//')"
else
  interfaces=""
  routes=""
fi
if [ -z "$interfaces" ]; then interfaces=none; fi
if [ -z "$routes" ]; then routes=none; fi
if command -v ss >/dev/null 2>&1; then
  listening_sockets="$(ss -H -lntu 2>/dev/null | awk '$5 ~ /:(22|53|6443|8472|51820)$/ { print $5 }' | sort -u | paste -sd ';' -)"
else
  listening_sockets=""
fi
if [ -z "$listening_sockets" ]; then listening_sockets=none; fi
if [ "$(id -u)" -eq 0 ]; then
  admin_access=root
elif command -v sudo >/dev/null 2>&1 && sudo -n true >/dev/null 2>&1; then
  admin_access=sudo
else
  admin_access=none
fi
if [ -x /usr/local/bin/k3s ]; then
  if systemctl is-active --quiet k3s 2>/dev/null; then
    k3s_state=server-active
  elif systemctl is-active --quiet k3s-agent 2>/dev/null; then
    k3s_state=agent-active
  else
    k3s_state=stopped
  fi
else
  k3s_state=not-installed
fi
if command -v ufw >/dev/null 2>&1; then ufw_installed=yes; else ufw_installed=no; fi
if [ "$ufw_installed" = yes ]; then
  if [ "$(id -u)" -eq 0 ]; then ufw_status="$(ufw status 2>/dev/null | head -n 1)"
  elif command -v sudo >/dev/null 2>&1; then ufw_status="$(sudo -n ufw status 2>/dev/null || true)"
  else ufw_status=""; fi
  case "$(printf '%s\\n' "$ufw_status" | head -n 1)" in
    *inactive*) ufw_active=no ;;
    *active*) ufw_active=yes ;;
    *) ufw_active=unknown ;;
  esac
  ufw_relevant_rules="$(printf '%s\\n' "$ufw_status" | awk 'tolower($1) ~ /^(22|53|6443|8472|51820)(\\/tcp|\\/udp)?$/ { print }' | paste -sd ';' - | cut -c 1-1900)"
else
  ufw_active=no
  ufw_relevant_rules=""
fi
if systemctl is-active --quiet firewalld 2>/dev/null; then firewalld_active=yes; else firewalld_active=no; fi
if command -v apt-get >/dev/null 2>&1; then apt_get_available=yes; else apt_get_available=no; fi
if command -v wg >/dev/null 2>&1; then wireguard_installed=yes; else wireguard_installed=no; fi
wireguard_queryable=no
wireguard_interfaces=""
wireguard_peers=0
wireguard_recent_handshakes=0
if [ "$wireguard_installed" = yes ]; then
  if wg show interfaces >/dev/null 2>&1; then
    wireguard_sudo=no
  elif command -v sudo >/dev/null 2>&1 && sudo -n wg show interfaces >/dev/null 2>&1; then
    wireguard_sudo=yes
  else
    wireguard_sudo=unavailable
  fi
  if [ "$wireguard_sudo" != unavailable ]; then
    wireguard_queryable=yes
    wg_run() {
      if [ "$wireguard_sudo" = yes ]; then sudo -n wg "$@"; else wg "$@"; fi
    }
    wireguard_interfaces="$(wg_run show interfaces | tr ' ' ';')"
    handshake_data="$(wg_run show all latest-handshakes)"
    handshake_summary="$(printf '%s\\n' "$handshake_data" | awk -v now="$(date +%s)" 'NF >= 3 { peers++; if ($3 > 0 && now - $3 <= 180) recent++ } END { printf "%d|%d", peers, recent }')"
    wireguard_peers="$(printf '%s' "$handshake_summary" | cut -d '|' -f 1)"
    wireguard_recent_handshakes="$(printf '%s' "$handshake_summary" | cut -d '|' -f 2)"
  fi
fi
printf 'OS_ID=%s\\n' "$(os_value ID)"
printf 'OS_VERSION=%s\\n' "$(os_value VERSION_ID)"
printf 'OS_NAME=%s\\n' "$(os_value PRETTY_NAME)"
printf 'KERNEL=%s\\n' "$(uname -r)"
printf 'ARCHITECTURE=%s\\n' "$(uname -m)"
printf 'CPU_CORES=%s\\n' "$cpu_cores"
printf 'MEMORY_MIB=%s\\n' "$memory_mib"
printf 'ROOT_DISK_GIB=%s\\n' "$root_disk_gib"
printf 'ROOT_DISK_USED_GIB=%s\\n' "$root_disk_used_gib"
printf 'ROOT_DISK_TOTAL_GIB=%s\\n' "$root_disk_total_gib"
if [ -d /run/systemd/system ]; then init_system=systemd; else init_system=other; fi
if command -v curl >/dev/null 2>&1; then curl_installed=yes; else curl_installed=no; fi
printf 'INIT_SYSTEM=%s\\n' "$init_system"
printf 'CURL_INSTALLED=%s\\n' "$curl_installed"
printf 'ADMIN_ACCESS=%s\\n' "$admin_access"
printf 'K3S_STATE=%s\\n' "$k3s_state"
printf 'INTERFACES=%s\\n' "$interfaces"
printf 'ROUTES=%s\\n' "$routes"
printf 'LISTENING_SOCKETS=%s\\n' "$listening_sockets"
printf 'UFW_INSTALLED=%s\\n' "$ufw_installed"
printf 'UFW_ACTIVE=%s\\n' "$ufw_active"
printf 'FIREWALLD_ACTIVE=%s\\n' "$firewalld_active"
printf 'APT_GET_AVAILABLE=%s\\n' "$apt_get_available"
if [ -z "$ufw_relevant_rules" ]; then ufw_relevant_rules=none; fi
printf 'UFW_RELEVANT_RULES=%s\\n' "$ufw_relevant_rules"
printf 'WIREGUARD_INSTALLED=%s\\n' "$wireguard_installed"
printf 'WIREGUARD_QUERYABLE=%s\\n' "$wireguard_queryable"
if [ -z "$wireguard_interfaces" ]; then wireguard_interfaces=none; fi
printf 'WIREGUARD_INTERFACES=%s\\n' "$wireguard_interfaces"
printf 'WIREGUARD_PEERS=%s\\n' "$wireguard_peers"
printf 'WIREGUARD_RECENT_HANDSHAKES=%s\\n' "$wireguard_recent_handshakes"`;

function runRemoteDiscovery(
  node: ManagedNode,
  script: string,
  timeoutMs = discoveryTimeoutMs,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const process = spawn(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", `UserKnownHostsFile=${knownHostsPath}`,
        "-o", "GlobalKnownHostsFile=/dev/null",
        ...sshIdentityArguments(),
        ...sshMultiplexingArguments(),
        "-o", "ConnectTimeout=5",
        "-p", String(node.port),
        `${node.user}@${node.host}`,
        script,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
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
      finish(new Error("Timeout aguardando diagnóstico SSH remoto."));
    }, timeoutMs);

    process.stdout.setEncoding("utf8");
    process.stderr.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => {
      stdout = `${stdout}${chunk}`.slice(-16_384);
    });
    process.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-2_000);
    });
    process.once("error", (error) => {
      finish(new Error(`Não foi possível iniciar SSH para diagnóstico: ${error.message}`));
    });
    process.once("close", (code) => {
      if (code !== 0) {
        finish(new Error(stderr.trim() || `Diagnóstico SSH terminou com código ${String(code)}.`));
      } else {
        finish();
      }
    });
  });
}
