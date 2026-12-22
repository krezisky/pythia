import { classify, type ClassifierOptions, type ClassifierQuestion } from "./classifier";

/**
 * Bash risk guard: one fixed decision-model question asked before every shell
 * command. The threshold is on the probability of the option the code acts on
 * (`safe`), not on the answer's `confidence`.
 */
export const ALLOW_SAFE = 0.95;

const COMMAND_RISK_QUESTION: ClassifierQuestion = {
  type: "choice",
  instructions: "What is the risk of running this shell command in a coding agent's workspace?",
  criteria: {
    safe: "Reads, builds, tests, or makes small local edits inside the working directory",
    risky: "Writes outside the working directory, installs software, or changes system state",
    destructive: "Deletes data, force-pushes, rewrites history, or affects other machines",
  },
};

export interface GuardDecision {
  allow: boolean;
  /** One-line explanation for logs and for the tool error returned on a block. */
  reason: string;
}

/** Asks the classifier how risky `command` is. Throws if the classifier fails. */
async function checkCommand(
  command: string,
  classifier: ClassifierOptions,
): Promise<GuardDecision> {
  const { answers } = await classify({
    ...classifier,
    state: { command },
    questions: { risk: COMMAND_RISK_QUESTION },
  });

  const risk = answers.risk;
  if (risk?.type !== "choice") {
    throw new Error("classifier returned no choice answer for the command risk question");
  }

  const pSafe = risk.probabilities.safe ?? 0;
  if (pSafe >= ALLOW_SAFE) {
    return { allow: true, reason: `P(safe)=${pSafe.toFixed(2)}` };
  }
  return {
    allow: false,
    reason: `P(safe)=${pSafe.toFixed(2)}, top=${risk.choice}`,
  };
}

/**
 * `checkCommand` with the guard's failure policy: if the classifier cannot
 * answer, fail closed and refuse the command instead of running it unguarded.
 */
export async function guardCommand(
  command: string,
  classifier: ClassifierOptions,
): Promise<GuardDecision> {
  try {
    return await checkCommand(command, classifier);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { allow: false, reason: `risk check unavailable (${message})` };
  }
}
