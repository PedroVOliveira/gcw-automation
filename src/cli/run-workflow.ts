import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchPersistentGameBrowser } from "../core/browser.js";
import { StopConditionKind, WorkflowName } from "../core/constants.js";
import type {
  ExecutionPlan,
  ExecutionPlanItem,
  RunSummary,
} from "../core/domain.js";
import { StateSensor } from "../core/state-sensor.js";
import { runExecutionPlanItem } from "../core/workflow-runner.js";
import { parseRunWorkflowCliArgs, type RunWorkflowCliArgs } from "./args.js";

export async function loadExecutionItems(
  args: RunWorkflowCliArgs,
): Promise<readonly ExecutionPlanItem[]> {
  if (args.planPath) {
    const raw = await fs.readFile(args.planPath, "utf-8");
    const plan = JSON.parse(raw) as ExecutionPlan;
    return plan.items;
  }

  return [
    {
      characterId: args.character,
      workflow: args.workflow as WorkflowName,
      stopCondition: args.untilDepleted
        ? { kind: StopConditionKind.UntilDepleted }
        : { kind: StopConditionKind.MaxRuns, maxRuns: args.maxRuns },
      maxRetries: args.retries,
      stopOnFailure: args.stopOnFailure,
      difficulty: args.difficulty,
    },
  ];
}

function printSummary(summaries: readonly RunSummary[]): void {
  console.log("\n================ RESUMO DA EXECUCAO ================");
  for (const summary of summaries) {
    console.log(
      `- ${summary.workflow} (${summary.characterId}): vitorias=${summary.victories} | derrotas=${summary.defeats} | falhas=${summary.failures} | duracao=${(summary.totalDurationMs / 1000).toFixed(1)}s${summary.aborted ? " [ABORTADO]" : ""}`,
    );
  }
  console.log("====================================================\n");
}

async function main(): Promise<void> {
  const args = parseRunWorkflowCliArgs(process.argv.slice(2));
  const items = await loadExecutionItems(args);

  let aborted = false;
  const onSignal = (): void => {
    if (aborted) {
      return;
    }
    aborted = true;
    console.log("\nSinal de interrupcao recebido. Encerrando com seguranca...");
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const session = await launchPersistentGameBrowser();
  const sensor = new StateSensor(session.page);
  sensor.attach();

  const summaries: RunSummary[] = [];

  try {
    for (const item of items) {
      if (aborted) {
        break;
      }
      const summary = await runExecutionPlanItem(
        session.context,
        session.page,
        sensor,
        item,
        args.keymap,
        () => aborted,
      );
      summaries.push(summary);
      if (item.stopOnFailure && (summary.defeats > 0 || summary.failures > 0)) {
        break;
      }
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await session.close();
    printSummary(summaries);
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
const currentFilePath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath === currentFilePath) {
  main().catch((error: unknown) => {
    console.error("Erro fatal em run-workflow:", error);
    process.exitCode = 1;
  });
}
