// Mock payment provider: signs and sends one payment.succeeded webhook, like the evaluator.
// Usage: npm run pay -- <order-id> <amount in rupees> [base URL, default http://127.0.0.1:$PORT]
// Prints the response and a curl command that replays the same bytes (expect 409 the second time).
import { createHmac, randomUUID } from 'node:crypto'

const [orderId, amountText, baseArg] = process.argv.slice(2)
const amount = Number(amountText)
if (!orderId || !amountText || !Number.isFinite(amount)) {
  console.log('Usage: npm run pay -- <order-id> <amount in rupees> [base URL]')
  process.exit(2)
}
const secret = process.env.WEBHOOK_SECRET
if (!secret) {
  console.error('WEBHOOK_SECRET is not set (copy .env.example to .env)')
  process.exit(2)
}
const url = new URL('/api/payments/webhook', baseArg ?? `http://127.0.0.1:${process.env.PORT ?? 8000}`)

const body = JSON.stringify({ id: 'evt_' + randomUUID(), type: 'payment.succeeded', data: { order_id: orderId, amount } })
const t = Math.floor(Date.now() / 1000)
const signature = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`

const res = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Signature': signature },
  body,
  signal: AbortSignal.timeout(10_000),
})
console.log(res.status, await res.text())
console.log(`\nReplay the same signed bytes (valid for 300 s):\ncurl -s -X POST ${url} \\\n` +
  `  -H 'Content-Type: application/json' -H 'X-Signature: ${signature}' \\\n  -d '${body}'`)
process.exitCode = res.ok ? 0 : 1
