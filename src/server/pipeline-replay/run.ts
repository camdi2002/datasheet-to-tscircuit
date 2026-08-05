import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type {
  PipelineDefinition,
  PipelineExecutionTarget,
  PipelineJsonValue,
  PipelineOutputMap,
  PipelineRunResult,
  PipelineTaskInputEnvelope,
} from "@/shared/pipeline-types"
import { APPLICATION_PIPELINE, COMPONENT_PIPELINE } from "../component-workflow"
import type {
  ApplicationPipelineOutputs,
  ComponentPipelineContext,
  ComponentPipelineOutputs,
  ComponentPipelineServices,
} from "../component-workflow/types"
import { TsciAgentClient } from "../infrastructure/agent"
import { BunProcessRunner } from "../infrastructure/process"
import { JobStore } from "../job-store"
import { restorePersistedJobs } from "../job-restorer"
import { ModelRunStore } from "../model-run-store"
import { MODEL_PIPELINE } from "../model-workflow"
import type {
  ModelPipelineContext,
  ModelPipelineOutputs,
  ModelPipelineServices,
} from "../model-workflow/types"
import { ModelStrategyRegistry } from "../modeling"
import { runPipeline } from "../pipeline"
import { executeLocalNgspice } from "../spice-validation"
import { createReplayWorkspace } from "./workspace"

export type ReplayMode = "pipeline" | "task" | "from_task"

function requiredString(record: Readonly<Record<string, PipelineJsonValue>>, key: string): string {
  const value = record[key]
  if (typeof value !== "string" || !value.trim()) throw new Error(`Task context requires ${key}`)
  return value
}

function requiredBoolean(record: Readonly<Record<string, PipelineJsonValue>>, key: string): boolean {
  const value = record[key]
  if (typeof value !== "boolean") throw new Error(`Task context requires boolean ${key}`)
  return value
}

function requiredNumber(record: Readonly<Record<string, PipelineJsonValue>>, key: string): number {
  const value = record[key]
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Task context requires numeric ${key}`)
  }
  return value
}

function componentContext(record: Readonly<Record<string, PipelineJsonValue>>): ComponentPipelineContext {
  const additional_instructions = record.additional_instructions
  return {
    job_id: requiredString(record, "job_id"),
    job_dir: requiredString(record, "job_dir"),
    use_openai: requiredBoolean(record, "use_openai"),
    invocation_id: requiredString(record, "invocation_id"),
    ...(typeof additional_instructions === "string" ? { additional_instructions } : {}),
  }
}

function modelContext(record: Readonly<Record<string, PipelineJsonValue>>): ModelPipelineContext {
  return {
    model_run_id: requiredString(record, "model_run_id"),
    job_id: requiredString(record, "job_id"),
    job_dir: requiredString(record, "job_dir"),
    model_dir: requiredString(record, "model_dir"),
    use_openai: requiredBoolean(record, "use_openai"),
    max_repair_attempts: requiredNumber(record, "max_repair_attempts"),
    invocation_id: requiredString(record, "invocation_id"),
  }
}

function executionTarget<
  Outputs extends PipelineOutputMap,
  Context extends object,
  Services extends object,
>(input: {
  definition: PipelineDefinition<Outputs, Context, Services>
  mode: ReplayMode
  task_id?: string
  dependency_outputs: Readonly<Record<string, PipelineJsonValue>>
}): PipelineExecutionTarget<Outputs> {
  if (input.mode === "pipeline") return { mode: "pipeline" }
  const task = input.definition.stages.find(({ id }) => id === input.task_id)
  if (!task) throw new Error(`Pipeline ${input.definition.pipeline_id} has no task ${input.task_id}`)
  return {
    mode: input.mode === "task" ? "stage" : "from_stage",
    stage_id: task.id,
    dependency_outputs: input.dependency_outputs,
  }
}

function taskResult<Outputs extends PipelineOutputMap>(
  result: PipelineRunResult<Outputs>,
  task_id: string | undefined,
) {
  if (!task_id) return undefined
  return result.stage_results[task_id]
}

export interface PipelineReplaySummary {
  readonly version: 1
  readonly replay_id: string
  readonly mode: ReplayMode
  readonly pipeline_id: string
  readonly task_id?: string
  readonly source_run_id: string
  readonly status: "completed" | "failed" | "cancelled"
  readonly execution_dir: string
  readonly workspace_dir: string
  readonly pipeline_dir: string
  readonly events_path: string
  readonly summary_path: string
  readonly stage_results: unknown
  readonly selected_task_result?: unknown
}

export async function runPipelineReplay(input: {
  root_dir: string
  envelope: PipelineTaskInputEnvelope
  mode: ReplayMode
  task_id?: string
  output_dir?: string
}): Promise<PipelineReplaySummary> {
  if (input.mode !== "pipeline" && !input.task_id) throw new Error(`${input.mode} replay requires a task id`)
  const replay = await createReplayWorkspace({
    root_dir: input.root_dir,
    envelope: input.envelope,
    output_dir: input.output_dir,
  })
  const job_store = new JobStore()
  const model_run_store = new ModelRunStore()
  await restorePersistedJobs({ jobs_root: replay.jobs_root, job_store, model_run_store })
  const job_id = requiredString(replay.context, "job_id")
  if (!job_store.getJob(job_id)) throw new Error(`Replay workspace could not restore job ${job_id}`)

  const process_runner = new BunProcessRunner()
  const agent_client = new TsciAgentClient({
    process_runner,
    agent_bin: process.env.TSCI_AGENT_BIN ?? join(input.root_dir, "node_modules", ".bin", "tsci-agent"),
  })
  const tsci_bin = process.env.TSCI_BIN ?? join(input.root_dir, "node_modules", ".bin", "tsci")
  const run_dir = join(replay.execution_dir, "run")
  await mkdir(run_dir, { recursive: true })

  let result: PipelineRunResult<PipelineOutputMap>
  if (input.envelope.pipeline_id === "component_generation") {
    const services: ComponentPipelineServices = { job_store, agent_client, process_runner, tsci_bin }
    result = (await runPipeline({
      definition: COMPONENT_PIPELINE,
      run_id: replay.replay_id,
      workspace_dir: run_dir,
      context: componentContext(replay.context),
      services,
      target: executionTarget<ComponentPipelineOutputs, ComponentPipelineContext, ComponentPipelineServices>({
        definition: COMPONENT_PIPELINE,
        mode: input.mode,
        task_id: input.task_id,
        dependency_outputs: replay.dependency_outputs,
      }),
    })) as PipelineRunResult<PipelineOutputMap>
  } else if (input.envelope.pipeline_id === "typical_application") {
    const services: ComponentPipelineServices = { job_store, agent_client, process_runner, tsci_bin }
    result = (await runPipeline({
      definition: APPLICATION_PIPELINE,
      run_id: replay.replay_id,
      workspace_dir: run_dir,
      context: componentContext(replay.context),
      services,
      target: executionTarget<
        ApplicationPipelineOutputs,
        ComponentPipelineContext,
        ComponentPipelineServices
      >({
        definition: APPLICATION_PIPELINE,
        mode: input.mode,
        task_id: input.task_id,
        dependency_outputs: replay.dependency_outputs,
      }),
    })) as PipelineRunResult<PipelineOutputMap>
  } else if (input.envelope.pipeline_id === "spice_generation") {
    const services: ModelPipelineServices = {
      job_store,
      model_run_store,
      agent_client,
      process_runner,
      strategy_registry: new ModelStrategyRegistry(),
      tsci_bin,
      ngspice_bin: process.env.NGSPICE_BIN?.trim() || "ngspice",
      ngspice_executor: executeLocalNgspice,
    }
    result = (await runPipeline({
      definition: MODEL_PIPELINE,
      run_id: replay.replay_id,
      workspace_dir: run_dir,
      context: modelContext(replay.context),
      services,
      target: executionTarget<ModelPipelineOutputs, ModelPipelineContext, ModelPipelineServices>({
        definition: MODEL_PIPELINE,
        mode: input.mode,
        task_id: input.task_id,
        dependency_outputs: replay.dependency_outputs,
      }),
    })) as PipelineRunResult<PipelineOutputMap>
  } else {
    throw new Error(`Unknown pipeline ${input.envelope.pipeline_id}`)
  }

  const summary_path = join(replay.execution_dir, "summary.json")
  const summary: PipelineReplaySummary = {
    version: 1,
    replay_id: replay.replay_id,
    mode: input.mode,
    pipeline_id: input.envelope.pipeline_id,
    ...(input.task_id ? { task_id: input.task_id } : {}),
    source_run_id: input.envelope.run_id,
    status: result.status,
    execution_dir: replay.execution_dir,
    workspace_dir: replay.job_dir,
    pipeline_dir: result.pipeline_dir,
    events_path: result.events_path,
    summary_path,
    stage_results: result.stage_results,
    ...(input.task_id ? { selected_task_result: taskResult(result, input.task_id) } : {}),
  }
  await writeFile(summary_path, `${JSON.stringify(summary, null, 2)}\n`, "utf8")
  return summary
}
