import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type { ManagedNode } from "./node.ts";
import {
  managedDnsZones,
  managedNameservers,
  parseDnsZone,
  renderDnsZone,
  setSoaSerial,
  type DnsZoneFile,
  type ManagedDnsZoneName,
} from "./dns-zones.ts";
import { runRemoteScript, type RemoteRunner } from "./remote.ts";

export interface DnsDsRecord {
  zone: ManagedDnsZoneName;
  keyTag: number;
  algorithm: number;
  digestType: number;
  digest: string;
}

export interface DnsServiceStatus {
  host: string;
  role: "ns1" | "ns2";
  status: "pending" | "prepared" | "failed";
  bindVersion: string | null;
  zones: ManagedDnsZoneName[];
  dnssec: {
    signed: boolean;
    keys: Array<{ zone: ManagedDnsZoneName; type: string; state: string }>;
  };
  dsRecords: DnsDsRecord[];
  message: string | null;
  verifiedAt: string | null;
  updatedAt: string;
}

export interface DnsServiceCheck {
  host: string;
  role: "ns1" | "ns2";
  installed: boolean;
  bindVersion: string | null;
  serviceActive: boolean;
  managedConfig: boolean;
  zonesAnswered: ManagedDnsZoneName[];
  secondaryConfirmed: boolean;
  dnssecSigned: boolean;
  dsRecords: DnsDsRecord[];
  checkedAt: string;
  /** Linhas de diagnóstico somente leitura (permissões, estado DNSSEC, log recente). */
  diagnostics?: string[];
}

export interface DnsDelegation {
  zone: ManagedDnsZoneName;
  nameservers: string[];
  ds: DnsDsRecord[];
  confirmedAt: string;
  lastCheckedAt: string | null;
  lastCheckValidated: boolean;
  lastCheckDetail: string | null;
}

export interface DnsPreparationContext {
  role: "ns1" | "ns2";
  zoneFiles: DnsZoneFile[];
  primaryNode: ManagedNode;
  secondaryNode: ManagedNode;
  primaryAddress: string;
  secondaryAddress: string;
  transferSecret: string;
}

export interface DnsPreparationProgress {
  stepId?:
    | "zone-review"
    | "dns-precheck"
    | "dns-packages"
    | "dns-config"
    | "dns-zone-load"
    | "dns-dnssec"
    | "dns-verify";
  state?: "running" | "completed" | "skipped" | "failed";
  phase: string;
  message: string;
}

export interface DnsPreparationResult {
  status: DnsServiceStatus;
  message: string;
}

export interface DelegationProbe {
  zone: ManagedDnsZoneName;
  authoritativeNameservers: string[];
  publicNameservers: string[];
  publicDs: DnsDsRecord[];
  publicAddresses: string[];
  soaSerial: string | null;
  validated: boolean;
  detail: string;
}

export class DnsServiceError extends Error {
  code: string;
  recovery: string;
  status: number;

  constructor(code: string, message: string, recovery: string, status = 409) {
    super(message);
    this.name = "DnsServiceError";
    this.code = code;
    this.recovery = recovery;
    this.status = status;
  }
}

const installTimeoutMs = 10 * 60_000;
const defaultTimeoutMs = 30_000;
const checkTimeoutMs = 60_000;
const configTimeoutMs = 60_000;
const zoneLoadTimeoutMs = 180_000;
const dnssecTimeoutMs = 240_000;
const verifyTimeoutMs = 90_000;
export const dnsZoneDirectory = "/var/lib/bind";
const zoneDirectory = dnsZoneDirectory;
const configPath = "/etc/bind/named.conf.local";
const optionsPath = "/etc/bind/named.conf.options";
const tsigKeyName = "dns-transfer";
const minimumBindMajor = 9;
const minimumBindMinor = 16;

export function generateTransferSecret(): string {
  return randomBytes(32).toString("base64");
}

/** Valida o contexto antes de qualquer alteração remota; nenhuma etapa remota começa sem isto. */
export function assertDnsPreparationContext(context: DnsPreparationContext): void {
  if (context.role !== "ns1" && context.role !== "ns2") {
    throw new DnsServiceError(
      "DNS_ROLE_REQUIRED",
      "Este nó não está marcado como NS1 ou NS2.",
      "Atribua a flag DNS correspondente na tabela de nós antes de preparar o serviço autoritativo.",
    );
  }
  if (context.primaryNode.host === context.secondaryNode.host) {
    throw new DnsServiceError(
      "DNS_PEER_REQUIRED",
      "NS1 e NS2 precisam ser VPS diferentes para replicar as zonas.",
      "Atribua as duas flags DNS a nós distintos, com SSH e IPv4 público observados.",
    );
  }
  for (const zone of managedDnsZones) {
    const file = context.zoneFiles.find((candidate) => candidate.zone === zone);
    if (!file) {
      throw new DnsServiceError(
        "DNS_ZONE_NOT_IMPORTED",
        `A zona ${zone} ainda não foi importada no wizard.`,
        "Importe os dois arquivos de zona exportados do provedor atual antes de instalar o BIND9. O app não altera os VPS sem as zonas revisadas.",
      );
    }
    if (!file.reviewedAt) {
      throw new DnsServiceError(
        "DNS_ZONE_NOT_REVIEWED",
        `A zona ${zone} foi importada, mas ainda não foi revisada.`,
        "Revise os registros importados e confirme a revisão no wizard. A instalação do BIND9 fica bloqueada até as duas zonas estarem revisadas.",
      );
    }
    parseDnsZone(zone, file.contents);
  }
  for (const [label, address] of [
    ["NS1", context.primaryAddress],
    ["NS2", context.secondaryAddress],
  ] as const) {
    if (isIP(address) !== 4) {
      throw new DnsServiceError(
        "DNS_PUBLIC_IPV4_REQUIRED",
        `O IPv4 público observado do ${label} não está disponível.`,
        "Execute o diagnóstico do nó e confirme a detecção do IPv4 pelo peer antes de preparar o serviço autoritativo.",
      );
    }
  }
  if (context.transferSecret.length < 32 || /[^A-Za-z0-9+/=]/.test(context.transferSecret)) {
    throw new DnsServiceError(
      "DNS_TRANSFER_SECRET_INVALID",
      "O segredo de transferência de zona é inválido.",
      "Gere novamente o segredo interno do app e repita a preparação. O valor nunca é exibido.",
    );
  }
}

/**
 * Lê o serial em uso pelo BIND9 local (somente leitura). O serial do arquivo nunca pode
 * ser menor que o da zona já carregada, senão o named recusa a recarga e para de assinar.
 */
export async function readZoneSerials(
  node: ManagedNode,
  zones: ManagedDnsZoneName[],
  runRemote: RemoteRunner,
): Promise<Map<ManagedDnsZoneName, number>> {
  const script = `set -eu
if ! command -v dig >/dev/null 2>&1; then exit 0; fi
for zone in ${zones.join(" ")}; do
  serial="$(dig +short +time=2 +tries=1 @127.0.0.1 "$zone" SOA 2>/dev/null | awk 'NF >= 7 { print $3 }' | head -n 1)"
  if [ -n "$serial" ]; then printf 'ZONE_SERIAL_%s=%s\n' "$zone" "$serial"; fi
done`;
  const output = await runRemote(node, script, 20_000).catch(() => "");
  const serials = new Map<ManagedDnsZoneName, number>();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^ZONE_SERIAL_(\S+)=(\d+)$/);
    if (!match) continue;
    const zone = normalizeDnsName(match[1]!);
    if ((managedDnsZones as readonly string[]).includes(zone)) {
      serials.set(zone as ManagedDnsZoneName, Number(match[2]));
    }
  }
  return serials;
}

export async function prepareAuthoritativeDns(
  node: ManagedNode,
  context: DnsPreparationContext,
  onProgress: (progress: DnsPreparationProgress) => void = () => {},
  runRemote: RemoteRunner = runRemoteScript,
  options: { now?: () => Date } = {},
): Promise<DnsPreparationResult> {
  assertDnsPreparationContext(context);
  const now = options.now ?? (() => new Date());
  const baseZones = context.zoneFiles
    .filter((file) => managedDnsZones.includes(file.zone))
    .map((file) => ({
      zone: file.zone,
      contents: parseDnsZone(file.zone, file.contents).contents,
    }));
  // Negocia o serial com o servidor antes de reescrever as zonas (na primeira instalação
  // não há nada carregado, então o serial local é mantido).
  const remoteSerials = context.role === "ns1"
    ? await readZoneSerials(node, baseZones.map(({ zone }) => zone), runRemote)
    : new Map<ManagedDnsZoneName, number>();
  const zones = baseZones.map((zone) => {
    const parsed = parseDnsZone(zone.zone, zone.contents);
    const localSerial = parsed.summary.soa.serial;
    const remoteSerial = remoteSerials.get(zone.zone) ?? 0;
    const serial = remoteSerial >= localSerial ? remoteSerial + 1 : localSerial;
    return {
      zone: zone.zone,
      contents: renderDnsZone(
        zone.zone,
        setSoaSerial(zone.zone, parsed.records, serial),
        { defaultTtl: parsed.defaultTtl },
      ),
      serial,
    };
  });
  reportStep(onProgress, "zone-review", "skipped", "As duas zonas importadas foram revisadas e validadas localmente.");

  reportStep(onProgress, "dns-precheck", "running", "Verificando o estado atual do BIND9 e das zonas neste VPS.");
  let precheck: DnsServiceCheck;
  try {
    precheck = parseCheckOutput(node.host, context.role, await runRemote(node, buildCheckScript(context.role), checkTimeoutMs));
  } catch (error) {
    throw mapRemoteFailure(error, "verificação inicial do BIND9");
  }
  reportStep(
    onProgress,
    "dns-precheck",
    "completed",
    precheck.installed
      ? `${precheck.bindVersion ?? "BIND9"} já instalado${precheck.serviceActive ? " e ativo" : " (serviço parado)"}${precheck.managedConfig ? "; configuração do app presente" : "; configuração do app ainda não aplicada"}.`
      : "BIND9 não instalado neste VPS.",
  );

  reportStep(onProgress, "dns-packages", "running", "Verificando e instalando o BIND9 no VPS.");
  let bindVersion: string;
  try {
    bindVersion = parseBindVersion(await runRemote(node, buildPackageScript(), installTimeoutMs));
  } catch (error) {
    throw mapRemoteFailure(error, "instalação dos pacotes do BIND9");
  }
  reportStep(
    onProgress,
    "dns-packages",
    precheck.installed && precheck.bindVersion === bindVersion ? "skipped" : "completed",
    precheck.installed && precheck.bindVersion === bindVersion
      ? `${bindVersion} já estava instalado; nenhum pacote precisou ser alterado.`
      : `${bindVersion} disponível no VPS.`,
  );

  reportStep(onProgress, "dns-config", "running", "Escrevendo a configuração autoritativa e o segredo de transferência.");
  let configOutput: string;
  try {
    configOutput = await runRemote(
      node,
      buildConfigurationScript(context),
      configTimeoutMs,
    );
  } catch (error) {
    throw mapRemoteFailure(error, "configuração do BIND9");
  }
  if (!configOutput.includes("DNS_CONFIG_OK")) {
    const detail = configOutput
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "" && !line.startsWith("DNS_CONFIG_PROBLEM"))
      .slice(0, 2)
      .join(" ")
      .slice(0, 300);
    throw new DnsServiceError(
      "DNS_CONFIG_REJECTED",
      `O BIND9 rejeitou a configuração gerada${detail ? `: ${detail}` : "."}`,
      "Nenhuma zona foi publicada e o serviço não foi recarregado. Confira a versão do BIND9 (o app exige 9.16+) e repita a preparação.",
      422,
    );
  }
  reportStep(
    onProgress,
    "dns-config",
    "completed",
    configOutput.includes("DNS_FIREWALL_MANUAL")
      ? "Configuração validada. O firewalld está ativo: abra TCP/53 e UDP/53 manualmente (o app não altera firewalld)."
      : configOutput.includes("DNS_FIREWALL_OPENED")
        ? "Configuração validada e UFW liberando TCP/53 e UDP/53 para consultas e transferência entre os nameservers."
        : "Configuração validada. O UFW não está ativo; confirme as regras de 53 no firewall do provedor.",
  );

  reportStep(
    onProgress,
    "dns-zone-load",
    "running",
    context.role === "ns1"
      ? "Gravando as zonas importadas e recarregando o BIND9."
      : "Recarregando o BIND9 e solicitando a transferência das zonas assinadas.",
  );
  let zoneLoadOutput: string;
  try {
    zoneLoadOutput = await runRemote(node, buildZoneLoadScript(context, zones), zoneLoadTimeoutMs);
  } catch (error) {
    throw mapRemoteFailure(error, "carga das zonas");
  }
  if (zoneLoadOutput.includes("DNS_TRANSFER_PENDING")) {
    throw new DnsServiceError(
      "DNS_TRANSFER_PENDING",
      "O NS2 não recebeu as zonas do primário dentro do tempo de espera.",
      "Confirme que o NS1 está ativo, que o firewall permite TCP/53 do NS2 para o NS1 (e UDP/53 para notificações) e que o segredo TSIG é o mesmo nos dois lados. Rode o passo do NS1 primeiro e repita o do NS2; nenhuma delegação foi alterada.",
      425,
    );
  }
  if (!zoneLoadOutput.includes("ZONES_LOADED")) {
    throw new DnsServiceError(
      "DNS_ZONE_LOAD_FAILED",
      "O BIND9 não confirmou a carga das zonas.",
      "Confira o resultado de named-checkzone no VPS. O app não alterou a delegação DNS.",
      424,
    );
  }
  reportStep(
    onProgress,
    "dns-zone-load",
    "completed",
    `As duas zonas respondem no próprio servidor${context.role === "ns1" ? ` (serial ${zones.map(({ zone, serial }) => `${zone}=${serial}`).join(", ")})` : ""}.`,
  );

  const dnssec = { signed: false, keys: [] as DnsServiceStatus["dnssec"]["keys"] };
  const dsRecords: DnsDsRecord[] = [];
  if (context.role === "ns1") {
    reportStep(onProgress, "dns-dnssec", "running", "Aguardando a assinatura DNSSEC e extraindo os registros DS.");
    const dnssecOutput = await runRemote(
      node,
      buildDnssecScript(zones.map(({ zone }) => zone)),
      dnssecTimeoutMs,
    ).catch((error: unknown) => {
      throw mapRemoteFailure(error, "assinatura DNSSEC");
    });
    const parsedDnssec = parseDnssecOutput(dnssecOutput);
    dnssec.signed = parsedDnssec.signed;
    dnssec.keys = parsedDnssec.keys;
    dsRecords.push(...parsedDnssec.ds);
    if (!parsedDnssec.signed || parsedDnssec.ds.length === 0) {
      throw new DnsServiceError(
        "DNS_DNSSEC_PENDING",
        "O BIND9 carregou as zonas, mas a assinatura DNSSEC ainda não produziu registros DS.",
        "Aguarde alguns instantes e verifique novamente pelo wizard. Se persistir, confira `rndc dnssec -status` e os arquivos de chave em /var/cache/bind no VPS. Nenhuma alteração foi feita no registrador.",
        425,
      );
    }
    reportStep(
      onProgress,
      "dns-dnssec",
      "completed",
      `Zonas assinadas e ${dsRecords.length} registros DS extraídos para publicação no registrador.`,
    );
  } else {
    reportStep(
      onProgress,
      "dns-dnssec",
      "skipped",
      "NS2 recebe as zonas já assinadas por transferência; não gera chaves próprias.",
    );
  }

  reportStep(onProgress, "dns-verify", "running", "Verificando respostas autoritativas em UDP/53 e TCP/53.");
  let verifyOutput: string;
  try {
    verifyOutput = await runRemote(node, buildVerifyScript(context, zones.map(({ zone }) => zone)), verifyTimeoutMs);
  } catch (error) {
    throw mapRemoteFailure(error, "verificação do serviço autoritativo");
  }
  const verified = parseVerifyOutput(verifyOutput);
  if (!verified.every((entry) => entry.udp && entry.tcp)) {
    throw new DnsServiceError(
      "DNS_SERVICE_VERIFY_FAILED",
      "O serviço autoritativo não respondeu em UDP/53 e TCP/53 para as duas zonas.",
      "Confira o firewall local, o `systemctl status named` e os logs do BIND9. O app não alterou a delegação DNS.",
      502,
    );
  }
  reportStep(onProgress, "dns-verify", "completed", "Serviço autoritativo respondeu em UDP/53 e TCP/53.");

  const zonesServed = zones.map(({ zone }) => zone);
  return {
    status: {
      host: node.host,
      role: context.role,
      status: "prepared",
      bindVersion,
      zones: zonesServed,
      dnssec,
      dsRecords,
      message:
        context.role === "ns1"
          ? `NS1 preparado como primário de ${zonesServed.join(" e ")}, com DNSSEC ativo e transferência autenticada para ${context.secondaryNode.host}.`
          : `NS2 preparado como secundário autenticado de ${zonesServed.join(" e ")} a partir de ${context.primaryNode.host}.`,
      verifiedAt: now().toISOString(),
      updatedAt: now().toISOString(),
    },
    message:
      context.role === "ns1"
        ? `BIND9 configurado em ${node.host} como primário com DNSSEC. Publique os registros DS no registrador e libere TCP/53 e UDP/53 no firewall do provedor antes de alterar a delegação.`
        : `BIND9 configurado em ${node.host} como secundário. A cópia autoritativa é sincronizada a partir de ${context.primaryNode.host}; confirme TCP/53 e UDP/53 no firewall do provedor.`,
  };
}

/** Inspeção somente leitura: nada é instalado, gravado ou recarregado. */
export async function checkDnsService(
  node: ManagedNode,
  role: "ns1" | "ns2",
  options: { runRemote?: RemoteRunner; now?: () => Date } = {},
): Promise<DnsServiceCheck> {
  if (node.dnsRole !== role) {
    throw new DnsServiceError(
      "DNS_ROLE_MISMATCH",
      `O nó ${node.host} não está marcado como ${role.toUpperCase()} no inventário.`,
      "Atualize a flag DNS do nó e verifique novamente.",
    );
  }
  const runRemote = options.runRemote ?? runRemoteScript;
  const now = options.now ?? (() => new Date());
  let output: string;
  try {
    output = await runRemote(node, buildCheckScript(role), verifyTimeoutMs);
  } catch (error) {
    throw mapRemoteFailure(error, "verificação do BIND9");
  }
  return parseCheckOutput(node.host, role, output, now);
}

export function chooseDnsContext(
  node: ManagedNode,
  nodes: ManagedNode[],
  zoneFiles: DnsZoneFile[],
  transferSecret: string,
): DnsPreparationContext {
  if (node.dnsRole !== "ns1" && node.dnsRole !== "ns2") {
    throw new DnsServiceError(
      "DNS_ROLE_REQUIRED",
      "Este nó não está marcado como NS1 ou NS2.",
      "Atribua a flag DNS correspondente na tabela de nós antes de preparar o serviço autoritativo.",
    );
  }
  const peerRole = node.dnsRole === "ns1" ? "ns2" : "ns1";
  const peer = nodes.find((candidate) => candidate.dnsRole === peerRole);
  if (!peer) {
    throw new DnsServiceError(
      "DNS_PEER_REQUIRED",
      `O nó ${peerRole.toUpperCase()} ainda não foi atribuído no inventário.`,
      "Atribua as duas flags DNS a VPS diferentes antes de preparar o serviço autoritativo.",
    );
  }
  const primaryNode = node.dnsRole === "ns1" ? node : peer;
  const secondaryNode = node.dnsRole === "ns2" ? node : peer;
  return {
    role: node.dnsRole,
    zoneFiles,
    primaryNode,
    secondaryNode,
    primaryAddress: primaryNode.systemInfo?.publicIpv4 ?? "",
    secondaryAddress: secondaryNode.systemInfo?.publicIpv4 ?? "",
    transferSecret,
  };
}

/** Executa uma sonda somente leitura de delegação/DNSSEC a partir de um nó com acesso externo. */
export async function probeDelegation(
  node: ManagedNode,
  options: {
    primaryAddress: string;
    expectedSecondaryAddress?: string;
    resolver?: string;
    runRemote?: RemoteRunner;
  },
): Promise<DelegationProbe[]> {
  if (isIP(options.primaryAddress) !== 4) {
    throw new DnsServiceError(
      "DNS_PRIMARY_ADDRESS_REQUIRED",
      "O IPv4 público do NS1 ainda não foi observado.",
      "Execute o diagnóstico dos nós e confirme o IPv4 do NS1 antes de validar a delegação pública.",
    );
  }
  const resolver = options.resolver ?? "1.1.1.1";
  if (isIP(resolver) !== 4) {
    throw new DnsServiceError("DNS_RESOLVER_INVALID", "O resolvedor público usado na validação é inválido.", "Use um resolvedor IPv4 público, como 1.1.1.1.", 400);
  }
  const runRemote = options.runRemote ?? runRemoteScript;
  const output = await runRemote(node, buildDelegationProbeScript(options.primaryAddress, resolver), defaultTimeoutMs);
  return parseDelegationProbe(output);
}

export interface DnsPreparationScripts {
  packages: string;
  config: string;
  zoneLoad: string;
  dnssec: string;
  verify: string;
}

/** Expõe os scripts gerados para verificação em ambiente descartável (nunca em produção). */
export function buildDnsPreparationScripts(context: DnsPreparationContext): DnsPreparationScripts {
  assertDnsPreparationContext(context);
  const zones = context.zoneFiles.map((file) => ({
    zone: file.zone,
    contents: parseDnsZone(file.zone, file.contents).contents,
  }));
  return {
    packages: buildPackageScript(),
    config: buildConfigurationScript(context),
    zoneLoad: buildZoneLoadScript(context, zones),
    dnssec: buildDnssecScript(zones.map(({ zone }) => zone)),
    verify: buildVerifyScript(context, zones.map(({ zone }) => zone)),
  };
}

function buildDelegationProbeScript(primaryAddress: string, resolver: string): string {
  const zones = managedDnsZones.join(" ");
  return `set -eu
if ! command -v dig >/dev/null 2>&1; then echo "DNS_TOOLS_MISSING"; exit 0; fi
RESOLVER='${resolver}'
AUTHORITATIVE='${primaryAddress}'
for zone in ${zones}; do
  ns_public="$(dig +short +time=3 +tries=2 @"$RESOLVER" NS "$zone" 2>/dev/null | sort -u | paste -sd ';' -)"
  ns_authoritative="$(dig +short +time=3 +tries=2 @"$AUTHORITATIVE" NS "$zone" 2>/dev/null | sort -u | paste -sd ';' -)"
  ds_public="$(dig +short +time=3 +tries=2 @"$RESOLVER" DS "$zone" 2>/dev/null | sort -u | paste -sd ';' -)"
  soa_serial="$(dig +short +time=3 +tries=2 @"$AUTHORITATIVE" SOA "$zone" 2>/dev/null | awk 'NF >= 7 { print $3 }' | head -n 1)"
  addresses_public="$(dig +short +time=3 +tries=2 @"$RESOLVER" "$zone" A 2>/dev/null | sort -u | paste -sd ';' -)"
  net_addresses="$(dig +short +time=3 +tries=2 @"$RESOLVER" A "net.$zone" 2>/dev/null | sort -u | paste -sd ';' -)"
  printf 'ZONE_NS_PUBLIC_%s=%s\\n' "$zone" "\${ns_public:-none}"
  printf 'ZONE_NS_AUTH_%s=%s\\n' "$zone" "\${ns_authoritative:-none}"
  printf 'ZONE_DS_PUBLIC_%s=%s\\n' "$zone" "\${ds_public:-none}"
  printf 'ZONE_SOA_SERIAL_%s=%s\\n' "$zone" "\${soa_serial:-none}"
  printf 'ZONE_A_PUBLIC_%s=%s\\n' "$zone" "\${addresses_public:-none}"
  printf 'ZONE_NET_A_%s=%s\\n' "$zone" "\${net_addresses:-none}"
done`;
}

function parseDelegationProbe(output: string): DelegationProbe[] {
  if (output.includes("DNS_TOOLS_MISSING")) {
    throw new DnsServiceError(
      "DNS_TOOLS_MISSING",
      "O nó de validação não tem o comando dig instalado.",
      "Instale o pacote bind9-dnsutils (ou dnsutils) no VPS de origem e tente novamente.",
      424,
    );
  }
  const values = new Map<string, string>();
  for (const line of output.trim().split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    values.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  const list = (value: string | undefined): string[] =>
    !value || value === "none" ? [] : value.split(";").map((entry) => entry.trim()).filter(Boolean);
  return managedDnsZones.map((zone) => {
    const publicNameservers = list(values.get(`ZONE_NS_PUBLIC_${zone}`)).map(normalizeDnsName);
    const authoritativeNameservers = list(values.get(`ZONE_NS_AUTH_${zone}`)).map(normalizeDnsName);
    const publicDs = list(values.get(`ZONE_DS_PUBLIC_${zone}`)).map((entry) => parseDsLine(zone, entry));
    const publicAddresses = list(values.get(`ZONE_A_PUBLIC_${zone}`));
    const netAddresses = list(values.get(`ZONE_NET_A_${zone}`));
    const soaSerial = values.get(`ZONE_SOA_SERIAL_${zone}`);
    const expected = [...managedNameservers].sort();
    const nameserversMatch = sameSet(publicNameservers, expected);
    const dsPresent = publicDs.length > 0;
    const validated = nameserversMatch && dsPresent;
    const detail = [
      nameserversMatch
        ? "A delegação pública aponta para ns1.hoda5.com e ns2.hoda5.com."
        : `A delegação pública de ${zone} não aponta apenas para ns1.hoda5.com e ns2.hoda5.com${publicNameservers.length > 0 ? ` (encontrado: ${publicNameservers.join(", ")})` : " (nenhum NS público respondeu)"}.`,
      dsPresent
        ? "A cadeia pública já publica registros DS."
        : "Nenhum registro DS público foi encontrado; o DNSSEC ainda não está delegado.",
      authoritativeNameservers.length > 0
        ? "O primário respondeu autoritativamente."
        : "O primário não respondeu autoritativamente nesta sonda.",
      netAddresses.length > 0
        ? `net.${zone} resolve publicamente para ${netAddresses.join(", ")}.`
        : `net.${zone} não resolve publicamente.`,
      soaSerial && soaSerial !== "none" ? `Serial do SOA no primário: ${soaSerial}.` : "",
      publicAddresses.length > 0 ? `Apex ${zone} resolve para ${publicAddresses.join(", ")}.` : "",
    ].filter(Boolean).join(" ");
    return {
      zone,
      authoritativeNameservers,
      publicNameservers,
      publicDs,
      publicAddresses,
      soaSerial: soaSerial === "none" ? null : soaSerial ?? null,
      validated,
      detail,
    };
  });
}

function parseDsLine(zone: ManagedDnsZoneName, value: string): DnsDsRecord {
  const fields = value
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) =>
      token !== "" && token !== "(" && token !== ")" &&
      token.toUpperCase() !== "IN" && token.toUpperCase() !== "DS");
  if (fields.length < 4) {
    throw new DnsServiceError(
      "DNS_DS_INVALID",
      `A resposta pública de DS de ${zone} não pôde ser interpretada.`,
      "Repita a validação. Se persistir, confirme os DS publicados no registrador.",
      502,
    );
  }
  const [keyTag, algorithm, digestType] = fields as [string, string, string, ...string[]];
  return {
    zone,
    keyTag: Number(keyTag),
    algorithm: Number(algorithm),
    digestType: Number(digestType),
    // O dig divide campos longos (digest) em blocos separados por espaço.
    digest: fields.slice(3).join("").toUpperCase(),
  };
}

function buildCheckScript(role: "ns1" | "ns2"): string {
  return `set -eu
installed=no
bind_version=""
if command -v named >/dev/null 2>&1; then
  installed=yes
  bind_version="$(named -v 2>/dev/null | head -n 1)"
fi
service_active=no
if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet named 2>/dev/null; then service_active=yes; fi
managed_config=no
if [ -f ${configPath} ] && grep -q 'dns-transfer' ${configPath} 2>/dev/null; then managed_config=yes; fi
printf 'BIND_INSTALLED=%s\n' "$installed"
printf 'BIND_VERSION=%s\n' "$bind_version"
printf 'SERVICE_ACTIVE=%s\n' "$service_active"
printf 'MANAGED_CONFIG=%s\n' "$managed_config"
if [ "$installed" = yes ] && command -v dig >/dev/null 2>&1; then
  for zone in ${managedDnsZones.join(" ")}; do
    answered=no
    signed=no
    if [ -n "$(dig +short +time=2 +tries=1 @127.0.0.1 "$zone" SOA 2>/dev/null)" ]; then answered=yes; fi
    if dig +dnssec +time=2 +tries=1 @127.0.0.1 "$zone" SOA 2>/dev/null | grep -q 'RRSIG'; then signed=yes; fi
    printf 'ZONE_ANSWER_%s=%s\n' "$zone" "$answered"
    printf 'ZONE_SIGNED_%s=%s\n' "$zone" "$signed"
  done
  for keyfile in /var/cache/bind/K*.*.key; do
    [ -f "$keyfile" ] || continue
    if grep -Eq 'DNSKEY[[:space:]]+257|flags = 257' "$keyfile"; then
      dnssec-dsfromkey -2 "$keyfile" 2>/dev/null || true
    fi
  done
fi
secondary_confirmed=no
if [ "$service_active" = yes ] && command -v rndc >/dev/null 2>&1; then
  for zone in ${managedDnsZones.join(" ")}; do
    if rndc zonestatus "$zone" 2>/dev/null | grep -q 'type: secondary'; then secondary_confirmed=yes; fi
  done
fi
printf 'SECONDARY_CONFIRMED=%s\n' "$secondary_confirmed"
if [ "$installed" = yes ]; then
  printf 'DIAG_DIR=%s\n' "$(ls -ld ${zoneDirectory} 2>/dev/null | awk '{ print $1 " " $3 ":" $4 }')"
  printf 'DIAG_FILES=%s\n' "$(ls -l ${zoneDirectory} 2>/dev/null | awk 'NR > 1 { print $1 " " $3 ":" $4 " " $9 }' | paste -sd ';' - | cut -c 1-400)"
  printf 'DIAG_POLICY=%s\n' "$(grep -c 'dnssec-policy' ${configPath} 2>/dev/null || echo 0)"
  printf 'DIAG_DNSSEC=%s\n' "$(rndc dnssec -status '${managedDnsZones[0]}' 2>&1 | head -n 8 | paste -sd '|' - | cut -c 1-600)"
  printf 'DIAG_LOG=%s\n' "$(journalctl -u named -n 40 --no-pager 2>/dev/null | grep -iE 'dnssec|sign|journal|permission|error' | tail -n 5 | paste -sd '|' - | cut -c 1-700)"
  printf 'DIAG_APPARMOR=%s\n' "$(if [ -d /sys/kernel/security/apparmor ]; then grep -c . /sys/kernel/security/apparmor/profiles 2>/dev/null | sed 's/^/profiles=/'; else echo "disabled"; fi)"
  printf 'DIAG_ZONESTATUS=%s\n' "$(rndc zonestatus '${managedDnsZones[0]}' 2>&1 | head -n 12 | paste -sd '|' - | cut -c 1-600)"
  printf 'DIAG_BIND_FILES=%s\n' "$(ls -l /var/cache/bind 2>/dev/null | awk 'NR > 1 { print $1 " " $3 ":" $4 " " $9 }' | paste -sd ';' - | cut -c 1-500)"
fi
echo "DNS_CHECK_DONE"`;
}

function parseCheckOutput(
  host: string,
  role: "ns1" | "ns2",
  output: string,
  now: () => Date = () => new Date(),
): DnsServiceCheck {
  if (!output.includes("DNS_CHECK_DONE")) {
    throw new DnsServiceError(
      "DNS_CHECK_FAILED",
      "A verificação do BIND9 não retornou um resultado completo.",
      "Tente novamente. A verificação é somente leitura e não altera o servidor.",
      502,
    );
  }
  const values = new Map<string, string>();
  for (const line of output.trim().split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    values.set(line.slice(0, separator), line.slice(separator + 1).trim());
  }
  const zonesAnswered = managedDnsZones.filter((zone) => values.get(`ZONE_ANSWER_${zone}`) === "yes");
  const dnssecSigned = managedDnsZones.every((zone) => values.get(`ZONE_SIGNED_${zone}`) === "yes") &&
    managedDnsZones.some((zone) => values.get(`ZONE_ANSWER_${zone}`) === "yes");
  const dsRecords: DnsDsRecord[] = [];
  for (const line of output.trim().split(/\r?\n/)) {
    const match = line.match(/^(\S+)\.?\s+IN\s+DS\s+(\d+)\s+(\d+)\s+(\d+)\s+([0-9A-Fa-f]+)$/);
    if (!match) continue;
    const zone = normalizeDnsName(match[1]!);
    if (!(managedDnsZones as readonly string[]).includes(zone)) continue;
    dsRecords.push({
      zone: zone as ManagedDnsZoneName,
      keyTag: Number(match[2]),
      algorithm: Number(match[3]),
      digestType: Number(match[4]),
      digest: match[5]!.toUpperCase(),
    });
  }
  const versionMatch = (values.get("BIND_VERSION") ?? "").match(/BIND\s+(\d+\.\d+\.\d+)/i);
  const diagnostics = [...values.entries()]
    .filter(([key]) => key.startsWith("DIAG_"))
    .map(([key, value]) => `${key}: ${value}`);
  return {
    host,
    role,
    installed: values.get("BIND_INSTALLED") === "yes",
    bindVersion: versionMatch ? `BIND ${versionMatch[1]}` : null,
    serviceActive: values.get("SERVICE_ACTIVE") === "yes",
    managedConfig: values.get("MANAGED_CONFIG") === "yes",
    zonesAnswered,
    secondaryConfirmed: values.get("SECONDARY_CONFIRMED") === "yes",
    dnssecSigned,
    dsRecords,
    checkedAt: now().toISOString(),
    diagnostics,
  };
}

function buildPackageScript(): string {
  return `set -eu
if ! command -v apt-get >/dev/null 2>&1; then echo "DNS_PACKAGES_UNSUPPORTED"; exit 0; fi
if ! command -v named >/dev/null 2>&1 || ! command -v dig >/dev/null 2>&1 || ! command -v dnssec-dsfromkey >/dev/null 2>&1; then
  DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null 2>&1 || true
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends bind9 bind9-utils bind9-dnsutils >/dev/null 2>&1 || {
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends bind9 dnsutils bind9utils >/dev/null 2>&1 || {
      echo "DNS_PACKAGES_UNSUPPORTED"
      exit 0
    }
  }
fi
for required in named dig dnssec-dsfromkey named-checkzone named-checkconf; do
  if ! command -v "$required" >/dev/null 2>&1; then echo "DNS_TOOLS_MISSING=$required"; exit 0; fi
done
named -v 2>/dev/null | head -n 1`;
}

function buildConfigurationScript(context: DnsPreparationContext): string {
  const primary = context.role === "ns1";
  const zoneBlocks = managedDnsZones.map((zone) => {
    const file = `${zoneDirectory}/db.${zone}`;
    if (primary) {
      return `zone "${zone}" {
  type primary;
  file "${file}";
  allow-transfer { key "${tsigKeyName}"; };
  also-notify { ${context.secondaryAddress}; };
  notify explicit;
  dnssec-policy default;
  inline-signing yes;
};`;
    }
    return `zone "${zone}" {
  type secondary;
  primaries { ${context.primaryAddress} key "${tsigKeyName}"; };
  file "/var/cache/bind/db.${zone}.secondary";
  allow-notify { key "${tsigKeyName}"; };
  notify no;
};`;
  }).join("\n\n");

  return `set -eu
if ! command -v named >/dev/null 2>&1; then echo "DNS_PACKAGES_MISSING"; exit 0; fi
if getent group bind >/dev/null 2>&1; then BIND_GROUP=bind; else BIND_GROUP=root; fi
# /var/lib/bind é o diretório gravável previsto pelo perfil AppArmor do Ubuntu/Debian.
install -d -m 0775 ${zoneDirectory}
chown "$BIND_GROUP":"$BIND_GROUP" ${zoneDirectory} 2>/dev/null || chown root:"$BIND_GROUP" ${zoneDirectory}
chmod 0775 ${zoneDirectory}
install -d -m 0775 /var/cache/bind
chown "$BIND_GROUP":"$BIND_GROUP" /var/cache/bind 2>/dev/null || true
TSIG_SECRET="$(printf '%s' '${Buffer.from(context.transferSecret, "utf8").toString("base64")}' | base64 -d)"
cat > ${optionsPath} <<'OPTIONS'
options {
  directory "/var/cache/bind";
  listen-on { any; };
  listen-on-v6 { any; };
  recursion no;
  allow-query { any; };
  allow-query-cache { none; };
  allow-transfer { none; };
  allow-update { none; };
  version "not disclosed";
  dnssec-validation no;
  minimal-responses yes;
  notify no;
  max-transfer-time-in 60;
};
OPTIONS
cat > ${configPath} <<CONFIG
key "${tsigKeyName}" {
  algorithm hmac-sha256;
  secret "\$TSIG_SECRET";
};

${zoneBlocks}
CONFIG
chown root:bind ${configPath} ${optionsPath} 2>/dev/null || chown root:root ${configPath} ${optionsPath}
chmod 0640 ${configPath} ${optionsPath}
if [ -f /etc/bind/named.conf ] && ! grep -q 'named.conf.local' /etc/bind/named.conf; then
  printf '\\ninclude "/etc/bind/named.conf.local";\\n' >> /etc/bind/named.conf
fi
if getent group bind >/dev/null 2>&1; then BIND_GROUP=bind; else BIND_GROUP=root; fi
chown "$BIND_GROUP":"$BIND_GROUP" ${zoneDirectory} 2>/dev/null || true
chmod 0775 ${zoneDirectory} 2>/dev/null || true
if systemctl is-active --quiet firewalld 2>/dev/null; then
  echo "DNS_FIREWALL_MANUAL"
elif command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q '^Status: active$'; then
  ufw allow 53/tcp comment 'kube-node-manager-dns' >/dev/null
  ufw allow 53/udp comment 'kube-node-manager-dns' >/dev/null
  ufw allow from ${context.role === "ns1" ? context.secondaryAddress : context.primaryAddress} to any port 53 proto tcp comment 'kube-node-manager-dns-transfer' >/dev/null
  ufw allow from ${context.role === "ns1" ? context.secondaryAddress : context.primaryAddress} to any port 53 proto udp comment 'kube-node-manager-dns-notify' >/dev/null
  echo "DNS_FIREWALL_OPENED"
else
  echo "DNS_FIREWALL_NOT_ACTIVE"
fi
config_output="$(named-checkconf ${configPath} 2>&1 || true)"
if [ -n "$config_output" ]; then
  echo "DNS_CONFIG_PROBLEM"
  printf '%s\n' "$config_output" | head -n 3
  exit 0
fi
echo "DNS_CONFIG_OK"`;
}

function buildZoneLoadScript(
  context: DnsPreparationContext,
  zones: Array<{ zone: ManagedDnsZoneName; contents: string }>,
): string {
  const writes = context.role === "ns1"
    ? zones.map(({ zone, contents }) => `printf '%s' '${Buffer.from(contents, "utf8").toString("base64")}' | base64 -d > ${zoneDirectory}/db.${zone}
named-checkzone '${zone}' ${zoneDirectory}/db.${zone} >/dev/null
if getent group bind >/dev/null 2>&1; then chown bind:bind ${zoneDirectory}/db.${zone} 2>/dev/null || true; fi
chmod 0664 ${zoneDirectory}/db.${zone}`).join("\n")
    : zones.map(({ zone }) => `named-checkzone '${zone}' ${zoneDirectory}/db.${zone} >/dev/null 2>&1 || true`).join("\n");

  return `set -eu
${writes}
if systemctl is-active --quiet named; then
  systemctl reload named >/dev/null 2>&1 || systemctl restart named >/dev/null 2>&1
else
  systemctl enable --now named >/dev/null 2>&1 || systemctl restart named >/dev/null 2>&1
fi
if ! systemctl is-active --quiet named; then echo "DNS_SERVICE_INACTIVE"; exit 0; fi
if getent group bind >/dev/null 2>&1; then
  for artefact in ${zoneDirectory}/db.* ${zoneDirectory}/*.jnl ${zoneDirectory}/*.signed; do
    [ -e "$artefact" ] || continue
    chown bind:bind "$artefact" 2>/dev/null || true
    chmod 0664 "$artefact" 2>/dev/null || true
  done
fi
${context.role === "ns2" ? `transfer_pending=no
for zone in ${managedDnsZones.join(" ")}; do
  attempts=0
  transferred=no
  while [ "$attempts" -lt 20 ]; do
    if [ -n "$(dig +short +time=2 +tries=1 @127.0.0.1 "$zone" SOA 2>/dev/null)" ]; then
      transferred=yes
      break
    fi
    sleep 3
    attempts=$((attempts + 1))
  done
  if [ "$transferred" != yes ]; then
    printf 'ZONE_TRANSFER_PENDING_%s=yes\n' "$zone"
    transfer_pending=yes
  fi
done
if [ "$transfer_pending" = yes ]; then
  echo "DNS_TRANSFER_PENDING"
  exit 0
fi` : ":"}
echo "ZONES_LOADED"`;
}

function buildDnssecScript(zones: ManagedDnsZoneName[]): string {
  return `set -eu
if ! command -v dnssec-dsfromkey >/dev/null 2>&1; then echo "DNS_DNSSEC_TOOL_MISSING"; exit 0; fi
for zone in ${zones.join(" ")}; do
  attempts=0
  signed=no
  while [ "$attempts" -lt 20 ]; do
    keys="$(dig +short +time=2 +tries=1 @127.0.0.1 "$zone" DNSKEY 2>/dev/null || true)"
    if [ -n "$keys" ] && dig +dnssec +time=2 +tries=1 @127.0.0.1 "$zone" SOA 2>/dev/null | grep -q 'RRSIG'; then
      signed=yes
      break
    fi
    sleep 3
    attempts=$((attempts + 1))
  done
  printf 'ZONE_SIGNED_%s=%s\\n' "$zone" "$signed"
  for keyfile in /var/cache/bind/K"$zone".+*.key; do
    [ -f "$keyfile" ] || continue
    if grep -Eq 'DNSKEY[[:space:]]+257|flags = 257' "$keyfile"; then
      state="$(awk '/^[Ss]tate:/ { print $2; exit }' "\${keyfile%.key}.state" 2>/dev/null || true)"
      printf 'ZONE_KEY_%s=%s|%s\\n' "$zone" "$(basename "$keyfile")" "\${state:-unknown}"
      dnssec-dsfromkey -2 "$keyfile" 2>/dev/null || true
    fi
  done
done
echo "DNS_DNSSEC_DONE"`;
}

function buildVerifyScript(context: DnsPreparationContext, zones: ManagedDnsZoneName[]): string {
  return `set -eu
if ! command -v dig >/dev/null 2>&1; then echo "DNS_TOOLS_MISSING"; exit 0; fi
if ! systemctl is-active --quiet named; then echo "DNS_SERVICE_INACTIVE"; exit 0; fi
if getent group bind >/dev/null 2>&1; then
  for artefact in ${zoneDirectory}/db.* ${zoneDirectory}/*.jnl ${zoneDirectory}/*.signed; do
    [ -e "$artefact" ] || continue
    chown bind:bind "$artefact" 2>/dev/null || true
    chmod 0664 "$artefact" 2>/dev/null || true
  done
fi
for zone in ${zones.join(" ")}; do
  udp=no
  tcp=no
  if [ -n "$(dig +short +time=3 +tries=2 @127.0.0.1 "$zone" SOA 2>/dev/null)" ]; then udp=yes; fi
  if [ -n "$(dig +tcp +short +time=3 +tries=2 @127.0.0.1 "$zone" SOA 2>/dev/null)" ]; then tcp=yes; fi
  printf 'ZONE_UDP_%s=%s\\n' "$zone" "$udp"
  printf 'ZONE_TCP_%s=%s\\n' "$zone" "$tcp"
done
${context.role === "ns2" ? `rndc zonestatus ${zones[0]} 2>/dev/null | grep -q 'type: secondary' && echo "DNS_SECONDARY_CONFIRMED" || echo "DNS_SECONDARY_UNCONFIRMED"` : `echo "DNS_PRIMARY_CONFIRMED"`}
echo "DNS_VERIFY_DONE"`;
}

function parseBindVersion(output: string): string {
  if (output.includes("DNS_PACKAGES_UNSUPPORTED")) {
    throw new DnsServiceError(
      "DNS_PACKAGES_UNSUPPORTED",
      "O BIND9 não pôde ser instalado: este Linux não tem apt-get ou o repositório não respondeu.",
      "O app instala BIND9 somente em Ubuntu/Debian. Instale o BIND9 manualmente e repita a validação, ou use uma distribuição suportada.",
      422,
    );
  }
  const missingMatch = output.match(/DNS_TOOLS_MISSING=([a-z0-9-]+)/);
  if (missingMatch) {
    throw new DnsServiceError(
      "DNS_TOOLS_MISSING",
      `A instalação do BIND9 terminou sem o utilitário ${missingMatch[1]}.`,
      "Instale os pacotes bind9, bind9-utils e bind9-dnsutils e repita a preparação. Nenhuma zona foi publicada.",
      424,
    );
  }
  if (output.includes("DNS_PACKAGES_MISSING")) {
    throw new DnsServiceError(
      "DNS_PACKAGES_MISSING",
      "O BIND9 não está instalado no VPS.",
      "Repita a preparação para instalar os pacotes antes de gravar a configuração.",
      424,
    );
  }
  const versionMatch = output.match(/BIND\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!versionMatch) {
    throw new DnsServiceError(
      "DNS_BIND_VERSION_UNKNOWN",
      "Não foi possível determinar a versão do BIND9 instalada.",
      "Confirme com `named -v` no VPS. O app exige BIND 9.16 ou mais recente para assinatura DNSSEC automática.",
      424,
    );
  }
  const [major, minor, patch] = [Number(versionMatch[1]), Number(versionMatch[2]), Number(versionMatch[3])];
  if (major < minimumBindMajor || (major === minimumBindMajor && minor < minimumBindMinor)) {
    throw new DnsServiceError(
      "DNS_BIND_VERSION_UNSUPPORTED",
      `O BIND9 ${major}.${minor}.${patch} é antigo demais para o fluxo automático de DNSSEC.`,
      "Use Ubuntu 22.04/24.04, Debian 12 ou uma versão com BIND 9.16 ou superior. O app não alterou as zonas nem a delegação.",
      422,
    );
  }
  return `BIND ${major}.${minor}.${patch}`;
}

function parseDnssecOutput(output: string): {
  signed: boolean;
  keys: DnsServiceStatus["dnssec"]["keys"];
  ds: DnsDsRecord[];
} {
  if (output.includes("DNS_DNSSEC_TOOL_MISSING")) {
    throw new DnsServiceError(
      "DNS_DNSSEC_TOOL_MISSING",
      "O utilitário dnssec-dsfromkey não está disponível no VPS.",
      "Instale o pacote bind9-utils e repita a preparação.",
      424,
    );
  }
  const keys: DnsServiceStatus["dnssec"]["keys"] = [];
  const ds: DnsDsRecord[] = [];
  let signed = true;
  for (const line of output.trim().split(/\r?\n/)) {
    const signedMatch = line.match(/^ZONE_SIGNED_(\S+)=(yes|no)$/);
    if (signedMatch) {
      if (signedMatch[2] !== "yes") signed = false;
      continue;
    }
    const keyMatch = line.match(/^ZONE_KEY_(\S+)=([^|]+)\|(.+)$/);
    if (keyMatch) {
      keys.push({
        zone: keyMatch[1] as ManagedDnsZoneName,
        type: "KSK",
        state: keyMatch[3]!.trim(),
      });
      continue;
    }
    const dsMatch = line.match(/^(\S+)\.?\s+IN\s+DS\s+(\d+)\s+(\d+)\s+(\d+)\s+([0-9A-Fa-f]+)$/);
    if (dsMatch) {
      const zone = normalizeDnsName(dsMatch[1]!);
      if (!(managedDnsZones as readonly string[]).includes(zone)) {
        throw new DnsServiceError(
          "DNS_DS_ZONE_UNEXPECTED",
          `O servidor retornou um DS de uma zona inesperada (${zone}).`,
          "Repita a validação no wizard. Nenhum registro foi publicado.",
          502,
        );
      }
      ds.push({
        zone: zone as ManagedDnsZoneName,
        keyTag: Number(dsMatch[2]),
        algorithm: Number(dsMatch[3]),
        digestType: Number(dsMatch[4]),
        digest: dsMatch[5]!.toUpperCase(),
      });
    }
  }
  return { signed: signed && keys.length > 0, keys, ds };
}

function parseVerifyOutput(output: string): Array<{ zone: ManagedDnsZoneName; udp: boolean; tcp: boolean }> {
  if (output.includes("DNS_TOOLS_MISSING") || output.includes("DNS_SERVICE_INACTIVE")) {
    throw new DnsServiceError(
      "DNS_SERVICE_INACTIVE",
      "O serviço do BIND9 não está ativo no VPS.",
      "Confira `systemctl status named` e os logs em /var/log/syslog. Nenhuma alteração de DNS público foi feita.",
      502,
    );
  }
  const results = new Map<ManagedDnsZoneName, { zone: ManagedDnsZoneName; udp: boolean; tcp: boolean }>();
  for (const line of output.trim().split(/\r?\n/)) {
    const udpMatch = line.match(/^ZONE_UDP_(\S+)=(yes|no)$/);
    if (udpMatch) {
      const zone = udpMatch[1] as ManagedDnsZoneName;
      const current = results.get(zone) ?? { zone, udp: false, tcp: false };
      current.udp = udpMatch[2] === "yes";
      results.set(zone, current);
      continue;
    }
    const tcpMatch = line.match(/^ZONE_TCP_(\S+)=(yes|no)$/);
    if (tcpMatch) {
      const zone = tcpMatch[1] as ManagedDnsZoneName;
      const current = results.get(zone) ?? { zone, udp: false, tcp: false };
      current.tcp = tcpMatch[2] === "yes";
      results.set(zone, current);
    }
  }
  if (results.size === 0) {
    throw new DnsServiceError(
      "DNS_VERIFY_EMPTY",
      "O servidor não retornou o estado das zonas na verificação.",
      "Repita a verificação pelo wizard. Se persistir, confirme a versão do BIND9 e o comando dig no VPS.",
      502,
    );
  }
  return [...results.values()];
}

function normalizeDnsName(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

function sameSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const normalizedLeft = [...left].sort();
  const normalizedRight = [...right].sort();
  return normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

function reportStep(
  onProgress: (progress: DnsPreparationProgress) => void,
  stepId: NonNullable<DnsPreparationProgress["stepId"]>,
  state: Exclude<NonNullable<DnsPreparationProgress["state"]>, "failed">,
  message: string,
): void {
  onProgress({ stepId, state, phase: stepId, message });
}

function mapRemoteFailure(error: unknown, stage: string): Error {
  if (error instanceof DnsServiceError) return error;
  const message = error instanceof Error ? error.message : "";
  if (error instanceof Error && /timed out/i.test(message)) {
    return new DnsServiceError(
      "DNS_STEP_TIMEOUT",
      `A etapa de ${stage} excedeu o tempo de espera.`,
      "A instalação é idempotente: o app verifica o estado real do servidor e repete automaticamente. Nenhuma delegação foi alterada.",
      504,
    );
  }
  if (error instanceof Error && error.name === "RemoteCommandError") {
    if (/DNS_PACKAGES_UNSUPPORTED/.test(message)) {
      return new DnsServiceError(
        "DNS_PACKAGES_UNSUPPORTED",
        "O BIND9 não pôde ser instalado: este Linux não tem apt-get ou o repositório não respondeu.",
        "O app instala BIND9 somente em Ubuntu/Debian. Instale o BIND9 manualmente e repita a validação.",
        422,
      );
    }
    if (/permission denied|authentication failed|connection refused|timed out|no route to host|host key verification failed|getaddrinfo/i.test(message)) {
      return error;
    }
    return new DnsServiceError(
      "DNS_REMOTE_STEP_FAILED",
      `A etapa de ${stage} falhou no servidor remoto.`,
      "Nenhuma etapa posterior foi executada e nenhuma delegação foi alterada. Verifique o estado do BIND9 no VPS e repita a preparação; o app regrava a configuração de forma idempotente.",
      502,
    );
  }
  if (error instanceof Error) return error;
  return new DnsServiceError(
    "DNS_REMOTE_STEP_FAILED",
    `A etapa de ${stage} falhou no servidor remoto.`,
    "Confira a conectividade SSH e repita a preparação.",
    502,
  );
}
