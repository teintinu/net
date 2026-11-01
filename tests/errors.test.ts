import { describe, expect, test } from "bun:test";
import { explainSshFailure, explainSshStatus } from "../src/errors.ts";

describe("SSH error messages", () => {
  test("maps common connection failures to clear recovery guidance", () => {
    expect(explainSshFailure("Connection refused")).toMatchObject({
      code: "SSH_CONNECTION_REFUSED",
      status: 502,
      recovery: expect.stringContaining("serviço SSH"),
    });
    expect(explainSshFailure("Permission denied (publickey)")).toMatchObject({
      code: "SSH_AUTHENTICATION_FAILED",
      recovery: expect.stringContaining("chave pública do app"),
    });
    expect(explainSshFailure("Host key verification failed")).toMatchObject({
      code: "SSH_HOST_KEY_MISMATCH",
      recovery: expect.stringContaining("fingerprint"),
    });
  });

  test("maps SSH identity generation failures to clear recovery guidance", () => {
    expect(explainSshFailure("ssh-keygen terminou com código 255.")).toMatchObject({
      code: "SSH_KEY_GENERATION_FAILED",
      message: "Não foi possível gerar a identidade SSH do app.",
    });
    expect(explainSshStatus("connect timed out")).toContain("firewall");
  });

  test("explains missing administrative privileges during preparation", () => {
    expect(explainSshFailure("É necessário acesso root ou sudo sem interação.")).toMatchObject({
      code: "SSH_PRIVILEGE_REQUIRED",
      status: 403,
      recovery: expect.stringContaining("sudo sem interação"),
    });
  });

  test("explains when the app identity has not been generated", () => {
    expect(explainSshFailure("SSH_IDENTITY_NOT_GENERATED")).toMatchObject({
      code: "SSH_IDENTITY_NOT_GENERATED",
      message: "A chave SSH própria do app ainda não foi gerada.",
      recovery: expect.stringContaining("chave pública"),
      status: 409,
    });
  });
});
