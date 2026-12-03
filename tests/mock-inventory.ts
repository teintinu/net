import type { Inventory } from "../src/inventory.ts";
import type { ManagedNode, NodeSystemInfo } from "../src/node.ts";
import { initialProjects, type ManagedProject } from "../src/projects.ts";
import { parseDnsZone, type DnsZoneFile, type ManagedDnsZoneName } from "../src/dns-zones.ts";
import type { DnsDelegation, DnsServiceCheck, DnsServiceStatus } from "../src/dns-service.ts";
import type { ProjectDnsHistoryEntry, ProjectDnsPolicy, ProjectDnsStatus } from "../src/project-dns.ts";

export interface MockInventory extends Inventory {
  /** Acesso direto ao mapa de nós para preparar cenários de teste. */
  nodes: Map<string, ManagedNode>;
  /** Projetos do catálogo em memória. */
  projects: Map<string, ManagedProject>;
}

function emptySystemInfo(): NodeSystemInfo {
  return {
    publicIpv4: null,
    publicIpv4PeerHost: null,
    publicIpv4CheckedAt: null,
    publicIpv4Error: null,
    cpuCores: null,
    memoryMiB: null,
    diskUsedGiB: null,
    diskTotalGiB: null,
    checkedAt: null,
    error: null,
  };
}

export function createMockInventory(): MockInventory {
  const nodes = new Map<string, ManagedNode>();
  const projects = new Map<string, ManagedProject>(
    initialProjects.map((project) => [project.id, {
      ...project,
      status: "not-prepared",
      createdAt: "created",
      updatedAt: "updated",
    }]),
  );
  const dnsFirewallChecks = new Map<string, ReturnType<Inventory["listDnsFirewallChecks"]>[number]>();
  const glueConfirmations = new Map<"ns1" | "ns2", ReturnType<Inventory["listNameserverGlueConfirmations"]>[number]>();
  const dnsZoneFiles = new Map<ManagedDnsZoneName, DnsZoneFile>();
  const dnsServiceStatuses = new Map<string, DnsServiceStatus>();
  const secrets = new Map<string, string>();
  const delegations = new Map<ManagedDnsZoneName, DnsDelegation>();
  const settings = new Map<string, string>();
  const dnsServiceChecks = new Map<string, DnsServiceCheck>();
  const projectDnsPolicies = new Map<string, ProjectDnsPolicy>();
  const projectDnsStatuses = new Map<string, ProjectDnsStatus>();
  const projectDnsHistory = new Map<string, ProjectDnsHistoryEntry[]>();

  const inventory: MockInventory = {
    nodes,
    projects,
    addNode(input) {
      const now = new Date().toISOString();
      const node: ManagedNode = {
        ...input,
        dnsRole: "none",
        systemInfo: emptySystemInfo(),
        createdAt: now,
        updatedAt: now,
      };
      nodes.set(node.host, node);
      return node;
    },
    listNodes() {
      return [...nodes.values()];
    },
    removeNode(name) {
      const removed = nodes.delete(name);
      if (removed) {
        dnsServiceStatuses.delete(name);
        dnsServiceChecks.delete(name);
        for (const [key, check] of dnsFirewallChecks) {
          if (check.sourceHost === name || check.targetHost === name) dnsFirewallChecks.delete(key);
        }
      }
      return removed;
    },
    setNodeRole(name, role) {
      const node = nodes.get(name);
      if (!node) throw new Error(`Nó '${name}' não encontrado.`);
      const updated = { ...node, role, updatedAt: new Date().toISOString() };
      nodes.set(name, updated);
      return updated;
    },
    setDnsRole(name, dnsRole) {
      const node = nodes.get(name);
      if (!node) throw new Error(`Nó '${name}' não encontrado.`);
      const assigned = [...nodes.values()].find((candidate) =>
        candidate.dnsRole === dnsRole && candidate.host !== name && dnsRole !== "none",
      );
      if (assigned) throw new Error(`O papel ${dnsRole} já está atribuído ao nó '${assigned.host}'.`);
      if (node.dnsRole !== dnsRole) {
        dnsServiceStatuses.delete(name);
        dnsServiceChecks.delete(name);
      }
      const updated = { ...node, dnsRole, updatedAt: new Date().toISOString() };
      nodes.set(name, updated);
      return updated;
    },
    updateNodeSystemInfo(name, info, checkedAt) {
      const node = nodes.get(name);
      if (!node) throw new Error(`Nó '${name}' não encontrado.`);
      nodes.set(name, {
        ...node,
        systemInfo: { ...node.systemInfo!, ...info, checkedAt, error: null },
      });
    },
    recordNodeSystemInfoError(name, error, checkedAt) {
      const node = nodes.get(name);
      if (!node) throw new Error(`Nó '${name}' não encontrado.`);
      nodes.set(name, { ...node, systemInfo: { ...node.systemInfo!, checkedAt, error } });
    },
    updateNodePublicIpv4(name, ipv4, peerHost, checkedAt) {
      const node = nodes.get(name);
      if (!node) throw new Error(`Nó '${name}' não encontrado.`);
      nodes.set(name, {
        ...node,
        systemInfo: {
          ...node.systemInfo!,
          publicIpv4: ipv4,
          publicIpv4PeerHost: peerHost,
          publicIpv4CheckedAt: checkedAt,
          publicIpv4Error: null,
        },
      });
      for (const [role, confirmation] of glueConfirmations) {
        if (confirmation.host === name && confirmation.ipv4 !== ipv4) glueConfirmations.delete(role);
      }
      for (const [key, check] of dnsFirewallChecks) {
        if ((check.sourceHost === name || check.targetHost === name) && check.targetAddress !== ipv4) {
          dnsFirewallChecks.delete(key);
        }
      }
    },
    recordNodePublicIpv4Error(name, error) {
      const node = nodes.get(name);
      if (!node) throw new Error(`Nó '${name}' não encontrado.`);
      nodes.set(name, { ...node, systemInfo: { ...node.systemInfo!, publicIpv4Error: error } });
    },
    assignControlPlane(name) {
      const target = nodes.get(name);
      if (!target) throw new Error(`Nó '${name}' não encontrado.`);
      for (const [nodeHost, node] of nodes) {
        nodes.set(nodeHost, { ...node, role: nodeHost === name ? "control-plane" : "worker" });
      }
      return nodes.get(name)!;
    },
    listProjects() {
      return [...projects.values()].map((project) => ({ ...project }));
    },
    getProject(id) {
      const project = projects.get(id);
      return project ? { ...project } : null;
    },
    saveProject(project) {
      projects.set(project.id, { ...project });
      return project;
    },
    removeProject(id) {
      projects.delete(id);
    },
    saveDnsFirewallCheck(check) {
      dnsFirewallChecks.set(`${check.sourceHost}->${check.targetHost}`, check);
    },
    listDnsFirewallChecks() {
      return [...dnsFirewallChecks.values()];
    },
    confirmNameserverGlue(role, host, ipv4, confirmedAt) {
      const node = nodes.get(host);
      if (!node || node.dnsRole !== role || node.systemInfo?.publicIpv4 !== ipv4) {
        throw new Error(`O nó atribuído como ${role} não corresponde ao IPv4 observado.`);
      }
      glueConfirmations.set(role, { role, host, ipv4, confirmedAt });
    },
    listNameserverGlueConfirmations() {
      return [...glueConfirmations.values()];
    },
    saveDnsZoneFiles(zones, importedAt) {
      const saved: DnsZoneFile[] = [];
      for (const zone of zones) {
        const previous = dnsZoneFiles.get(zone.zone);
        const parsed = parseDnsZone(zone.zone, zone.contents);
        const sameContents = previous?.contents === parsed.contents;
        const file: DnsZoneFile = {
          zone: zone.zone,
          contents: parsed.contents,
          importedAt,
          reviewedAt: sameContents ? previous.reviewedAt : null,
          summary: parsed.summary,
          warnings: parsed.warnings,
        };
        dnsZoneFiles.set(zone.zone, file);
        saved.push(file);
      }
      return saved;
    },
    saveDnsZoneContents(zone, contents, importedAt) {
      const previous = dnsZoneFiles.get(zone);
      if (!previous) throw new Error(`A zona ${zone} ainda não foi importada.`);
      const parsed = parseDnsZone(zone, contents);
      const file: DnsZoneFile = {
        zone,
        contents: parsed.contents,
        importedAt,
        reviewedAt: previous.reviewedAt,
        summary: parsed.summary,
        warnings: parsed.warnings,
      };
      dnsZoneFiles.set(zone, file);
      return file;
    },
    reviewDnsZoneFile(zone, reviewedAt) {
      const previous = dnsZoneFiles.get(zone);
      if (!previous) throw new Error(`A zona ${zone} precisa ser importada antes de ser revisada.`);
      const file = { ...previous, reviewedAt };
      dnsZoneFiles.set(zone, file);
      return file;
    },
    listDnsZoneFiles() {
      return [...dnsZoneFiles.values()];
    },
    getDnsZoneFile(zone) {
      return dnsZoneFiles.get(zone) ?? null;
    },
    saveDnsServiceStatus(status) {
      const saved: DnsServiceStatus = { ...status, updatedAt: new Date().toISOString() };
      dnsServiceStatuses.set(saved.host, saved);
      return saved;
    },
    listDnsServiceStatuses() {
      return [...dnsServiceStatuses.values()];
    },
    getDnsServiceStatus(host) {
      return dnsServiceStatuses.get(host) ?? null;
    },
    clearDnsServiceStatus(host) {
      dnsServiceStatuses.delete(host);
    },
    getTsigSecret(name) {
      return secrets.get(name) ?? null;
    },
    saveTsigSecret(name, secret) {
      if (!secrets.has(name)) secrets.set(name, secret);
    },
    saveDnsServiceCheck(check) {
      dnsServiceChecks.set(check.host, check);
      return check;
    },
    listDnsServiceChecks() {
      return [...dnsServiceChecks.values()];
    },
    getDnsServiceCheck(host) {
      return dnsServiceChecks.get(host) ?? null;
    },
    getProjectDnsPolicy(projectId) {
      const policy = projectDnsPolicies.get(projectId);
      return { projectId, allowedHosts: policy?.allowedHosts ?? [], forceRepublish: false };
    },
    saveProjectDnsPolicy(policy) {
      projectDnsPolicies.set(policy.projectId, policy);
      return { ...policy, forceRepublish: false };
    },
    saveProjectDnsStatus(status) {
      projectDnsStatuses.set(status.projectId, status);
      return status;
    },
    getProjectDnsStatus(projectId) {
      return projectDnsStatuses.get(projectId) ?? null;
    },
    listProjectDnsStatuses() {
      return [...projectDnsStatuses.values()];
    },
    saveProjectDnsHistory(projectId, entries) {
      projectDnsHistory.set(projectId, entries.slice(-20));
    },
    listProjectDnsHistory(projectId) {
      return projectDnsHistory.get(projectId) ?? [];
    },
    getSetting(key) {
      return settings.get(key) ?? null;
    },
    setSetting(key, value) {
      settings.set(key, value);
    },
    ping() {},
    saveDnsDelegation(delegation) {
      delegations.set(delegation.zone, delegation);
      return delegation;
    },
    listDnsDelegations() {
      return [...delegations.values()];
    },
    getDnsDelegation(zone) {
      return delegations.get(zone) ?? null;
    },
    close() {},
  };
  return inventory;
}
