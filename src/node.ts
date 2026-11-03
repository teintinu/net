import { isIP } from "node:net";

export type NodeRole = "control-plane" | "worker";
export type DnsNodeRole = "none" | "ns1" | "ns2";

export interface NodeInput {
  host: string;
  user: string;
  port: number;
  role: NodeRole;
}

export interface ManagedNode extends NodeInput {
  dnsRole: DnsNodeRole;
  systemInfo?: NodeSystemInfo;
  createdAt: string;
  updatedAt: string;
}

export interface NodeSystemInfo {
  publicIpv4: string | null;
  publicIpv4PeerHost: string | null;
  publicIpv4CheckedAt: string | null;
  publicIpv4Error: string | null;
  cpuCores: number | null;
  memoryMiB: number | null;
  diskUsedGiB: number | null;
  diskTotalGiB: number | null;
  checkedAt: string | null;
  error: string | null;
}

const namePattern =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const userPattern = /^[a-z_][a-z0-9_-]*[$]?$/i;
const hostnamePattern =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*\.?$/i;

export function validateNodeInput(input: NodeInput): NodeInput {
  const host = normalizeHost(input.host);
  const user = input.user.trim();

  if (!namePattern.test(host)) {
    throw new Error("O hostname deve conter labels DNS válidos separados por pontos.");
  }
  if (!isValidHost(host)) {
    throw new Error("Informe um hostname DNS válido, não um endereço IP.");
  }
  if (!userPattern.test(user)) {
    throw new Error("Usuário SSH inválido.");
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new Error("A porta SSH deve ser um inteiro entre 1 e 65535.");
  }
  if (input.role !== "worker" && input.role !== "control-plane") {
    throw new Error("A função deve ser 'worker' ou 'control-plane'.");
  }

  return { host, user, port: input.port, role: input.role };
}

function isValidHost(host: string): boolean {
  if (host.length === 0 || /\s/.test(host)) {
    return false;
  }
  if (isIP(host) !== 0) {
    return false;
  }
  return hostnamePattern.test(host);
}

function normalizeHost(host: string): string {
  return host.trim().replace(/\.$/, "").toLowerCase();
}
