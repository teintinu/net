import { describe, expect, test } from "bun:test";
import { mergeForeignRecords, resolveProjectDnsTargets } from "../src/project-dns.ts";
import { effectiveOrigin } from "../src/api.ts";
import type { Inventory } from "../src/inventory.ts";

const baseZone = `$ORIGIN teintinu.com.
$TTL 3600
@ IN SOA ns1.hoda5.com. hostmaster.teintinu.com. 2026110108 3600 900 1209600 300
@ IN NS ns1.hoda5.com.
@ IN NS ns2.hoda5.com.
ns1.hoda5.com IN A 187.41.110.244
ns2.hoda5.com IN A 187.124.248.88
net IN A 187.124.248.88
net IN A 187.41.110.244
`;

const publishedWithEcovila = baseZone.replace(
  "net IN A 187.124.248.88",
  "ecovila IN A 187.124.248.88\nnet IN A 187.124.248.88",
);

describe("mergeForeignRecords", () => {
  test("incorpora registros que existem só na zona publicada", () => {
    const { contents, added } = mergeForeignRecords(
      "teintinu.com",
      baseZone,
      publishedWithEcovila,
    );
    expect(added.some((entry) => entry.includes("ecovila") && entry.includes("|A|"))).toBe(true);
    expect(contents).toContain("ecovila");
    expect(contents).toContain("net");
    expect(contents).toContain("ns1.hoda5.com");
  });

  test("não mexe em nada quando a cópia local já cobre a publicada", () => {
    const { contents, added } = mergeForeignRecords("teintinu.com", baseZone, baseZone);
    expect(added).toEqual([]);
    expect(contents).toBe(baseZone);
  });

  test("ignora o SOA, cujo serial sempre difere", () => {
    const published = baseZone.replace("2026110108", "2026110199");
    const { added } = mergeForeignRecords("teintinu.com", baseZone, published);
    expect(added).toEqual([]);
  });

  test("preserva o SOA e os NS da cópia local", () => {
    const { contents } = mergeForeignRecords("teintinu.com", baseZone, publishedWithEcovila);
    expect(contents).toContain("2026110108");
    expect(contents).toContain("@ IN NS ns2.hoda5.com.");
  });
});

describe("resolveProjectDnsTargets", () => {
  const inventory = {
    listProjects: () => [
      { id: "net", hostname: "net.teintinu.com", zone: "teintinu.com" },
      { id: "upr-explicacao", hostname: "upr-explicacao.teintinu.com", zone: "teintinu.com" },
      { id: "sem-zona", hostname: "app.exemplo.com", zone: null },
      { id: "zona-estranha", hostname: "app.outro.com", zone: "outro.com" },
    ],
  } as unknown as Inventory;

  test("inclui projetos do catálogo que declaram zona gerenciada", () => {
    const ids = resolveProjectDnsTargets(inventory).map((target) => target.projectId);
    expect(ids).toContain("net");
    expect(ids).toContain("upr-explicacao");
  });

  test("ignora projetos sem zona gerenciada", () => {
    const ids = resolveProjectDnsTargets(inventory).map((target) => target.projectId);
    expect(ids).not.toContain("sem-zona");
    expect(ids).not.toContain("zona-estranha");
  });

  test("não duplica os projetos fixos", () => {
    const ids = resolveProjectDnsTargets(inventory).map((target) => target.projectId);
    expect(ids.filter((id) => id === "net")).toHaveLength(1);
  });
});

describe("effectiveOrigin", () => {
  test("usa x-forwarded-proto quando o pod recebe HTTP atrás do proxy", () => {
    const request = new Request("http://net.teintinu.com/api/projects", {
      headers: { "x-forwarded-proto": "https" },
    });
    expect(effectiveOrigin(request, new URL(request.url))).toBe("https://net.teintinu.com");
  });

  test("mantém a origem local quando não há proxy", () => {
    const request = new Request("http://127.0.0.1:17777/api/projects");
    expect(effectiveOrigin(request, new URL(request.url))).toBe("http://127.0.0.1:17777");
  });

  test("aceita lista de protocolos encaminhados (primeiro vence)", () => {
    const request = new Request("http://net.teintinu.com/api/projects", {
      headers: { "x-forwarded-proto": "https, http" },
    });
    expect(effectiveOrigin(request, new URL(request.url))).toBe("https://net.teintinu.com");
  });
});
