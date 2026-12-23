#!/usr/bin/env bun
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { readdir, stat, writeFile } from "node:fs/promises"
import path from "node:path"

// Writes SHA256SUMS.txt for the release artifacts in a directory, so a download can be checked
// against a published hash instead of trusted by filename. Streams each file: installers are
// hundreds of megabytes and must not be held in memory. Walks subdirectories so the --dir
// build (which nests the unpacked app under out/app/) is fully covered.
const dir = path.resolve(process.argv[2] ?? path.join(import.meta.dir, "..", "dist"))

async function walkFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await walkFiles(full)))
    } else if (entry.isFile() && entry.name !== "SHA256SUMS.txt") {
      files.push(full)
    }
  }
  return files.sort((a, b) => a.localeCompare(b))
}

const entries = await walkFiles(dir)

const lines: string[] = []

for (const full of entries) {
  const hash = createHash("sha256")

  await new Promise<void>((resolve, reject) => {
    createReadStream(full)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve())
      .on("error", reject)
  })

  const name = path.relative(dir, full)
  lines.push(`${hash.digest("hex")}  ${name}`)
}

await writeFile(path.join(dir, "SHA256SUMS.txt"), lines.join("\n") + "\n")

console.log(`SHA256SUMS.txt: ${entries.length} file(s) in ${dir}`)
