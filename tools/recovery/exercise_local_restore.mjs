#!/usr/bin/env node
/** Disposable, synthetic PostgreSQL backup/restore rehearsal. */
import { createRequire } from 'node:module'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

const moduleRoot = process.env.VN_PG_MODULE_ROOT
if (!moduleRoot) throw new Error('Set VN_PG_MODULE_ROOT to a directory containing node_modules/@embedded-postgres/linux-x64 and pg.')
const require = createRequire(path.join(moduleRoot, 'package.json'))
const { initdb, pg_ctl } = require('@embedded-postgres/linux-x64')
const { Client } = require('pg')

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'ignore' })
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`${path.basename(command)} exited ${code}`)))
  })
}

const root = await mkdtemp(path.join(tmpdir(), 'vitalnet-recovery-'))
const data = path.join(root, 'data')
const socket = path.join(root, 'socket')
const port = 20000 + Math.floor(Math.random() * 30000)
let serverStarted = false
let client
try {
  await import('node:fs/promises').then(({ mkdir }) => mkdir(socket))
  await run(initdb, ['-D', data, '-A', 'trust', '-U', 'vn_exercise', '--no-locale', '--encoding=UTF8'])
  await run(pg_ctl, ['-D', data, '-o', `-F -p ${port} -k ${socket} -h ''`, '-w', 'start'])
  serverStarted = true
  client = new Client({ user: 'vn_exercise', database: 'postgres', host: socket, port })
  await client.connect()
  await client.query(`CREATE TABLE synthetic_cases (case_id text PRIMARY KEY, status text NOT NULL, created_at timestamptz NOT NULL);
    CREATE TABLE synthetic_events (event_id text PRIMARY KEY, case_id text NOT NULL REFERENCES synthetic_cases, event_type text NOT NULL);
    INSERT INTO synthetic_cases VALUES ('CASE-SYN-001','open','2026-01-01T00:00:00Z'), ('CASE-SYN-002','closed','2026-01-02T00:00:00Z');
    INSERT INTO synthetic_events VALUES ('EVT-SYN-001','CASE-SYN-001','created'), ('EVT-SYN-002','CASE-SYN-002','closed');`)

  // A portable, clearly synthetic logical snapshot of this fixture's tables.
  const before = await client.query('SELECT case_id,status,created_at FROM synthetic_cases ORDER BY case_id')
  const events = await client.query('SELECT event_id,case_id,event_type FROM synthetic_events ORDER BY event_id')
  const quote = (v) => v === null ? 'NULL' : `'${String(v).replaceAll("'", "''")}'`
  const backup = [
    'BEGIN;', 'TRUNCATE synthetic_events, synthetic_cases CASCADE;',
    ...before.rows.map(r => `INSERT INTO synthetic_cases VALUES (${quote(r.case_id)},${quote(r.status)},${quote(r.created_at.toISOString())});`),
    ...events.rows.map(r => `INSERT INTO synthetic_events VALUES (${quote(r.event_id)},${quote(r.case_id)},${quote(r.event_type)});`),
    'COMMIT;',
  ].join('\n')
  const backupFile = path.join(root, 'synthetic-backup.sql')
  await writeFile(backupFile, backup, { mode: 0o600 })

  // Simulate loss/corruption, then restore only into this isolated cluster.
  await client.query("DELETE FROM synthetic_events WHERE case_id='CASE-SYN-001'; DELETE FROM synthetic_cases WHERE case_id='CASE-SYN-001'; UPDATE synthetic_cases SET status='corrupt' WHERE case_id='CASE-SYN-002';")
  await client.query(await readFile(backupFile, 'utf8'))
  const restoredCases = await client.query('SELECT case_id,status,created_at FROM synthetic_cases ORDER BY case_id')
  const restoredEvents = await client.query('SELECT event_id,case_id,event_type FROM synthetic_events ORDER BY event_id')
  if (JSON.stringify(restoredCases.rows) !== JSON.stringify(before.rows) || JSON.stringify(restoredEvents.rows) !== JSON.stringify(events.rows)) {
    throw new Error('Restored fixture does not match its pre-loss snapshot')
  }
  const integrity = await client.query(`SELECT count(*)::int AS cases, (SELECT count(*)::int FROM synthetic_events) AS events,
    (SELECT count(*)::int FROM synthetic_events e LEFT JOIN synthetic_cases c USING(case_id) WHERE c.case_id IS NULL) AS orphan_events
    FROM synthetic_cases`)
  if (integrity.rows[0].cases !== 2 || integrity.rows[0].events !== 2 || integrity.rows[0].orphan_events !== 0) throw new Error('Post-restore integrity check failed')
  console.log('Synthetic local restore passed: 2 cases, 2 events, 0 orphan events. No external connection was used.')
} finally {
  if (client) await client.end().catch(() => {})
  if (serverStarted) await run(pg_ctl, ['-D', data, '-m', 'immediate', '-w', 'stop']).catch(() => {})
  await rm(root, { recursive: true, force: true })
}
