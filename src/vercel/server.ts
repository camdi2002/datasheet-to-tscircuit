import { join } from "node:path"

const root_dir = process.cwd()
const runtime_root = join("/tmp", "datasheet-to-tscircuit")

async function initializeSnapshotHandler() {
  const [{ createSnapshotApiHandler }, { prepareVercelRuntimeSnapshot }] = await Promise.all([
    import("../server/snapshot-api-handler"),
    import("../server/vercel-runtime-snapshot"),
  ])
  const archive_path = join(root_dir, ".runtime", "jobs.zip")
  console.log("[vercel-snapshot] preparing", { archive_path, archive_size: Bun.file(archive_path).size })
  const jobs_root = await prepareVercelRuntimeSnapshot({
    archive_path,
    output_root: join(runtime_root, "snapshot"),
  })
  console.log("[vercel-snapshot] restored", { jobs_root })

  return createSnapshotApiHandler({ jobs_root })
}

let handleRequestPromise: ReturnType<typeof initializeSnapshotHandler> | undefined

export default {
  async fetch(request: Request): Promise<Response> {
    try {
      handleRequestPromise ??= initializeSnapshotHandler()
      return (await handleRequestPromise)(request)
    } catch (error) {
      const detail =
        error instanceof Error
          ? { name: error.name, message: error.message, stack: error.stack, cause: error.cause }
          : { value: String(error) }
      console.error("[vercel-snapshot] startup_failed", detail)
      return Response.json(
        {
          error: {
            error_code: "snapshot_startup_failed",
            message: "The bundled snapshot could not start.",
          },
        },
        { status: 500 },
      )
    }
  },
}
