import { expect, test } from "bun:test"
import { mkdtemp, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { createSnapshotApiHandler } from "@/server/snapshot-api-handler"

test("serves restored jobs without enabling writes or event streams", async () => {
  const root = await mkdtemp("/tmp/datasheet-to-tscircuit-snapshot-api-")
  const jobs_root = join(root, "jobs")
  const job_dir = join(jobs_root, "example")
  await mkdir(job_dir, { recursive: true })
  await Bun.write(
    join(job_dir, "job.json"),
    JSON.stringify({
      job_id: "example",
      file_name: "example.pdf",
      status: "completed",
      created_at: "2026-08-13T00:00:00.000Z",
      updated_at: "2026-08-13T00:00:00.000Z",
      logs: [],
    }),
  )
  await Bun.write(join(job_dir, "datasheet.pdf"), "%PDF-1.7")

  const fetch = await createSnapshotApiHandler({ jobs_root })
  const list_response = await fetch(new Request("http://localhost/api/jobs"))
  expect(list_response.status).toBe(200)
  expect(await list_response.json()).toMatchObject({ jobs: [{ job_id: "example" }] })

  expect((await fetch(new Request("http://localhost/api/jobs/events"))).status).toBe(204)
  expect((await fetch(new Request("http://localhost/api/job/create", { method: "POST" }))).status).toBe(405)
})
