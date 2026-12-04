import { json, type ActionFunctionArgs } from '@remix-run/node'
import { z } from 'zod'
import { prisma } from '#app/utils/db.server.ts'
import { TOX_BRANDS } from '#app/utils/inventory-parse.ts'
import { ORDERS_READ_KEY } from '#app/utils/inventory.server.ts'

/**
 * Sync endpoint for the supplier order lines of the Inventory page.
 *
 *   POST /resources/inventory-orders-sync   {lines: [...]}   store the lines
 *
 * Only Zane's laptop can read Sarah's Gmail, so scripts/inventory-orders-sync.ts
 * runs there once a day (LaunchAgent com.zwhitchcox.sha-inventory-orders),
 * parses the Evolus and McKesson order emails, and posts every line here. A
 * line's id is "<supplier>:<order number>:<product>:<kind>", so a second post
 * of the same email changes nothing. A bearer token (INVENTORY_SYNC_TOKEN);
 * with no token set the endpoint refuses everything.
 */
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const LineSchema = z.object({
	supplier: z.enum(['evolus', 'mckesson']),
	orderNumber: z.string().min(1).max(100),
	orderedOn: day,
	arrivesOn: day,
	product: z.string().min(1).max(200),
	brand: z.enum(TOX_BRANDS).nullable(),
	kind: z.enum(['paid', 'reward']),
	quantity: z.number().positive(),
	unit: z.string().min(1).max(20),
	priceUsd: z.number().nullable(),
})
const PayloadSchema = z.object({ lines: z.array(LineSchema).max(2000) })

function authorized(request: Request) {
	const token = process.env.INVENTORY_SYNC_TOKEN
	const auth = request.headers.get('Authorization')
	return Boolean(token && auth === `Bearer ${token}`)
}

export async function action({ request }: ActionFunctionArgs) {
	if (!authorized(request))
		return json({ error: 'unauthorized' }, { status: 401 })
	if (request.method !== 'POST') {
		return json({ error: 'method not allowed' }, { status: 405 })
	}
	const parsed = PayloadSchema.safeParse(await request.json().catch(() => null))
	if (!parsed.success) {
		return json(
			{ error: 'bad payload', detail: parsed.error.flatten() },
			{ status: 400 },
		)
	}
	for (const line of parsed.data.lines) {
		const id = `${line.supplier}:${line.orderNumber}:${line.product}:${line.kind}`
		const data = { ...line, source: 'email' }
		await prisma.inventoryOrderLine.upsert({
			where: { id },
			create: { id, ...data },
			update: data,
		})
	}
	// "Orders read on" on the page: the time of the last post.
	const readAt = new Date().toISOString()
	await prisma.blvdSyncState.upsert({
		where: { key: ORDERS_READ_KEY },
		create: { key: ORDERS_READ_KEY, value: readAt },
		update: { value: readAt },
	})
	return json({ ok: true, lines: parsed.data.lines.length })
}
