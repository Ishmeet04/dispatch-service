// Outbox relay: copies due dispatch_tasks rows into the BullMQ queue. It runs in the worker
// process beside the consumer, never inside an HTTP request (workbook pp. 16-17).
//
// Why not call queue.add() right after READY commits? A crash between the commit and the add
// would strand the order. The task row commits WITH the status change; this loop hands it to
// BullMQ afterwards, and keeps handing it over until a job changes or deletes the row.
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { log } from './log.js'

// ONE auto-committed statement. It claims up to $1 tasks whose lease has passed (new tasks
// start at '-infinity'), and SKIP LOCKED lets several relays claim different rows without
// waiting for each other. The lease lasts until the task is due plus five seconds: if no job
// has changed the row by then (the publish failed, or Redis lost the job), the next pass
// claims the SAME revision again. delay_ms tells BullMQ how long to hold a future job.
const CLAIM = `
WITH batch AS (
  SELECT order_id FROM dispatch_tasks
  WHERE lease_until <= statement_timestamp()
  ORDER BY lease_until, due_at, order_id
  LIMIT $1 FOR UPDATE SKIP LOCKED
)
UPDATE dispatch_tasks AS t
SET lease_until = greatest(clock_timestamp(), t.due_at) + interval '5 seconds'
FROM batch WHERE t.order_id = batch.order_id
RETURNING t.order_id, t.rev, t.kind,
  greatest(0, ceil(1000 * extract(epoch FROM (t.due_at - clock_timestamp()))))::integer AS delay_ms`

export async function claim(pool, limit = 100) {
  return (await pool.query(CLAIM, [limit])).rows
}

// Publish AFTER the claim committed. The job carries identifiers only: the worker re-reads
// everything from PostgreSQL. A fresh job ID per publication means a failed job that BullMQ
// still retains can never block a repair; the task revision makes duplicates harmless.
export function publish(queue, task) {
  return queue.add(task.kind, { orderId: task.order_id, rev: task.rev }, {
    jobId: `${task.rev}-${randomUUID()}`, // custom IDs may not contain ':'
    delay: task.delay_ms,
    attempts: 4,
    backoff: { type: 'exponential', delay: 250 },
    removeOnComplete: 500,
    removeOnFail: 1000,
  })
}

// Claims and publishes in a loop: a short pause between passes, none while a full batch shows
// there is a backlog. Returns { stop() }, which waits for the current pass to finish.
export function startRelay({ pool, queue }, { every = 200, batch = 100 } = {}) {
  const stopping = new AbortController()
  const loop = (async () => {
    while (!stopping.signal.aborted) {
      let claimed = 0
      try {
        const tasks = await claim(pool, batch)
        claimed = tasks.length
        for (let i = 0; i < tasks.length; i += 10) { // groups of 10 publishes in parallel
          const group = tasks.slice(i, i + 10)
          const results = await Promise.allSettled(group.map(task => publish(queue, task)))
          results.forEach((result, j) => {
            if (result.status === 'rejected') {
              // The lease expires and the next pass claims the task again: log, don't crash.
              log.warn('relay publish failed', { orderId: group[j].order_id, code: result.reason?.code ?? result.reason?.name })
            }
          })
        }
      } catch (err) {
        log.warn('relay pass failed', { code: err.code ?? err.name }) // never the connection string
      }
      if (claimed < batch) await sleep(every, undefined, { signal: stopping.signal }).catch(() => {})
    }
  })()
  return {
    async stop() {
      stopping.abort()
      await loop
    },
  }
}
