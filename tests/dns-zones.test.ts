import { describe, expect, test } from "bun:test";
import {
  bumpSoaSerial,
  inspectDnsZoneFile,
  parseDnsZone,
  replaceDnsRecords,
  removeDnsRecord,
  renderDnsZone,
  upsertDnsRecord,
  validateDnsZoneFile,
} from "../src/dns-zones.ts";

const zoneFile = (zone: string) => `$ORIGIN ${zone}.
$TTL 3600
@ IN SOA ns1.hoda5.com. hostmaster.hoda5.com. (
  2026110101 3600 900 1209600 300
)
@ IN NS ns1.hoda5.com.
  IN NS ns2.hoda5.com.
@ IN A 192.0.2.10
`;

const fullZoneFile = (zone: "hoda5.com" | "teintinu.com") => `${zoneFile(zone)}
www IN A 192.0.2.20
@ IN MX 10 mail.hoda5.com.
mail IN A 192.0.2.30
@ IN TXT "v=spf1 include:_spf.google.com ~all"
_dmarc IN TXT "v=DMARC1; p=quarantine"
google._domainkey IN TXT "v=DKIM1; k=rsa; p=MIIBIjANBgkq"
* IN A 192.0.2.40
${zone === "hoda5.com" ? "ns1 IN A 192.0.2.10\nns2 IN A 192.0.2.11\n" : "net IN A 203.0.113.7\n"}`;

describe("validateDnsZoneFile", () => {
  test("accepts a zone file with the managed primary and both nameservers", () => {
    expect(validateDnsZoneFile("hoda5.com", zoneFile("hoda5.com"))).toBe(zoneFile("hoda5.com"));
  });

  test("requires the zone SOA and apex NS records to point to the managed nameservers", () => {
    expect(() => validateDnsZoneFile(
      "teintinu.com",
      zoneFile("teintinu.com").replace("ns1.hoda5.com. hostmaster", "dns.example.net. hostmaster"),
    )).toThrow("ns1.hoda5.com.");
    expect(() => validateDnsZoneFile(
      "teintinu.com",
      zoneFile("teintinu.com").replace("  IN NS ns2.hoda5.com.\n", ""),
    )).toThrow("ns1.hoda5.com. e ns2.hoda5.com.");
  });

  test("rejects foreign origins, includes, unsupported directives, and oversized input", () => {
    expect(() => validateDnsZoneFile(
      "hoda5.com",
      zoneFile("hoda5.com").replace("$ORIGIN hoda5.com.", "$ORIGIN other.example."),
    )).toThrow("$ORIGIN");
    expect(() => validateDnsZoneFile(
      "hoda5.com",
      `${zoneFile("hoda5.com")}$INCLUDE /etc/passwd\n`,
    )).toThrow("$INCLUDE");
    expect(() => validateDnsZoneFile(
      "hoda5.com",
      `${zoneFile("hoda5.com")}$GENERATE 1-10 host$ A 192.0.2.1\n`,
    )).toThrow("$GENERATE");
    expect(() => validateDnsZoneFile(
      "hoda5.com",
      `${zoneFile("hoda5.com")}${"x".repeat(256 * 1024)}`,
    )).toThrow("excede o limite");
  });

  test("preserves semicolons inside quoted TXT data while permitting comments", () => {
    const contents = `${zoneFile("hoda5.com")}_verify IN TXT "token;still-data" ; note\n`;
    expect(validateDnsZoneFile("hoda5.com", contents)).toBe(contents);
  });
});

describe("parseDnsZone", () => {
  test("extracts records with inherited owners, wildcards and service labels", () => {
    const parsed = parseDnsZone("hoda5.com", fullZoneFile("hoda5.com"));
    expect(parsed.summary.recordCount).toBe(parsed.records.length);
    expect(parsed.records).toContainEqual({ name: "www.hoda5.com", type: "A", ttl: null, data: "192.0.2.20" });
    expect(parsed.records).toContainEqual({ name: "*.hoda5.com", type: "A", ttl: null, data: "192.0.2.40" });
    expect(parsed.records).toContainEqual({
      name: "_dmarc.hoda5.com",
      type: "TXT",
      ttl: null,
      data: "\"v=DMARC1; p=quarantine\"",
    });
    expect(parsed.records.filter((record) => record.type === "NS")).toHaveLength(2);
    expect(parsed.summary.mail.mxHosts).toEqual(["10 mail.hoda5.com."]);
    expect(parsed.summary.mail.spf).toBe(true);
    expect(parsed.summary.mail.dmarc).toBe(true);
    expect(parsed.summary.mail.dkimSelectors).toEqual(["google"]);
    expect(parsed.summary.typeCounts).toMatchObject({ A: 6, MX: 1, NS: 2, SOA: 1, TXT: 3 });
    expect(parsed.summary.nameserverAddresses).toEqual({
      "ns1.hoda5.com": ["192.0.2.10"],
      "ns2.hoda5.com": ["192.0.2.11"],
    });
    expect(parsed.summary.soa.serial).toBe(2026110101);
    expect(parsed.warnings.map(({ code }) => code)).not.toContain("MX_MISSING");
  });

  test("detects the net.teintinu.com record used by the manager", () => {
    expect(parseDnsZone("teintinu.com", fullZoneFile("teintinu.com")).summary.netRecord)
      .toEqual({ name: "net.teintinu.com", type: "A", data: "203.0.113.7" });
    expect(parseDnsZone("teintinu.com", zoneFile("teintinu.com")).summary.netRecord).toBeNull();
  });

  test("warns about missing mail, site and nameserver records without blocking import", () => {
    const parsed = parseDnsZone("teintinu.com", zoneFile("teintinu.com"));
    const codes = parsed.warnings.map(({ code }) => code);
    expect(codes).toContain("MX_MISSING");
    expect(codes).toContain("SPF_MISSING");
    expect(codes).toContain("DMARC_MISSING");
    expect(codes).toContain("DKIM_MISSING");
    expect(codes).toContain("NET_RECORD_MISSING");
  });

  test("warns about missing A records for the managed nameservers in hoda5.com", () => {
    expect(parseDnsZone("hoda5.com", zoneFile("hoda5.com")).warnings.map(({ code }) => code))
      .toContain("NAMESERVER_ADDRESS_MISSING");
  });

  test("warns when the SOA serial decreases", () => {
    const parsed = parseDnsZone("hoda5.com", fullZoneFile("hoda5.com"), { previousSerial: 2027010101 });
    expect(parsed.warnings.map(({ code }) => code)).toContain("SOA_SERIAL_DECREASED");
  });

  test("rejects out-of-zone owners, conflicting CNAME data and unknown record types", () => {
    expect(() => parseDnsZone(
      "teintinu.com",
      `${zoneFile("teintinu.com")}ns1.hoda5.com. IN A 192.0.2.10\n`,
    )).toThrow("fora da zona");
    expect(() => parseDnsZone(
      "hoda5.com",
      `${zoneFile("hoda5.com")}www IN CNAME alvo.hoda5.com.\nwww IN A 192.0.2.50\n`,
    )).toThrow("CNAME");
    expect(() => parseDnsZone(
      "hoda5.com",
      `${zoneFile("hoda5.com")}www IN WEIRD 192.0.2.50\n`,
    )).toThrow("não é suportado");
    expect(() => parseDnsZone(
      "hoda5.com",
      `${zoneFile("hoda5.com")}www IN A 192.0.2.999\n`,
    )).toThrow("IPv4 válido");
    expect(() => parseDnsZone(
      "hoda5.com",
      zoneFile("hoda5.com").replace("$TTL 3600", "$TTL abc"),
    )).toThrow("$TTL");
    expect(() => parseDnsZone(
      "hoda5.com",
      `${zoneFile("hoda5.com")}quebrado IN TXT "sem fim\n`,
    )).toThrow("aspas");
    expect(() => parseDnsZone(
      "hoda5.com",
      `${zoneFile("hoda5.com")}grupo IN MX 10 mail.hoda5.com. (\n`,
    )).toThrow("parênteses");
    expect(() => parseDnsZone(
      "hoda5.com",
      `${zoneFile("hoda5.com")}txt IN TXT sem-quote-ok\n`,
    )).not.toThrow();
  });

  test("deduplicates identical records and keeps the first occurrence", () => {
    const parsed = parseDnsZone(
      "hoda5.com",
      `${zoneFile("hoda5.com")}dup IN A 192.0.2.60\ndup IN A 192.0.2.60\n`,
    );
    expect(parsed.records.filter((record) => record.name === "dup.hoda5.com")).toHaveLength(1);
  });

  test("reports inspectable validation errors without throwing", () => {
    const result = inspectDnsZoneFile("hoda5.com", "not a zone");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("IPv4 válido");
  });
});

describe("zone record editing", () => {
  const parsed = () => parseDnsZone("teintinu.com", fullZoneFile("teintinu.com"));

  test("replaces singleton records and keeps other types intact", () => {
    const zone = parsed();
    const updated = upsertDnsRecord("teintinu.com", zone.records, {
      name: "net",
      type: "A",
      data: "198.51.100.9",
      ttl: 300,
    });
    expect(updated.filter((record) => record.name === "net.teintinu.com" && record.type === "A"))
      .toEqual([{ name: "net.teintinu.com", type: "A", ttl: 300, data: "198.51.100.9" }]);
    expect(updated.filter((record) => record.type === "TXT").length)
      .toBe(zone.records.filter((record) => record.type === "TXT").length);
  });

  test("appends TXT records instead of replacing different values", () => {
    const zone = parsed();
    const updated = upsertDnsRecord("teintinu.com", zone.records, {
      name: "@",
      type: "TXT",
      data: "\"google-site-verification=abc\"",
    });
    expect(updated.filter((record) => record.name === "teintinu.com" && record.type === "TXT"))
      .toHaveLength(2);
  });

  test("guards the SOA, apex NS records and out-of-zone names", () => {
    const zone = parsed();
    expect(() => upsertDnsRecord("teintinu.com", zone.records, {
      name: "@",
      type: "SOA",
      data: "ns1.hoda5.com. hostmaster.teintinu.com. 1 2 3 4 5",
    })).toThrow("SOA");
    expect(() => upsertDnsRecord("teintinu.com", zone.records, {
      name: "@",
      type: "NS",
      data: "ns9.example.net.",
    })).toThrow("fixos");
    expect(() => upsertDnsRecord("teintinu.com", zone.records, {
      name: "net.hoda5.com.",
      type: "A",
      data: "198.51.100.9",
    })).toThrow("fora da zona");
    expect(() => removeDnsRecord("teintinu.com", zone.records, "@", "NS")).toThrow("obrigatórios");
    expect(() => removeDnsRecord("teintinu.com", zone.records, "nao-existe", "A")).toThrow("Não existe");
    expect(() => upsertDnsRecord("teintinu.com", zone.records, {
      name: "www",
      type: "A",
      data: "198.51.100.9",
      ttl: 5,
    })).toThrow("TTL");
  });

  test("removes a record by name and type", () => {
    const zone = parsed();
    const updated = removeDnsRecord("teintinu.com", zone.records, "net", "A");
    expect(updated.some((record) => record.name === "net.teintinu.com")).toBe(false);
    expect(updated.some((record) => record.type === "SOA")).toBe(true);
  });

  test("treats a fully qualified name inside the zone as absolute", () => {
    const zone = parsed();
    const updated = upsertDnsRecord("teintinu.com", zone.records, {
      name: "api.teintinu.com",
      type: "A",
      data: "198.51.100.10",
    });
    expect(updated.filter((record) => record.type === "A" && record.name.startsWith("api.")).map((record) => record.name))
      .toEqual(["api.teintinu.com"]);
  });

  test("replaces all A records of a hostname and bumps the SOA serial", () => {
    const zone = parsed();
    const replaced = replaceDnsRecords("teintinu.com", zone.records, "net.teintinu.com", "A", [
      "198.51.100.1",
      "198.51.100.2",
    ]);
    expect(replaced.filter((record) => record.name === "net.teintinu.com").map((record) => record.data))
      .toEqual(["198.51.100.1", "198.51.100.2"]);
    const before = parseDnsZone("teintinu.com", zone.contents).summary.soa.serial;
    const bumped = bumpSoaSerial("teintinu.com", replaced);
    const serial = bumped.find((record) => record.type === "SOA")!.data.split(" ")[2];
    expect(Number(serial)).toBe(before + 1);
  });

  test("round-trips through render and parse without losing records", () => {
    const zone = parsed();
    const rendered = renderDnsZone("teintinu.com", zone.records);
    const reparsed = parseDnsZone("teintinu.com", rendered);
    expect(reparsed.records).toHaveLength(zone.records.length);
    expect(reparsed.summary.typeCounts).toEqual(zone.summary.typeCounts);
    expect(reparsed.summary.netRecord).toEqual(zone.summary.netRecord);
  });
});
