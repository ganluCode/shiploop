/** Host drain orchestration only; durable execution/resource facts remain in their owners. */
export function createExecutionDrain(options: {
  /** Synchronously fence new claims, then await any already accepted scheduler work. */
  enter(): void | Promise<void>;
  pending(): readonly string[];
}) {
  let entered = false;
  let admissionSettled = false;
  let admissionFailed = false;
  return {
    enterQuiesce() {
      if (!entered) {
        entered = true;
        try {
          void Promise.resolve(options.enter()).then(() => { admissionSettled = true; }, () => { admissionFailed = true; });
        } catch { admissionFailed = true; }
      }
      return { accepted: options.pending().length };
    },
    async awaitQuiesce(budgetMs: number) {
      if (!Number.isFinite(budgetMs) || budgetMs < 0) throw new TypeError('Invalid execution drain budget');
      this.enterQuiesce();
      const deadline = performance.now() + budgetMs;
      for (;;) {
        const pending = [...options.pending(), ...(!admissionSettled ? ['execution_admission'] : [])];
        if (pending.length === 0) return { confirmed: true, pending };
        const remaining = deadline - performance.now();
        if (admissionFailed || remaining <= 0) return { confirmed: false, pending };
        await new Promise<void>(resolve => setTimeout(resolve, Math.min(25, remaining)));
      }
    },
  };
}
