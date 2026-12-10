import { WorkflowName } from "../core/constants.js";
import type { Workflow } from "../core/domain.js";
import { AltarWorkflow } from "./altar-workflow.js";
import { BerkasWorkflow } from "./berkas-workflow.js";
import { CalnatWorkflow } from "./calnat-workflow.js";
import { ExtinctionWorkflow } from "./extinction-workflow.js";
import { FurnaceWorkflow } from "./furnace-workflow.js";
import { TrialForestWorkflow } from "./trial-forest-workflow.js";

const WORKFLOWS: Partial<Record<WorkflowName, () => Workflow>> = {
  [WorkflowName.Berkas]: () => new BerkasWorkflow(),
  [WorkflowName.Altar]: () => new AltarWorkflow(),
  [WorkflowName.Furnace]: () => new FurnaceWorkflow(),
  [WorkflowName.TrialForest]: () => new TrialForestWorkflow(),
  [WorkflowName.Calnat]: () => new CalnatWorkflow(),
  [WorkflowName.Extinction]: () => new ExtinctionWorkflow(),
};

export function resolveWorkflow(rawName: string): Workflow {
  const normalized = rawName.trim().toLowerCase() as WorkflowName;
  const factory = WORKFLOWS[normalized];
  if (!factory) {
    const available = Object.keys(WORKFLOWS).join(", ");
    throw new Error(
      `Workflow "${rawName}" nao implementado. Disponiveis: ${available}`,
    );
  }
  return factory();
}
