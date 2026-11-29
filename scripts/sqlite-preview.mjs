// Local D1-compatible subset backed by Node's built-in SQLite module.
import { readdirSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export function previewDatabase() {
  const sqlite = new DatabaseSync(':memory:')
  const migrations = new URL('../drizzle/', import.meta.url)
  for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), 'utf8'))
  }
  return {
    prepare(sql) {
      return {
        bind(...args) {
          const query = sqlite.prepare(sql)
          return {
            async first() { return query.get(...args) ?? null },
            async all() { return { results: query.all(...args) } },
            async run() { return { meta: { changes: query.run(...args).changes } } },
          }
        },
      }
    },
    async batch(queries) {
      sqlite.exec('BEGIN')
      try {
        const results = []
        for (const query of queries) results.push(await query.run())
        sqlite.exec('COMMIT')
        return results
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
    close: () => sqlite.close(),
  }
}
