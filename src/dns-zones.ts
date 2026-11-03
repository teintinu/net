import { isIP } from "node:net";

export const managedDnsZones = ["hoda5.com", "teintinu.com"] as const;

export type ManagedDnsZoneName = typeof managedDnsZones[number];

export const managedNameservers = ["ns1.hoda5.com", "ns2.hoda5.com"] as const;

export const dnsRecordTypes = [
  "A",
  "AAAA",
  "CAA",
  "CNAME",
  "DS",
  "MX",
  "NAPTR",
  "NS",
  "PTR",
  "SOA",
  "SPF",
  "SRV",
  "SSHFP",
  "TLSA",
  "TXT",
] as const;

export type DnsRecordType = typeof dnsRecordTypes[number];

export interface DnsZoneRecord {
  /** Nome absoluto, minúsculo e sem ponto final (exceto o ápice, que usa o nome da zona). */
  name: string;
  type: DnsRecordType;
  ttl: number | null;
  data: string;
}

export interface DnsZoneMailSummary {
  mxHosts: string[];
  spf: boolean;
  dmarc: boolean;
  dkimSelectors: string[];
}

export interface DnsZoneSoa {
  primary: string;
  responsible: string;
  serial: number;
  refresh: number;
  retry: number;
  expire: number;
  minimum: number;
}

export interface DnsZoneSummary {
  zone: ManagedDnsZoneName;
  recordCount: number;
  typeCounts: Partial<Record<DnsRecordType, number>>;
  soa: DnsZoneSoa;
  nameservers: string[];
  mail: DnsZoneMailSummary;
  apexAddresses: string[];
  netRecord: {
    name: string;
    type: DnsRecordType;
    data: string;
  } | null;
  nameserverAddresses: Record<string, string[]>;
}

export interface DnsZoneWarning {
  code: string;
  message: string;
}

export interface ParsedDnsZone {
  zone: ManagedDnsZoneName;
  /** Valor do $TTL declarado (ou 3600 quando ausente), preservado ao renderizar edições. */
  defaultTtl: number;
  /** Conteúdo normalizado (fim de linha LF e uma quebra final), preservando comentários e ordem. */
  contents: string;
  records: DnsZoneRecord[];
  summary: DnsZoneSummary;
  warnings: DnsZoneWarning[];
}

export interface DnsZoneFile {
  zone: ManagedDnsZoneName;
  contents: string;
  importedAt: string;
  reviewedAt: string | null;
  summary: DnsZoneSummary;
  warnings: DnsZoneWarning[];
}

export interface DnsRecordInput {
  name: string;
  type: DnsRecordType;
  ttl?: number | null;
  data: string;
}

const maximumZoneBytes = 256 * 1024;
const maximumRecordDataLength = 512;
const ttlPattern = /^(?:\d{1,7}|(?:\d+[smhdwSMHDW]){1,4})$/;
const dnsLabel = String.raw`(?:\*|[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)`;
const relativeNamePattern = new RegExp(
  String.raw`^(?:@|(?=.{1,253}$)(?:${dnsLabel})(?:\.(?:${dnsLabel}))*)$`,
  "i",
);
const absoluteNamePattern = new RegExp(
  String.raw`^(?=.{1,254}$)(?:${dnsLabel})(?:\.(?:${dnsLabel}))*\.$`,
  "i",
);
const hostnameDataPattern = new RegExp(
  String.raw`^(?=.{1,254}$)(?:${dnsLabel})(?:\.(?:${dnsLabel}))*\.$`,
  "i",
);

interface LogicalLine {
  text: string;
  ownerOmitted: boolean;
  lineNumber: number;
}

interface TokenizedRecord {
  directive?: {
    name: string;
    value: string;
  };
  ownerOmitted: boolean;
  ownerToken: string;
  ttl: number | null;
  type: DnsRecordType;
  data: string;
  lineNumber: number;
}

/**
 * Valida um arquivo de zona BIND e retorna o conteúdo normalizado.
 * A ordem, os comentários e os registros originais são preservados para revisão manual.
 */
export function validateDnsZoneFile(
  zone: ManagedDnsZoneName,
  contents: string,
): string {
  return parseDnsZone(zone, contents).contents;
}

export function inspectDnsZoneFile(
  zone: ManagedDnsZoneName,
  contents: string,
): { ok: true; result: ParsedDnsZone } | { ok: false; error: string } {
  try {
    return { ok: true, result: parseDnsZone(zone, contents) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Arquivo de zona inválido." };
  }
}

export function parseDnsZone(
  zone: ManagedDnsZoneName,
  contents: string,
  options: { previousSerial?: number } = {},
): ParsedDnsZone {
  if (!managedDnsZones.includes(zone)) {
    throw new Error("A zona DNS não faz parte deste projeto.");
  }
  if (new TextEncoder().encode(contents).byteLength > maximumZoneBytes) {
    throw new Error(`O arquivo de zona ${zone} excede o limite de ${maximumZoneBytes / 1024} KiB.`);
  }
  if (contents.trim() === "" || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(contents)) {
    throw new Error(`O arquivo de zona ${zone} está vazio ou contém caracteres de controle inválidos.`);
  }

  const normalized = contents.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  const logicalLines = buildLogicalLines(zone, lines);
  const tokenized = logicalLines
    .map((line) => tokenizeRecord(zone, line))
    .filter((record): record is TokenizedRecord => record !== null);

  if (tokenized.length === 0) {
    throw new Error(`O arquivo de zona ${zone} não contém registros DNS.`);
  }

  let defaultTtl = 3_600;
  let ttlDeclared = false;
  for (const line of logicalLines) {
    const originMatch = line.text.trim().match(/^\$ORIGIN\s+(\S+)/i);
    if (originMatch) {
      const normalizedOrigin = originMatch[1]!.toLowerCase().replace(/\.$/, "");
      if (normalizedOrigin !== zone) {
        throw new Error(
          `A diretiva $ORIGIN deve corresponder a ${zone} (linha ${line.lineNumber}); diretivas $ORIGIN intermediárias não são aceitas para evitar nomes resolvidos fora do domínio.`,
        );
      }
      continue;
    }
    const ttlMatch = line.text.trim().match(/^\$TTL\s+(\S+)/i);
    if (ttlMatch) {
      defaultTtl = parseTtl(zone, ttlMatch[1]!, line.lineNumber);
      ttlDeclared = true;
    }
  }

  const records: DnsZoneRecord[] = [];
  let soa: DnsZoneSoa | null = null;
  let previousOwner = "";
  for (const entry of tokenized) {
    const owner = entry.ownerOmitted
      ? previousOwner || zone
      : resolveOwner(zone, entry.ownerToken);
    previousOwner = owner;
    if (entry.type === "SOA") {
      if (owner !== zone) {
        throw new Error(`A zona ${zone} tem um SOA fora do ápice (${owner}).`);
      }
      if (soa) {
        throw new Error(`A zona ${zone} declara mais de um registro SOA.`);
      }
      soa = parseSoa(zone, entry.data);
      records.push({ name: owner, type: "SOA", ttl: entry.ttl, data: normalizeSoaData(soa) });
      continue;
    }
    const record: DnsZoneRecord = {
      name: owner,
      type: entry.type,
      ttl: entry.ttl,
      data: normalizeRecordData(zone, entry.type, entry.data, owner),
    };
    const duplicate = records.find((candidate) =>
      candidate.name === record.name &&
      candidate.type === record.type &&
      candidate.data.toLowerCase() === record.data.toLowerCase() &&
      candidate.ttl === record.ttl,
    );
    if (duplicate) continue;
    records.push(record);
  }

  if (!soa) {
    throw new Error(`O arquivo de zona ${zone} não contém um registro SOA no ápice.`);
  }
  if (soa.primary !== `${managedNameservers[0]}.`) {
    throw new Error(`O SOA de ${zone} deve indicar ns1.hoda5.com. como servidor primário; encontrado ${soa.primary}.`);
  }

  const apexNameservers = records
    .filter((record) => record.type === "NS" && record.name === zone)
    .map((record) => record.data.toLowerCase());
  if (!managedNameservers.every((nameserver) => apexNameservers.includes(`${nameserver}.`))) {
    throw new Error(`A zona ${zone} deve declarar ns1.hoda5.com. e ns2.hoda5.com. como NS no ápice.`);
  }

  validateRecordConflicts(zone, records);
  const warnings = assessZoneWarnings(zone, records, soa, apexNameservers, options.previousSerial);
  const summary = summarizeZone(zone, records, soa, apexNameservers);

  return {
    zone,
    defaultTtl: ttlDeclared ? defaultTtl : 3_600,
    contents: `${lines.join("\n").trimEnd()}\n`,
    records,
    summary,
    warnings,
  };
}

export function renderDnsZone(
  zone: ManagedDnsZoneName,
  records: DnsZoneRecord[],
  options: { defaultTtl?: number } = {},
): string {
  const defaultTtl = options.defaultTtl ?? 3_600;
  if (!Number.isInteger(defaultTtl) || defaultTtl < 0 || defaultTtl > 2_147_483_647) {
    throw new Error("O TTL padrão da zona é inválido.");
  }
  const lines = [`$ORIGIN ${zone}.`, `$TTL ${defaultTtl}`];
  const soa = records.find((record) => record.type === "SOA" && record.name === zone);
  if (!soa) throw new Error(`A zona ${zone} precisa manter o registro SOA.`);
  const ordered = [
    soa,
    ...records.filter((record) => record !== soa && record.name === zone && record.type === "NS"),
    ...records.filter((record) => record.name === zone && record.type !== "SOA" && record.type !== "NS"),
    ...records.filter((record) => record.name !== zone),
  ];
  for (const record of ordered) {
    lines.push(renderRecord(zone, record));
  }
  return `${lines.join("\n")}\n`;
}

export function upsertDnsRecord(
  zone: ManagedDnsZoneName,
  records: DnsZoneRecord[],
  input: DnsRecordInput,
): DnsZoneRecord[] {
  const name = resolveOwner(zone, input.name);
  const data = normalizeRecordData(zone, input.type, input.data, name);
  const ttl = normalizeTtl(input.ttl);
  if (input.type === "SOA") {
    throw new Error("O SOA é ajustado apenas pela importação de arquivo; use a reimportação para alterá-lo.");
  }
  if (input.type === "NS" && name === zone) {
    throw new Error("Os NS do ápice são fixos em ns1.hoda5.com. e ns2.hoda5.com. e não podem ser editados por aqui.");
  }
  const singleton = ["A", "AAAA", "CNAME", "MX", "NS", "PTR"].includes(input.type);
  const next: DnsZoneRecord[] = records.filter((record) => {
    if (record.name !== name || record.type !== input.type) return true;
    if (singleton) return false;
    return record.data.toLowerCase() !== data.toLowerCase();
  });
  next.push({ name, type: input.type, ttl, data });
  validateRecordConflicts(zone, next, `${name} (${input.type})`);
  return next;
}

/** Substitui todos os registros de um nome/tipo por uma lista (usado por hostnames com múltiplos A). */
export function replaceDnsRecords(
  zone: ManagedDnsZoneName,
  records: DnsZoneRecord[],
  name: string,
  type: DnsRecordType,
  values: string[],
): DnsZoneRecord[] {
  const owner = resolveOwner(zone, name);
  if (!["A", "AAAA", "TXT", "MX", "CAA"].includes(type)) {
    throw new Error(`A troca em lote não é permitida para registros ${type}.`);
  }
  if (values.length === 0) {
    return records.filter((record) => !(record.name === owner && record.type === type));
  }
  const normalized = values.map((value) => normalizeRecordData(zone, type, value, owner));
  const ttl = records.find((record) => record.name === owner && record.type === type)?.ttl ?? null;
  const next = records.filter((record) => !(record.name === owner && record.type === type));
  for (const data of normalized) {
    next.push({ name: owner, type, ttl, data });
  }
  validateRecordConflicts(zone, next, `${owner} (${type})`);
  return next;
}

/** Define um serial explícito no SOA (usado para nunca regredir em relação ao servidor). */
export function setSoaSerial(
  zone: ManagedDnsZoneName,
  records: DnsZoneRecord[],
  serial: number,
): DnsZoneRecord[] {
  if (!Number.isInteger(serial) || serial < 1 || serial > 4_294_967_295) {
    throw new Error(`O serial ${serial} está fora do intervalo permitido para a zona ${zone}.`);
  }
  const soaRecord = records.find((record) => record.type === "SOA" && record.name === zone);
  if (!soaRecord) throw new Error(`A zona ${zone} não tem SOA para definir o serial.`);
  const tokens = soaRecord.data.split(" ");
  tokens[2] = String(serial);
  return records.map((record) =>
    record === soaRecord ? { ...record, data: tokens.join(" ") } : record,
  );
}

/** Incrementa o serial do SOA para que o secundário aceite a zona atualizada. */
export function bumpSoaSerial(zone: ManagedDnsZoneName, records: DnsZoneRecord[]): DnsZoneRecord[] {
  const soaRecord = records.find((record) => record.type === "SOA" && record.name === zone);
  if (!soaRecord) throw new Error(`A zona ${zone} não tem SOA para incrementar o serial.`);
  const tokens = soaRecord.data.split(" ");
  const serial = Number(tokens[2]);
  if (!Number.isSafeInteger(serial) || serial < 0 || serial >= 4_294_967_295) {
    throw new Error(`O serial do SOA de ${zone} não pode ser incrementado.`);
  }
  const nextSerial = serial + 1;
  tokens[2] = String(nextSerial);
  return records.map((record) =>
    record === soaRecord ? { ...record, data: tokens.join(" ") } : record,
  );
}

export function removeDnsRecord(
  zone: ManagedDnsZoneName,
  records: DnsZoneRecord[],
  name: string,
  type: DnsRecordType,
): DnsZoneRecord[] {
  const owner = resolveOwner(zone, name);
  if (type === "SOA") {
    throw new Error("O SOA não pode ser removido; reimporte um arquivo de zona válido.");
  }
  if (type === "NS" && owner === zone) {
    throw new Error("Os NS do ápice são obrigatórios e não podem ser removidos por aqui.");
  }
  const next = records.filter((record) => !(record.name === owner && record.type === type));
  if (next.length === records.length) {
    throw new Error(`Não existe registro ${type} para ${owner}.`);
  }
  return next;
}

export interface ZoneScaffoldInput {
  /** IPv4 público do VPS NS1 (usado no glue A de ns1.hoda5.com). */
  ns1Address: string;
  /** IPv4 público do VPS NS2 (usado no glue A de ns2.hoda5.com). */
  ns2Address: string;
  /** Endereço do ápice de cada zona; vazio cria a zona sem registro de site. */
  hoda5Address?: string;
  teintinuAddress?: string;
  /** Endereço de net.teintinu.com (gerenciador). */
  netAddress?: string;
  /** Endereço opcional de mail.<zona> já com MX apontando para ele. */
  mailAddress?: string;
  now?: () => Date;
}

/**
 * Cria as duas zonas do zero, sem importar arquivos: SOA, NS do ápice, glue A de
 * ns1/ns2 e, quando informados, os endereços do ápice e de net.teintinu.com.
 * Nenhum registro de terceiros é presumido ou copiado.
 */
export function scaffoldManagedZones(input: ZoneScaffoldInput): Array<{ zone: ManagedDnsZoneName; contents: string }> {
  const now = input.now ?? (() => new Date());
  for (const [label, address] of [
    ["NS1", input.ns1Address],
    ["NS2", input.ns2Address],
  ] as const) {
    if (isIP(address) !== 4) {
      throw new Error(`O IPv4 público do ${label} não foi detectado; rode o diagnóstico dos nós antes de criar as zonas.`);
    }
  }
  for (const [label, address] of [
    ["ápice de hoda5.com", input.hoda5Address],
    ["ápice de teintinu.com", input.teintinuAddress],
    ["net.teintinu.com", input.netAddress],
    ["mail", input.mailAddress],
  ] as const) {
    if (address && address.trim() !== "" && isIP(address) !== 4) {
      throw new Error(`O endereço informado para ${label} não é um IPv4 válido.`);
    }
  }
  const stamp = now();
  const serial = Number(
    `${stamp.getUTCFullYear()}${String(stamp.getUTCMonth() + 1).padStart(2, "0")}${String(stamp.getUTCDate()).padStart(2, "0")}01`,
  );

  return managedDnsZones.map((zone) => {
    const records: DnsZoneRecord[] = [
      {
        name: zone,
        type: "SOA",
        ttl: null,
        data: `ns1.hoda5.com. hostmaster.${zone}. ${serial} 3600 900 1209600 300`,
      },
      { name: zone, type: "NS", ttl: null, data: "ns1.hoda5.com." },
      { name: zone, type: "NS", ttl: null, data: "ns2.hoda5.com." },
      { name: "ns1.hoda5.com", type: "A", ttl: null, data: input.ns1Address.trim() },
      { name: "ns2.hoda5.com", type: "A", ttl: null, data: input.ns2Address.trim() },
    ];
    const apexAddress = zone === "hoda5.com" ? input.hoda5Address : input.teintinuAddress;
    if (apexAddress && apexAddress.trim() !== "") {
      records.push({ name: zone, type: "A", ttl: null, data: apexAddress.trim() });
    }
    if (zone === "teintinu.com" && input.netAddress && input.netAddress.trim() !== "") {
      records.push({ name: `net.${zone}`, type: "A", ttl: null, data: input.netAddress.trim() });
    }
    if (input.mailAddress && input.mailAddress.trim() !== "") {
      records.push({ name: `mail.${zone}`, type: "A", ttl: null, data: input.mailAddress.trim() });
      records.push({ name: zone, type: "MX", ttl: null, data: `10 mail.${zone}.` });
    }
    const contents = renderDnsZone(zone, records);
    parseDnsZone(zone, contents);
    return { zone, contents };
  });
}

export function zoneRecordsChanged(
  zone: ManagedDnsZoneName,
  before: DnsZoneRecord[],
  after: DnsZoneRecord[],
  options: { defaultTtl?: number } = {},
): boolean {
  return renderDnsZone(zone, before, options) !== renderDnsZone(zone, after, options);
}

function buildLogicalLines(zone: ManagedDnsZoneName, lines: string[]): LogicalLine[] {
  const logical: LogicalLine[] = [];
  let buffer = "";
  let depth = 0;
  let ownerOmitted = false;
  let startLine = 0;

  lines.forEach((rawLine, index) => {
    const withoutComment = stripZoneComment(zone, rawLine, index + 1);
    if (depth === 0) {
      startLine = index + 1;
      ownerOmitted = /^\s/.test(rawLine) && withoutComment.trim() !== "";
      buffer = "";
    }
    const trimmed = withoutComment.trim();
    if (trimmed !== "") {
      buffer = buffer === "" ? trimmed : `${buffer} ${trimmed}`;
    }
    depth = updateParenthesisDepth(zone, withoutComment, depth, index + 1);
    if (depth === 0) {
      if (buffer !== "") {
        logical.push({ text: buffer, ownerOmitted, lineNumber: startLine });
      }
      buffer = "";
    }
  });

  if (depth !== 0) {
    throw new Error(`O arquivo de zona ${zone} tem parênteses não fechados a partir da linha ${startLine}.`);
  }
  return logical;
}

function updateParenthesisDepth(
  zone: ManagedDnsZoneName,
  line: string,
  initialDepth: number,
  lineNumber: number,
): number {
  let depth = initialDepth;
  let quoted = false;
  let escaped = false;
  for (const character of line) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\" && quoted) {
      escaped = true;
      continue;
    }
    if (character === "\"") {
      quoted = !quoted;
      continue;
    }
    if (quoted) continue;
    if (character === "(") depth += 1;
    if (character === ")") {
      depth -= 1;
      if (depth < 0) {
        throw new Error(`O arquivo de zona ${zone} tem parêntese de fechamento inesperado na linha ${lineNumber}.`);
      }
    }
  }
  if (quoted) {
    throw new Error(`O arquivo de zona ${zone} tem aspas não fechadas na linha ${lineNumber}.`);
  }
  return depth;
}

function stripZoneComment(zone: ManagedDnsZoneName, line: string, lineNumber: number): string {
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === "\"") quoted = !quoted;
    if (character === ";" && !quoted) return line.slice(0, index);
  }
  if (quoted) {
    throw new Error(`O arquivo de zona ${zone} tem aspas não fechadas na linha ${lineNumber}.`);
  }
  return line;
}

function tokenizeRecord(zone: ManagedDnsZoneName, line: LogicalLine): TokenizedRecord | null {
  const tokens = splitTokens(line.text);
  if (tokens.length === 0) return null;

  const directiveToken = tokens[0]!;
  if (directiveToken.startsWith("$")) {
    const name = directiveToken.slice(1).toUpperCase();
    const value = tokens[1] ?? "";
    if (name === "INCLUDE") {
      throw new Error(`O arquivo de zona ${zone} não pode usar $INCLUDE (linha ${line.lineNumber}).`);
    }
    if (name === "GENERATE") {
      throw new Error(`A diretiva $GENERATE não é permitida no arquivo de zona ${zone} (linha ${line.lineNumber}).`);
    }
    if (name !== "TTL" && name !== "ORIGIN") {
      throw new Error(`A diretiva $${name} não é permitida no arquivo de zona ${zone} (linha ${line.lineNumber}).`);
    }
    if (name === "TTL" && !ttlPattern.test(value)) {
      throw new Error(`O $TTL de ${zone} é inválido na linha ${line.lineNumber}.`);
    }
    if (name === "ORIGIN" && !absoluteNamePattern.test(value) && !relativeNamePattern.test(value)) {
      throw new Error(`O $ORIGIN de ${zone} é inválido na linha ${line.lineNumber}.`);
    }
    return null;
  }

  let cursor = line.ownerOmitted ? 0 : 1;
  const ownerToken = line.ownerOmitted ? "" : tokens[0]!;
  let ttl: number | null = null;

  while (cursor < tokens.length) {
    const token = tokens[cursor]!;
    const upper = token.toUpperCase();
    if (upper === "IN") {
      cursor += 1;
      continue;
    }
    if (upper === "CH" || upper === "HS" || upper === "CS") {
      throw new Error(`A classe ${upper} não é suportada na zona ${zone} (linha ${line.lineNumber}).`);
    }
    if (ttlPattern.test(token) && (dnsRecordTypes as readonly string[]).includes(upper) === false) {
      ttl = parseTtl(zone, token, line.lineNumber);
      cursor += 1;
      continue;
    }
    break;
  }

  const typeToken = tokens[cursor];
  if (!typeToken) {
    throw new Error(`Registro incompleto na linha ${line.lineNumber} da zona ${zone}.`);
  }
  const type = typeToken.toUpperCase();
  if (!(dnsRecordTypes as readonly string[]).includes(type)) {
    throw new Error(`O tipo de registro '${typeToken}' não é suportado na zona ${zone} (linha ${line.lineNumber}).`);
  }
  const data = tokens.slice(cursor + 1).join(" ").trim();
  if (data === "") {
    throw new Error(`O registro ${type} da linha ${line.lineNumber} em ${zone} não tem dados.`);
  }
  if (data.length > maximumRecordDataLength) {
    throw new Error(`O registro ${type} da linha ${line.lineNumber} em ${zone} excede ${maximumRecordDataLength} caracteres.`);
  }
  if (ttl !== null && ttl < 30) {
    throw new Error(`O TTL ${ttl} do registro da linha ${line.lineNumber} em ${zone} é menor que 30 segundos.`);
  }

  return {
    ownerOmitted: line.ownerOmitted,
    ownerToken,
    ttl,
    type: type as DnsRecordType,
    data,
    lineNumber: line.lineNumber,
  };
}

function splitTokens(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  for (const character of text) {
    if (character === "\"") {
      quoted = !quoted;
      current += character;
      continue;
    }
    if (!quoted && (character === " " || character === "\t" || character === "(" || character === ")")) {
      if (current !== "") {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += character;
  }
  if (current !== "") tokens.push(current);
  return tokens;
}

function resolveOwner(zone: ManagedDnsZoneName, ownerToken: string): string {
  const token = ownerToken.trim();
  if (token === "" || token === "@") return zone;
  if (!relativeNamePattern.test(token) && !absoluteNamePattern.test(token)) {
    throw new Error(`O nome '${token}' não é um nome DNS válido na zona ${zone}.`);
  }
  // Um nome que já termina no domínio da zona é tratado como absoluto, mesmo sem o ponto final
  // (evita "net.teintinu.com.teintinu.com" quando o wizard recebe o FQDN).
  const lower = token.toLowerCase();
  const insideZone = lower === zone || lower.endsWith(`.${zone}`);
  const absolute = token.endsWith(".") ? lower : insideZone ? lower : `${lower}.${zone}`;
  const normalized = absolute.replace(/\.$/, "");
  if (normalized !== zone && !normalized.endsWith(`.${zone}`)) {
    throw new Error(`O nome ${normalized} está fora da zona ${zone}; importe apenas registros deste domínio.`);
  }
  return normalized;
}

function parseTtl(zone: ManagedDnsZoneName, token: string, lineNumber: number): number {
  if (/^\d+$/.test(token)) {
    const value = Number(token);
    if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647) {
      throw new Error(`O TTL '${token}' da linha ${lineNumber} em ${zone} está fora do intervalo permitido.`);
    }
    return value;
  }
  const units: Record<string, number> = { s: 1, m: 60, h: 3_600, d: 86_400, w: 604_800 };
  const matches = token.toLowerCase().match(/\d+[smhdw]/g);
  if (!matches) {
    throw new Error(`O TTL '${token}' da linha ${lineNumber} em ${zone} é inválido.`);
  }
  const total = matches.reduce((sum, part) => sum + Number(part.slice(0, -1)) * units[part.at(-1)!]!, 0);
  if (!Number.isSafeInteger(total) || total > 2_147_483_647) {
    throw new Error(`O TTL '${token}' da linha ${lineNumber} em ${zone} está fora do intervalo permitido.`);
  }
  return total;
}

function parseSoa(zone: ManagedDnsZoneName, data: string): DnsZoneSoa {
  const tokens = splitTokens(data);
  if (tokens.length !== 7) {
    throw new Error(`O SOA de ${zone} deve ter 7 campos (primário, responsável, serial, refresh, retry, expire, minimum).`);
  }
  const [primaryToken, responsibleToken, serialToken, refreshToken, retryToken, expireToken, minimumToken] = tokens as [
    string, string, string, string, string, string, string,
  ];
  if (!hostnameDataPattern.test(ensureTrailingDot(primaryToken))) {
    throw new Error(`O servidor primário do SOA de ${zone} é inválido.`);
  }
  if (!hostnameDataPattern.test(ensureTrailingDot(responsibleToken))) {
    throw new Error(`O endereço do responsável do SOA de ${zone} é inválido.`);
  }
  const parseSerial = (label: string, value: string): number => {
    if (!/^\d+$/.test(value)) {
      throw new Error(`O campo ${label} do SOA de ${zone} deve ser numérico.`);
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 4_294_967_295) {
      throw new Error(`O campo ${label} do SOA de ${zone} está fora do intervalo permitido.`);
    }
    return parsed;
  };
  return {
    primary: primaryToken.toLowerCase().replace(/\.$/, "") + ".",
    responsible: ensureTrailingDot(responsibleToken).toLowerCase(),
    serial: parseSerial("serial", serialToken),
    refresh: parseSerial("refresh", refreshToken),
    retry: parseSerial("retry", retryToken),
    expire: parseSerial("expire", expireToken),
    minimum: parseSerial("minimum", minimumToken),
  };
}

function normalizeSoaData(soa: DnsZoneSoa): string {
  return [
    soa.primary,
    soa.responsible,
    String(soa.serial),
    String(soa.refresh),
    String(soa.retry),
    String(soa.expire),
    String(soa.minimum),
  ].join(" ");
}

function normalizeRecordData(
  zone: ManagedDnsZoneName,
  type: DnsRecordType,
  data: string,
  owner: string,
): string {
  const value = data.trim().replace(/\s+/g, " ");
  switch (type) {
    case "A": {
      if (isIP(value) !== 4) {
        throw new Error(`O registro A de ${owner} (${zone}) não tem um IPv4 válido: ${value}.`);
      }
      return value;
    }
    case "AAAA": {
      if (isIP(value) !== 6) {
        throw new Error(`O registro AAAA de ${owner} (${zone}) não tem um IPv6 válido: ${value}.`);
      }
      return value.toLowerCase();
    }
    case "CNAME":
    case "NS":
    case "PTR": {
      const target = ensureTrailingDot(value).toLowerCase();
      if (!hostnameDataPattern.test(target)) {
        throw new Error(`O destino '${value}' do registro ${type} de ${owner} (${zone}) é inválido.`);
      }
      return target;
    }
    case "MX": {
      const parts = value.split(" ");
      if (parts.length !== 2 || !/^\d{0,5}$/.test(parts[0]!)) {
        throw new Error(`O registro MX de ${owner} (${zone}) deve seguir o formato 'prioridade destino'.`);
      }
      const target = ensureTrailingDot(parts[1]!).toLowerCase();
      if (!hostnameDataPattern.test(target)) {
        throw new Error(`O destino '${parts[1]}' do MX de ${owner} (${zone}) é inválido.`);
      }
      return `${Number(parts[0])} ${target}`;
    }
    case "SRV": {
      const parts = value.split(" ");
      if (parts.length !== 4 || parts.slice(0, 3).some((part) => !/^\d{1,5}$/.test(part))) {
        throw new Error(`O registro SRV de ${owner} (${zone}) deve seguir 'prioridade peso porta destino'.`);
      }
      const target = ensureTrailingDot(parts[3]!).toLowerCase();
      if (!hostnameDataPattern.test(target)) {
        throw new Error(`O destino '${parts[3]}' do SRV de ${owner} (${zone}) é inválido.`);
      }
      return `${parts[0]} ${parts[1]} ${parts[2]} ${target}`;
    }
    case "CAA": {
      const parts = value.split(" ");
      if (parts.length < 3 || !/^\d{1,3}$/.test(parts[0]!)) {
        throw new Error(`O registro CAA de ${owner} (${zone}) deve seguir 'flags tag valor'.`);
      }
      return value;
    }
    case "DS": {
      const parts = value.split(" ");
      if (parts.length !== 4 || !/^\d{1,5}$/.test(parts[0]!) || !/^\d{1,3}$/.test(parts[1]!)) {
        throw new Error(`O registro DS de ${owner} (${zone}) deve seguir 'keytag algoritmo digestType digest'.`);
      }
      return value;
    }
    case "TLSA":
    case "SSHFP": {
      if (!/^[\dA-Fa-f ]+$/.test(value)) {
        throw new Error(`O registro ${type} de ${owner} (${zone}) só aceita números e hexadecimal.`);
      }
      return value.toUpperCase();
    }
    case "TXT":
    case "SPF": {
      return value;
    }
    case "NAPTR": {
      if (!/^\d{1,5} \d{1,5} /.test(value)) {
        throw new Error(`O registro NAPTR de ${owner} (${zone}) deve começar com 'ordem preferência'.`);
      }
      return value;
    }
    default:
      return value;
  }
}

function validateRecordConflicts(
  zone: ManagedDnsZoneName,
  records: DnsZoneRecord[],
  context?: string,
): void {
  const cnameOwners = new Set(
    records.filter((record) => record.type === "CNAME").map((record) => record.name),
  );
  for (const owner of cnameOwners) {
    if (owner === zone) {
      throw new Error(`O ápice de ${zone} não pode ser CNAME${context ? ` (${context})` : ""}.`);
    }
    const others = records.filter((record) => record.name === owner && record.type !== "CNAME");
    if (others.length > 0) {
      throw new Error(`O nome ${owner} em ${zone} tem CNAME e outros registros (${others.map((record) => record.type).join(", ")}); CNAME não pode coexistir com outros dados.`);
    }
  }

  const apexNs = records.filter((record) => record.name === zone && record.type === "NS");
  if (!managedNameservers.every((nameserver) =>
    apexNs.some((record) => record.data.toLowerCase() === `${nameserver}.`),
  )) {
    throw new Error(`A zona ${zone} precisa manter ns1.hoda5.com. e ns2.hoda5.com. como NS do ápice.`);
  }

  const seen = new Map<string, string>();
  for (const record of records) {
    const key = `${record.name}|${record.type}`;
    if (record.type === "CNAME" || record.type === "SOA") {
      const previous = seen.get(key);
      if (previous && previous !== record.data.toLowerCase()) {
        throw new Error(`A zona ${zone} tem mais de um registro ${record.type} para ${record.name}.`);
      }
      seen.set(key, record.data.toLowerCase());
    }
  }
}

function assessZoneWarnings(
  zone: ManagedDnsZoneName,
  records: DnsZoneRecord[],
  soa: DnsZoneSoa,
  apexNameservers: string[],
  previousSerial: number | undefined,
): DnsZoneWarning[] {
  const warnings: DnsZoneWarning[] = [];
  const add = (code: string, message: string) => warnings.push({ code, message });

  const extraNameservers = apexNameservers.filter(
    (nameserver) => !managedNameservers.some((managed) => `${managed}.` === nameserver),
  );
  if (extraNameservers.length > 0) {
    add(
      "EXTRA_APEX_NAMESERVERS",
      `A zona ${zone} ainda declara NS adicionais no ápice (${extraNameservers.join(", ")}). Depois da delegação o registrador publica apenas ns1.hoda5.com e ns2.hoda5.com; confirme que a remoção é intencional.`,
    );
  }
  if (previousSerial !== undefined && soa.serial < previousSerial) {
    add(
      "SOA_SERIAL_DECREASED",
      `O serial do SOA caiu de ${previousSerial} para ${soa.serial}. O NS2 secundário pode recusar a atualização até o serial aumentar.`,
    );
  }
  if (!records.some((record) => record.name === zone && (record.type === "A" || record.type === "AAAA"))) {
    add("APEX_ADDRESS_MISSING", `A zona ${zone} não tem registro A/AAAA no ápice; o site principal pode parar de resolver.`);
  }
  const mxRecords = records.filter((record) => record.type === "MX");
  if (mxRecords.length === 0) {
    add("MX_MISSING", `A zona ${zone} não tem registros MX; se este domínio recebe e-mail, importe o arquivo com os registros de e-mail antes de delegar.`);
  }
  const txtRecords = records.filter((record) => record.type === "TXT" || record.type === "SPF");
  const spf = txtRecords.some((record) => /"v=spf1/i.test(record.data));
  if (!spf) {
    add("SPF_MISSING", `Nenhum TXT com v=spf1 foi encontrado em ${zone}; confirme se o domínio envia e-mail.`);
  }
  const dmarc = records.some((record) =>
    record.name === `_dmarc.${zone}` && /"v=DMARC1/i.test(record.data),
  );
  if (!dmarc) {
    add("DMARC_MISSING", `Não há TXT de DMARC (_dmarc.${zone}) na zona importada.`);
  }
  const dkimSelectors = records
    .filter((record) => record.type === "TXT" && record.name.endsWith(`._domainkey.${zone}`))
    .map((record) => record.name.slice(0, record.name.indexOf("._domainkey")));
  if (dkimSelectors.length === 0) {
    add("DKIM_MISSING", `Não há chaves DKIM (TXT em *_domainkey.${zone}) na zona importada.`);
  }
  if (zone === "hoda5.com") {
    for (const nameserver of managedNameservers) {
      const hasAddress = records.some((record) =>
        record.name === nameserver && (record.type === "A" || record.type === "AAAA"),
      );
      if (!hasAddress) {
        add(
          "NAMESERVER_ADDRESS_MISSING",
          `A zona hoda5.com não tem registro A/AAAA para ${nameserver}. Além do glue no registrador, o nome usado como NS de teintinu.com precisa resolver por esta zona.`,
        );
      }
    }
  }
  if (zone === "teintinu.com" && !records.some((record) => record.name === `net.${zone}`)) {
    add(
      "NET_RECORD_MISSING",
      `A zona teintinu.com não tem o registro net.teintinu.com que o gerenciador usará. Adicione-o no próprio wizard depois de revisar os registros.`,
    );
  }
  if (records.some((record) => record.type === "DS")) {
    add(
      "DS_IN_ZONE",
      `A zona ${zone} contém registros DS internos. DS de subdelegações existentes precisam ser preservados; confirme que eles pertencem a delegações reais.`,
    );
  }
  return warnings;
}

function summarizeZone(
  zone: ManagedDnsZoneName,
  records: DnsZoneRecord[],
  soa: DnsZoneSoa,
  apexNameservers: string[],
): DnsZoneSummary {
  const typeCounts: Partial<Record<DnsRecordType, number>> = {};
  for (const record of records) {
    typeCounts[record.type] = (typeCounts[record.type] ?? 0) + 1;
  }
  const nameserverAddresses: Record<string, string[]> = {};
  for (const nameserver of managedNameservers) {
    nameserverAddresses[nameserver] = records
      .filter((record) => record.name === nameserver && (record.type === "A" || record.type === "AAAA"))
      .map((record) => record.data);
  }
  const netRecord = records.find((record) => record.name === `net.${zone}`);
  return {
    zone,
    recordCount: records.length,
    typeCounts,
    soa,
    nameservers: apexNameservers,
    mail: {
      mxHosts: records.filter((record) => record.type === "MX").map((record) => record.data),
      spf: records.some((record) =>
        (record.type === "TXT" || record.type === "SPF") && /"v=spf1/i.test(record.data),
      ),
      dmarc: records.some((record) =>
        record.name === `_dmarc.${zone}` && /"v=DMARC1/i.test(record.data),
      ),
      dkimSelectors: records
        .filter((record) => record.type === "TXT" && record.name.endsWith(`._domainkey.${zone}`))
        .map((record) => record.name.slice(0, record.name.indexOf("._domainkey"))),
    },
    apexAddresses: records
      .filter((record) => record.name === zone && (record.type === "A" || record.type === "AAAA"))
      .map((record) => record.data),
    netRecord: netRecord
      ? { name: netRecord.name, type: netRecord.type, data: netRecord.data }
      : null,
    nameserverAddresses,
  };
}

function renderRecord(zone: ManagedDnsZoneName, record: DnsZoneRecord): string {
  const owner = record.name === zone ? "@" : relativeOwner(zone, record.name);
  const ttl = record.ttl === null ? "" : `${record.ttl} `;
  return `${owner} ${ttl}IN ${record.type} ${record.data}`;
}

function relativeOwner(zone: ManagedDnsZoneName, name: string): string {
  return name.endsWith(`.${zone}`) ? name.slice(0, -(zone.length + 1)) : name;
}

function normalizeTtl(ttl: number | null | undefined): number | null {
  if (ttl === null || ttl === undefined) return null;
  if (!Number.isInteger(ttl) || ttl < 30 || ttl > 604_800) {
    throw new Error("O TTL deve ser um inteiro entre 30 e 604800 segundos.");
  }
  return ttl;
}

function ensureTrailingDot(value: string): string {
  const trimmed = value.trim();
  return trimmed.endsWith(".") ? trimmed : `${trimmed}.`;
}
