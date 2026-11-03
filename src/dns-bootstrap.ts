import type { Inventory } from "./inventory.ts";
import type { ManagedNode } from "./node.ts";
import {
  managedDnsZones,
  scaffoldManagedZones,
  type ManagedDnsZoneName,
} from "./dns-zones.ts";
import { DnsServiceError } from "./dns-service.ts";
import { resolveNodeIpv4FromPeer } from "./discovery.ts";

export interface EnsureZonesResult {
  created: boolean;
  message: string;
}

/**
 * Garante as zonas base de hoda5.com e teintinu.com, criando-as a partir dos IPv4
 * observados dos nameservers quando ainda não existem (decisão: instalação automática).
 */
export async function ensureBaseZones(
  inventory: Inventory,
  options: {
    refreshNodeIpv4?: typeof refreshPublicIpv4;
    resolveIpv4?: typeof resolveNodeIpv4FromPeer;
  } = {},
): Promise<EnsureZonesResult> {
  const existing = inventory.listDnsZoneFiles();
  if (managedDnsZones.every((zone) => existing.some((file) => file.zone === zone))) {
    return { created: false, message: "" };
  }
  const ns1 = inventory.listNodes().find((node) => node.dnsRole === "ns1");
  const ns2 = inventory.listNodes().find((node) => node.dnsRole === "ns2");
  if (!ns1 || !ns2) {
    throw new DnsServiceError(
      "DNS_ROLE_REQUIRED",
      "Atribua os VPS como ns1 e ns2 antes de criar as zonas base.",
      "Use a coluna Flags DNS na tabela de nós; a criação e a instalação do BIND9 são automáticas depois disso.",
    );
  }
  const refresh = options.refreshNodeIpv4 ?? refreshPublicIpv4;
  const resolveIpv4 = options.resolveIpv4 ?? resolveNodeIpv4FromPeer;
  await Promise.all(
    [ns1, ns2].map((target) => refresh(target, inventory, resolveIpv4)),
  );
  const refreshed = inventory.listNodes();
  const ns1Address = refreshed.find((node) => node.dnsRole === "ns1")?.systemInfo?.publicIpv4 ?? "";
  const ns2Address = refreshed.find((node) => node.dnsRole === "ns2")?.systemInfo?.publicIpv4 ?? "";
  if (!ns1Address || !ns2Address) {
    throw new DnsServiceError(
      "DNS_PUBLIC_IPV4_REQUIRED",
      "O IPv4 público dos nameservers ainda não foi observado.",
      "O app tenta novamente automaticamente. Também é possível rodar o diagnóstico dos nós para detectar o IPv4 pelo peer.",
    );
  }
  const created = scaffoldManagedZones({ ns1Address, ns2Address });
  const now = new Date().toISOString();
  const saved = inventory.saveDnsZoneFiles(created, now);
  for (const file of saved) inventory.reviewDnsZoneFile(file.zone, now);
  return {
    created: true,
    message: "Zonas base criadas automaticamente (SOA, NS do ápice e glue de ns1/ns2) a partir dos IPv4 observados; os registros dos projetos são publicados pelo reconciliador.",
  };
}

async function refreshPublicIpv4(
  target: ManagedNode,
  inventory: Inventory,
  resolveIpv4: typeof resolveNodeIpv4FromPeer,
): Promise<void> {
  const nodes = inventory.listNodes();
  const peerRole = target.dnsRole === "ns1" ? "ns2" : target.dnsRole === "ns2" ? "ns1" : null;
  const peer = nodes.find((node) => node.host !== target.host && node.dnsRole === peerRole) ??
    nodes.find((node) => node.host !== target.host);
  const checkedAt = new Date().toISOString();
  if (!peer) {
    inventory.recordNodePublicIpv4Error(
      target.host,
      "Cadastre outro nó para detectar o IPv4 deste host a partir de um peer.",
      checkedAt,
    );
    return;
  }
  try {
    const ipv4 = await resolveIpv4(target, peer);
    inventory.updateNodePublicIpv4(target.host, ipv4, peer.host, checkedAt);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Falha desconhecida na consulta DNS do peer.";
    inventory.recordNodePublicIpv4Error(target.host, message, checkedAt);
  }
}

export function zonesCoverAllManaged(zoneNames: ManagedDnsZoneName[]): boolean {
  return managedDnsZones.every((zone) => zoneNames.includes(zone));
}
