import { expect, test } from "bun:test"
import { mkdtemp } from "node:fs/promises"
import { join } from "node:path"
import { zipSync } from "fflate"
import { prepareVercelRuntimeSnapshot } from "@/server/vercel-runtime-snapshot"

test("extracts only safe job files from a Vercel runtime snapshot", async () => {
  const temporary_root = await mkdtemp("/tmp/datasheet-to-tscircuit-vercel-runtime-")
  const archive_path = join(temporary_root, "jobs.zip")
  await Bun.write(
    archive_path,
    zipSync({
      "jobs/example/job.json": new TextEncoder().encode('{"job_id":"example"}'),
      "jobs/example/dist/preview.png": new Uint8Array([1, 2, 3]),
      "__MACOSX/jobs/example/._job.json": new Uint8Array([4]),
      "jobs/../outside.txt": new Uint8Array([5]),
    }),
  )

  const jobs_root = await prepareVercelRuntimeSnapshot({
    archive_path,
    output_root: join(temporary_root, "snapshot"),
  })

  expect(await Bun.file(join(jobs_root, "example", "job.json")).text()).toBe('{"job_id":"example"}')
  expect(await Bun.file(join(jobs_root, "example", "dist", "preview.png")).arrayBuffer()).toHaveLength(3)
  expect(await Bun.file(join(temporary_root, "snapshot", "outside.txt")).exists()).toBe(false)
})
