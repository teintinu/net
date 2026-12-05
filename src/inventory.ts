import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { chmodSync, mkdirSync } from "node:fs";
import {
  validateNodeInput,
  type DnsNodeRole,
  type ManagedNode,
  type NodeSystemInfo,
  type NodeInput,
  type NodeRole,
} from "./node.ts";
import { initialProjects, type ManagedProject, type ProjectStatus } from "./projects.ts";
import type { DnsFirewallCheck } from "./firewall-check.ts";
import {
  parseDnsZone,
  type DnsZoneFile,
  type DnsZoneSummary,
  type DnsZoneWarning,
  type ManagedDnsZoneName,
} from "./dns-zones.ts";
import type {
  DnsDelegation,
  DnsServiceCheck,
  DnsServiceStatus,
  DnsDsRecord,
} from "./dns-service.ts";
import type {
  ProjectDnsHistoryEntry,
  ProjectDnsPolicy,
  ProjectDnsStatus,
} from "./project-dns.ts";

export interface Inventory {
  addNode(input: NodeInput): ManagedNode;
  listNodes(): ManagedNode[];
  removeNode(host: string): boolean;
  setNodeRole(host: string, role: NodeRole): ManagedNode;
  assignControlPlane(host: string): ManagedNode;
  setDnsRole(host: string, role: DnsNodeRole): ManagedNode;
  updateNodeSystemInfo(host: string, info: Pick<NodeSystemInfo, "cpuCores" | "memoryMiB" | "diskUsedGiB" | "diskTotalGiB">, checkedAt: string): void;
  recordNodeSystemInfoError(host: string, error: string, checkedAt: string): void;
  updateNodePublicIpv4(host: string, ipv4: string, peerHost: string, checkedAt: string): void;
  recordNodePublicIpv4Error(host: string, error: string, checkedAt: string): void;
  saveDnsFirewallCheck(check: DnsFirewallCheck): void;
  listDnsFirewallChecks(): DnsFirewallCheck[];
  confirmNameserverGlue(role: "ns1" | "ns2", host: string, ipv4: string, confirmedAt: string): void;
  listNameserverGlueConfirmations(): NameserverGlueConfirmation[];
  saveDnsZoneFiles(zones: Array<Pick<DnsZoneFile, "zone" | "contents">>, importedAt: string): DnsZoneFile[];
  saveDnsZoneContents(zone: ManagedDnsZoneName, contents: string, importedAt: string): DnsZoneFile;
  reviewDnsZoneFile(zone: ManagedDnsZoneName, reviewedAt: string): DnsZoneFile;
  listDnsZoneFiles(): DnsZoneFile[];
  getDnsZoneFile(zone: ManagedDnsZoneName): DnsZoneFile | null;
  saveDnsServiceStatus(status: Omit<DnsServiceStatus, "updatedAt">): DnsServiceStatus;
  listDnsServiceStatuses(): DnsServiceStatus[];
  getDnsServiceStatus(host: string): DnsServiceStatus | null;
  clearDnsServiceStatus(host: string): void;
  getTsigSecret(name: string): string | null;
  saveTsigSecret(name: string, secret: string, createdAt: string): void;
  saveDnsServiceCheck(check: DnsServiceCheck): DnsServiceCheck;
  listDnsServiceChecks(): DnsServiceCheck[];
  getDnsServiceCheck(host: string): DnsServiceCheck | null;
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
  /** Somente leitura; usado pela sonda de readiness (/ready). */
  ping(): void;
  getProjectDnsPolicy(projectId: string): ProjectDnsPolicy & { forceRepublish: boolean };
  saveProjectDnsPolicy(policy: ProjectDnsPolicy): ProjectDnsPolicy & { forceRepublish: boolean };
  saveProjectDnsStatus(status: ProjectDnsStatus): ProjectDnsStatus;
  getProjectDnsStatus(projectId: string): ProjectDnsStatus | null;
  listProjectDnsStatuses(): ProjectDnsStatus[];
  saveProjectDnsHistory(projectId: string, entries: ProjectDnsHistoryEntry[]): void;
  listProjectDnsHistory(projectId: string): ProjectDnsHistoryEntry[];
  saveDnsDelegation(delegation: DnsDelegation): DnsDelegation;
  listDnsDelegations(): DnsDelegation[];
  getDnsDelegation(zone: ManagedDnsZoneName): DnsDelegation | null;
  listProjects(): ManagedProject[];
  getProject(id: string): ManagedProject | null;
  saveProject(project: ManagedProject): ManagedProject;
  removeProject(id: string): void;
  close(): void;
}

export interface NameserverGlueConfirmation {
  role: "ns1" | "ns2";
  host: string;
  ipv4: string;
  confirmedAt: string;
}

interface NodeRow {
  host: string;
  user: string;
  port: number;
  role: NodeRole;
  dns_role: DnsNodeRole;
  public_ipv4: string | null;
  public_ipv4_peer_host: string | null;
  public_ipv4_checked_at: string | null;
  public_ipv4_error: string | null;
  cpu_cores: number | null;
  memory_mib: number | null;
  disk_used_gib: number | null;
  disk_total_gib: number | null;
  system_info_checked_at: string | null;
  system_info_error: string | null;
  created_at: string;
  updated_at: string;
}

interface ProjectRow {
  id: string;
  hostname: string;
  name: string;
  kind: ManagedProject["kind"];
  description: string;
  status: ProjectStatus;
  repo_url: string;
  urls: string;
  branch: string;
  manifest_path: string;
  auth_mode: ManagedProject["authMode"];
  port: number;
  health_path: string;
  zone: string | null;
  created_at: string;
  updated_at: string;
}

export function createInventory(
  databasePath = getDefaultDatabasePath(),
): Inventory {
  const directory = dirname(databasePath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const database = new Database(databasePath, { create: true });
  chmodSync(databasePath, 0o600);
  // Durante um rolling update o pod novo e o antigo compartilham o SQLite por
  // alguns segundos. O timeout evita "database is locked" nessa janela sem
  // ativar WAL (o backup lê o arquivo do banco diretamente).
  database.exec("PRAGMA busy_timeout = 5000;");
  migrateLegacyNodeIdentity(database);
  database.exec(`
    CREATE TABLE IF NOT EXISTS nodes (
      host TEXT PRIMARY KEY,
      user TEXT NOT NULL,
      port INTEGER NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('control-plane', 'worker')),
      dns_role TEXT NOT NULL DEFAULT 'none' CHECK (dns_role IN ('none', 'ns1', 'ns2')),
      public_ipv4 TEXT,
      public_ipv4_peer_host TEXT,
      public_ipv4_checked_at TEXT,
      public_ipv4_error TEXT,
      cpu_cores INTEGER,
      memory_mib INTEGER,
      disk_used_gib INTEGER,
      disk_total_gib INTEGER,
      system_info_checked_at TEXT,
      system_info_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  migrateDnsNodeRole(database);
  migrateNodeSystemInfo(database);
  for (const [indexName, statement, duplicateMessage] of [
    [
      "one_control_plane",
      "CREATE UNIQUE INDEX IF NOT EXISTS one_control_plane ON nodes (role) WHERE role = 'control-plane'",
      "Mais de um nó está marcado como control plane no inventário.",
    ],
    [
      "one_ns1_node",
      "CREATE UNIQUE INDEX IF NOT EXISTS one_ns1_node ON nodes (dns_role) WHERE dns_role = 'ns1'",
      "Mais de um nó está marcado como NS1 no inventário.",
    ],
    [
      "one_ns2_node",
      "CREATE UNIQUE INDEX IF NOT EXISTS one_ns2_node ON nodes (dns_role) WHERE dns_role = 'ns2'",
      "Mais de um nó está marcado como NS2 no inventário.",
    ],
  ] as const) {
    try {
      database.exec(statement);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${duplicateMessage} O banco em ${databasePath} precisa ser corrigido antes de o app iniciar (índice ${indexName}: ${detail}). ` +
        "Abra o inventário com sqlite3 e deixe apenas um nó com esse papel; nenhuma alteração foi feita.",
      );
    }
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      hostname TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('identity', 'cluster-manager')),
      description TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('not-prepared', 'preparing', 'ready', 'failed')),
      urls TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  ensureColumns(database, "projects", [
    ["repo_url", "TEXT NOT NULL DEFAULT ''"],
    ["urls", "TEXT NOT NULL DEFAULT ''"],
    ["branch", "TEXT NOT NULL DEFAULT 'production'"],
    ["manifest_path", "TEXT NOT NULL DEFAULT ''"],
    ["auth_mode", "TEXT NOT NULL DEFAULT 'none'"],
    ["port", "INTEGER NOT NULL DEFAULT 80"],
    ["health_path", "TEXT NOT NULL DEFAULT '/'"],
    ["zone", "TEXT"],
  ]);
  migrateProjectsTable(database);
  database.exec(`
    CREATE TABLE IF NOT EXISTS dns_firewall_checks (
      source_host TEXT NOT NULL,
      target_host TEXT NOT NULL,
      target_address TEXT NOT NULL,
      udp53 INTEGER NOT NULL CHECK (udp53 IN (0, 1)),
      tcp53 INTEGER NOT NULL CHECK (tcp53 IN (0, 1)),
      checked_at TEXT NOT NULL,
      PRIMARY KEY (source_host, target_host)
    )
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS nameserver_glue_confirmations (
      dns_role TEXT PRIMARY KEY CHECK (dns_role IN ('ns1', 'ns2')),
      host TEXT NOT NULL,
      ipv4 TEXT NOT NULL,
      confirmed_at TEXT NOT NULL
    )
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS dns_zone_files (
      zone TEXT PRIMARY KEY CHECK (zone IN ('hoda5.com', 'teintinu.com')),
      contents TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      reviewed_at TEXT,
      warnings_json TEXT
    )
  `);
  ensureColumns(database, "dns_zone_files", [["reviewed_at", "TEXT"], ["warnings_json", "TEXT"]]);
  database.exec(`
    CREATE TABLE IF NOT EXISTS dns_service_status (
      host TEXT PRIMARY KEY,
      dns_role TEXT NOT NULL CHECK (dns_role IN ('ns1', 'ns2')),
      status TEXT NOT NULL CHECK (status IN ('pending', 'prepared', 'failed')),
      bind_version TEXT,
      zones_json TEXT NOT NULL,
      dnssec_json TEXT NOT NULL,
      ds_json TEXT NOT NULL,
      message TEXT,
      verified_at TEXT,
      updated_at TEXT NOT NULL
    )
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS dns_secrets (
      name TEXT PRIMARY KEY,
      secret TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS dns_service_checks (
      host TEXT PRIMARY KEY,
      dns_role TEXT NOT NULL CHECK (dns_role IN ('ns1', 'ns2')),
      installed INTEGER NOT NULL CHECK (installed IN (0, 1)),
      bind_version TEXT,
      service_active INTEGER NOT NULL CHECK (service_active IN (0, 1)),
      managed_config INTEGER NOT NULL CHECK (managed_config IN (0, 1)),
      zones_json TEXT NOT NULL,
      secondary_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (secondary_confirmed IN (0, 1)),
      dnssec_signed INTEGER NOT NULL DEFAULT 0 CHECK (dnssec_signed IN (0, 1)),
      ds_json TEXT NOT NULL,
      checked_at TEXT NOT NULL
    )
  `);
  ensureColumns(database, "dns_service_checks", [["secondary_confirmed", "INTEGER NOT NULL DEFAULT 0"]]);
  database.exec(`
    CREATE TABLE IF NOT EXISTS project_dns_policies (
      project_id TEXT PRIMARY KEY,
      allowed_hosts_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS project_dns_status (
      project_id TEXT PRIMARY KEY,
      zone TEXT NOT NULL CHECK (zone IN ('hoda5.com', 'teintinu.com')),
      record_name TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('in-sync', 'pending', 'orphan', 'error')),
      addresses_json TEXT NOT NULL,
      published_json TEXT NOT NULL,
      source TEXT NOT NULL,
      ingress_json TEXT,
      last_checked_at TEXT,
      last_published_at TEXT,
      detail TEXT NOT NULL
    )
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS project_dns_history (
      project_id TEXT PRIMARY KEY,
      entries_json TEXT NOT NULL
    )
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  database.exec(`
    CREATE TABLE IF NOT EXISTS dns_delegations (
      zone TEXT PRIMARY KEY CHECK (zone IN ('hoda5.com', 'teintinu.com')),
      nameservers_json TEXT NOT NULL,
      ds_json TEXT NOT NULL,
      confirmed_at TEXT NOT NULL,
      last_checked_at TEXT,
      last_check_validated INTEGER NOT NULL DEFAULT 0 CHECK (last_check_validated IN (0, 1)),
      last_check_detail TEXT
    )
  `);
  database.prepare("DELETE FROM projects WHERE id = ?").run("dns");
  const insertProject = database.prepare(`
    INSERT OR IGNORE INTO projects
      (id, hostname, name, kind, description, status, repo_url, urls, branch, manifest_path,
       auth_mode, port, health_path, zone, created_at, updated_at)
    VALUES ($id, $hostname, $name, $kind, $description, 'not-prepared', $repoUrl, $urls, $branch,
       $manifestPath, $authMode, $port, $healthPath, $zone, $now, $now)
  `);
  const now = new Date().toISOString();
  for (const project of initialProjects) {
    insertProject.run({
      $id: project.id,
      $hostname: project.hostname,
      $name: project.name,
      $kind: project.kind,
      $description: project.description,
      $repoUrl: project.repoUrl,
      $urls: (project.urls ?? []).join(";"),
      $branch: project.branch,
      $manifestPath: project.manifestPath,
      $authMode: project.authMode,
      $port: project.port,
      $healthPath: project.healthPath,
      $zone: project.zone,
      $now: now,
    });
  }
  // Projetos do sistema são geridos pelo app: nome, branch, porta e sondas
  // voltam ao padrão a cada boot. O repositório e as URLs públicas são
  // metadados de deploy informados pelo usuário e NÃO são zerados.
  const updateProjectMetadata = database.prepare(`
    UPDATE projects SET
      name = $name, description = $description, branch = $branch,
      manifest_path = $manifestPath, auth_mode = $authMode, port = $port,
      health_path = $healthPath, zone = $zone
    WHERE id = $id
  `);
  for (const project of initialProjects) {
    updateProjectMetadata.run({
      $id: project.id,
      $name: project.name,
      $description: project.description,
      $branch: project.branch,
      $manifestPath: project.manifestPath,
      $authMode: project.authMode,
      $port: project.port,
      $healthPath: project.healthPath,
      $zone: project.zone,
    });
  }
  const selectProjects = database.query<ProjectRow, []>(`
    SELECT id, hostname, name, kind, description, status, repo_url, urls, branch, manifest_path,
      auth_mode, port, health_path, zone, created_at, updated_at
    FROM projects ORDER BY id
  `);
  const selectProject = database.query<ProjectRow, [string]>(`
    SELECT id, hostname, name, kind, description, status, repo_url, urls, branch, manifest_path,
      auth_mode, port, health_path, zone, created_at, updated_at
    FROM projects WHERE id = ?
  `);
  const saveProjectStatement = database.prepare(`
    INSERT INTO projects
      (id, hostname, name, kind, description, status, repo_url, urls, branch, manifest_path,
       auth_mode, port, health_path, zone, created_at, updated_at)
    VALUES ($id, $hostname, $name, $kind, $description, $status, $repoUrl, $urls, $branch,
      $manifestPath, $authMode, $port, $healthPath, $zone, $createdAt, $updatedAt)
    ON CONFLICT(id) DO UPDATE SET
      hostname = excluded.hostname,
      name = excluded.name,
      description = excluded.description,
      repo_url = excluded.repo_url,
      urls = excluded.urls,
      branch = excluded.branch,
      manifest_path = excluded.manifest_path,
      auth_mode = excluded.auth_mode,
      port = excluded.port,
      health_path = excluded.health_path,
      zone = excluded.zone,
      updated_at = excluded.updated_at
  `);
  const removeProjectStatement = database.prepare("DELETE FROM projects WHERE id = ?");
  const saveDnsFirewallCheck = database.prepare(`
    INSERT INTO dns_firewall_checks
      (source_host, target_host, target_address, udp53, tcp53, checked_at)
    VALUES ($sourceHost, $targetHost, $targetAddress, $udp53, $tcp53, $checkedAt)
    ON CONFLICT(source_host, target_host) DO UPDATE SET
      target_address = excluded.target_address,
      udp53 = excluded.udp53,
      tcp53 = excluded.tcp53,
      checked_at = excluded.checked_at
  `);
  const selectDnsFirewallChecks = database.query<{
    source_host: string;
    target_host: string;
    target_address: string;
    udp53: number;
    tcp53: number;
    checked_at: string;
  }, []>(`
    SELECT source_host, target_host, target_address, udp53, tcp53, checked_at
    FROM dns_firewall_checks ORDER BY source_host, target_host
  `);
  const saveNameserverGlueConfirmation = database.prepare(`
    INSERT INTO nameserver_glue_confirmations (dns_role, host, ipv4, confirmed_at)
    VALUES ($role, $host, $ipv4, $confirmedAt)
    ON CONFLICT(dns_role) DO UPDATE SET
      host = excluded.host,
      ipv4 = excluded.ipv4,
      confirmed_at = excluded.confirmed_at
  `);
  const selectNameserverGlueConfirmations = database.query<{
    dns_role: "ns1" | "ns2";
    host: string;
    ipv4: string;
    confirmed_at: string;
  }, []>(`
    SELECT dns_role, host, ipv4, confirmed_at FROM nameserver_glue_confirmations
  `);
  const saveDnsZoneFile = database.prepare(`
    INSERT INTO dns_zone_files (zone, contents, imported_at, reviewed_at, warnings_json)
    VALUES ($zone, $contents, $importedAt, $reviewedAt, $warningsJson)
    ON CONFLICT(zone) DO UPDATE SET
      contents = excluded.contents,
      imported_at = excluded.imported_at,
      reviewed_at = excluded.reviewed_at,
      warnings_json = excluded.warnings_json
  `);
  const selectDnsZoneFileRows = database.query<{
    zone: ManagedDnsZoneName;
    contents: string;
    imported_at: string;
    reviewed_at: string | null;
    warnings_json: string | null;
  }, []>(`
    SELECT zone, contents, imported_at, reviewed_at, warnings_json
    FROM dns_zone_files ORDER BY zone
  `);
  const selectDnsZoneFileRow = database.query<{
    zone: ManagedDnsZoneName;
    contents: string;
    imported_at: string;
    reviewed_at: string | null;
    warnings_json: string | null;
  }, [ManagedDnsZoneName]>(`
    SELECT zone, contents, imported_at, reviewed_at, warnings_json
    FROM dns_zone_files WHERE zone = ?
  `);
  const reviewDnsZoneFileStatement = database.prepare(`
    UPDATE dns_zone_files SET reviewed_at = $reviewedAt WHERE zone = $zone
  `);
  const saveDnsZoneFilesTransaction = database.transaction((
    zones: Array<Pick<DnsZoneFile, "zone" | "contents">>,
    importedAt: string,
  ): void => {
    for (const zone of zones) {
      const previous = selectDnsZoneFileRow.get(zone.zone) ?? null;
      const parsed = parseDnsZone(zone.zone, zone.contents, {
        previousSerial: storedSerial(previous),
      });
      const sameContents = previous !== null &&
        previous.contents.replaceAll("\r\n", "\n") === parsed.contents;
      saveDnsZoneFile.run({
        $zone: zone.zone,
        $contents: parsed.contents,
        $importedAt: importedAt,
        $reviewedAt: sameContents ? previous.reviewed_at : null,
        $warningsJson: JSON.stringify(parsed.warnings),
      });
    }
  });
  const saveDnsZoneContentsTransaction = database.transaction((
    zone: ManagedDnsZoneName,
    contents: string,
    importedAt: string,
  ): void => {
    const previous = selectDnsZoneFileRow.get(zone);
    if (!previous) {
      throw new Error(`A zona ${zone} ainda não foi importada.`);
    }
    const parsed = parseDnsZone(zone, contents, { previousSerial: storedSerial(previous) });
    saveDnsZoneFile.run({
      $zone: zone,
      $contents: parsed.contents,
      $importedAt: importedAt,
      $reviewedAt: previous.reviewed_at,
      $warningsJson: JSON.stringify(parsed.warnings),
    });
  });

  const saveDnsServiceStatus = database.prepare(`
    INSERT INTO dns_service_status
      (host, dns_role, status, bind_version, zones_json, dnssec_json, ds_json, message, verified_at, updated_at)
    VALUES
      ($host, $role, $status, $bindVersion, $zonesJson, $dnssecJson, $dsJson, $message, $verifiedAt, $updatedAt)
    ON CONFLICT(host) DO UPDATE SET
      dns_role = excluded.dns_role,
      status = excluded.status,
      bind_version = excluded.bind_version,
      zones_json = excluded.zones_json,
      dnssec_json = excluded.dnssec_json,
      ds_json = excluded.ds_json,
      message = excluded.message,
      verified_at = excluded.verified_at,
      updated_at = excluded.updated_at
  `);
  const selectDnsServiceStatuses = database.query<{
    host: string;
    dns_role: "ns1" | "ns2";
    status: DnsServiceStatus["status"];
    bind_version: string | null;
    zones_json: string;
    dnssec_json: string;
    ds_json: string;
    message: string | null;
    verified_at: string | null;
    updated_at: string;
  }, []>(`
    SELECT host, dns_role, status, bind_version, zones_json, dnssec_json, ds_json,
      message, verified_at, updated_at
    FROM dns_service_status ORDER BY host
  `);
  const deleteDnsServiceStatus = database.prepare("DELETE FROM dns_service_status WHERE host = $host");
  const selectTsigSecret = database.query<{ secret: string }, [string]>(
    "SELECT secret FROM dns_secrets WHERE name = ?",
  );
  const saveTsigSecretStatement = database.prepare(`
    INSERT INTO dns_secrets (name, secret, created_at)
    VALUES ($name, $secret, $createdAt)
    ON CONFLICT(name) DO NOTHING
  `);
  const saveDnsServiceCheckStatement = database.prepare(`
    INSERT INTO dns_service_checks
      (host, dns_role, installed, bind_version, service_active, managed_config,
       zones_json, secondary_confirmed, dnssec_signed, ds_json, checked_at)
    VALUES
      ($host, $role, $installed, $bindVersion, $serviceActive, $managedConfig,
       $zonesJson, $secondaryConfirmed, $dnssecSigned, $dsJson, $checkedAt)
    ON CONFLICT(host) DO UPDATE SET
      dns_role = excluded.dns_role,
      installed = excluded.installed,
      bind_version = excluded.bind_version,
      service_active = excluded.service_active,
      managed_config = excluded.managed_config,
      zones_json = excluded.zones_json,
      secondary_confirmed = excluded.secondary_confirmed,
      dnssec_signed = excluded.dnssec_signed,
      ds_json = excluded.ds_json,
      checked_at = excluded.checked_at
  `);
  const selectDnsServiceChecks = database.query<{
    host: string;
    dns_role: "ns1" | "ns2";
    installed: number;
    bind_version: string | null;
    service_active: number;
    managed_config: number;
    zones_json: string;
    secondary_confirmed: number;
    dnssec_signed: number;
    ds_json: string;
    checked_at: string;
  }, []>(`
    SELECT host, dns_role, installed, bind_version, service_active, managed_config,
      zones_json, secondary_confirmed, dnssec_signed, ds_json, checked_at
    FROM dns_service_checks ORDER BY host
  `);
  const deleteDnsServiceCheck = database.prepare("DELETE FROM dns_service_checks WHERE host = $host");
  const selectProjectDnsPolicy = database.query<{
    project_id: string;
    allowed_hosts_json: string;
  }, [string]>("SELECT project_id, allowed_hosts_json FROM project_dns_policies WHERE project_id = ?");
  const saveProjectDnsPolicyStatement = database.prepare(`
    INSERT INTO project_dns_policies (project_id, allowed_hosts_json, updated_at)
    VALUES ($projectId, $hostsJson, $updatedAt)
    ON CONFLICT(project_id) DO UPDATE SET
      allowed_hosts_json = excluded.allowed_hosts_json,
      updated_at = excluded.updated_at
  `);
  const selectProjectDnsStatuses = database.query<{
    project_id: string;
    zone: ManagedDnsZoneName;
    record_name: string;
    state: ProjectDnsStatus["state"];
    addresses_json: string;
    published_json: string;
    source: ProjectDnsStatus["source"];
    ingress_json: string | null;
    last_checked_at: string | null;
    last_published_at: string | null;
    detail: string;
  }, []>(`
    SELECT project_id, zone, record_name, state, addresses_json, published_json,
      source, ingress_json, last_checked_at, last_published_at, detail
    FROM project_dns_status ORDER BY project_id
  `);
  const saveProjectDnsStatusStatement = database.prepare(`
    INSERT INTO project_dns_status
      (project_id, zone, record_name, state, addresses_json, published_json, source,
       ingress_json, last_checked_at, last_published_at, detail)
    VALUES
      ($projectId, $zone, $recordName, $state, $addressesJson, $publishedJson, $source,
       $ingressJson, $lastCheckedAt, $lastPublishedAt, $detail)
    ON CONFLICT(project_id) DO UPDATE SET
      zone = excluded.zone,
      record_name = excluded.record_name,
      state = excluded.state,
      addresses_json = excluded.addresses_json,
      published_json = excluded.published_json,
      source = excluded.source,
      ingress_json = excluded.ingress_json,
      last_checked_at = excluded.last_checked_at,
      last_published_at = excluded.last_published_at,
      detail = excluded.detail
  `);
  const selectProjectDnsHistory = database.query<{ entries_json: string }, [string]>(
    "SELECT entries_json FROM project_dns_history WHERE project_id = ?",
  );
  const saveProjectDnsHistoryStatement = database.prepare(`
    INSERT INTO project_dns_history (project_id, entries_json)
    VALUES ($projectId, $entriesJson)
    ON CONFLICT(project_id) DO UPDATE SET entries_json = excluded.entries_json
  `);
  const selectSetting = database.query<{ value: string }, [string]>(
    "SELECT value FROM app_settings WHERE key = ?",
  );
  const saveSetting = database.prepare(`
    INSERT INTO app_settings (key, value) VALUES ($key, $value)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const saveDnsDelegationStatement = database.prepare(`
    INSERT INTO dns_delegations
      (zone, nameservers_json, ds_json, confirmed_at, last_checked_at, last_check_validated, last_check_detail)
    VALUES
      ($zone, $nameserversJson, $dsJson, $confirmedAt, $lastCheckedAt, $lastCheckValidated, $lastCheckDetail)
    ON CONFLICT(zone) DO UPDATE SET
      nameservers_json = excluded.nameservers_json,
      ds_json = excluded.ds_json,
      confirmed_at = excluded.confirmed_at,
      last_checked_at = excluded.last_checked_at,
      last_check_validated = excluded.last_check_validated,
      last_check_detail = excluded.last_check_detail
  `);
  const selectDnsDelegations = database.query<{
    zone: ManagedDnsZoneName;
    nameservers_json: string;
    ds_json: string;
    confirmed_at: string;
    last_checked_at: string | null;
    last_check_validated: number;
    last_check_detail: string | null;
  }, []>(`
    SELECT zone, nameservers_json, ds_json, confirmed_at, last_checked_at,
      last_check_validated, last_check_detail
    FROM dns_delegations ORDER BY zone
  `);

  const insertNode = database.prepare(`
    INSERT INTO nodes (host, user, port, role, dns_role, created_at, updated_at)
    VALUES ($host, $user, $port, $role, 'none', $createdAt, $updatedAt)
  `);
  const selectNodes = database.query<NodeRow, []>(`
    SELECT host, user, port, role, dns_role, public_ipv4, public_ipv4_peer_host, public_ipv4_checked_at,
      public_ipv4_error, cpu_cores, memory_mib, disk_used_gib, disk_total_gib,
      system_info_checked_at, system_info_error, created_at, updated_at
    FROM nodes ORDER BY host
  `);
  const deleteNode = database.prepare("DELETE FROM nodes WHERE host = $host");
  const updateRole = database.prepare(`
    UPDATE nodes SET role = $role, updated_at = $updatedAt WHERE host = $host
  `);
  const selectNode = database.query<NodeRow, [string]>(`
    SELECT host, user, port, role, dns_role, public_ipv4, public_ipv4_peer_host, public_ipv4_checked_at,
      public_ipv4_error, cpu_cores, memory_mib, disk_used_gib, disk_total_gib,
      system_info_checked_at, system_info_error, created_at, updated_at
    FROM nodes WHERE host = ?
  `);
  const selectOtherControlPlane = database.query<{ host: string }, [string]>(`
    SELECT host FROM nodes WHERE role = 'control-plane' AND host != ? LIMIT 1
  `);
  const selectOtherDnsRole = database.query<{ host: string }, [DnsNodeRole, string]>(`
    SELECT host FROM nodes WHERE dns_role = ? AND host != ? LIMIT 1
  `);
  const updateDnsRole = database.prepare(`
    UPDATE nodes SET dns_role = $role, updated_at = $updatedAt WHERE host = $host
  `);
  const updateSystemInfo = database.prepare(`
    UPDATE nodes SET cpu_cores = $cpuCores, memory_mib = $memoryMiB,
      disk_used_gib = $diskUsedGiB, disk_total_gib = $diskTotalGiB,
      system_info_checked_at = $checkedAt, system_info_error = NULL,
      updated_at = $checkedAt
    WHERE host = $host
  `);
  const updateSystemInfoError = database.prepare(`
    UPDATE nodes SET system_info_checked_at = $checkedAt,
      system_info_error = $error, updated_at = $checkedAt
    WHERE host = $host
  `);
  const updatePublicIpv4 = database.prepare(`
    UPDATE nodes SET public_ipv4 = $ipv4, public_ipv4_peer_host = $peerHost,
      public_ipv4_checked_at = $checkedAt,
      public_ipv4_error = NULL, updated_at = $checkedAt
    WHERE host = $host
  `);
  const updatePublicIpv4Error = database.prepare(`
    UPDATE nodes SET public_ipv4_error = $error, updated_at = $checkedAt
    WHERE host = $host
  `);
  const assignControlPlaneTransaction = database.transaction((host: string) => {
    const target = selectNode.get(host);
    if (!target) {
      throw new Error(`Nó '${host}' não encontrado.`);
    }

    const now = new Date().toISOString();
    database
      .prepare(`
        UPDATE nodes SET role = 'worker', updated_at = $updatedAt
        WHERE role = 'control-plane' AND host != $host
      `)
      .run({ $host: host, $updatedAt: now });
    database
      .prepare(`
        UPDATE nodes SET role = 'control-plane', updated_at = $updatedAt
        WHERE host = $host
      `)
      .run({ $host: host, $updatedAt: now });

    const updatedNode = selectNode.get(host);
    if (!updatedNode) {
      throw new Error(`Nó '${host}' não encontrado após a alteração.`);
    }
    return mapRow(updatedNode);
  });

  function assertControlPlaneAvailable(host: string): void {
    const current = selectOtherControlPlane.get(host);
    if (current) {
      throw new Error(
        `O nó '${current.host}' já está marcado como control-plane. Rebaixe-o explicitamente antes de promover outro.`,
      );
    }
  }

  return {
    addNode(input) {
      const node = validateNodeInput(input);
      if (node.role === "control-plane") {
        assertControlPlaneAvailable(node.host);
      }
      const now = new Date().toISOString();
      insertNode.run({
        $host: node.host,
        $user: node.user,
        $port: node.port,
        $role: node.role,
        $createdAt: now,
        $updatedAt: now,
      });
      const savedNode = selectNode.get(node.host);
      if (!savedNode) {
        throw new Error(`O nó '${node.host}' não foi encontrado após o cadastro.`);
      }
      return mapRow(savedNode);
    },
    listNodes() {
      return selectNodes.all().map(mapRow);
    },
    removeNode(host) {
      const node = selectNode.get(host);
      const result = deleteNode.run({ $host: host });
      if (result.changes > 0) {
        deleteDnsServiceStatus.run({ $host: host });
        deleteDnsServiceCheck.run({ $host: host });
        database.prepare(`
          DELETE FROM dns_firewall_checks WHERE source_host = $host OR target_host = $host
        `).run({ $host: host });
      }
      if (result.changes > 0) {
        database.prepare(`
          DELETE FROM nameserver_glue_confirmations
          WHERE host = $host OR dns_role = $role
        `).run({
          $host: host,
          $role: node?.dns_role === "ns1" || node?.dns_role === "ns2" ? node.dns_role : "",
        });
      }
      return result.changes > 0;
    },
    setNodeRole(host, role) {
      if (role !== "worker" && role !== "control-plane") {
        throw new Error("A função deve ser 'worker' ou 'control-plane'.");
      }
      if (role === "control-plane") {
        assertControlPlaneAvailable(host);
      }

      const result = updateRole.run({
        $host: host,
        $role: role,
        $updatedAt: new Date().toISOString(),
      });
      if (result.changes === 0) {
        throw new Error(`Nó '${host}' não encontrado.`);
      }

      const updatedNode = selectNode.get(host);
      if (!updatedNode) {
        throw new Error(`Nó '${host}' não encontrado após a alteração.`);
      }
      return mapRow(updatedNode);
    },
    setDnsRole(host, role) {
      if (role !== "none" && role !== "ns1" && role !== "ns2") {
        throw new Error("A função DNS deve ser 'none', 'ns1' ou 'ns2'.");
      }
      if (role !== "none") {
        const assignedNode = selectOtherDnsRole.get(role, host);
        if (assignedNode) {
          throw new Error(`O papel ${role} já está atribuído ao nó '${assignedNode.host}'.`);
        }
      }

      const currentNode = selectNode.get(host);
      if (!currentNode) {
        throw new Error(`Nó '${host}' não encontrado.`);
      }
      const result = updateDnsRole.run({
        $host: host,
        $role: role,
        $updatedAt: new Date().toISOString(),
      });
      if (result.changes === 0) {
        throw new Error(`Nó '${host}' não encontrado.`);
      }
      if (currentNode.dns_role !== role) {
        database.prepare(`
          DELETE FROM nameserver_glue_confirmations
          WHERE dns_role = $role OR host = $host OR dns_role = $previousRole
        `).run({ $role: role, $host: host, $previousRole: currentNode.dns_role });
        deleteDnsServiceStatus.run({ $host: host });
      }
      const updatedNode = selectNode.get(host);
      if (!updatedNode) {
        throw new Error(`Nó '${host}' não encontrado após a alteração.`);
      }
      return mapRow(updatedNode);
    },
    updateNodeSystemInfo(host, info, checkedAt) {
      const result = updateSystemInfo.run({
        $host: host,
        $cpuCores: info.cpuCores,
        $memoryMiB: info.memoryMiB,
        $diskUsedGiB: info.diskUsedGiB,
        $diskTotalGiB: info.diskTotalGiB,
        $checkedAt: checkedAt,
      });
      if (result.changes === 0) throw new Error(`Nó '${host}' não encontrado.`);
    },
    recordNodeSystemInfoError(host, error, checkedAt) {
      const result = updateSystemInfoError.run({
        $host: host,
        $error: error.slice(0, 500),
        $checkedAt: checkedAt,
      });
      if (result.changes === 0) throw new Error(`Nó '${host}' não encontrado.`);
    },
    updateNodePublicIpv4(host, ipv4, peerHost, checkedAt) {
      database.prepare(`
        DELETE FROM nameserver_glue_confirmations
        WHERE host = $host AND ipv4 != $ipv4
      `).run({ $host: host, $ipv4: ipv4 });
      database.prepare(`
        DELETE FROM dns_firewall_checks
        WHERE (source_host = $host OR target_host = $host) AND target_address != $ipv4
      `).run({ $host: host, $ipv4: ipv4 });
      const result = updatePublicIpv4.run({
        $host: host,
        $ipv4: ipv4,
        $peerHost: peerHost,
        $checkedAt: checkedAt,
      });
      if (result.changes === 0) throw new Error(`Nó '${host}' não encontrado.`);
    },
    recordNodePublicIpv4Error(host, error, checkedAt) {
      const result = updatePublicIpv4Error.run({
        $host: host,
        $error: error.slice(0, 500),
        $checkedAt: checkedAt,
      });
      if (result.changes === 0) throw new Error(`Nó '${host}' não encontrado.`);
    },
    saveDnsFirewallCheck(check) {
      saveDnsFirewallCheck.run({
        $sourceHost: check.sourceHost,
        $targetHost: check.targetHost,
        $targetAddress: check.targetAddress,
        $udp53: Number(check.udp53),
        $tcp53: Number(check.tcp53),
        $checkedAt: check.checkedAt,
      });
    },
    listDnsFirewallChecks() {
      return selectDnsFirewallChecks.all().map((row) => ({
        sourceHost: row.source_host,
        targetHost: row.target_host,
        targetAddress: row.target_address,
        udp53: row.udp53 === 1,
        tcp53: row.tcp53 === 1,
        validated: row.udp53 === 1 && row.tcp53 === 1,
        checkedAt: row.checked_at,
      }));
    },
    confirmNameserverGlue(role, host, ipv4, confirmedAt) {
      const node = selectNode.get(host);
      if (!node || node.dns_role !== role || node.public_ipv4 !== ipv4) {
        throw new Error(`O nó atribuído como ${role} não corresponde ao IPv4 observado.`);
      }
      saveNameserverGlueConfirmation.run({
        $role: role,
        $host: host,
        $ipv4: ipv4,
        $confirmedAt: confirmedAt,
      });
    },
    listNameserverGlueConfirmations() {
      return selectNameserverGlueConfirmations.all().map((row) => ({
        role: row.dns_role,
        host: row.host,
        ipv4: row.ipv4,
        confirmedAt: row.confirmed_at,
      }));
    },
    saveDnsZoneFiles(zones, importedAt) {
      saveDnsZoneFilesTransaction(zones, importedAt);
      return zones
        .map((zone) => selectDnsZoneFileRow.get(zone.zone))
        .filter((row): row is NonNullable<typeof row> => row !== null)
        .map((row) => mapDnsZoneFileRow(row));
    },
    saveDnsZoneContents(zone, contents, importedAt) {
      saveDnsZoneContentsTransaction(zone, contents, importedAt);
      const row = selectDnsZoneFileRow.get(zone);
      if (!row) throw new Error(`A zona ${zone} não foi encontrada após a alteração.`);
      return mapDnsZoneFileRow(row);
    },
    reviewDnsZoneFile(zone, reviewedAt) {
      const target = selectDnsZoneFileRow.get(zone);
      if (!target) {
        throw new Error(`A zona ${zone} precisa ser importada antes de ser revisada.`);
      }
      reviewDnsZoneFileStatement.run({ $zone: zone, $reviewedAt: reviewedAt });
      const row = selectDnsZoneFileRow.get(zone);
      if (!row) throw new Error(`A zona ${zone} não foi encontrada após a revisão.`);
      return mapDnsZoneFileRow(row);
    },
    listDnsZoneFiles() {
      return selectDnsZoneFileRows.all().map(mapDnsZoneFileRow);
    },
    getDnsZoneFile(zone) {
      const row = selectDnsZoneFileRow.get(zone);
      return row ? mapDnsZoneFileRow(row) : null;
    },
    saveDnsServiceStatus(status) {
      const updatedAt = new Date().toISOString();
      saveDnsServiceStatus.run({
        $host: status.host,
        $role: status.role,
        $status: status.status,
        $bindVersion: status.bindVersion,
        $zonesJson: JSON.stringify(status.zones),
        $dnssecJson: JSON.stringify(status.dnssec),
        $dsJson: JSON.stringify(status.dsRecords),
        $message: status.message,
        $verifiedAt: status.verifiedAt,
        $updatedAt: updatedAt,
      });
      const saved = this.getDnsServiceStatus(status.host);
      if (!saved) throw new Error(`O estado do serviço DNS de ${status.host} não foi encontrado.`);
      return saved;
    },
    listDnsServiceStatuses() {
      return selectDnsServiceStatuses.all().map(mapDnsServiceStatusRow);
    },
    getDnsServiceStatus(host) {
      const row = selectDnsServiceStatuses.all().find((candidate) => candidate.host === host);
      return row ? mapDnsServiceStatusRow(row) : null;
    },
    clearDnsServiceStatus(host) {
      deleteDnsServiceStatus.run({ $host: host });
    },
    getTsigSecret(name) {
      return selectTsigSecret.get(name)?.secret ?? null;
    },
    saveTsigSecret(name, secret, createdAt) {
      saveTsigSecretStatement.run({ $name: name, $secret: secret, $createdAt: createdAt });
    },
    saveDnsServiceCheck(check) {
      saveDnsServiceCheckStatement.run({
        $host: check.host,
        $role: check.role,
        $installed: check.installed ? 1 : 0,
        $bindVersion: check.bindVersion,
        $serviceActive: check.serviceActive ? 1 : 0,
        $managedConfig: check.managedConfig ? 1 : 0,
        $zonesJson: JSON.stringify(check.zonesAnswered),
        $secondaryConfirmed: check.secondaryConfirmed ? 1 : 0,
        $dnssecSigned: check.dnssecSigned ? 1 : 0,
        $dsJson: JSON.stringify(check.dsRecords),
        $checkedAt: check.checkedAt,
      });
      const saved = this.getDnsServiceCheck(check.host);
      if (!saved) throw new Error(`A verificação de ${check.host} não foi encontrada após o registro.`);
      return saved;
    },
    listDnsServiceChecks() {
      return selectDnsServiceChecks.all().map((row) => ({
        host: row.host,
        role: row.dns_role,
        installed: row.installed === 1,
        bindVersion: row.bind_version,
        serviceActive: row.service_active === 1,
        managedConfig: row.managed_config === 1,
        zonesAnswered: parseJsonArray<ManagedDnsZoneName>(row.zones_json),
        secondaryConfirmed: row.secondary_confirmed === 1,
        dnssecSigned: row.dnssec_signed === 1,
        dsRecords: parseJsonArray<DnsDsRecord>(row.ds_json),
        checkedAt: row.checked_at,
      }));
    },
    getDnsServiceCheck(host) {
      const row = selectDnsServiceChecks.all().find((candidate) => candidate.host === host);
      if (!row) return null;
      return {
        host: row.host,
        role: row.dns_role,
        installed: row.installed === 1,
        bindVersion: row.bind_version,
        serviceActive: row.service_active === 1,
        managedConfig: row.managed_config === 1,
        zonesAnswered: parseJsonArray<ManagedDnsZoneName>(row.zones_json),
        secondaryConfirmed: row.secondary_confirmed === 1,
        dnssecSigned: row.dnssec_signed === 1,
        dsRecords: parseJsonArray<DnsDsRecord>(row.ds_json),
        checkedAt: row.checked_at,
      };
    },
    getProjectDnsPolicy(projectId) {
      const row = selectProjectDnsPolicy.get(projectId);
      return {
        projectId,
        allowedHosts: row ? parseJsonArray<string>(row.allowed_hosts_json) : [],
        forceRepublish: false,
      };
    },
    saveProjectDnsPolicy(policy) {
      saveProjectDnsPolicyStatement.run({
        $projectId: policy.projectId,
        $hostsJson: JSON.stringify(policy.allowedHosts),
        $updatedAt: new Date().toISOString(),
      });
      return this.getProjectDnsPolicy(policy.projectId);
    },
    saveProjectDnsStatus(status) {
      saveProjectDnsStatusStatement.run({
        $projectId: status.projectId,
        $zone: status.zone,
        $recordName: status.recordName,
        $state: status.state,
        $addressesJson: JSON.stringify(status.addresses),
        $publishedJson: JSON.stringify(status.publishedAddresses),
        $source: status.source,
        $ingressJson: status.ingress ? JSON.stringify(status.ingress) : null,
        $lastCheckedAt: status.lastCheckedAt,
        $lastPublishedAt: status.lastPublishedAt,
        $detail: status.detail,
      });
      const saved = this.getProjectDnsStatus(status.projectId);
      if (!saved) throw new Error(`O estado DNS do projeto ${status.projectId} não foi encontrado.`);
      return saved;
    },
    getProjectDnsStatus(projectId) {
      const row = selectProjectDnsStatuses.all().find((candidate) => candidate.project_id === projectId);
      if (!row) return null;
      return {
        projectId: row.project_id,
        zone: row.zone,
        recordName: row.record_name,
        state: row.state,
        addresses: parseJsonArray<string>(row.addresses_json),
        publishedAddresses: parseJsonArray<string>(row.published_json),
        source: row.source,
        ingress: row.ingress_json === null
          ? null
          : parseJsonObject<ProjectDnsStatus["ingress"]>(row.ingress_json, null),
        lastCheckedAt: row.last_checked_at,
        lastPublishedAt: row.last_published_at,
        detail: row.detail,
      };
    },
    listProjectDnsStatuses() {
      return selectProjectDnsStatuses.all().map((row) => ({
        projectId: row.project_id,
        zone: row.zone,
        recordName: row.record_name,
        state: row.state,
        addresses: parseJsonArray<string>(row.addresses_json),
        publishedAddresses: parseJsonArray<string>(row.published_json),
        source: row.source,
        ingress: row.ingress_json === null
          ? null
          : parseJsonObject<ProjectDnsStatus["ingress"]>(row.ingress_json, null),
        lastCheckedAt: row.last_checked_at,
        lastPublishedAt: row.last_published_at,
        detail: row.detail,
      }));
    },
    saveProjectDnsHistory(projectId, entries) {
      saveProjectDnsHistoryStatement.run({
        $projectId: projectId,
        $entriesJson: JSON.stringify(entries.slice(-20)),
      });
    },
    listProjectDnsHistory(projectId) {
      const row = selectProjectDnsHistory.get(projectId);
      return row ? parseJsonArray<ProjectDnsHistoryEntry>(row.entries_json) : [];
    },
    getSetting(key) {
      return selectSetting.get(key)?.value ?? null;
    },
    setSetting(key, value) {
      saveSetting.run({ $key: key, $value: value });
    },
    ping() {
      database.query("SELECT 1 AS ok").get();
    },
    saveDnsDelegation(delegation) {
      saveDnsDelegationStatement.run({
        $zone: delegation.zone,
        $nameserversJson: JSON.stringify(delegation.nameservers),
        $dsJson: JSON.stringify(delegation.ds),
        $confirmedAt: delegation.confirmedAt,
        $lastCheckedAt: delegation.lastCheckedAt,
        $lastCheckValidated: delegation.lastCheckValidated ? 1 : 0,
        $lastCheckDetail: delegation.lastCheckDetail,
      });
      const saved = this.getDnsDelegation(delegation.zone);
      if (!saved) throw new Error(`A delegação de ${delegation.zone} não foi encontrada após o salvamento.`);
      return saved;
    },
    listDnsDelegations() {
      return selectDnsDelegations.all().map((row) => ({
        zone: row.zone,
        nameservers: parseJsonArray<string>(row.nameservers_json),
        ds: parseJsonArray<DnsDsRecord>(row.ds_json),
        confirmedAt: row.confirmed_at,
        lastCheckedAt: row.last_checked_at,
        lastCheckValidated: row.last_check_validated === 1,
        lastCheckDetail: row.last_check_detail,
      }));
    },
    getDnsDelegation(zone) {
      return this.listDnsDelegations().find((delegation) => delegation.zone === zone) ?? null;
    },
    assignControlPlane(host) {
      return assignControlPlaneTransaction(host);
    },
    listProjects() {
      return selectProjects.all().map(mapProjectRow);
    },
    getProject(id) {
      const row = selectProject.get(id);
      return row ? mapProjectRow(row) : null;
    },
    saveProject(project) {
      saveProjectStatement.run({
        $id: project.id,
        $hostname: project.hostname,
        $name: project.name,
        $kind: project.kind,
        $description: project.description,
        $status: project.status,
        $repoUrl: project.repoUrl,
        $urls: (project.urls ?? []).join(";"),
        $branch: project.branch,
        $manifestPath: project.manifestPath,
        $authMode: project.authMode,
        $port: project.port,
        $healthPath: project.healthPath,
        $zone: project.zone,
        $createdAt: project.createdAt,
        $updatedAt: project.updatedAt,
      });
      return project;
    },
    removeProject(id) {
      removeProjectStatement.run(id);
    },
    close() {
      database.close();
    },
  };
}

export function getDefaultDatabasePath(): string {
  const stateRoot =
    process.env.XDG_STATE_HOME ??
    join(homedir(), process.platform === "darwin" ? "Library/Application Support" : ".local/state");
  return join(stateRoot, "kube-node-manager", "inventory.sqlite");
}

function mapRow(row: NodeRow): ManagedNode {
  return {
    host: row.host,
    user: row.user,
    port: row.port,
    role: row.role,
    dnsRole: row.dns_role,
    systemInfo: {
      publicIpv4: row.public_ipv4,
      publicIpv4PeerHost: row.public_ipv4_peer_host,
      publicIpv4CheckedAt: row.public_ipv4_checked_at,
      publicIpv4Error: row.public_ipv4_error,
      cpuCores: row.cpu_cores,
      memoryMiB: row.memory_mib,
      diskUsedGiB: row.disk_used_gib,
      diskTotalGiB: row.disk_total_gib,
      checkedAt: row.system_info_checked_at,
      error: row.system_info_error,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function migrateNodeSystemInfo(database: Database): void {
  const columns = new Set(
    database.query<{ name: string }, []>("PRAGMA table_info(nodes)").all().map(({ name }) => name),
  );
  const additions: Array<[string, string]> = [
    ["public_ipv4", "TEXT"],
    ["public_ipv4_peer_host", "TEXT"],
    ["public_ipv4_checked_at", "TEXT"],
    ["public_ipv4_error", "TEXT"],
    ["cpu_cores", "INTEGER"],
    ["memory_mib", "INTEGER"],
    ["disk_used_gib", "INTEGER"],
    ["disk_total_gib", "INTEGER"],
    ["system_info_checked_at", "TEXT"],
    ["system_info_error", "TEXT"],
  ];
  for (const [name, type] of additions) {
    if (!columns.has(name)) {
      database.exec(`ALTER TABLE nodes ADD COLUMN ${name} ${type}`);
    }
  }
}

function migrateDnsNodeRole(database: Database): void {
  const columns = database.query<{ name: string }, []>("PRAGMA table_info(nodes)").all();
  if (columns.some(({ name }) => name === "dns_role")) return;
  database.exec(`
    ALTER TABLE nodes
    ADD COLUMN dns_role TEXT NOT NULL DEFAULT 'none'
    CHECK (dns_role IN ('none', 'ns1', 'ns2'))
  `);
}

function mapProjectRow(row: ProjectRow): ManagedProject {
  return {
    id: row.id,
    hostname: row.hostname,
    name: row.name,
    kind: row.kind,
    description: row.description,
    status: row.status,
    repoUrl: row.repo_url,
    urls: row.urls ? row.urls.split(";").filter(Boolean) : [],
    branch: row.branch,
    manifestPath: row.manifest_path,
    authMode: row.auth_mode,
    port: row.port,
    healthPath: row.health_path,
    zone: row.zone,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function migrateLegacyNodeIdentity(database: Database): void {
  const columns = database.query<{ name: string }, []>("PRAGMA table_info(nodes)").all();
  if (!columns.some((column) => column.name === "name")) return;
  const hasDnsRole = columns.some((column) => column.name === "dns_role");
  const dnsRoleSelection = hasDnsRole ? "dns_role" : "'none'";

  const migrate = database.transaction(() => {
    database.exec(`
      CREATE TABLE nodes_without_duplicate_name (
        host TEXT PRIMARY KEY,
        user TEXT NOT NULL,
        port INTEGER NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('control-plane', 'worker')),
        dns_role TEXT NOT NULL DEFAULT 'none' CHECK (dns_role IN ('none', 'ns1', 'ns2')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    database.exec(`
      INSERT INTO nodes_without_duplicate_name
        (host, user, port, role, dns_role, created_at, updated_at)
      SELECT host, user, port, role, ${dnsRoleSelection}, created_at, updated_at FROM nodes
    `);
    database.exec("DROP TABLE nodes");
    database.exec("ALTER TABLE nodes_without_duplicate_name RENAME TO nodes");
  });
  migrate();
}

function mapDnsZoneFileRow(row: {
  zone: ManagedDnsZoneName;
  contents: string;
  imported_at: string;
  reviewed_at: string | null;
  warnings_json: string | null;
}): DnsZoneFile {
  const parsed = parseDnsZone(row.zone, row.contents);
  return {
    zone: row.zone,
    contents: row.contents,
    importedAt: row.imported_at,
    reviewedAt: row.reviewed_at,
    summary: parsed.summary,
    warnings: row.warnings_json === null
      ? parsed.warnings
      : parseJsonArray<DnsZoneWarning>(row.warnings_json, parsed.warnings),
  };
}

function storedSerial(row: { zone: ManagedDnsZoneName; contents: string } | null): number | undefined {
  if (!row) return undefined;
  try {
    return parseDnsZone(row.zone, row.contents).summary.soa.serial;
  } catch {
    return undefined;
  }
}

function mapDnsServiceStatusRow(row: {
  host: string;
  dns_role: "ns1" | "ns2";
  status: DnsServiceStatus["status"];
  bind_version: string | null;
  zones_json: string;
  dnssec_json: string;
  ds_json: string;
  message: string | null;
  verified_at: string | null;
  updated_at: string;
}): DnsServiceStatus {
  return {
    host: row.host,
    role: row.dns_role,
    status: row.status,
    bindVersion: row.bind_version,
    zones: parseJsonArray<ManagedDnsZoneName>(row.zones_json),
    dnssec: parseJsonObject<DnsServiceStatus["dnssec"]>(row.dnssec_json, { signed: false, keys: [] }),
    dsRecords: parseJsonArray<DnsDsRecord>(row.ds_json),
    message: row.message,
    verifiedAt: row.verified_at,
    updatedAt: row.updated_at,
  };
}

function parseJsonArray<T>(value: string | null, fallback: T[] = []): T[] {
  if (!value) return fallback;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed as T[] : fallback;
  } catch {
    return fallback;
  }
}

function parseJsonObject<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null ? parsed as T : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Libera o tipo "application" no catálogo (o CHECK antigo só aceitava os dois
 * projetos do sistema) e garante os campos do GitOps. Roda uma vez por banco.
 */
function migrateProjectsTable(database: Database): void {
  const definition = database
    .query<{ sql: string | null }, []>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'projects'",
    )
    .get()?.sql ?? "";
  if (definition.includes("'application'")) return;
  database.exec(`
    CREATE TABLE projects_migrated (
      id TEXT PRIMARY KEY,
      hostname TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('identity', 'cluster-manager', 'application')),
      description TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('not-prepared', 'preparing', 'ready', 'failed')),
      repo_url TEXT NOT NULL DEFAULT '',
      urls TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL DEFAULT 'production',
      manifest_path TEXT NOT NULL DEFAULT '',
      auth_mode TEXT NOT NULL DEFAULT 'none' CHECK (auth_mode IN ('none', 'optional', 'required')),
      port INTEGER NOT NULL DEFAULT 80,
      health_path TEXT NOT NULL DEFAULT '/',
      zone TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    INSERT INTO projects_migrated (
      id, hostname, name, kind, description, status, repo_url, urls, branch, manifest_path,
      auth_mode, port, health_path, zone, created_at, updated_at
    )
    SELECT id, hostname, name, kind, description, status,
      COALESCE(repo_url, ''), '', COALESCE(NULLIF(branch, ''), 'production'), COALESCE(manifest_path, ''),
      COALESCE(NULLIF(auth_mode, ''), 'none'), COALESCE(port, 80), COALESCE(NULLIF(health_path, ''), '/'),
      zone, created_at, updated_at
    FROM projects;
    DROP TABLE projects;
    ALTER TABLE projects_migrated RENAME TO projects;
  `);
}

function ensureColumns(database: Database, table: string, additions: Array<[string, string]>): void {
  const columns = new Set(
    database.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map(({ name }) => name),
  );
  for (const [name, type] of additions) {
    if (!columns.has(name)) {
      database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    }
  }
}
