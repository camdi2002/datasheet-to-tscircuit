import type { JobSummary } from "@/shared/job-types"
import type { JobApiContext } from "./job-api/job-api-context"
import { errorResponse, getJobId, jsonResponse } from "./job-api/job-api-responses"
import { JobStore } from "./job-store"
import type { ModelRunApiContext } from "./model-run-api/model-run-api-context"
import { ModelRunStore } from "./model-run-store"
import { restorePersistedJobs } from "./job-restorer"

export interface SnapshotApiHandlerOptions {
  jobs_root: string
}

function listJobSummaries(job_store: JobStore, model_run_store: ModelRunStore): JobSummary[] {
  return job_store.listJobs().map((job) => {
    const model_run = model_run_store.getModelRunSummaryForJob(job.job_id)
    return model_run ? { ...job, model_run } : job
  })
}

export async function createSnapshotApiHandler({ jobs_root }: SnapshotApiHandlerOptions) {
  const job_store = new JobStore()
  const model_run_store = new ModelRunStore()
  await restorePersistedJobs({ jobs_root, job_store, model_run_store })
  const context = { jobs_root, job_store, model_run_store }

  return async function handleSnapshotApiRequest(request: Request): Promise<Response> {
    const request_url = new URL(request.url)
    const { pathname } = request_url

    if (request.method === "OPTIONS") return new Response(null, { status: 204 })
    if (pathname.endsWith("/events")) return new Response(null, { status: 204 })
    if (request.method !== "GET" && request.method !== "HEAD") {
      return errorResponse({
        error_code: "read_only",
        message: "This deployment is a read-only snapshot.",
        status: 405,
      })
    }

    if (pathname === "/api/jobs") {
      return jsonResponse({ jobs: listJobSummaries(job_store, model_run_store) })
    }
    if (pathname === "/api/job/get") {
      const job_id = getJobId(request_url)
      if (!job_id) {
        return errorResponse({ error_code: "job_id_required", message: "job_id is required.", status: 400 })
      }
      const job = job_store.getJob(job_id)
      return job
        ? jsonResponse({ job })
        : errorResponse({ error_code: "job_not_found", message: `No job exists for ${job_id}.`, status: 404 })
    }
    if (pathname === "/api/job/file") {
      const { getJobFile } = await import("./job-api/get-job-file")
      return getJobFile(request_url, context as unknown as JobApiContext)
    }
    if (pathname === "/api/model-run/get") {
      const { getModelRun } = await import("./model-run-api/get-model-run")
      return getModelRun(request_url, context as unknown as ModelRunApiContext)
    }
    if (pathname === "/api/model-run/preview") {
      const { getSelectedPreview } = await import("./model-run-api/get-selected-preview")
      return getSelectedPreview(request_url, context as unknown as ModelRunApiContext)
    }
    if (pathname === "/api/model-run/reference-image") {
      const { getBenchmarkReferenceImage } = await import("./model-run-api/get-benchmark-reference-image")
      return getBenchmarkReferenceImage(request_url, context as unknown as ModelRunApiContext)
    }
    if (pathname === "/api/model-run/found-reference-image") {
      const { getFoundReferenceImage } = await import("./model-run-api/get-found-reference-image")
      return getFoundReferenceImage(request_url, context as unknown as ModelRunApiContext)
    }
    if (pathname === "/api/model-run/file") {
      const { getModelRunFile } = await import("./model-run-api/get-model-run-file")
      return getModelRunFile(request_url, context as unknown as ModelRunApiContext)
    }
    if (pathname === "/api/local-runs") return jsonResponse({ local_runs: [] })

    return errorResponse({
      error_code: "route_not_found",
      message: "Snapshot API route not found.",
      status: 404,
    })
  }
}
