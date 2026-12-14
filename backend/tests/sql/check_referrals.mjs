// Run with Node and @electric-sql/pglite installed in a temporary directory.
// No connection string is accepted. The fixture creates its own fake auth schema.
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const require = createRequire(resolve(process.cwd(), 'package.json'))
const { PGlite } = require('@electric-sql/pglite')
const db = new PGlite()
const read = file => readFile(new URL(file, import.meta.url), 'utf8')
try {
  const [fixture, assertions] = (await read('referral_atomicity.sql')).split('-- APPLY_PHASE_55_AND_56')
  if (!assertions) throw new Error('Missing migration marker')
  await db.exec(fixture)
  for (const file of ['phase55_referral_workflow_reliability.sql', 'phase56_workflow_contract.sql']) {
    await db.exec(await read('../../supabase/migrations/' + file))
  }
  await db.exec(assertions)
  console.log('Referral migration checks passed in an isolated database')
} finally {
  await db.close()
}
