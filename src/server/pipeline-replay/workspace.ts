import { cp, lstat, mkdir, realpath } from "node:fs/promises"
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { PipelineJsonValue, PipelineTaskInputEnvelope } from "@/shared/pipeline-types"

function isRecord(value: PipelineJsonValue): value is Readonly<Record<string, PipelineJsonValue>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function rewriteWorkspacePaths(
  value: PipelineJsonValue,
  source_job_dir: string,
  replay_job_dir: string,
): PipelineJsonValue {
  if (typeof value === "string") {
    if (value === source_job_dir) return replay_job_dir
    if (value.startsWith(`${source_job_dir}${sep}`)) {
      return join(replay_job_dir, value.slice(source_job_dir.length + 1))
    }
    return value
  }
  if (Array.isArray(value)) {
    return value.map((entry) => rewriteWorkspacePaths(entry, source_job_dir, replay_job_dir))
  }
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      rewriteWorkspacePaths(entry, source_job_dir, replay_job_dir),
    ]),
  )
}

function requiredString(record: Readonly<Record<string, PipelineJsonValue>>, key: string): string {
  const value = record[key]
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`Task execution context requires ${key}`)
  }
  return value
}

export interface ReplayWorkspace {
  readonly replay_id: string
  readonly execution_dir: string
  readonly jobs_root: string
  readonly job_dir: string
  readonly context: Readonly<Record<string, PipelineJsonValue>>
  readonly dependency_outputs: Readonly<Record<string, PipelineJsonValue>>
}

export async function createReplayWorkspace(input: {
  root_dir: string
  envelope: PipelineTaskInputEnvelope
  output_dir?: string
}): Promise<ReplayWorkspace> {
  const source_job_dir_value = requiredString(input.envelope.execution_context, "job_dir")
  if (!isAbsolute(source_job_dir_value)) throw new Error("Task context job_dir must be absolute")
  const declared_source_job_dir = resolve(source_job_dir_value)
  const source_job_dir = await realpath(declared_source_job_dir)
  const source_stat = await lstat(source_job_dir)
  if (!source_stat.isDirectory() || source_stat.isSymbolicLink()) {
    throw new Error("Task context job_dir must be a real directory")
  }

  const replay_id = `replay-${crypto.randomUUID()}`
  const execution_dir = resolve(input.output_dir ?? join(input.root_dir, ".runtime", "replays", replay_id))
  const relative_to_source = relative(source_job_dir, execution_dir)
  if (!relative_to_source.startsWith("..") && !isAbsolute(relative_to_source)) {
    throw new Error("Replay output directory cannot be inside the source job workspace")
  }
  await mkdir(resolve(execution_dir, ".."), { recursive: true })
  await mkdir(execution_dir)

  const job_id = requiredString(input.envelope.execution_context, "job_id")
  if (basename(job_id) !== job_id) throw new Error("Task context job_id must be a single path-safe segment")
  const jobs_root = join(execution_dir, "workspace")
  const job_dir = join(jobs_root, basename(job_id))
  await mkdir(jobs_root, { recursive: true })
  await cp(source_job_dir, job_dir, {
    recursive: true,
    errorOnExist: true,
    force: false,
    filter: async (source) => {
      const source_relative = relative(source_job_dir, source)
      if (source_relative.split(sep).includes("runs")) return false
      const source_entry = await lstat(source)
      if (source_entry.isSymbolicLink()) {
        throw new Error(`Replay workspace refuses symbolic links: ${source_relative}`)
      }
      return true
    },
  })

  const context_from_declared_path = rewriteWorkspacePaths(
    input.envelope.execution_context,
    declared_source_job_dir,
    job_dir,
  ) as Readonly<Record<string, PipelineJsonValue>>
  const context = rewriteWorkspacePaths(context_from_declared_path, source_job_dir, job_dir) as Readonly<
    Record<string, PipelineJsonValue>
  >
  const dependencies_from_declared_path = rewriteWorkspacePaths(
    input.envelope.dependency_outputs,
    declared_source_job_dir,
    job_dir,
  ) as Readonly<Record<string, PipelineJsonValue>>
  const dependency_outputs = rewriteWorkspacePaths(
    dependencies_from_declared_path,
    source_job_dir,
    job_dir,
  ) as Readonly<Record<string, PipelineJsonValue>>

  return {
    replay_id,
    execution_dir,
    jobs_root,
    job_dir,
    context: { ...context, invocation_id: replay_id },
    dependency_outputs,
  }
}
