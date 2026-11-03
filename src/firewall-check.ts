import { spawn } from "node:child_process";
import type { ManagedNode } from "./node.ts";
import {
  hasManagedSshPrivateKey,
  knownHostsPath,
  sshIdentityArguments,
  sshMultiplexingArguments,
} from "./ssh.ts";

export interface DnsFirewallCheck {
  sourceHost: string;
  targetHost: string;
  targetAddress: string;
  udp53: boolean;
  tcp53: boolean;
  validated: boolean;
  checkedAt: string;
}

type RemoteRunner = (source: ManagedNode, command: string) => Promise<string>;

export async function testDnsFirewallFromPeer(
  source: ManagedNode,
  target: ManagedNode,
  options: {
    hasSshIdentity?: typeof hasManagedSshPrivateKey;
    runRemote?: RemoteRunner;
  } = {},
): Promise<DnsFirewallCheck> {
  if (source.host === target.host) {
    throw new Error("O teste de firewall exige dois nós diferentes.");
  }
  const hasSshIdentity = options.hasSshIdentity ?? hasManagedSshPrivateKey;
  if (!await hasSshIdentity()) {
    throw new Error("A chave SSH própria do app ainda não foi gerada.");
  }

  const runRemote = options.runRemote ?? runRemoteProbe;
  const output = await runRemote(source, buildProbeCommand(target.host));
  const values = parseProbeResult(output);
  return {
    sourceHost: source.host,
    targetHost: target.host,
    targetAddress: values.targetAddress,
    udp53: values.udp53,
    tcp53: values.tcp53,
    validated: values.udp53 && values.tcp53,
    checkedAt: new Date().toISOString(),
  };
}

function parseProbeResult(output: string): {
  targetAddress: string;
  udp53: boolean;
  tcp53: boolean;
} {
  const values = new Map<string, string>();
  for (const line of output.trim().split(/\r?\n/)) {
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator);
    if (values.has(key)) {
      throw new Error(`O teste remoto repetiu o campo '${key}'.`);
    }
    values.set(key, line.slice(separator + 1).trim());
  }

  const targetAddress = values.get("TARGET_ADDRESS");
  const udp = values.get("UDP_53");
  const tcp = values.get("TCP_53");
  if (!targetAddress || targetAddress.length > 64 || !udp || !tcp) {
    throw new Error("O teste remoto não retornou um resultado válido para TCP/UDP 53.");
  }
  if (!["passed", "failed"].includes(udp) || !["passed", "failed"].includes(tcp)) {
    throw new Error("O teste remoto retornou um estado inválido para TCP/UDP 53.");
  }
  return {
    targetAddress,
    udp53: udp === "passed",
    tcp53: tcp === "passed",
  };
}

function buildProbeCommand(targetHost: string): string {
  return `python3 -c ${shellQuote(pythonProbe)} ${shellQuote(targetHost)}`;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const pythonProbe = `import socket
import struct
import sys

host = sys.argv[1]
transaction_id = 27183
labels = b"".join(bytes((len(label),)) + label.encode("ascii") for label in "hoda5.com".split("."))
question = struct.pack("!HHHHHH", transaction_id, 0, 1, 0, 0, 0) + labels + b"\\0" + struct.pack("!HH", 6, 1)

def receive_exact(probe, length):
    received = bytearray()
    while len(received) < length:
        chunk = probe.recv(length - len(received))
        if not chunk:
            return None
        received.extend(chunk)
    return bytes(received)

try:
    address = socket.getaddrinfo(host, 53, socket.AF_INET, socket.SOCK_DGRAM)[0][4][0]
except (OSError, IndexError):
    print("TARGET_ADDRESS=unresolved")
    print("UDP_53=failed")
    print("TCP_53=failed")
    sys.exit(0)

def valid_soa(response):
    if len(response) < 12:
        return False
    response_id, flags, questions, answers, _, _ = struct.unpack("!HHHHHH", response[:12])
    return response_id == transaction_id and flags & 0x8000 != 0 and flags & 0x0400 != 0 and flags & 0x000F == 0 and questions == 1 and answers > 0

udp_result = "failed"
try:
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        probe.settimeout(3)
        probe.sendto(question, (address, 53))
        response, _ = probe.recvfrom(4096)
        if valid_soa(response):
            udp_result = "passed"
except OSError:
    pass

tcp_result = "failed"
try:
    with socket.create_connection((address, 53), timeout=3) as probe:
        probe.settimeout(3)
        probe.sendall(struct.pack("!H", len(question)) + question)
        prefix = receive_exact(probe, 2)
        if prefix is not None:
            response_length = struct.unpack("!H", prefix)[0]
            response = receive_exact(probe, response_length)
            if response is not None and valid_soa(response):
                tcp_result = "passed"
except OSError:
    pass

print("TARGET_ADDRESS=" + address)
print("UDP_53=" + udp_result)
print("TCP_53=" + tcp_result)`;

const probeTimeoutMs = 20_000;

function runRemoteProbe(source: ManagedNode, command: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const process = spawn(
      "ssh",
      [
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=yes",
        "-o", `UserKnownHostsFile=${knownHostsPath}`,
        "-o", "GlobalKnownHostsFile=/dev/null",
        ...sshIdentityArguments(),
        ...sshMultiplexingArguments(),
        "-o", "ConnectTimeout=5",
        "-p", String(source.port),
        `${source.user}@${source.host}`,
        command,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve(stdout);
    };
    const timeout = setTimeout(() => {
      process.kill("SIGTERM");
      finish(new Error("Timeout aguardando o teste remoto do firewall DNS."));
    }, probeTimeoutMs);

    process.stdout.setEncoding("utf8");
    process.stderr.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => {
      stdout = `${stdout}${chunk}`.slice(-4_096);
    });
    process.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-2_000);
    });
    process.once("error", (error) => {
      finish(new Error(`Não foi possível iniciar SSH para testar o firewall: ${error.message}`));
    });
    process.once("close", (code) => {
      if (code !== 0) {
        finish(new Error(stderr.trim() || `Teste remoto terminou com código ${String(code)}.`));
      } else {
        finish();
      }
    });
  });
}
