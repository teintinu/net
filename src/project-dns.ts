import { isIP } from "node:net";
import type { Inventory } from "./inventory.ts";
import type { ManagedNode } from "./node.ts";
import {
  managedDnsZones,
  parseDnsZone,
  renderDnsZone,
  replaceDnsRecords,
  setSoaSerial,
  type DnsZoneFile,
  type DnsZoneRecord,
  type ManagedDnsZoneName,
} from "./dns-zones.ts";
import { dnsZoneDirectory, readZoneSerials } from "./dns-service.ts";
import { runRemoteScript, type RemoteRunner } from "./remote.ts";

export type ProjectDnsState = "in-sync" | "pending" | "orphan" | "error";

export interface ProjectDnsPolicy {
  projectId: string;
  /** Hostnames de nós em que o projeto pode rodar; vazio = qualquer nó. */
  allowedHosts: string[];
}

export interface ProjectDnsStatus {
  projectId: string;
  zone: ManagedDnsZoneName;
  recordName: string;
  state: ProjectDnsState;
  /** Endereços observados no cluster (Ingress/LB). */
  addresses: string[];
  /** Endereços gravados na zona publicada. */
  publishedAddresses: string[];
  source: "ingress" | "service" | "nodes" | "none";
  ingress: { namespace: string; name: string; hosts: string[] } | null;
  lastCheckedAt: string | null;
  lastPublishedAt: string | null;
  detail: string;
}

export interface ProjectDnsHistoryEntry {
  projectId: string;
  at: string;
  action: string;
  detail: string;
}

export interface ClusterEndpointSnapshot {
  ingresses: Array<{ namespace: string; name: string; hosts: string[]; addresses: string[] }>;
  services: Array<{ namespace: string; name: string; type: string; addresses: string[] }>;
  nodes: Array<{ name: string; externalAddresses: string[]; internalAddresses: string[] }>;
}

export interface ProjectDnsTarget {
  projectId: string;
  hostname: string;
  zone: ManagedDnsZoneName;
}

/** Projetos cujo DNS o app mantém automaticamente. */
export const projectDnsTargets: readonly ProjectDnsTarget[] = [
  { projectId: "net", hostname: "net.teintinu.com", zone: "teintinu.com" },
  { projectId: "auth", hostname: "auth.hoda5.com", zone: "hoda5.com" },
];

/**
 * Projetos cujo DNS o app mantém: os dois fixos mais qualquer projeto do catálogo
 * que declare uma zona gerenciada. Assim, cadastrar um projeto já cria o registro,
 * e um nó novo entra nos endereços automaticamente na próxima reconciliação.
 */
export function resolveProjectDnsTargets(inventory: Inventory): readonly ProjectDnsTarget[] {
  const targets: ProjectDnsTarget[] = [...projectDnsTargets];
  for (const project of inventory.listProjects()) {
    const zone = project.zone;
    if (!zone || !(managedDnsZones as readonly string[]).includes(zone)) continue;
    if (targets.some((target) => target.projectId === project.id)) continue;
    if (!project.hostname.endsWith(`.${zone}`)) continue;
    targets.push({
      projectId: project.id,
      hostname: project.hostname,
      zone: zone as ManagedDnsZoneName,
    });
  }
  return targets;
}

export class ProjectDnsError extends Error {
  code: string;
  recovery: string;
  status: number;

  constructor(code: string, message: string, recovery: string, status = 409) {
    super(message);
    this.name = "ProjectDnsError";
    this.code = code;
    this.recovery = recovery;
    this.status = status;
  }
}

/** Lê o cluster (somente leitura) pelos nameservers/control plane usando kubectl via SSH. */
export async function readClusterEndpoints(
  controlPlane: ManagedNode,
  options: { runRemote?: RemoteRunner } = {},
): Promise<ClusterEndpointSnapshot> {
  const runRemote = options.runRemote ?? runRemoteScript;
  let output: string;
  try {
    output = await runRemote(controlPlane, buildClusterProbeScript(), 45_000);
  } catch (error) {
    const message = error instanceof Error ? error.message : "falha desconhecida";
    throw new ProjectDnsError(
      "CLUSTER_READ_FAILED",
      `Não foi possível ler o cluster pelo control plane ${controlPlane.host}: ${message}`,
      "Confirme que o K3s está ativo no control plane e que o usuário SSH tem sudo sem interação. O DNS não foi alterado.",
      502,
    );
  }
  if (output.includes("K3S_NOT_INSTALLED")) {
    throw new ProjectDnsError(
      "CLUSTER_NOT_INSTALLED",
      "O control plane ainda não tem o K3s instalado.",
      "Prepare o control plane antes de automatizar os registros DNS dos projetos.",
      409,
    );
  }
  return parseClusterEndpoints(output);
}

export function parseClusterEndpoints(output: string): ClusterEndpointSnapshot {
  const sections = splitSections(output);
  const parseLines = (section: string): string[][] =>
    section
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => line.split("|").map((value) => value.trim()));

  return {
    ingresses: parseLines(sections.INGRESS ?? "").map(([namespace, name, hosts, addresses, hostnames]) => ({
      namespace: namespace ?? "",
      name: name ?? "",
      hosts: splitValues(hosts),
      addresses: [...splitValues(addresses), ...splitValues(hostnames)].filter((value) => isIP(value) === 4),
    })),
    services: parseLines(sections.SERVICE ?? "").map(([namespace, name, type, addresses]) => ({
      namespace: namespace ?? "",
      name: name ?? "",
      type: type ?? "",
      addresses: splitValues(addresses).filter((value) => isIP(value) === 4),
    })),
    nodes: parseLines(sections.NODE ?? "").map(([name, external, internal]) => ({
      name: name ?? "",
      externalAddresses: splitValues(external).filter((value) => isIP(value) === 4),
      internalAddresses: splitValues(internal).filter((value) => isIP(value) === 4),
    })),
  };
}

export interface ResolvedEndpoint {
  addresses: string[];
  source: ProjectDnsStatus["source"];
  ingress: ProjectDnsStatus["ingress"];
  detail: string;
}

/**
 * Resolve os endereços do projeto a partir do status do Ingress. Quando o Ingress
 * ainda não tem endereço, cai para o Service tipo LoadBalancer e, por último, para
 * os nós que anunciam o LB (sempre respeitando a política de nós do projeto).
 */
export function resolveProjectEndpoint(
  snapshot: ClusterEndpointSnapshot,
  target: ProjectDnsTarget,
  nodes: ManagedNode[],
  policy: ProjectDnsPolicy,
): ResolvedEndpoint {
  const ingress = snapshot.ingresses.find((candidate) => candidate.hosts.includes(target.hostname));
  if (ingress && ingress.addresses.length > 0) {
    const filtered = filterByPolicy(ingress.addresses, nodes, policy);
    return {
      addresses: filtered.addresses,
      source: "ingress",
      ingress: { namespace: ingress.namespace, name: ingress.name, hosts: ingress.hosts },
      detail: filtered.removed.length > 0
        ? `Ingress ${ingress.namespace}/${ingress.name} anuncia ${ingress.addresses.join(", ")}; ${filtered.removed.join(", ")} ficou fora por não pertencer aos nós permitidos do projeto.`
        : `Ingress ${ingress.namespace}/${ingress.name} anuncia ${filtered.addresses.join(", ")}.`,
    };
  }

  // O Ingress do projeto é o sinal de que o projeto existe: sem ele não se publica
  // nada (nem se usa o LoadBalancer do ingress controller como atalho).
  if (!ingress) {
    return {
      addresses: [],
      source: "none",
      ingress: null,
      detail: `Nenhum Ingress do cluster declara o hostname ${target.hostname}. O registro será criado automaticamente quando o projeto for publicado.`,
    };
  }

  const loadBalancer = snapshot.services.find((candidate) =>
    candidate.type === "LoadBalancer" && candidate.addresses.length > 0,
  );
  if (loadBalancer) {
    const filtered = filterByPolicy(loadBalancer.addresses, nodes, policy);
    if (filtered.addresses.length > 0) {
      return {
        addresses: filtered.addresses,
        source: "service",
        ingress: ingress
          ? { namespace: ingress.namespace, name: ingress.name, hosts: ingress.hosts }
          : null,
        detail: `O Ingress ainda não tem endereço no status; usando o Service ${loadBalancer.namespace}/${loadBalancer.name} (${filtered.addresses.join(", ")}).`,
      };
    }
  }

  if (ingress) {
    const candidates = policy.allowedHosts.length > 0
      ? nodes.filter((node) => policy.allowedHosts.includes(node.host))
      : nodes.filter((node) => node.role === "worker" || node.role === "control-plane");
    const addresses = [
      ...new Set(
        candidates
          .map((node) => node.systemInfo?.publicIpv4)
          .filter((address): address is string => Boolean(address) && isIP(address!) === 4),
      ),
    ];
    return {
      addresses,
      source: addresses.length > 0 ? "nodes" : "none",
      ingress: { namespace: ingress.namespace, name: ingress.name, hosts: ingress.hosts },
      detail: addresses.length > 0
        ? `O Ingress ${ingress.namespace}/${ingress.name} existe, mas o status ainda não publicou endereço; usando os nós permitidos (${addresses.join(", ")}) até o controlador atualizar.`
        : `O Ingress ${ingress.namespace}/${ingress.name} existe, mas ainda não há endereço no status nem IPv4 público observado nos nós permitidos.`,
    };
  }

  return {
    addresses: [],
    source: "none",
    ingress: null,
    detail: `Nenhum Ingress do cluster declara o hostname ${target.hostname}.`,
  };
}

export interface ProjectDnsReconcileResult {
  status: ProjectDnsStatus;
  changed: boolean;
  history: ProjectDnsHistoryEntry[];
}

export interface ReconcileOptions {
  inventory: Inventory;
  target?: ProjectDnsTarget;
  runRemote?: RemoteRunner;
  now?: () => Date;
  /** Executa a publicação remota; false apenas atualiza a cópia local e o status. */
  publish?: boolean;
}

/**
 * Reconcilia o registro do projeto com o cluster: lê o Ingress, compara com a zona,
 * publica nos dois nameservers (com validação) e preserva o registro se o projeto
 * desaparecer (estado "orphan"), nunca removendo DNS automaticamente.
 */
/** Lê o arquivo de zona publicado no primário (fonte da verdade dos registros). */
export async function readPublishedZone(
  primary: ManagedNode,
  zone: ManagedDnsZoneName,
  runRemote: RemoteRunner,
): Promise<string | null> {
  const script = `set -eu
f="${dnsZoneDirectory}/db.${zone}"
if [ ! -f "$f" ]; then echo "ZONE_FILE_MISSING"; exit 0; fi
echo "ZONE_BEGIN"
cat "$f"
echo "ZONE_END"`;
  const output = await runRemote(primary, script, 20_000);
  if (output.includes("ZONE_FILE_MISSING")) return null;
  const begin = output.indexOf("ZONE_BEGIN");
  const end = output.indexOf("ZONE_END");
  if (begin < 0 || end <= begin) return null;
  return output.slice(begin + "ZONE_BEGIN".length, end).replace(/^\r?\n/, "");
}

/**
 * Incorpora à cópia local os registros que existem na zona publicada e não existem
 * nela. Sem isso, publicar a cópia local apagaria registros criados fora do app —
 * exatamente o risco do `ecovila`. Nunca remove nada: só acrescenta.
 */
export function mergeForeignRecords(
  zone: ManagedDnsZoneName,
  localContents: string,
  publishedContents: string,
): { contents: string; added: string[] } {
  const local = parseDnsZone(zone, localContents);
  const published = parseDnsZone(zone, publishedContents);
  const keyOf = (record: DnsZoneRecord): string => `${record.name}|${record.type}|${record.data}`;
  const known = new Set(local.records.map(keyOf));
  const missing = published.records.filter(
    (record) => record.type !== "SOA" && !known.has(keyOf(record)),
  );
  if (missing.length === 0) return { contents: localContents, added: [] };
  const merged = renderDnsZone(
    zone,
    [...local.records, ...missing],
    { defaultTtl: local.defaultTtl },
  );
  parseDnsZone(zone, merged);
  return { contents: merged, added: missing.map(keyOf) };
}

/**
 * Alinha a cópia local da zona com o que está publicado no primário.
 *
 * A cópia local pode não conhecer registros criados fora do app (foi o caso do
 * `ecovila`). Publicar a cópia local sem isso apagaria esses registros. A função
 * só acrescenta: nunca remove.
 */
export async function syncZoneWithPrimary(
  inventory: Inventory,
  zone: ManagedDnsZoneName,
  nodes: ManagedNode[],
  runRemote: RemoteRunner,
  now: () => Date,
): Promise<DnsZoneFile | null> {
  const current = inventory.getDnsZoneFile(zone);
  if (!current) return null;
  const primary = nodes.find((node) => node.dnsRole === "ns1");
  if (!primary) return current;
  const live = await readPublishedZone(primary, zone, runRemote).catch(() => null);
  if (!live) return current;
  const merged = mergeForeignRecords(zone, current.contents, live);
  if (merged.added.length === 0) return current;
  console.warn(
    `Zona ${zone}: ${merged.added.length} registro(s) existentes só no servidor foram incorporados à cópia local (${merged.added.join(", ")}).`,
  );
  return inventory.saveDnsZoneContents(zone, merged.contents, now().toISOString());
}

export async function reconcileProjectDns(
  options: ReconcileOptions,
): Promise<ProjectDnsReconcileResult> {
  const { inventory } = options;
  const target = options.target ?? projectDnsTargets[0]!;
  const now = options.now ?? (() => new Date());
  const checkedAt = now().toISOString();
  const syncRemote = options.runRemote ?? runRemoteScript;
  const nodes = inventory.listNodes();
  const policy = inventory.getProjectDnsPolicy(target.projectId);
  let zoneFile = inventory.getDnsZoneFile(target.zone);
  const history = inventory.listProjectDnsHistory(target.projectId);

  // Alinha a cópia local com a zona publicada antes de qualquer decisão.
  zoneFile = await syncZoneWithPrimary(inventory, target.zone, nodes, syncRemote, now);

  const baseStatus: ProjectDnsStatus = {
    projectId: target.projectId,
    zone: target.zone,
    recordName: target.hostname,
    state: "pending",
    addresses: [],
    publishedAddresses: publishedRecordAddresses(zoneFile, target.hostname),
    source: "none",
    ingress: null,
    lastCheckedAt: checkedAt,
    lastPublishedAt: inventory.getProjectDnsStatus(target.projectId)?.lastPublishedAt ?? null,
    detail: "",
  };

  const controlPlane = nodes.find((node) => node.role === "control-plane");
  if (!controlPlane) {
    return finish(inventory, history, {
      ...baseStatus,
      state: "pending",
      detail: "Não há control plane cadastrado para ler o cluster.",
    }, false);
  }
  if (!zoneFile) {
    return finish(inventory, history, {
      ...baseStatus,
      state: "pending",
      detail: `A zona ${target.zone} ainda não foi criada; o registro ${target.hostname} será criado quando as zonas existirem.`,
    }, false);
  }

  let snapshot: ClusterEndpointSnapshot;
  try {
    snapshot = await readClusterEndpoints(controlPlane, { runRemote: options.runRemote });
  } catch (error) {
    if (error instanceof ProjectDnsError) {
      return finish(inventory, history, {
        ...baseStatus,
        state: "error",
        detail: error.message,
      }, false);
    }
    throw error;
  }

  const resolved = resolveProjectEndpoint(snapshot, target, nodes, policy);
  const status: ProjectDnsStatus = {
    ...baseStatus,
    addresses: resolved.addresses,
    source: resolved.source,
    ingress: resolved.ingress,
    detail: resolved.detail,
  };

  if (resolved.addresses.length === 0) {
    const orphan = baseStatus.publishedAddresses.length > 0;
    return finish(inventory, history, {
      ...status,
      state: orphan ? "orphan" : "pending",
      detail: orphan
        ? `${resolved.detail} O registro publicado (${baseStatus.publishedAddresses.join(", ")}) foi mantido por segurança; nada foi removido do DNS.`
        : resolved.detail,
    }, false);
  }

  const current = [...baseStatus.publishedAddresses].sort();
  const desired = [...resolved.addresses].sort();
  const sameAddresses = current.length === desired.length &&
    current.every((address, index) => address === desired[index]);
  if (sameAddresses && !inventory.getProjectDnsPolicy(target.projectId).forceRepublish) {
    return finish(inventory, history, {
      ...status,
      state: "in-sync",
      detail: `${resolved.detail} A zona já publica exatamente esses endereços.`,
    }, false);
  }

  if (options.publish === false) {
    return finish(inventory, history, {
      ...status,
      state: "pending",
      detail: `${resolved.detail} Alteração pendente de publicação: ${desired.join(", ")}.`,
    }, false);
  }

  const primary = nodes.find((node) => node.dnsRole === "ns1");
  const secondary = nodes.find((node) => node.dnsRole === "ns2");
  if (!primary || !secondary) {
    return finish(inventory, history, {
      ...status,
      state: "pending",
      detail: `${resolved.detail} Atribua NS1 e NS2 antes de publicar.`,
    }, false);
  }
  const services = inventory.listDnsServiceStatuses();
  const checks = inventory.listDnsServiceChecks();
  const bindReady = [primary, secondary].every((node) => {
    const service = services.find((candidate) => candidate.host === node.host);
    const check = checks.find((candidate) => candidate.host === node.host);
    return service?.status === "prepared" ||
      Boolean(check?.installed && check.serviceActive && check.managedConfig && check.zonesAnswered.length > 0);
  });
  if (!bindReady) {
    return finish(inventory, history, {
      ...status,
      state: "pending",
      detail: `${resolved.detail} O BIND9 ainda não está preparado e verificado nos dois nameservers; o registro será publicado automaticamente assim que o serviço autoritativo estiver ativo.`,
    }, false);
  }
  const runRemote = options.runRemote ?? runRemoteScript;
  // O serial gravado nunca pode ser menor que o da zona já carregada no primário.
  const remoteSerials = await readZoneSerials(primary, [target.zone], runRemote);
  const updated = buildUpdatedZone(zoneFile, target, desired, remoteSerials.get(target.zone) ?? 0);
  try {
    await publishZoneToNameservers({
      primary,
      secondary,
      zone: target.zone,
      previousContents: zoneFile.contents,
      nextContents: updated.contents,
      expectedSerial: updated.serial,
      recordName: target.hostname,
      expectedAddresses: desired,
      runRemote,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "falha desconhecida na publicação";
    inventory.saveDnsZoneContents(target.zone, zoneFile.contents, now().toISOString());
    return finish(inventory, history, {
      ...status,
      state: "error",
      detail: `${resolved.detail} A publicação falhou e a zona anterior foi restaurada: ${message}`,
    }, false, { action: "rollback", detail: message });
  }

  inventory.saveDnsZoneContents(target.zone, updated.contents, now().toISOString());
  const publishedAt = now().toISOString();
  return finish(inventory, history, {
    ...status,
    state: "in-sync",
    publishedAddresses: desired,
    lastPublishedAt: publishedAt,
    detail: `${resolved.detail} Publicado em ${primary.host} e replicado para ${secondary.host} (serial ${updated.serial}).`,
  }, true, {
    action: "publish",
    detail: `${target.hostname} A ${desired.join(", ")} (serial ${updated.serial})`,
  });
}

function finish(
  inventory: Inventory,
  history: ProjectDnsHistoryEntry[],
  status: ProjectDnsStatus,
  changed: boolean,
  entry?: { action: string; detail: string },
): ProjectDnsReconcileResult {
  const saved = inventory.saveProjectDnsStatus(status);
  const nextHistory = entry
    ? [
      ...history,
      {
        projectId: status.projectId,
        at: saved.lastCheckedAt ?? new Date().toISOString(),
        action: entry.action,
        detail: entry.detail,
      },
    ].slice(-20)
    : history;
  if (entry) inventory.saveProjectDnsHistory(status.projectId, nextHistory);
  return { status: saved, changed, history: nextHistory };
}

function buildUpdatedZone(
  zoneFile: DnsZoneFile,
  target: ProjectDnsTarget,
  addresses: string[],
  remoteSerial: number,
): { contents: string; serial: number } {
  const parsed = parseDnsZone(target.zone, zoneFile.contents);
  const withRecords = replaceDnsRecords(target.zone, parsed.records, target.hostname, "A", addresses);
  const serial = Math.max(parsed.summary.soa.serial, remoteSerial) + 1;
  const contents = renderDnsZone(
    target.zone,
    setSoaSerial(target.zone, withRecords, serial),
    { defaultTtl: parsed.defaultTtl },
  );
  const validated = parseDnsZone(target.zone, contents);
  return { contents, serial: validated.summary.soa.serial };
}

export interface PublishZoneOptions {
  primary: ManagedNode;
  secondary: ManagedNode;
  zone: ManagedDnsZoneName;
  previousContents: string;
  nextContents: string;
  expectedSerial: number;
  recordName: string;
  expectedAddresses: string[];
  runRemote?: RemoteRunner;
  timeoutMs?: number;
}

/**
 * Publica a zona nos dois nameservers. Qualquer divergência de serial ou de
 * endereço dispara a restauração da versão anterior e um erro explícito.
 */
export async function publishZoneToNameservers(options: PublishZoneOptions): Promise<void> {
  const runRemote = options.runRemote ?? runRemoteScript;
  const timeoutMs = options.timeoutMs ?? 60_000;
  try {
    await runRemote(
      options.primary,
      buildPrimaryPublishScript(options),
      30_000,
    );
    await pollUntil(() => verifyRemoteRecord(options, options.primary, runRemote), timeoutMs, "primary");
    await pollUntil(() => verifyRemoteRecord(options, options.secondary, runRemote), timeoutMs, "secondary");
  } catch (error) {
    const rollback = buildRollbackContents(options);
    await runRemote(
      options.primary,
      buildPrimaryPublishScript({
        ...options,
        nextContents: rollback.contents,
        expectedSerial: rollback.serial,
        expectedAddresses: rollback.addresses,
      }),
      30_000,
    ).catch(() => {});
    throw error instanceof ProjectDnsError
      ? error
      : new ProjectDnsError(
        "DNS_PUBLISH_FAILED",
        error instanceof Error ? error.message : "Falha desconhecida ao publicar a zona.",
        "A zona anterior foi reaplicada no primário. Confira o BIND9 e o firewall entre os nameservers; nenhum registro de projeto foi removido.",
        502,
      );
  }
}

function buildRollbackContents(options: PublishZoneOptions): {
  contents: string;
  serial: number;
  addresses: string[];
} {
  const previous = parseDnsZone(options.zone, options.previousContents);
  const serial = Math.max(parseDnsZone(options.zone, options.nextContents).summary.soa.serial, previous.summary.soa.serial) + 1;
  const contents = renderDnsZone(
    options.zone,
    setSoaSerial(options.zone, previous.records, serial),
    { defaultTtl: previous.defaultTtl },
  );
  return {
    contents,
    serial,
    addresses: publishedRecordAddresses({ zone: options.zone, contents: options.previousContents }, options.recordName),
  };
}

function buildPrimaryPublishScript(options: PublishZoneOptions): string {
  const encoded = Buffer.from(options.nextContents, "utf8").toString("base64");
  return `set -eu
printf '%s' '${encoded}' | base64 -d > ${dnsZoneDirectory}/db.${options.zone}
if getent group bind >/dev/null 2>&1; then chown bind:bind ${dnsZoneDirectory}/db.${options.zone} 2>/dev/null || true; fi
chmod 0664 ${dnsZoneDirectory}/db.${options.zone}
named-checkzone '${options.zone}' ${dnsZoneDirectory}/db.${options.zone} >/dev/null
if systemctl is-active --quiet named; then
  rndc reload '${options.zone}' >/dev/null 2>&1 || systemctl reload named >/dev/null 2>&1 || systemctl restart named >/dev/null 2>&1
fi
echo "ZONE_PUBLISHED"`;
}

async function verifyRemoteRecord(
  options: PublishZoneOptions,
  node: ManagedNode,
  runRemote: RemoteRunner,
): Promise<boolean> {
  const script = `set -eu
if ! command -v dig >/dev/null 2>&1; then echo "DNS_TOOLS_MISSING"; exit 0; fi
serial="$(dig +short +time=2 +tries=1 @127.0.0.1 '${options.zone}' SOA 2>/dev/null | awk 'NF >= 7 { print $3 }' | head -n 1)"
printf 'SERIAL=%s\\n' "\${serial:-none}"
for address in $(dig +short +time=2 +tries=1 @127.0.0.1 '${options.recordName}' A 2>/dev/null | tr '\\n' ' '); do
  printf 'ADDRESS=%s\\n' "$address"
done
echo "DNS_VERIFY_DONE"`;
  const output = await runRemote(node, script, 15_000);
  const serial = output.match(/SERIAL=(\d+)/)?.[1];
  const addresses = [...output.matchAll(/ADDRESS=([\d.]+)/g)].map((match) => match[1]!);
  const serialMatches = serial === String(options.expectedSerial);
  const addressesMatch = options.expectedAddresses.length > 0 &&
    addresses.length === options.expectedAddresses.length &&
    [...addresses].sort().every((address, index) => address === [...options.expectedAddresses].sort()[index]);
  if (!serialMatches || !addressesMatch) {
    const nodeLabel = node.dnsRole.toUpperCase();
    throw new ProjectDnsError(
      "DNS_PUBLISH_NOT_CONFIRMED",
      `${nodeLabel} ainda não confirmou a zona (serial ${serial ?? "ausente"}, endereços ${addresses.join(", ") || "nenhum"}).`,
      "Aguarde a transferência do secundário e confirme o firewall TCP/53 entre os nameservers. A zona anterior foi reaplicada.",
      502,
    );
  }
  return true;
}

async function pollUntil(
  check: () => Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw lastError instanceof Error
    ? lastError
    : new ProjectDnsError(
      "DNS_PUBLISH_TIMEOUT",
      `A verificação do nameserver ${label} não confirmou a publicação em ${Math.round(timeoutMs / 1000)}s.`,
      "Confirme o serviço do BIND9 e a transferência entre os nameservers. A zona anterior foi reaplicada.",
      504,
    );
}

function publishedRecordAddresses(
  zoneFile: Pick<DnsZoneFile, "zone" | "contents"> | null,
  recordName: string,
): string[] {
  if (!zoneFile) return [];
  try {
    const parsed = parseDnsZone(zoneFile.zone, zoneFile.contents);
    return parsed.records
      .filter((record) => record.name === recordName && record.type === "A")
      .map((record) => record.data)
      .sort();
  } catch {
    return [];
  }
}

function filterByPolicy(
  addresses: string[],
  nodes: ManagedNode[],
  policy: ProjectDnsPolicy,
): { addresses: string[]; removed: string[] } {
  if (policy.allowedHosts.length === 0) {
    return { addresses: [...new Set(addresses)], removed: [] };
  }
  const allowed = new Set(
    nodes
      .filter((node) => policy.allowedHosts.includes(node.host))
      .map((node) => node.systemInfo?.publicIpv4)
      .filter((address): address is string => Boolean(address)),
  );
  const kept = [...new Set(addresses)].filter((address) => allowed.has(address));
  const removed = [...new Set(addresses)].filter((address) => !allowed.has(address));
  return { addresses: kept, removed };
}

function splitSections(output: string): Record<string, string> {
  const sections: Record<string, string> = {};
  const lines = output.split(/\r?\n/);
  let current: string | null = null;
  let buffer: string[] = [];
  for (const line of lines) {
    const start = line.match(/^([A-Z]+)_BEGIN$/);
    if (start) {
      current = start[1]!;
      buffer = [];
      continue;
    }
    const end = line.match(/^([A-Z]+)_END$/);
    if (end && current === end[1]) {
      sections[current] = buffer.join("\n");
      current = null;
      continue;
    }
    if (current) buffer.push(line);
  }
  return sections;
}

function splitValues(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/\s+/)
    .map((entry) => entry.trim().replace(/\.$/, ""))
    .filter(Boolean);
}

function buildClusterProbeScript(): string {
  return `set -eu
if [ ! -x /usr/local/bin/k3s ]; then echo "K3S_NOT_INSTALLED"; exit 0; fi
k() {
  if [ "$(id -u)" -eq 0 ]; then /usr/local/bin/k3s kubectl "$@"; else sudo -n /usr/local/bin/k3s kubectl "$@"; fi
}
echo "INGRESS_BEGIN"
k get ingress --all-namespaces -o jsonpath='{range .items[*]}{.metadata.namespace}{"|"}{.metadata.name}{"|"}{.spec.rules[*].host}{"|"}{.status.loadBalancer.ingress[*].ip}{"|"}{.status.loadBalancer.ingress[*].hostname}{"\\n"}{end}' 2>/dev/null || true
echo "INGRESS_END"
echo "SERVICE_BEGIN"
k get service --all-namespaces -o jsonpath='{range .items[*]}{.metadata.namespace}{"|"}{.metadata.name}{"|"}{.spec.type}{"|"}{.status.loadBalancer.ingress[*].ip}{"\\n"}{end}' 2>/dev/null || true
echo "SERVICE_END"
echo "NODE_BEGIN"
k get nodes -o jsonpath='{range .items[*]}{.metadata.name}{"|"}{.status.addresses[?(@.type=="ExternalIP")].address}{"|"}{.status.addresses[?(@.type=="InternalIP")].address}{"\\n"}{end}' 2>/dev/null || true
echo "NODE_END"
echo "CLUSTER_READ_DONE"`;
}
