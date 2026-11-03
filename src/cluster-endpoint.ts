import type { Inventory } from "./inventory.ts";
import type { ManagedNode } from "./node.ts";
import { runRemoteScript, type RemoteRunner } from "./remote.ts";
import { clusterApiHostname } from "./cluster.ts";
import {
  bumpSoaSerial,
  parseDnsZone,
  renderDnsZone,
  replaceDnsRecords,
  setSoaSerial,
  type ManagedDnsZoneName,
} from "./dns-zones.ts";
import { readZoneSerials } from "./dns-service.ts";
import { publishZoneToNameservers } from "./project-dns.ts";

/** Zona onde vive o endpoint do cluster (k8s.hoda5.com). */
export const clusterEndpointZone: ManagedDnsZoneName = "hoda5.com";

export interface ClusterEndpointStatus {
  hostname: string;
  /** IPv4 para onde o endpoint aponta na zona local. */
  addresses: string[];
  /** O hostname resolve publicamente para o control plane? */
  publiclyResolvable: boolean;
  /** URL que deve ser usada no ingresso de workers agora. */
  joinUrl: string;
  /** Motivo da escolha (para exibir no app, nunca em chat). */
  detail: string;
  checkedAt: string;
}

export interface EnsureEndpointResult {
  created: boolean;
  published: boolean;
  addresses: string[];
  detail: string;
}

/**
 * Garante o registro do endpoint do cluster (`k8s.hoda5.com`) na zona hoda5.com,
 * apontando para o IPv4 público atual do control plane, e republica a zona.
 * Isso é configurado junto com a preparação dos nós e NÃO depende de nenhum projeto.
 */
export async function ensureClusterEndpointRecord(
  inventory: Inventory,
  options: {
    runRemote?: RemoteRunner;
    now?: () => Date;
    publish?: boolean;
  } = {},
): Promise<EnsureEndpointResult> {
  const now = options.now ?? (() => new Date());
  const runRemote = options.runRemote ?? runRemoteScript;
  const controlPlane = inventory.listNodes().find((node) => node.role === "control-plane");
  if (!controlPlane) {
    throw new Error("Nenhum control plane cadastrado para apontar o endpoint do cluster.");
  }
  const zoneFile = inventory.getDnsZoneFile(clusterEndpointZone);
  if (!zoneFile) {
    throw new Error(`A zona ${clusterEndpointZone} ainda não existe no inventário.`);
  }
  const addresses = [controlPlane.systemInfo?.publicIpv4].filter(
    (address): address is string => Boolean(address),
  );
  if (addresses.length === 0) {
    throw new Error("O IPv4 público do control plane ainda não foi observado.");
  }

  const parsed = parseDnsZone(clusterEndpointZone, zoneFile.contents);
  const current = parsed.records
    .filter((record) => record.name === clusterEndpointHostname && record.type === "A")
    .map((record) => record.data)
    .sort();
  const desired = [...addresses].sort();
  const same = current.length === desired.length && current.every((address, index) => address === desired[index]);
  if (same) {
    return {
      created: false,
      published: false,
      addresses: desired,
      detail: `${clusterEndpointHostname} já aponta para ${desired.join(", ")} na zona ${clusterEndpointZone}.`,
    };
  }

  const primary = inventory.listNodes().find((node) => node.dnsRole === "ns1");
  const secondary = inventory.listNodes().find((node) => node.dnsRole === "ns2");
  const remoteSerials = primary ? await readZoneSerials(primary, [clusterEndpointZone], runRemote) : new Map();
  const serial = Math.max(parsed.summary.soa.serial, remoteSerials.get(clusterEndpointZone) ?? 0) + 1;
  const records = setSoaSerial(
    clusterEndpointZone,
    replaceDnsRecords(clusterEndpointZone, parsed.records, clusterEndpointHostname, "A", desired),
    serial,
  );
  const contents = renderDnsZone(clusterEndpointZone, records, { defaultTtl: parsed.defaultTtl });
  parseDnsZone(clusterEndpointZone, contents);

  if (options.publish === false) {
    inventory.saveDnsZoneContents(clusterEndpointZone, contents, now().toISOString());
    return {
      created: true,
      published: false,
      addresses: desired,
      detail: `${clusterEndpointHostname} atualizado na cópia local; publicação pendente.`,
    };
  }
  if (!primary || !secondary) {
    inventory.saveDnsZoneContents(clusterEndpointZone, contents, now().toISOString());
    return {
      created: true,
      published: false,
      addresses: desired,
      detail: `${clusterEndpointHostname} atualizado na cópia local; faltam os papéis NS1/NS2 para publicar.`,
    };
  }

  await publishZoneToNameservers({
    primary,
    secondary,
    zone: clusterEndpointZone,
    previousContents: zoneFile.contents,
    nextContents: contents,
    expectedSerial: serial,
    recordName: clusterEndpointHostname,
    expectedAddresses: desired,
    runRemote,
  });
  inventory.saveDnsZoneContents(clusterEndpointZone, contents, now().toISOString());
  return {
    created: true,
    published: true,
    addresses: desired,
    detail: `${clusterEndpointHostname} aponta para ${desired.join(", ")} e foi publicado nos dois nameservers (serial ${serial}).`,
  };
}

/** Consulta pública do endpoint e escolha da URL usada para ingressar workers. */
export async function readClusterEndpointStatus(
  inventory: Inventory,
  options: { runRemote?: RemoteRunner; now?: () => Date } = {},
): Promise<ClusterEndpointStatus> {
  const now = options.now ?? (() => new Date());
  const runRemote = options.runRemote ?? runRemoteScript;
  const nodes = inventory.listNodes();
  const controlPlane = nodes.find((node) => node.role === "control-plane");
  const controlPlaneAddress = controlPlane?.systemInfo?.publicIpv4 ?? null;
  const lookupNode = nodes.find((node) => node.role !== "control-plane") ?? controlPlane;

  let publicAddresses: string[] = [];
  if (lookupNode) {
    const output = await runRemote(
      lookupNode,
      `set -eu
if command -v getent >/dev/null 2>&1; then
  getent ahostsv4 '${clusterEndpointHostname}' | awk '{ print $1 }' | sort -u
elif command -v dig >/dev/null 2>&1; then
  dig +short +time=3 +tries=1 @1.1.1.1 A '${clusterEndpointHostname}' | sort -u
fi`,
      20_000,
    ).catch(() => "");
    publicAddresses = output
      .split(/\s+/)
      .map((value) => value.trim())
      .filter((value) => /^\d+\.\d+\.\d+\.\d+$/.test(value));
  }

  const publiclyResolvable = Boolean(
    controlPlaneAddress && publicAddresses.includes(controlPlaneAddress),
  );
  const joinUrl = publiclyResolvable
    ? `https://${clusterEndpointHostname}:6443`
    : controlPlane
      ? `https://${controlPlane.host}:6443`
      : `https://${clusterEndpointHostname}:6443`;

  return {
    hostname: clusterEndpointHostname,
    addresses: publicAddresses,
    publiclyResolvable,
    joinUrl,
    detail: publiclyResolvable
      ? `${clusterEndpointHostname} resolve publicamente para ${controlPlaneAddress} e será usado no ingresso de workers.`
      : controlPlane
        ? `${clusterEndpointHostname} ainda não resolve publicamente para ${controlPlaneAddress ?? "o control plane"}; o ingresso usa o hostname do control plane (${controlPlane.host}), que já está no certificado. O app continua tentando o endpoint público automaticamente.`
        : "Nenhum control plane cadastrado.",
    checkedAt: now().toISOString(),
  };
}

export const clusterEndpointHostname = clusterApiHostname;
