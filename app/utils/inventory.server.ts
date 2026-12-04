/**
 * The Inventory page (app/routes/admin+/reports_.inventory.tsx): tox units on
 * hand = the last shelf count + units bought after it - units used after it.
 *
 * Bought: the order lines in InventoryOrderLine. Evolus (Jeuveau) and McKesson
 * (Dysport) lines come from the order emails (scripts/inventory-orders-sync.ts);
 * Allergan (Botox) orders have no emails, so Sarah adds them on the page.
 *
 * Used: the units that each Boulevard visit charts in its note
 * (BlvdAppointment.toxUnits, written by the appointment sync). A tox charge
 * whose visit has no charted units counts as its list price / $13, with no
 * brand. "Tox & Filler" charges with no chart are only counted: their price
 * does not tell the tox part.
 */
import { prisma } from '#app/utils/db.server.ts'
import {
	BRAND_LABEL,
	TOX_BRANDS,
	UNITS_PER_VIAL,
	type ChartUnits,
	type ToxBrand,
} from '#app/utils/inventory-parse.ts'

/** Boulevard data is clean from this day (the move from Jane to Boulevard). */
export const USAGE_FROM = '2026-03-25'
const USAGE_FROM_AT = new Date(`${USAGE_FROM}T00:00:00-04:00`)
const PRICE_PER_UNIT_USD = 13
export const ORDERS_READ_KEY = 'inventory-orders-read'

const SUPPLIER_OF: Record<ToxBrand, string> = {
	jeuveau: 'evolus',
	dysport: 'mckesson',
	botox: 'allergan',
}

/** A tox visit or charge: tox, Lip Flip, Tox & Filler and the follow-ups. */
const isToxName = (name: string) => /tox/i.test(name) || /^lip flip/i.test(name)
const isFollowUp = (name: string) => /tox\/filler follow-up/i.test(name)
const isToxAndFiller = (name: string) => /tox\s*&\s*filler/i.test(name)

/** The day in Knoxville, YYYY-MM-DD. */
export const etDay = (d: Date) =>
	d.toLocaleDateString('en-CA', { timeZone: 'America/New_York' })

type UseRecord = {
	at: Date
	brand: ToxBrand | 'unknown' | 'price'
	units: number
}

/**
 * Every use of tox since `since`: charted units by brand, and the price
 * fallback for tox charges with no charted visit.
 */
async function loadUses(since: Date) {
	const [visits, items] = await Promise.all([
		prisma.blvdAppointment.findMany({
			where: {
				startAt: { gte: since },
				cancelled: false,
				state: 'FINAL',
				toxUnits: { not: null },
			},
			select: { id: true, startAt: true, services: true, toxUnits: true },
		}),
		prisma.blvdRevenueItem.findMany({
			where: {
				occurredAt: { gte: since },
				OR: [
					{ itemName: { contains: 'tox' } },
					{ itemName: { startsWith: 'lip flip' } },
				],
			},
			select: {
				itemName: true,
				boulevardAppointmentId: true,
				occurredAt: true,
				grossAmountUsd: true,
				rawPayload: true,
			},
		}),
	])
	const toxItems = items.filter(i => isToxName(i.itemName))
	const toxVisitIds = new Set(toxItems.map(i => i.boulevardAppointmentId))

	const uses: UseRecord[] = []
	const chartedIds = new Set<string>()
	for (const visit of visits) {
		// A note on another visit (a filler visit) can name the tox of an
		// earlier visit, so a chart counts only on a tox visit.
		const services = JSON.parse(visit.services) as Array<{ name?: string }>
		const toxVisit =
			toxVisitIds.has(visit.id) || services.some(s => isToxName(s.name ?? ''))
		if (!toxVisit) continue
		chartedIds.add(visit.id)
		const units = JSON.parse(visit.toxUnits!) as ChartUnits
		for (const [brand, n] of Object.entries(units)) {
			uses.push({
				at: visit.startAt,
				brand: brand as ToxBrand | 'unknown',
				units: n,
			})
		}
	}

	const toxAndFillerAt: Date[] = []
	for (const item of toxItems) {
		if (
			item.boulevardAppointmentId &&
			chartedIds.has(item.boulevardAppointmentId)
		)
			continue
		if (isFollowUp(item.itemName)) continue
		if (isToxAndFiller(item.itemName)) {
			toxAndFillerAt.push(item.occurredAt)
			continue
		}
		const line = item.rawPayload
			? (JSON.parse(item.rawPayload) as { line?: { initialPrice?: number } })
					.line
			: undefined
		// The list price (cents), before a new-client discount: a discount does
		// not change the units.
		const priceUsd =
			typeof line?.initialPrice === 'number'
				? line.initialPrice / 100
				: item.grossAmountUsd
		if (priceUsd <= 0) continue
		uses.push({
			at: item.occurredAt,
			brand: 'price',
			units: priceUsd / PRICE_PER_UNIT_USD,
		})
	}
	return { uses, chartedVisits: chartedIds.size, toxAndFillerAt }
}

export async function loadInventory() {
	const [lastCount, orderLines, readState] = await Promise.all([
		prisma.inventoryCount.findFirst({ orderBy: { countedAt: 'desc' } }),
		prisma.inventoryOrderLine.findMany({
			where: { brand: { not: null } },
			orderBy: [{ arrivesOn: 'desc' }, { createdAt: 'desc' }],
		}),
		prisma.blvdSyncState.findUnique({ where: { key: ORDERS_READ_KEY } }),
	])
	const countedAt = lastCount?.countedAt ?? null
	const counts = countedAt
		? await prisma.inventoryCount.findMany({ where: { countedAt } })
		: []
	// Before the first count, show what was bought and used since USAGE_FROM.
	const from = countedAt ?? USAGE_FROM_AT
	const fromDay = etDay(from)

	const { uses, chartedVisits, toxAndFillerAt } = await loadUses(USAGE_FROM_AT)
	// A visit on the day of the count but after it counts as used after it.
	const usesAfter = uses.filter(u => u.at.getTime() >= from.getTime())
	// An order counts after a count when it arrives after the day of the count;
	// before the first count, from USAGE_FROM.
	const linesAfter = orderLines.filter(l =>
		countedAt ? l.arrivesOn > fromDay : l.arrivesOn >= USAGE_FROM,
	)

	const brands = TOX_BRANDS.map(brand => {
		const count = counts.find(c => c.brand === brand)
		const boughtVials = linesAfter
			.filter(l => l.brand === brand)
			.reduce((sum, l) => sum + l.quantity, 0)
		const usedUnits = usesAfter
			.filter(u => u.brand === brand)
			.reduce((sum, u) => sum + u.units, 0)
		const boughtUnits = boughtVials * UNITS_PER_VIAL[brand]
		const onHandUnits = count
			? count.vials * UNITS_PER_VIAL[brand] + boughtUnits - usedUnits
			: null
		return {
			brand,
			countVials: count?.vials ?? null,
			boughtVials,
			boughtUnits,
			usedUnits,
			onHandUnits,
			onHandVials:
				onHandUnits == null ? null : onHandUnits / UNITS_PER_VIAL[brand],
		}
	})
	const noBrandChart = usesAfter
		.filter(u => u.brand === 'unknown')
		.reduce((sum, u) => sum + u.units, 0)
	const noBrandPrice = usesAfter
		.filter(u => u.brand === 'price')
		.reduce((sum, u) => sum + u.units, 0)

	const months = new Map<string, Record<ToxBrand | 'noBrand', number>>()
	for (const u of uses) {
		const month = etDay(u.at).slice(0, 7)
		const row = months.get(month) ?? {
			jeuveau: 0,
			dysport: 0,
			botox: 0,
			noBrand: 0,
		}
		row[u.brand === 'unknown' || u.brand === 'price' ? 'noBrand' : u.brand] +=
			u.units
		months.set(month, row)
	}

	// Allergan sends no order emails: its card charges after the last Botox
	// order that Sarah added (and after the count) have no units yet.
	const lastHandBotox = orderLines.find(
		l => l.source === 'hand' && l.brand === 'botox',
	)
	const chargesFrom =
		lastHandBotox && lastHandBotox.orderedOn >= fromDay
			? lastHandBotox.orderedOn
			: null
	const allerganCharges = await prisma.plaidTransaction.findMany({
		where: {
			pending: false,
			amount: { gt: 0 },
			OR: [
				{ name: { contains: 'allergan' } },
				{ merchant: { contains: 'allergan' } },
			],
			date: chargesFrom ? { gt: chargesFrom } : { gte: fromDay },
		},
		orderBy: { date: 'desc' },
		select: {
			id: true,
			date: true,
			amount: true,
			institution: true,
			accountMask: true,
		},
	})

	return {
		usageFrom: USAGE_FROM,
		countedAt: countedAt?.toISOString() ?? null,
		brands,
		noBrandChart,
		noBrandPrice,
		chartedVisits,
		priceCharges: usesAfter.filter(u => u.brand === 'price').length,
		toxAndFillerNoChart: toxAndFillerAt.filter(at => at >= from).length,
		orders: orderLines.map(l => ({
			id: l.id,
			source: l.source,
			supplier: l.supplier,
			orderNumber: l.orderNumber,
			orderedOn: l.orderedOn,
			arrivesOn: l.arrivesOn,
			product: l.product,
			brand: l.brand as ToxBrand,
			kind: l.kind,
			quantity: l.quantity,
			afterCount: linesAfter.includes(l),
		})),
		months: [...months.entries()]
			.sort(([a], [b]) => b.localeCompare(a))
			.map(([month, row]) => ({ month, ...row })),
		allerganCharges,
		ordersReadAt: readState?.value ?? null,
	}
}

export type InventoryFormResult = { ok: true } | { ok: false; error: string }

const isBrand = (value: unknown): value is ToxBrand =>
	TOX_BRANDS.includes(value as ToxBrand)

export async function handleInventoryForm(
	form: FormData,
): Promise<InventoryFormResult> {
	const intent = form.get('intent')
	if (intent === 'count') {
		const vials = TOX_BRANDS.map(brand => ({
			brand,
			vials: Number(String(form.get(brand) ?? '').trim() || NaN),
		}))
		if (vials.some(v => !Number.isFinite(v.vials) || v.vials < 0)) {
			return { ok: false, error: 'Type the vials of each brand: 0 or more.' }
		}
		const countedAt = new Date()
		await prisma.inventoryCount.createMany({
			data: vials.map(v => ({ countedAt, brand: v.brand, vials: v.vials })),
		})
		return { ok: true }
	}
	if (intent === 'add-order') {
		const date = String(form.get('date') ?? '')
		const brand = form.get('brand')
		const vials = Number(form.get('vials'))
		if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !isBrand(brand) || !(vials > 0)) {
			return {
				ok: false,
				error: 'Type a date, a brand and the vials (more than 0).',
			}
		}
		await prisma.inventoryOrderLine.create({
			data: {
				source: 'hand',
				supplier: SUPPLIER_OF[brand],
				orderedOn: date,
				arrivesOn: date,
				product: BRAND_LABEL[brand],
				brand,
				quantity: vials,
			},
		})
		return { ok: true }
	}
	if (intent === 'delete-order') {
		// Only an order that Sarah added. Email orders come back on the next sync.
		await prisma.inventoryOrderLine.deleteMany({
			where: { id: String(form.get('id') ?? ''), source: 'hand' },
		})
		return { ok: true }
	}
	return { ok: false, error: 'Unknown action.' }
}
