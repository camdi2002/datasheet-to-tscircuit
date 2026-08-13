import { mkdir, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import JSZip from "jszip"

export interface PrepareVercelRuntimeSnapshotOptions {
  archive_path: string
  output_root: string
}

function isSafeJobFile(path: string): boolean {
  const parts = path.replaceAll("\\", "/").split("/")
  return parts[0] === "jobs" && parts.length > 2 && !parts.includes("..") && !parts.includes("")
}

export async function prepareVercelRuntimeSnapshot({
  archive_path,
  output_root,
}: PrepareVercelRuntimeSnapshotOptions): Promise<string> {
  const jobs_root = join(output_root, "jobs")
  const archive_bytes = new Uint8Array(await Bun.file(archive_path).arrayBuffer())
  const archive = await JSZip.loadAsync(archive_bytes)
  const files = Object.values(archive.files).filter((entry) => !entry.dir && isSafeJobFile(entry.name))

  await rm(output_root, { recursive: true, force: true })
  await mkdir(jobs_root, { recursive: true })

  for (let offset = 0; offset < files.length; offset += 32) {
    await Promise.all(
      files.slice(offset, offset + 32).map(async (entry) => {
        const output_path = join(output_root, entry.name)
        await mkdir(dirname(output_path), { recursive: true })
        await Bun.write(output_path, await entry.async("uint8array"))
      }),
    )
  }

  return jobs_root
}
