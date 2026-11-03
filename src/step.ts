/**
 * Contrato obrigatório de uma etapa de preparação:
 *
 *   1. VERIFICAR se já está feita;
 *   2. se não estiver, EXECUTAR (ou pedir, com instruções claras, quando for manual);
 *   3. VERIFICAR de novo e só então MARCAR como concluída.
 *
 * Nenhuma etapa pode ser marcada como validada sem a verificação final. Este módulo é a
 * implementação única desse ciclo; telas e relatórios só refletem os desfechos daqui.
 */

export interface StepProgress {
  stepId: string;
  state: "running" | "completed" | "skipped" | "failed";
  message: string;
}

export interface StepVerification {
  done: boolean;
  detail: string;
}

export type StepReporter = (progress: StepProgress) => void;

export class StepNotValidatedError extends Error {
  code = "STEP_NOT_VALIDATED";
  recovery: string;
  stepId: string;

  constructor(stepId: string, message: string, recovery: string) {
    super(message);
    this.name = "StepNotValidatedError";
    this.stepId = stepId;
    this.recovery = recovery;
  }
}

export interface VerifiedStepOptions {
  id: string;
  /** Verificação inicial (somente leitura). */
  verify: () => Promise<StepVerification>;
  /** Execução do que falta. Só é chamada quando `verify()` diz que não está feito. */
  act?: () => Promise<string>;
  onProgress?: StepReporter;
  /** Texto do "Como resolver" quando a verificação final falhar. */
  resolutionIfIncomplete?: string;
}

export interface StepOutcome {
  id: string;
  /** Já estava pronto antes de qualquer alteração. */
  alreadyDone: boolean;
  /** A etapa executou alguma alteração. */
  acted: boolean;
  detail: string;
}

export async function runVerifiedStep(options: VerifiedStepOptions): Promise<StepOutcome> {
  const report = options.onProgress ?? (() => {});
  const before = await options.verify();

  if (before.done) {
    report({ stepId: options.id, state: "skipped", message: `Já estava validado: ${before.detail}` });
    return { id: options.id, alreadyDone: true, acted: false, detail: before.detail };
  }

  if (!options.act) {
    const message = `Falta concluir: ${before.detail}`;
    report({ stepId: options.id, state: "failed", message });
    throw new StepNotValidatedError(
      options.id,
      message,
      options.resolutionIfIncomplete ?? "Siga as instruções desta etapa no painel.",
    );
  }

  report({ stepId: options.id, state: "running", message: before.detail });
  const actDetail = await options.act();

  const after = await options.verify();
  if (!after.done) {
    const message = `A execução terminou, mas a verificação não confirmou a etapa: ${after.detail}`;
    report({ stepId: options.id, state: "failed", message });
    throw new StepNotValidatedError(
      options.id,
      message,
      options.resolutionIfIncomplete
        ?? "A etapa não foi marcada como concluída. O app repete automaticamente; se persistir, veja o detalhe exibido nesta etapa.",
    );
  }

  report({
    stepId: options.id,
    state: "completed",
    message: actDetail === after.detail ? after.detail : `${actDetail} Verificado: ${after.detail}`,
  });
  return { id: options.id, alreadyDone: false, acted: true, detail: after.detail };
}
