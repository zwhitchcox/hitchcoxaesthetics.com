/**
 * Pure parsers for the Inventory page (app/routes/admin+/reports_.inventory.tsx):
 * the supplier order emails that tell what we bought, and the tox units in a
 * Boulevard chart note that tell what we used. No server code: the laptop
 * script (scripts/inventory-orders-sync.ts) and the server both import this.
 */

export const TOX_BRANDS = ['jeuveau', 'dysport', 'botox'] as const
export type ToxBrand = (typeof TOX_BRANDS)[number]
/** Units in a chart note that name no brand. */
export type ChartUnits = Partial<Record<ToxBrand | 'unknown', number>>

export const BRAND_LABEL: Record<ToxBrand | 'unknown', string> = {
	jeuveau: 'Jeuveau',
	dysport: 'Dysport',
	botox: 'Botox',
	unknown: 'No brand',
}

/**
 * Charted units in one vial. A Jeuveau or Botox vial holds 100 units. A
 * Dysport vial holds 300 Dysport units, but Sarah charts and charges Dysport
 * on the same scale as the other brands (a median of 40 units a visit for
 * each brand, at about $13 a unit), so a Dysport vial counts as 100 charted
 * units: the usual 3 to 1 conversion.
 */
export const UNITS_PER_VIAL: Record<ToxBrand, number> = {
	jeuveau: 100,
	dysport: 100,
	botox: 100,
}

export function toxBrand(product: string): ToxBrand | null {
	if (/je[a-z]*veau/i.test(product)) return 'jeuveau'
	if (/dysport/i.test(product)) return 'dysport'
	if (/botox/i.test(product)) return 'botox'
	return null
}

/** One line of a supplier order, as the sync route stores it. */
export type OrderLine = {
	supplier: 'evolus' | 'mckesson'
	orderNumber: string
	/** YYYY-MM-DD */
	orderedOn: string
	/** YYYY-MM-DD: the expected delivery, else the billing date. */
	arrivesOn: string
	product: string
	brand: ToxBrand | null
	kind: 'paid' | 'reward'
	quantity: number
	/** 'vial', 'syringe' or 'each' */
	unit: string
	/** What we paid for the line, after the supplier's discounts. */
	priceUsd: number | null
}

const MONTHS = [
	'january',
	'february',
	'march',
	'april',
	'may',
	'june',
	'july',
	'august',
	'september',
	'october',
	'november',
	'december',
]

const pad = (n: number) => String(n).padStart(2, '0')
const money = (s: string) => Number(s.replace(/,/g, ''))

/**
 * An Evolus "Order Confirmation" email, as text. The order summary has lines
 * such as "20 Vials Jeuveau® $549.00 $449.00/ Vial" and
 * "4 Reward Vials Jeuveau® $0/ Vial". Reward vials are free vials, and they
 * count as units bought.
 */
export function parseEvolusOrder(text: string): OrderLine[] {
	const t = text.replace(/\s+/g, ' ')
	const orderNumber = t.match(/Order # (O-\d+)/)?.[1]
	const ordered = t.match(/Ordered On (\d{1,2})\/(\d{1,2})\/(\d{2,4})/)
	if (!orderNumber || !ordered) return []
	const year =
		Number(ordered[3]) < 100 ? 2000 + Number(ordered[3]) : Number(ordered[3])
	const month = Number(ordered[1])
	const orderedOn = `${year}-${pad(month)}-${pad(Number(ordered[2]))}`

	let arrivesOn = orderedOn
	const delivery = t.match(/Expected Delivery [A-Za-z]+, ([A-Za-z]+) (\d{1,2})/)
	const deliveryMonth = delivery
		? MONTHS.indexOf(delivery[1]!.toLowerCase()) + 1
		: 0
	if (delivery && deliveryMonth) {
		// The delivery date has no year: it is in the next year when its month
		// comes before the order's month (an order on 12/30 for January 2).
		const deliveryYear = deliveryMonth < month ? year + 1 : year
		arrivesOn = `${deliveryYear}-${pad(deliveryMonth)}-${pad(Number(delivery[2]))}`
	}

	const start = t.indexOf('ORDER SUMMARY')
	const end = t.indexOf('Subtotal', start)
	const summary = start >= 0 ? t.slice(start, end > start ? end : undefined) : t
	const lines: OrderLine[] = []
	for (const m of summary.matchAll(
		/(\d+) (Reward )?(Vials?|Syringes?) (.+?) (?:\$[\d,.]+ )?\$([\d,.]+)\/ ?(?:Vial|Syringe)/g,
	)) {
		const quantity = Number(m[1])
		const product = m[4]!.trim()
		lines.push({
			supplier: 'evolus',
			orderNumber,
			orderedOn,
			arrivesOn,
			product,
			brand: toxBrand(product),
			kind: m[2] ? 'reward' : 'paid',
			quantity,
			unit: /^syringe/i.test(m[3]!) ? 'syringe' : 'vial',
			priceUsd: Math.round(money(m[5]!) * quantity * 100) / 100,
		})
	}
	return lines
}

/**
 * A McKesson Specialty Care invoice PDF, as `pdftotext -layout` text. Each
 * item has two lines: "<sales order> <NDC> <material> <qty> <unit price>
 * <tax> <extended>", then "<order date> <description> <unit>".
 */
export function parseMcKessonInvoice(text: string): OrderLine[] {
	const billing = text.match(
		/Billing No\.\s+Billing Date[^\n]*\n\s*(\d+)\s+(\d{2})-(\d{2})-(\d{4})/,
	)
	if (!billing) return []
	const billingNumber = billing[1]!
	const billedOn = `${billing[4]}-${billing[2]}-${billing[3]}`
	const rows = text.split('\n')
	const lines: OrderLine[] = []
	for (let i = 0; i < rows.length - 1; i++) {
		const item = rows[i]!.match(
			/^\s*\d{10}\s+\S+\s+\d+\s+(\d+)\s+([\d,]+\.\d\d)\s+[\d,]+\.\d\d\s+([\d,]+\.\d\d)\s*$/,
		)
		if (!item) continue
		const next = rows[i + 1]!.match(
			/^\s*(\d{2})-(\d{2})-(\d{4})\s+(.+?)\s{2,}[A-Z]{2}\s*$/,
		)
		if (!next) continue
		const product = next[4]!.trim()
		lines.push({
			supplier: 'mckesson',
			orderNumber: billingNumber,
			orderedOn: `${next[3]}-${next[1]}-${next[2]}`,
			arrivesOn: billedOn,
			product,
			brand: toxBrand(product),
			kind: 'paid',
			quantity: Number(item[1]),
			unit: /\bsdv\b|vial/i.test(product) ? 'vial' : 'each',
			priceUsd: money(item[3]!),
		})
	}
	return lines
}

const BRAND_PATTERNS: Array<[ToxBrand, RegExp]> = [
	// Jeuveau, also as Jeaveau and Jeauveau. Juvederm is a filler: no match.
	['jeuveau', /\bje[a-z]*veau\b/gi],
	['dysport', /\bdysport\b/gi],
	['botox', /\bbotox\b/gi],
]
const UNITS_PATTERN = /(\d+(?:\.\d+)?)\s*(?:units?|u|iu)\b/gi

/**
 * The tox units in a Boulevard appointment note, by brand. Sarah writes the
 * brand first ("Jeuveau 40 units"), so a number of units belongs to the last
 * brand before it. Units with no brand in the note are 'unknown'. Null when
 * the note has no units.
 */
export function parseToxChart(
	notes: string | null | undefined,
): ChartUnits | null {
	if (!notes) return null
	const marks = BRAND_PATTERNS.flatMap(([brand, pattern]) =>
		[...notes.matchAll(pattern)].map(m => ({ at: m.index ?? 0, brand })),
	).sort((a, b) => a.at - b.at)
	const units: ChartUnits = {}
	for (const m of notes.matchAll(UNITS_PATTERN)) {
		const at = m.index ?? 0
		const brand =
			marks.filter(mark => mark.at < at).at(-1)?.brand ??
			marks[0]?.brand ??
			'unknown'
		units[brand] = (units[brand] ?? 0) + Number(m[1])
	}
	return Object.keys(units).length ? units : null
}
