/**
 * P&L report over the PlaidTransaction table: revenue vs expenses, broken
 * down by service line (tox, filler, weight loss, skincare) and operating
 * category (marketing, software, ...).
 *
 * Data source is the local database, which holds everything ever synced from
 * Plaid (scripts/plaid-link.ts connections, app/utils/plaid-sync.server.ts
 * sync — run first by default) plus one-time statement imports
 * (scripts/plaid-import-capone-statements.ts). The DB is the permanent store
 * because Plaid windows slide (Capital One only serves the last 90 days).
 *
 *   pnpm plaid:expenses --owner sarah                last 90 days
 *   pnpm plaid:expenses --owner sarah --from 2024-07-01
 *   pnpm plaid:expenses --owner sarah --json
 *   pnpm plaid:expenses --owner sarah --no-ai        skip AI, cache/rules only
 *   pnpm plaid:expenses --owner sarah --no-sync      report from DB only
 *
 * Categorization pipeline, cheapest first:
 *   1. .plaid-vendor-categories.json — cache, edit it by hand to correct a
 *      vendor and your edit sticks (AI never overwrites an existing entry)
 *   2. KNOWN_VENDORS rules below
 *   3. Haiku via OpenRouter for vendors not covered by 1 or 2; each unique
 *      vendor is classified once and written to the cache
 */
import fs from 'node:fs'
import path from 'node:path'

import dotenv from 'dotenv'

import { classifyMoneyMoves, matchFrom } from '#app/utils/money-movement.ts'
import { isInvestmentAccount } from '#app/utils/plaid-balances.ts'

dotenv.config()

const OPENROUTER_KEY = process.env.OPEN_ROUTER_API_KEY?.trim()
const CACHE_FILE = path.join(process.cwd(), '.plaid-vendor-categories.json')

const AI_MODEL = 'anthropic/claude-haiku-4.5'
const AI_BATCH_SIZE = 40

// Per-institution card allowlist by last-4. Institutions not listed include
// everything. Amex exposes all cards on the account as ONE Plaid account, but
// tags each transaction's account_owner like "SARAH HITCHCOX 1026"; only the
// companion card ...1026 is the business card, so match on that (falling back
// to the account mask for institutions that split accounts properly).
const ACCOUNT_ONLY: Record<string, string[]> = {
	'American Express': ['1026'],
}

// Deposits into the checking account that are revenue, matched by substring.
// Any other deposit that is not a move between our own accounts (cash and
// checks deposited at the bank) is revenue too, under its own label.
const REVENUE_SOURCES: Array<{ label: string; match: string[] }> = [
	{ label: 'Boulevard payouts (services, net of fees)', match: ['boulevard'] },
	{ label: 'Cherry financing payouts', match: ['cherry des:funding'] },
	{ label: 'Jane payouts', match: ['jane payme'] },
	{ label: 'Alle / Aspire rebates', match: ['alle (allergan', 'aspire'] },
]

const SERVICES = [
	'tox',
	'filler',
	'weight-loss',
	'skincare',
	'mixed-cogs',
	'none',
] as const
const CATEGORIES = [
	'COGS',
	'Marketing',
	'Software',
	'Payroll',
	'Rent/Utilities',
	'Fees/Processing',
	'Insurance/Professional',
	'Equipment',
	'Office/Supplies',
	'Travel/Meals',
	'Personal',
	'Other',
] as const
type Service = (typeof SERVICES)[number]
type Category = (typeof CATEGORIES)[number]
type VendorClass = {
	service: Service
	category: Category
	confidence: 'high' | 'low'
	source: 'cache' | 'rule' | 'ai'
}

// First match wins, lowercase substrings against merchant + description.
const KNOWN_VENDORS: Array<{
	match: string[]
	service: Service
	category: Category
}> = [
	// Tox + filler manufacturers that sell both
	{
		match: ['allergan', 'abbvie', 'alle ', 'galderma', 'merz'],
		service: 'mixed-cogs',
		category: 'COGS',
	},
	{ match: ['evolus', 'jeuveau'], service: 'tox', category: 'COGS' },
	{ match: ['revance', 'daxxify'], service: 'tox', category: 'COGS' },
	{
		match: ['prollenium', 'revanesse', 'teoxane', 'rha collection'],
		service: 'filler',
		category: 'COGS',
	},
	// Compounding pharmacies = GLP-1s
	{
		match: [
			// Plaid's merchant field is often just "Empower" (no "pharmacy").
			// Sarah's business cards have no Empower-Retirement exposure.
			'empower',
			'olympia pharmacy',
			'strive pharmacy',
			'belmar',
			'red rock',
			'hallandale',
			'bridgeline', // Bridgeline Medical, weekly GLP-1/peptide supply runs
		],
		service: 'weight-loss',
		category: 'COGS',
	},
	{
		match: [
			'skinmedica',
			'zo skin',
			'alastin',
			'hydrafacial',
			'skinbetter',
			'glo2facial',
			'universkin',
			'hydrinity',
			'vitality institute',
			'vi aesthetics',
			'vi peel',
		],
		service: 'skincare',
		category: 'COGS',
	},
	// Medical distributors: could be anything clinical
	{
		match: ['mckesson', 'henry schein', 'medline', 'cardinal health', 'besse'],
		service: 'mixed-cogs',
		category: 'COGS',
	},
	{
		match: [
			'google ads',
			'google adwords',
			'adwords',
			'meta platform',
			'facebk',
			'facebook',
			'instagram',
			'yelp',
			'brightlocal',
		],
		service: 'none',
		category: 'Marketing',
	},
	{
		match: [
			'boulevard',
			'blvd',
			'posthog',
			'vercel',
			'fly.io',
			'twilio',
			'retell',
			'callrail',
			'openai',
			'openrouter',
			'anthropic',
			'github',
			'notion',
			'slack',
			'google workspace',
			'google gsuite',
			'ringcentral',
			'zoom',
			'calendly',
			'mailchimp',
			'resend',
		],
		service: 'none',
		category: 'Software',
	},
	{
		match: ['gusto', 'adp', 'paychex', 'quickbooks payroll', 'intuit payroll'],
		service: 'none',
		category: 'Payroll',
	},
	{
		match: [
			'stripe',
			'square',
			'interchange',
			'merchant fee',
			'service charge',
			'wire fee',
			'card fee',
			'annual fee',
			'interest charge',
		],
		service: 'none',
		category: 'Fees/Processing',
	},
	{
		match: ['rent', 'lease', 'realty', 'kub', 'knoxville utilities', 'electric', 'comcast', 'xfinity', 'at&t', 'internet'],
		service: 'none',
		category: 'Rent/Utilities',
	},
]

// ---------------------------------------------------------------- cadence
// Expense classes for the reports (Zane 2026-08-24): COGS moves with
// revenue; monthly overhead is the routine bill stack; ANNUAL fees would
// make one month look bad, so reports amortize them over 12; the rest are
// one-time lumps shown on their real dates. Cash totals are never touched -
// FCF stays visible. The annual fees are the AnnualFee rows edited in
// Settings on the household profit page (Zane 2026-09-30). Nothing is
// detected on its own, so a deleted fee stays deleted.
export type ExpenseClass = 'cogs' | 'monthly' | 'annual' | 'irregular'

const MONTHLY_OVERHEAD_CATEGORIES = new Set<Category>([
	'Marketing',
	'Software',
	'Payroll',
	'Rent/Utilities',
	'Fees/Processing',
	'Insurance/Professional',
])

/**
 * Classify each vendor's cadence. Priority: COGS by category, then the
 * annual fees (the vendor contains a fee's charge text), then monthly
 * (routine category OR seen in six of the last eight full months - catches
 * equipment financing and the medical-director checks), else a one-time lump.
 */
function classifyCadence(opts: {
	vendors: string[]
	effCategoryOf: (vendor: string) => Category
	monthsWithCharges: (vendor: string) => string[]
	/** Lowercase charge texts from the annual fee list. */
	annualMatches: string[]
	nowMonth: string
}): Map<string, ExpenseClass> {
	const out = new Map<string, ExpenseClass>()
	for (const vendor of opts.vendors) {
		const lower = vendor.toLowerCase()
		const months = opts.monthsWithCharges(vendor)
		const fullMonths = months.filter(m => m < opts.nowMonth)
		if (opts.effCategoryOf(vendor) === 'COGS') {
			out.set(vendor, 'cogs')
			continue
		}
		if (opts.annualMatches.some(m => lower.includes(m))) {
			out.set(vendor, 'annual')
			continue
		}
		const recent8 = fullMonths.slice(-8)
		const monthlyByCadence = recent8.length >= 6
		if (
			monthlyByCadence ||
			MONTHLY_OVERHEAD_CATEGORIES.has(opts.effCategoryOf(vendor))
		) {
			out.set(vendor, 'monthly')
			continue
		}
		out.set(vendor, 'irregular')
	}
	return out
}

function parseArgs(argv: string[]) {
	let days = 90
	let from: string | undefined
	let to: string | undefined
	let json = false
	let owner: string | undefined
	let noAi = false
	let noSync = false
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]
		if (a === '--days') days = Number(argv[++i])
		else if (a === '--from') from = argv[++i]
		else if (a === '--to') to = argv[++i]
		else if (a === '--json') json = true
		else if (a === '--owner') owner = argv[++i]?.trim().toLowerCase()
		else if (a === '--no-ai') noAi = true
		else if (a === '--no-sync') noSync = true
	}
	const end = to ?? new Date().toISOString().slice(0, 10)
	const start =
		from ??
		new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
	return { start, end, json, owner, noAi, noSync }
}

/** Stable cache key for a vendor: merchant name if present, else cleaned description. */
function vendorKey(merchant: string, name: string) {
	const base = (merchant || name || '(no name)').toLowerCase()
	// Strip trailing store numbers / reference codes so "TARGET 00012345" and
	// "TARGET 00098765" share one cache entry.
	return base.replace(/[#*]?\s*\d{4,}.*$/, '').replace(/\s+/g, ' ').trim() || base
}

function ruleMatch(key: string): VendorClass | undefined {
	for (const { match, service, category } of KNOWN_VENDORS) {
		if (match.some(m => key.includes(m)))
			return { service, category, confidence: 'high', source: 'rule' }
	}
	return undefined
}

type CacheEntry = {
	service: Service
	category: Category
	confidence: 'high' | 'low'
	sample?: string
}
function loadCache(): Record<string, CacheEntry> {
	try {
		return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) as Record<
			string,
			CacheEntry
		>
	} catch {
		return {}
	}
}

/** Vendor class lookup for other finance surfaces (daily profit model):
 * cache first, then the KNOWN_VENDORS rules, null when unknown. */
export function classifyExpenseVendor(
	merchant: string | null,
	name: string,
): { service: Service; category: Category; confidence: 'high' | 'low' } | null {
	const key = vendorKey(merchant ?? '', name)
	const cached = loadCache()[key]
	if (cached) return cached
	return ruleMatch(key) ?? null
}

/** A quick card-payment / transfer filter for the daily profit model's
 * vendor ratios. The P&L itself counts a move as internal only when its
 * other side shows up in a linked account (app/utils/money-movement.ts). */
export function isExcludedMoneyMovement(row: {
	merchant?: string | null
	name: string
	pfcPrimary?: string | null
	pfcDetailed?: string | null
}): boolean {
	return (
		row.pfcDetailed === 'LOAN_PAYMENTS_CREDIT_CARD_PAYMENT' ||
		row.pfcPrimary === 'TRANSFER_OUT' ||
		/payment thank you|autopay|crd autopay|online payment to|capital one mobile pymt/i.test(
			`${row.merchant ?? ''} ${row.name}`,
		)
	)
}

const AI_PROMPT_HEADER = `You categorize credit card / bank transactions for Sarah Hitchcox Aesthetics, a med spa in Knoxville TN. Its service lines are:
- tox: Botox, Jeuveau, Dysport, Daxxify neurotoxin injections
- filler: dermal filler (Juvederm, Revanesse, RHA)
- weight-loss: medical weight loss with semaglutide / tirzepatide (GLP-1s from compounding pharmacies)
- skincare: facials, chemical peels, medical-grade skincare retail

For each vendor below, return the most likely classification:
- "service": one of ${JSON.stringify(SERVICES)} — which service line the purchase supports. Use "mixed-cogs" for clinical suppliers spanning several lines, "none" for anything not tied to a specific service (marketing, rent, software, personal, ...).
- "category": one of ${JSON.stringify(CATEGORIES)}. "COGS" = clinical products/supplies used to deliver services. Groceries, restaurants (unless clearly business travel), streaming, retail shopping etc. for a card also used personally should be "Personal".
- "confidence": "high" or "low" (low = you're guessing from the name alone).

Reply with ONLY a JSON array, one object per vendor, in the same order:
[{"vendor": "...", "service": "...", "category": "...", "confidence": "..."}]

Vendors (with a sample transaction description and typical amount):`

async function aiClassify(
	vendors: Array<{ key: string; sample: string; typicalAmount: number }>,
): Promise<Record<string, CacheEntry>> {
	const out: Record<string, CacheEntry> = {}
	for (let i = 0; i < vendors.length; i += AI_BATCH_SIZE) {
		const batch = vendors.slice(i, i + AI_BATCH_SIZE)
		const lines = batch
			.map(
				v =>
					`- vendor: ${JSON.stringify(v.key)} | sample: ${JSON.stringify(v.sample)} | typical: $${v.typicalAmount.toFixed(0)}`,
			)
			.join('\n')
		const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${OPENROUTER_KEY}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				model: AI_MODEL,
				messages: [
					{ role: 'user', content: `${AI_PROMPT_HEADER}\n${lines}` },
				],
				temperature: 0,
			}),
		})
		if (!res.ok) {
			console.error(
				`OpenRouter error ${res.status}: ${(await res.text()).slice(0, 300)}`,
			)
			continue
		}
		const data = (await res.json()) as {
			choices: Array<{ message: { content: string } }>
		}
		const text = data.choices?.[0]?.message?.content ?? ''
		const jsonText = text.slice(text.indexOf('['), text.lastIndexOf(']') + 1)
		let parsed: Array<{
			vendor: string
			service: string
			category: string
			confidence: string
		}>
		try {
			parsed = JSON.parse(jsonText) as typeof parsed
		} catch {
			console.error(`Unparseable AI batch response: ${text.slice(0, 200)}`)
			continue
		}
		// Key by batch order (the prompt demands same-order output): the model
		// sometimes echoes a shortened vendor string, which would cache under a
		// key that never matches at lookup time.
		for (const [j, p] of parsed.entries()) {
			const key =
				batch.length === parsed.length
					? batch[j].key
					: batch.find(b => b.key === p.vendor?.toLowerCase())?.key
			if (!key) continue
			out[key] = {
				service: SERVICES.includes(p.service as Service)
					? (p.service as Service)
					: 'none',
				category: CATEGORIES.includes(p.category as Category)
					? (p.category as Category)
					: 'Other',
				confidence: p.confidence === 'high' ? 'high' : 'low',
				sample: batch[j]?.sample,
			}
		}
		process.stdout.write(
			`  AI classified ${Math.min(i + AI_BATCH_SIZE, vendors.length)}/${vendors.length} vendors\r`,
		)
	}
	if (vendors.length) process.stdout.write('\n')
	return out
}

const usd = (n: number) =>
	new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(
		n,
	)

type ExpensesArgs = ReturnType<typeof parseArgs>

async function main({ start, end, json, owner, noAi, noSync }: ExpensesArgs) {

	const { syncPlaidTransactions } = await import(
		'#app/utils/plaid-sync.server.ts'
	)
	const { prisma } = await import('#app/utils/db.server.ts')

	if (!noSync) {
		try {
			const result = await syncPlaidTransactions()
			if (!json)
				console.log(
					`Synced ${result.upserted} txns from ${result.items} connection(s)\n`,
				)
		} catch (error) {
			console.error(
				`Plaid sync failed (${error instanceof Error ? error.message : error}); reporting from stored data.`,
			)
		}
	}

	// Every owner's rows, from a few weeks before the window: the other side
	// of a business transfer is often on a personal account. A brokerage
	// account's rows stay out: money sent there counts as moved to savings.
	const allRows = (
		await prisma.plaidTransaction.findMany({
			where: { date: { gte: matchFrom(start), lte: end } },
			orderBy: { date: 'asc' },
		})
	).filter(r => !isInvestmentAccount(r.accountType))
	const { internal, bounced } = classifyMoneyMoves(allRows)
	const rows = allRows.filter(
		r => r.date >= start && (!owner || r.owner === owner),
	)
	if (!rows.length) {
		console.error(
			`No stored transactions${owner ? ` for owner "${owner}"` : ''} in ${start}..${end}. Run "pnpm plaid:link" first.`,
		)
		process.exit(1)
	}

	type Txn = {
		amount: number
		merchant: string
		name: string
		key: string
		date: string
		institution: string
		accountMask: string
	}
	type RevenueTxn = Txn & { source: string }
	// Expenses include credit-card refunds as negative amounts so a returned
	// purchase nets out of its vendor's total.
	const expenses: Txn[] = []
	const revenue: RevenueTxn[] = []
	let excludedTransfers = 0
	let excludedOtherCards = 0
	for (const r of rows) {
		const only = ACCOUNT_ONLY[r.institution]
		const ownerDigits = r.accountOwner?.match(/\d{4}\s*$/)?.[0]?.trim()
		const cardLast4 = ownerDigits || r.accountMask || ''
		if (only && !only.includes(cardLast4)) {
			excludedOtherCards++
			continue
		}
		const merchant = r.merchant ?? ''
		const name = r.name
		const txn: Txn = {
			amount: r.amount, // positive = money out
			merchant,
			name,
			key: vendorKey(merchant, name),
			date: r.date,
			institution: r.owner ? `${r.institution} (${r.owner})` : r.institution,
			accountMask: cardLast4,
		}
		// Moves between our own accounts (a card payment that shows up on the
		// card, a transfer that lands in another linked account) and bounced
		// payments would double-count. Every other dollar counts, including
		// checks and payroll, which Plaid tags as transfers.
		if (internal.has(r.id) || bounced.has(r.id)) {
			excludedTransfers++
			continue
		}
		if (r.accountType === 'depository' && r.amount < 0) {
			const hay = `${merchant} ${name}`.toLowerCase()
			const source = REVENUE_SOURCES.find(s =>
				s.match.some(m => hay.includes(m)),
			)
			if (source) revenue.push({ ...txn, source: source.label })
			else if (r.pfcPrimary === 'TRANSFER_IN' || r.pfcPrimary === 'INCOME')
				revenue.push({ ...txn, source: 'Cash, checks and other deposits' })
			// A refund nets out of its vendor's total.
			else expenses.push(txn)
		} else {
			// Money out of the business account, and card charges (a card
			// refund is negative).
			expenses.push(txn)
		}
	}

	// Resolve a class for every unique vendor: cache -> rules -> AI.
	const cache = loadCache()
	const classes = new Map<string, VendorClass>()
	const unknown = new Map<
		string,
		{ key: string; sample: string; amounts: number[] }
	>()
	for (const t of expenses) {
		if (classes.has(t.key)) continue
		const cached = cache[t.key]
		if (cached) {
			classes.set(t.key, { ...cached, source: 'cache' })
			continue
		}
		const rule = ruleMatch(t.key)
		if (rule) {
			classes.set(t.key, rule)
			continue
		}
		const u = unknown.get(t.key) ?? {
			key: t.key,
			sample: t.name || t.merchant,
			amounts: [],
		}
		u.amounts.push(t.amount)
		unknown.set(t.key, u)
	}

	if (unknown.size && !noAi) {
		if (!OPENROUTER_KEY) {
			console.error(
				'OPEN_ROUTER_API_KEY missing; leaving new vendors uncategorized (or pass --no-ai to silence this).',
			)
		} else {
			console.log(`Classifying ${unknown.size} new vendor(s) with ${AI_MODEL}...`)
			const fresh = await aiClassify(
				[...unknown.values()].map(u => ({
					key: u.key,
					sample: u.sample,
					typicalAmount:
						u.amounts.reduce((s, a) => s + a, 0) / u.amounts.length,
				})),
			)
			for (const [key, entry] of Object.entries(fresh)) {
				classes.set(key, { ...entry, source: 'ai' })
				cache[key] = entry
			}
			fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, '\t') + '\n')
			console.log(`Cache updated: ${CACHE_FILE}`)
		}
	}

	const fallback: VendorClass = {
		service: 'none',
		category: 'Other',
		confidence: 'low',
		source: 'rule',
	}
	const cls = (t: Txn) => classes.get(t.key) ?? fallback
	// Better safe than sorry: anything the AI wasn't sure about reports as
	// Unknown (with the guess kept as a suggestion) instead of polluting a real
	// category. Fix vendors in the cache file as they're identified.
	const effCategory = (t: Txn): Category | 'Unknown' => {
		const c = classes.get(t.key)
		return !c || c.confidence === 'low' ? 'Unknown' : c.category
	}

	const isBusiness = (t: Txn) => effCategory(t) !== 'Personal'
	const businessExpenses = expenses.filter(isBusiness)
	const personalExpenses = expenses.filter(t => !isBusiness(t))
	const totalExpense = businessExpenses.reduce((s, t) => s + t.amount, 0)
	const totalPersonal = personalExpenses.reduce((s, t) => s + t.amount, 0)
	const totalRevenue = revenue.reduce((s, t) => s - t.amount, 0)

	const sumBy = <K extends string>(rows: Txn[], pick: (t: Txn) => K, sign = 1) => {
		const m = new Map<K, { total: number; count: number }>()
		for (const t of rows) {
			const k = pick(t)
			const v = m.get(k) ?? { total: 0, count: 0 }
			v.total += sign * t.amount
			v.count++
			m.set(k, v)
		}
		return [...m.entries()].sort((a, b) => b[1].total - a[1].total)
	}

	const byService = sumBy(businessExpenses, t => cls(t).service)
	const byCategory = sumBy(businessExpenses, t => effCategory(t))
	const byVendor = sumBy(businessExpenses, t => t.key)
	const byInstitution = sumBy(expenses, t => `${t.institution} ...${t.accountMask}`)
	const byRevenueSource = sumBy(revenue, t => (t as RevenueTxn).source, -1)

	const months = [
		...new Set(
			[...businessExpenses, ...revenue].map(t => t.date.slice(0, 7)),
		),
	].sort()

	// Cadence class per vendor, then per-class sums per month. `expenses`
	// stays the true cash total (FCF); the classes let reports color the
	// stack and amortize the annual fees.
	const nowMonthKey = new Date().toISOString().slice(0, 7)
	const vendorMonths = new Map<string, Set<string>>()
	for (const t of businessExpenses) {
		if (!vendorMonths.has(t.key)) vendorMonths.set(t.key, new Set())
		vendorMonths.get(t.key)!.add(t.date.slice(0, 7))
	}
	const annualFees = await prisma.annualFee.findMany()
	const cadence = classifyCadence({
		vendors: [...vendorMonths.keys()],
		effCategoryOf: vendor => {
			const c = effCategory({ key: vendor } as Txn)
			return c === 'Unknown' ? 'Other' : c
		},
		monthsWithCharges: vendor => [...(vendorMonths.get(vendor) ?? [])].sort(),
		annualMatches: annualFees
			.map(f => f.chargeMatch?.trim().toLowerCase() ?? '')
			.filter(Boolean),
		nowMonth: nowMonthKey,
	})
	const classOf = (t: Txn): ExpenseClass => cadence.get(t.key) ?? 'irregular'

	const monthly: Array<{
		month: string
		revenue: number
		expenses: number
		net: number
		cogs: number
		overheadMonthly: number
		annualCash: number
		irregular: number
		/** The annual fee list's yearly total ÷ 12: what the annual class
		 * costs per month when it stops ambushing single months. */
		annualAmortized: number
		expensesSmoothed: number
		netSmoothed: number
		/** Current partial month only: fixed bills accrued pro-rata by day. */
		amortized?: boolean
	}> = months.map(m => {
		const rev = revenue
			.filter(t => t.date.startsWith(m))
			.reduce((s, t) => s - t.amount, 0)
		const inMonth = businessExpenses.filter(t => t.date.startsWith(m))
		const exp = inMonth.reduce((s, t) => s + t.amount, 0)
		const byClass = (cls: ExpenseClass) =>
			inMonth.filter(t => classOf(t) === cls).reduce((s, t) => s + t.amount, 0)
		return {
			month: m,
			revenue: rev,
			expenses: exp,
			net: rev - exp,
			cogs: byClass('cogs'),
			overheadMonthly: byClass('monthly'),
			annualCash: byClass('annual'),
			irregular: byClass('irregular'),
			annualAmortized: 0, // filled below from the fee list
			expensesSmoothed: 0,
			netSmoothed: 0,
		}
	})
	{
		const perMonth = annualFees.reduce((s, f) => s + f.amountUsd, 0) / 12
		for (const row of monthly) {
			row.annualAmortized = perMonth
			row.expensesSmoothed =
				row.cogs + row.overheadMonthly + row.irregular + perMonth
			row.netSmoothed = row.revenue - row.expensesSmoothed
		}
	}

	// The current partial month amortizes fixed monthly bills: rent paid on
	// the 1st should not make a 10-day-old month read deep in the red. A
	// vendor is a fixed bill when it is in a contractual category (rent,
	// software, insurance, marketing retainers, fees), hit in >=3 of the last
	// 4 full months, at most twice a month, with stable totals (spread <= 35%
	// of the median). Supplies/COGS always stay on their actual dates even
	// when the totals happen to be stable (Zane 2026-08-11), so the current
	// month = variable actuals + fixed-bill medians x day fraction. Full
	// months are never touched.
	// Equipment is included for financing payments (e.g. the Medshift loan,
	// same amount every month); one-off equipment purchases fail the
	// recurrence/stability gates below and stay on their actual dates.
	const FIXED_BILL_CATEGORIES = new Set<Category>([
		'Marketing',
		'Software',
		'Rent/Utilities',
		'Fees/Processing',
		'Insurance/Professional',
		'Equipment',
	])
	let fixedBills: Array<[string, number]> = []
	const nowDate = new Date()
	const curMonthKey = nowDate.toISOString().slice(0, 7)
	const fullMonths = months.filter(m => m < curMonthKey).slice(-4)
	const curRow = monthly.find(r => r.month === curMonthKey)
	if (curRow && fullMonths.length >= 3) {
		const perVendorMonth = new Map<string, Map<string, { total: number; count: number }>>()
		for (const t of businessExpenses) {
			const m = t.date.slice(0, 7)
			if (m !== curMonthKey && !fullMonths.includes(m)) continue
			let byMonth = perVendorMonth.get(t.key)
			if (!byMonth) perVendorMonth.set(t.key, (byMonth = new Map()))
			const v = byMonth.get(m) ?? { total: 0, count: 0 }
			v.total += t.amount
			v.count++
			byMonth.set(m, v)
		}
		const fixedMonthlyByVendor = new Map<string, number>()
		for (const [vendor, byMonth] of perVendorMonth) {
			const vendorClass = classes.get(vendor)
			if (
				!vendorClass ||
				vendorClass.confidence === 'low' ||
				!FIXED_BILL_CATEGORIES.has(vendorClass.category)
			)
				continue
			const rows = fullMonths
				.map(m => byMonth.get(m))
				.filter((r): r is { total: number; count: number } => r != null)
			if (rows.length < 3) continue
			if (rows.some(r => r.count > 2)) continue
			const totals = rows.map(r => r.total).sort((a, b) => a - b)
			const median = totals[Math.floor(totals.length / 2)]!
			if (median <= 0) continue
			if ((totals[totals.length - 1]! - totals[0]!) / median > 0.35) continue
			fixedMonthlyByVendor.set(vendor, median)
		}
		fixedBills = [...fixedMonthlyByVendor.entries()].sort((a, b) => b[1] - a[1])
		if (fixedMonthlyByVendor.size) {
			const daysInMonth = new Date(
				Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 0),
			).getUTCDate()
			const dayFraction = Math.min(1, nowDate.getUTCDate() / daysInMonth)
			const variableActuals = businessExpenses
				.filter(
					t => t.date.startsWith(curMonthKey) && !fixedMonthlyByVendor.has(t.key),
				)
				.reduce((s, t) => s + t.amount, 0)
			const fixedAccrued =
				[...fixedMonthlyByVendor.values()].reduce((s, v) => s + v, 0) * dayFraction
			curRow.expenses = variableActuals + fixedAccrued
			curRow.net = curRow.revenue - curRow.expenses
			curRow.amortized = true
			// The ÷12 view starts from the same accrued month, with this
			// month's annual fees swapped for the list's monthly share, as in
			// every full month.
			curRow.expensesSmoothed =
				curRow.expenses - curRow.annualCash + curRow.annualAmortized
			curRow.netSmoothed = curRow.revenue - curRow.expensesSmoothed
		}
	}

	const unknownVendors = byVendor.filter(([k]) => {
		const c = classes.get(k)
		return !c || c.confidence === 'low'
	})

	// Day by day in plain cash (no amortized bills, no pending payouts), for
	// the bank check on the household profit page.
	const daily = new Map<string, { revenue: number; expenses: number }>()
	for (const t of revenue) {
		const d = daily.get(t.date) ?? { revenue: 0, expenses: 0 }
		d.revenue -= t.amount
		daily.set(t.date, d)
	}
	for (const t of businessExpenses) {
		const d = daily.get(t.date) ?? { revenue: 0, expenses: 0 }
		d.expenses += t.amount
		daily.set(t.date, d)
	}

	const payload = {
		start,
		end,
		totalRevenue,
		totalExpense,
		totalPersonal,
		netProfit: totalRevenue - totalExpense,
		monthly,
		daily: [...daily.entries()]
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([day, d]) => ({ day, ...d })),
		byRevenueSource,
		byService,
		byCategory,
		vendors: byVendor.map(([k, v]) => ({
			vendor: k,
			...v,
			...(classes.get(k) ?? fallback),
			reported: effCategory({ key: k } as Txn),
		})),
		personalVendors: sumBy(personalExpenses, t => t.key).map(([k, v]) => ({
			vendor: k,
			...v,
		})),
	}

	if (json) {
		console.log(JSON.stringify(payload, null, 2))
		return payload
	}

	const SERVICE_LABEL: Record<Service, string> = {
		tox: 'Tox (Botox/Jeuveau/...)',
		filler: 'Filler',
		'weight-loss': 'Weight loss (GLP-1s)',
		skincare: 'Skincare / facials',
		'mixed-cogs': 'Mixed clinical (tox+filler suppliers)',
		none: 'Not service-specific',
	}

	console.log(
		`P&L ${start} .. ${end}${owner ? `, owner: ${owner}` : ''} — ${rows.length} stored transactions`,
	)
	console.log(
		`Expense txns: ${expenses.length}  |  revenue txns: ${revenue.length}  |  excluded card payments/transfers: ${excludedTransfers}  |  excluded other-card txns: ${excludedOtherCards}`,
	)

	console.log(`\n=== P&L ===`)
	console.log(`Revenue:            ${usd(totalRevenue).padStart(12)}`)
	console.log(`Business expenses:  ${usd(totalExpense).padStart(12)}`)
	console.log(`Net:                ${usd(totalRevenue - totalExpense).padStart(12)}`)
	if (totalPersonal)
		console.log(`(Personal spending on these cards, not counted: ${usd(totalPersonal)})`)

	console.log('\nBy month (revenue / expenses / net):')
	for (const m of monthly)
		console.log(
			`  ${m.month}  ${usd(m.revenue).padStart(12)} ${usd(m.expenses).padStart(12)} ${usd(m.net).padStart(12)}${m.amortized ? '  (fixed bills amortized)' : ''}`,
		)
	if (fixedBills.length) {
		console.log('\nFixed monthly bills amortized over the current month:')
		for (const [vendor, expected] of fixedBills)
			console.log(`  ${vendor.padEnd(46)} ${usd(expected).padStart(12)}/mo`)
	}

	console.log('\nRevenue by source:')
	for (const [source, v] of byRevenueSource)
		console.log(
			`  ${source.padEnd(46)} ${usd(v.total).padStart(12)}  (${v.count} deposits)`,
		)

	console.log('\nExpenses by category:')
	for (const [category, v] of byCategory) {
		const pct = totalExpense ? Math.round((100 * v.total) / totalExpense) : 0
		console.log(
			`  ${category.padEnd(42)} ${usd(v.total).padStart(12)}  (${pct}%, ${v.count} txns)`,
		)
	}

	console.log('\nExpenses by service line:')
	for (const [service, v] of byService) {
		const pct = totalExpense ? Math.round((100 * v.total) / totalExpense) : 0
		console.log(
			`  ${SERVICE_LABEL[service].padEnd(42)} ${usd(v.total).padStart(12)}  (${pct}%, ${v.count} txns)`,
		)
	}

	console.log('\nPer account (all expense txns incl. personal):')
	for (const [inst, v] of byInstitution)
		console.log(
			`  ${inst.padEnd(40)} ${usd(v.total).padStart(12)}  (${v.count} txns)`,
		)

	console.log('\nTop business vendors by spend:')
	for (const [k, v] of byVendor.slice(0, 25)) {
		const c = classes.get(k) ?? fallback
		console.log(
			`  ${usd(v.total).padStart(12)}  ${k.padEnd(38)} ${c.service} / ${effCategory({ key: k } as Txn)}${c.confidence === 'low' ? `  (guess: ${c.category})` : ''}`,
		)
	}

	if (unknownVendors.length) {
		console.log(
			`\nUNKNOWN vendors (tell me what these are, or fix ${path.basename(CACHE_FILE)} and re-run):`,
		)
		for (const [k, v] of unknownVendors) {
			const c = classes.get(k) ?? fallback
			console.log(
				`  ${usd(v.total).padStart(12)}  ${k.padEnd(38)} guess: ${c.service} / ${c.category}`,
			)
		}
	}
	return payload
}

export type BusinessPnlJson = Awaited<ReturnType<typeof main>>

/**
 * Programmatic entry (Temporal worker): Sarah's business P&L from `from`
 * (default: the last 12 full months). Skips the Plaid pre-sync (the
 * plaid-sync job owns that) and the AI classifier (cache/rules only: prod
 * has no OpenRouter dependency).
 */
export async function computeBusinessPnl(from?: string): Promise<BusinessPnlJson> {
	const twelveMonths = new Date()
	twelveMonths.setUTCDate(1)
	twelveMonths.setUTCMonth(twelveMonths.getUTCMonth() - 12)
	return await main({
		...parseArgs([]),
		start: from ?? twelveMonths.toISOString().slice(0, 10),
		json: false,
		owner: 'sarah',
		noAi: true,
		noSync: true,
	})
}

if (process.argv[1]?.includes('plaid-expenses')) {
	void main(parseArgs(process.argv.slice(2)))
		.then(() => process.exit(0))
		.catch(error => {
			console.error(error instanceof Error ? error.message : error)
			process.exit(1)
		})
}
