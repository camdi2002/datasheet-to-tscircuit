import { mkdir, readFile, stat } from "node:fs/promises"
import { isAbsolute, join, relative, resolve } from "node:path"
import type { PublicPipelineSnapshot } from "@/shared/job-types"
import type { PipelineJsonValue, PipelineTaskInputEnvelope } from "@/shared/pipeline-types"
import { JobStore } from "../server/job-store"
import { restorePersistedJobs } from "../server/job-restorer"
import { ModelRunStore } from "../server/model-run-store"
import { loadPipelineTaskInput, parsePipelineTaskInput } from "../server/pipeline"
import {
  PIPELINE_REGISTRY,
  PIPELINE_TASK_CATALOG,
  type RegisteredPipelineId,
} from "../server/pipeline-registry"
import { type ReplayMode, runPipelineReplay } from "../server/pipeline-replay"

const HELP = `datasheet pipeline debugger

Commands:
  debug catalog
  debug job list [--root <repo>]
  debug job replay <job-id> --pipeline <id> [--task <id> | --from <id>] [--output <dir>]
  debug task inspect --input <input.json>
  debug task run --input <input.json> [--output <dir>]
  debug pipeline run --input <input.json> [--output <dir>]

Every command writes machine-readable JSON. Replays run in a fresh cloned workspace
under .runtime/replays unless --output is supplied.
`

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name)
  if (index < 0) return undefined
  const value = args[index + 1]
  if (!value || value.startsWith("--")) throw new Error(`${name} requires a value`)
  return value
}

function requiredOption(args: readonly string[], name: string): string {
  const value = option(args, name)
  if (!value) throw new Error(`Missing required option ${name}`)
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function jsonRecord(value: unknown): value is Record<string, PipelineJsonValue> {
  return isRecord(value)
}

function resolveInputPath(job_dir: string, debug_ref: string): string {
  const job_root = resolve(job_dir)
  const input_path = resolve(job_root, debug_ref, "input.json")
  const path_from_job = relative(job_root, input_path)
  if (path_from_job.startsWith("..") || isAbsolute(path_from_job)) {
    throw new Error("Retained task input escapes the job workspace")
  }
  return input_path
}

async function restoredState(root_dir: string) {
  const jobs_root = join(root_dir, ".runtime", "jobs")
  await mkdir(jobs_root, { recursive: true })
  // Discovery and input selection are read-only. Replay gets separate stores
  // backed by the cloned workspace after its input has been resolved.
  const job_store = new JobStore({ checkpoint_writer: () => undefined })
  const model_run_store = new ModelRunStore({ checkpoint_writer: () => undefined })
  const restored = await restorePersistedJobs({ jobs_root, job_store, model_run_store })
  return { jobs_root, job_store, model_run_store, restored }
}

function snapshotForPipeline(input: {
  pipeline_id: RegisteredPipelineId
  job_id: string
  job_store: JobStore
  model_run_store: ModelRunStore
}): PublicPipelineSnapshot | undefined {
  const job = input.job_store.getJob(input.job_id)
  if (!job) return undefined
  if (input.pipeline_id === "component_generation") {
    return job.pipelines?.component_generation ?? job.pipeline
  }
  if (input.pipeline_id === "typical_application") return job.pipelines?.typical_application
  const model_run_id = input.model_run_store.getModelRunIdForJob(input.job_id)
  return model_run_id ? input.model_run_store.getModelRun(model_run_id)?.pipeline : undefined
}

function contextForLegacyInput(input: {
  pipeline_id: RegisteredPipelineId
  job_id: string
  job_store: JobStore
  model_run_store: ModelRunStore
}): Readonly<Record<string, PipelineJsonValue>> {
  const job = input.job_store.getJob(input.job_id)
  const job_dir = input.job_store.getJobDir(input.job_id)
  if (!job || !job_dir) throw new Error(`Job ${input.job_id} was not found`)
  if (input.pipeline_id !== "spice_generation") {
    const retry_source = input.job_store.getJobRetrySource(input.job_id)
    return {
      job_id: input.job_id,
      job_dir,
      use_openai: job.use_openai ?? false,
      invocation_id: `legacy-${crypto.randomUUID()}`,
      ...(retry_source?.additional_instructions
        ? { additional_instructions: retry_source.additional_instructions }
        : {}),
    }
  }
  const model_run_id = input.model_run_store.getModelRunIdForJob(input.job_id)
  const model_run = model_run_id ? input.model_run_store.getModelRun(model_run_id) : undefined
  const model_dir = model_run_id ? input.model_run_store.getModelDir(model_run_id) : undefined
  if (!model_run_id || !model_run || !model_dir) throw new Error(`Job ${input.job_id} has no SPICE run`)
  return {
    model_run_id,
    job_id: input.job_id,
    job_dir,
    model_dir,
    use_openai: model_run.use_openai ?? false,
    max_repair_attempts: Math.max(1, Math.min(8, model_run.effort_multiplier)),
    invocation_id: `legacy-${crypto.randomUUID()}`,
  }
}

async function loadReplayEnvelope(input: {
  path: string
  pipeline_id: RegisteredPipelineId
  task_id: string
  job_id: string
  job_store: JobStore
  model_run_store: ModelRunStore
}): Promise<PipelineTaskInputEnvelope> {
  const raw = JSON.parse(await readFile(input.path, "utf8")) as unknown
  let parse_error: unknown
  try {
    const current = parsePipelineTaskInput(raw)
    if (current.pipeline_id !== input.pipeline_id || current.task_id !== input.task_id) {
      throw new Error("Retained task input identity does not match the requested task")
    }
    return current
  } catch (error) {
    parse_error = error
  }
  if (
    !isRecord(raw) ||
    raw.version !== undefined ||
    !Array.isArray(raw.depends_on) ||
    !isRecord(raw.dependency_statuses) ||
    !jsonRecord(raw.dependency_outputs)
  ) {
    throw parse_error
  }
  return {
    version: 1,
    kind: "pipeline_task_input",
    pipeline_id: input.pipeline_id,
    task_id: input.task_id,
    run_id: input.job_id,
    execution_context: contextForLegacyInput(input),
    depends_on: raw.depends_on.filter((entry): entry is string => typeof entry === "string"),
    dependency_statuses: Object.fromEntries(
      Object.entries(raw.dependency_statuses).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    ),
    dependency_outputs: raw.dependency_outputs,
  }
}

function collectPaths(value: PipelineJsonValue, result = new Set<string>()): Set<string> {
  if (typeof value === "string" && isAbsolute(value)) result.add(value)
  else if (Array.isArray(value)) value.forEach((entry) => collectPaths(entry, result))
  else if (value !== null && typeof value === "object") {
    Object.values(value).forEach((entry) => collectPaths(entry, result))
  }
  return result
}

async function inspectInput(path: string) {
  const envelope = await loadPipelineTaskInput(path)
  const paths = collectPaths(envelope.execution_context)
  collectPaths(envelope.dependency_outputs, paths)
  const referenced_paths = await Promise.all(
    [...paths].map(async (referenced_path) => ({
      path: referenced_path,
      exists: await stat(referenced_path)
        .then(() => true)
        .catch(() => false),
    })),
  )
  return { input_path: resolve(path), envelope, referenced_paths }
}

async function replayOldJob(args: readonly string[], root_dir: string) {
  const job_id = args[2]
  if (!job_id || job_id.startsWith("--")) throw new Error("job replay requires a job id")
  const pipeline_id = requiredOption(args, "--pipeline")
  if (!(pipeline_id in PIPELINE_REGISTRY)) throw new Error(`Unknown pipeline ${pipeline_id}`)
  const registered_pipeline_id = pipeline_id as RegisteredPipelineId
  const task_option = option(args, "--task")
  const from_option = option(args, "--from")
  if (task_option && from_option) throw new Error("Use either --task or --from, not both")
  const definition = PIPELINE_REGISTRY[registered_pipeline_id]
  const mode: ReplayMode = task_option ? "task" : from_option ? "from_task" : "pipeline"
  const task_id = task_option ?? from_option ?? definition.stages[0]?.id
  if (!task_id || !definition.stages.some(({ id }) => id === task_id)) {
    throw new Error(`Pipeline ${pipeline_id} has no task ${task_id}`)
  }

  const state = await restoredState(root_dir)
  const job_dir = state.job_store.getJobDir(job_id)
  if (!job_dir) throw new Error(`Job ${job_id} was not found`)
  const snapshot = snapshotForPipeline({
    pipeline_id: registered_pipeline_id,
    job_id,
    job_store: state.job_store,
    model_run_store: state.model_run_store,
  })
  const retained_task = snapshot?.stage_results[task_id]
  if (!retained_task) throw new Error(`Job ${job_id} has no retained input for ${pipeline_id}/${task_id}`)
  const input_path = resolveInputPath(job_dir, retained_task.debug_ref)
  const envelope = await loadReplayEnvelope({
    path: input_path,
    pipeline_id: registered_pipeline_id,
    task_id,
    job_id,
    job_store: state.job_store,
    model_run_store: state.model_run_store,
  })
  return runPipelineReplay({
    root_dir,
    envelope,
    mode,
    task_id: mode === "pipeline" ? undefined : task_id,
    output_dir: option(args, "--output"),
  })
}

export async function runDebugCli(args = Bun.argv.slice(2)): Promise<unknown> {
  if (args.length === 0 || args.includes("--help") || args[0] === "help") return { help: HELP }
  const root_dir = resolve(option(args, "--root") ?? process.cwd())

  if (args[0] === "catalog") return { pipelines: PIPELINE_TASK_CATALOG }
  if (args[0] === "job" && args[1] === "list") {
    const state = await restoredState(root_dir)
    return {
      jobs_root: state.jobs_root,
      restored: state.restored,
      jobs: state.job_store.listJobs().map((summary) => {
        const job = state.job_store.getJob(summary.job_id)
        const model_run_id = state.model_run_store.getModelRunIdForJob(summary.job_id)
        return {
          ...summary,
          pipelines: {
            component_generation: job?.pipelines?.component_generation ?? job?.pipeline,
            typical_application: job?.pipelines?.typical_application,
            spice_generation: model_run_id
              ? state.model_run_store.getModelRun(model_run_id)?.pipeline
              : undefined,
          },
        }
      }),
    }
  }
  if (args[0] === "task" && args[1] === "inspect") {
    return inspectInput(requiredOption(args, "--input"))
  }
  if (args[0] === "task" && args[1] === "run") {
    const envelope = await loadPipelineTaskInput(requiredOption(args, "--input"))
    return runPipelineReplay({
      root_dir,
      envelope,
      mode: "task",
      task_id: envelope.task_id,
      output_dir: option(args, "--output"),
    })
  }
  if (args[0] === "pipeline" && args[1] === "run") {
    const envelope = await loadPipelineTaskInput(requiredOption(args, "--input"))
    return runPipelineReplay({
      root_dir,
      envelope,
      mode: "pipeline",
      output_dir: option(args, "--output"),
    })
  }
  if (args[0] === "job" && args[1] === "replay") return replayOldJob(args, root_dir)
  throw new Error(`Unknown command.\n\n${HELP}`)
}

if (import.meta.main) {
  runDebugCli()
    .then((result) => {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      if (isRecord(result) && (result.status === "failed" || result.status === "cancelled")) {
        process.exitCode = 1
      }
    })
    .catch((error) => {
      process.stderr.write(
        `${JSON.stringify(
          {
            error: {
              name: error instanceof Error ? error.name : "Error",
              message: error instanceof Error ? error.message : String(error),
            },
          },
          null,
          2,
        )}\n`,
      )
      process.exitCode = 1
    })
}
