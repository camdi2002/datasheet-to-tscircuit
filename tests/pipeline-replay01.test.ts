import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { runDebugCli } from "@/cli/pipeline-debug"
import { JobStore } from "@/server/job-store"
import { loadPipelineTaskInput } from "@/server/pipeline"
import type { PipelineReplaySummary } from "@/server/pipeline-replay"
import type { PipelineTaskInputEnvelope } from "@/shared/pipeline-types"

const repository_root = resolve(import.meta.dir, "..")

test("the CLI catalog exposes every independently runnable task", async () => {
  const result = (await runDebugCli(["catalog"])) as {
    pipelines: Array<{ pipeline_id: string; tasks: Array<{ id: string; depends_on: string[] }> }>
  }
  expect(result.pipelines.map(({ pipeline_id }) => pipeline_id)).toEqual([
    "component_generation",
    "typical_application",
    "spice_generation",
  ])
  expect(
    result.pipelines.find(({ pipeline_id }) => pipeline_id === "spice_generation")?.tasks,
  ).toContainEqual({
    id: "run_simulations",
    depends_on: ["create_simulation_tsx"],
  })
})

test("standalone and old-job task commands replay without changing the source job", async () => {
  const temporary_root = await mkdtemp(join(tmpdir(), "pipeline-task-replay-"))
  const source_job_dir = join(temporary_root, ".runtime", "jobs", "replay-job")
  const output_dir = join(temporary_root, "output")
  const old_job_output_dir = join(temporary_root, "old-job-output")
  const store = new JobStore()
  try {
    await Bun.write(join(source_job_dir, "datasheet.pdf"), "%PDF-1.4\nreplay fixture\n%%EOF\n")
    store.createJob({ job_id: "replay-job", job_dir: source_job_dir, file_name: "fixture.pdf" })
    const envelope: PipelineTaskInputEnvelope = {
      version: 1,
      kind: "pipeline_task_input",
      pipeline_id: "component_generation",
      task_id: "prepare",
      run_id: "original-run",
      execution_context: {
        job_id: "replay-job",
        job_dir: source_job_dir,
        use_openai: false,
        invocation_id: "original-invocation",
      },
      depends_on: [],
      dependency_statuses: {},
      dependency_outputs: {},
    }
    const retained_debug_ref = "runs/component_generation/original/.pipeline/stages/01-prepare"
    const retained_input_path = join(source_job_dir, retained_debug_ref, "input.json")
    await mkdir(resolve(retained_input_path, ".."), { recursive: true })
    await writeFile(retained_input_path, `${JSON.stringify(envelope, null, 2)}\n`, "utf8")
    store.updateJob("replay-job", {
      display_status: "complete",
      is_complete: true,
      pipeline: {
        pipeline_id: "component_generation",
        status: "completed",
        sequence: 3,
        started_at: "2026-08-05T08:00:00.000Z",
        updated_at: "2026-08-05T08:00:01.000Z",
        stage_results: {
          prepare: {
            stage_id: "prepare",
            status: "completed",
            debug_ref: retained_debug_ref,
          },
        },
      },
    })
    const source_checkpoint_before = await readFile(join(source_job_dir, "job.json"), "utf8")

    const inspection = (await runDebugCli(["task", "inspect", "--input", retained_input_path])) as {
      envelope: PipelineTaskInputEnvelope
      referenced_paths: Array<{ path: string; exists: boolean }>
    }
    expect(inspection.envelope.task_id).toBe("prepare")
    expect(inspection.referenced_paths).toContainEqual({ path: source_job_dir, exists: true })

    const summary = (await runDebugCli([
      "task",
      "run",
      "--input",
      retained_input_path,
      "--root",
      repository_root,
      "--output",
      output_dir,
    ])) as PipelineReplaySummary

    expect(summary.status).toBe("completed")
    expect(summary.workspace_dir).not.toBe(source_job_dir)
    expect(await readFile(join(source_job_dir, "job.json"), "utf8")).toBe(source_checkpoint_before)
    expect(await Bun.file(join(summary.workspace_dir, "provenance.json")).exists()).toBe(true)
    const replay_input = await loadPipelineTaskInput(
      join(summary.pipeline_dir, "stages", "01-prepare", "input.json"),
    )
    expect(replay_input.execution_context.job_dir).toBe(summary.workspace_dir)
    expect(replay_input.execution_context.invocation_id).toBe(summary.replay_id)

    const old_job_summary = (await runDebugCli([
      "job",
      "replay",
      "replay-job",
      "--pipeline",
      "component_generation",
      "--task",
      "prepare",
      "--root",
      temporary_root,
      "--output",
      old_job_output_dir,
    ])) as { status: string; workspace_dir: string }
    expect(old_job_summary.status).toBe("completed")
    expect(old_job_summary.workspace_dir).not.toBe(source_job_dir)
    expect(await readFile(join(source_job_dir, "job.json"), "utf8")).toBe(source_checkpoint_before)
  } finally {
    await rm(temporary_root, { recursive: true, force: true })
  }
})
