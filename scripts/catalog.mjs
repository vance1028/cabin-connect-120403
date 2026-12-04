import { readFile } from 'node:fs/promises'

const path = process.argv[2] ?? new URL('../data/inputs.json', import.meta.url)
const records = JSON.parse(await readFile(path, 'utf8'))
for (const [kind, rows] of Object.entries(records)) {
  if (Array.isArray(rows)) console.log(kind, rows.length, '条')
}
