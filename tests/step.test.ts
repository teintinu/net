import { describe, expect, test } from "bun:test";
import { runVerifiedStep, StepNotValidatedError, type StepProgress } from "../src/step.ts";

describe("contrato dos passos: verificar → executar → verificar → marcar", () => {
  test("marca como validado sem executar quando a verificação inicial já confirma", async () => {
    const progress: StepProgress[] = [];
    let acted = false;
    const outcome = await runVerifiedStep({
      id: "firewall",
      verify: async () => ({ done: true, detail: "UFW com as regras necessárias" }),
      act: async () => {
        acted = true;
        return "não deveria executar";
      },
      onProgress: (update) => progress.push(update),
    });

    expect(acted).toBe(false);
    expect(outcome).toMatchObject({ alreadyDone: true, acted: false });
    expect(progress).toEqual([{
      stepId: "firewall",
      state: "skipped",
      message: "Já estava validado: UFW com as regras necessárias",
    }]);
  });

  test("executa e só marca como concluído depois da verificação final", async () => {
    let checks = 0;
    const progress: StepProgress[] = [];
    const outcome = await runVerifiedStep({
      id: "bind9",
      verify: async () => {
        checks += 1;
        return checks === 1
          ? { done: false, detail: "BIND9 não instalado" }
          : { done: true, detail: "BIND9 ativo com 2/2 zonas" };
      },
      act: async () => "BIND9 instalado e zonas publicadas",
      onProgress: (update) => progress.push(update),
    });

    expect(outcome).toMatchObject({ alreadyDone: false, acted: true });
    expect(progress.map((update) => update.state)).toEqual(["running", "completed"]);
    expect(progress.at(-1)?.message).toContain("Verificado: BIND9 ativo com 2/2 zonas");
  });

  test("não marca como concluído se a verificação final falhar", async () => {
    const progress: StepProgress[] = [];
    await expect(runVerifiedStep({
      id: "ingress",
      verify: async () => ({ done: false, detail: "Ingress ainda não existe" }),
      act: async () => "Ingress aplicado",
      onProgress: (update) => progress.push(update),
    })).rejects.toBeInstanceOf(StepNotValidatedError);

    expect(progress.some((update) => update.state === "completed")).toBe(false);
    expect(progress.at(-1)?.state).toBe("failed");
  });

  test("passo manual sem ação de escrita falha com instruções para resolver", async () => {
    await expect(runVerifiedStep({
      id: "delegation",
      verify: async () => ({ done: false, detail: "NS públicos ainda são da Name.com" }),
      resolutionIfIncomplete: "Altere os nameservers no painel da Name.com.",
    })).rejects.toMatchObject({
      code: "STEP_NOT_VALIDATED",
      recovery: "Altere os nameservers no painel da Name.com.",
    });
  });
});
