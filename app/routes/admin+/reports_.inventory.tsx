/**
 * Inventory: tox units on hand = the last shelf count + vials bought after it
 * - units used after it. The numbers come from app/utils/inventory.server.ts.
 */
import {
	json,
	type ActionFunctionArgs,
	type LoaderFunctionArgs,
	type MetaFunction,
} from '@remix-run/node'
import { useFetcher, useLoaderData } from '@remix-run/react'
import { ReportPage, StatTile, usd } from '#app/components/report-ui'
import {
	BRAND_LABEL,
	TOX_BRANDS,
	UNITS_PER_VIAL,
} from '#app/utils/inventory-parse.ts'
import {
	handleInventoryForm,
	loadInventory,
	type InventoryFormResult,
} from '#app/utils/inventory.server.ts'
import { requireUserWithRole } from '#app/utils/permissions.server'

export const meta: MetaFunction = () => [
	{ title: 'Inventory' },
	{ name: 'robots', content: 'noindex, nofollow' },
]

export async function loader({ request }: LoaderFunctionArgs) {
	await requireUserWithRole(request, 'admin')
	return json(await loadInventory())
}

export async function action({ request }: ActionFunctionArgs) {
	await requireUserWithRole(request, 'admin')
	const result = await handleInventoryForm(await request.formData())
	return json(result, { status: result.ok ? 200 : 400 })
}

const CSS = `
.inv-form { display: flex; gap: 10px; flex-wrap: wrap; align-items: flex-end; font-size: 12.5px; }
.inv-form label { display: flex; flex-direction: column; gap: 3px; color: var(--ink-2); }
.inv-form input, .inv-form select { font: inherit; width: 130px; padding: 4px 8px; border-radius: 7px;
	border: 1px solid var(--axis); background: var(--surface-1); color: var(--ink); }
.inv-form button, .rtable button { font: inherit; font-weight: 600; padding: 5px 14px; border-radius: 7px;
	border: 1px solid var(--axis); background: var(--surface-1); color: var(--ink); cursor: pointer; }
.rtable button { font-size: 12px; padding: 2px 10px; }
.inv-form button:disabled, .rtable button:disabled { opacity: 0.6; cursor: default; }
.inv-form .error { color: var(--bad-text); }
.inv-form .saved { color: var(--muted); }
`

const units = (n: number) => Math.round(n).toLocaleString('en-US')
const vials = (n: number) =>
	n.toLocaleString('en-US', {
		maximumFractionDigits: 1,
		minimumFractionDigits: 0,
	})
/** A time, as the day in Knoxville. */
const dayOf = (iso: string) =>
	new Date(iso).toLocaleDateString('en-US', {
		timeZone: 'America/New_York',
		month: 'short',
		day: 'numeric',
		year: 'numeric',
	})
/** A YYYY-MM-DD day. */
const dateOf = (day: string) => dayOf(`${day}T12:00:00-05:00`)
const monthOf = (month: string) =>
	new Date(`${month}-15T12:00:00-05:00`).toLocaleDateString('en-US', {
		timeZone: 'America/New_York',
		month: 'short',
		year: 'numeric',
	})

export default function Inventory() {
	const data = useLoaderData<typeof loader>()
	const since = data.countedAt
		? `the count of ${dayOf(data.countedAt)}`
		: dateOf(data.usageFrom)
	const noBrand = data.noBrandChart + data.noBrandPrice
	const bought = data.brands.reduce((sum, b) => sum + b.boughtUnits, 0)
	const used = data.brands.reduce((sum, b) => sum + b.usedUnits, 0) + noBrand
	const onHand = data.countedAt
		? data.brands.reduce((sum, b) => sum + (b.onHandUnits ?? 0), 0) - noBrand
		: null

	return (
		<ReportPage
			title="Inventory"
			subtitle="Tox on hand = the last shelf count + the vials bought after it − the units used after it."
		>
			<style dangerouslySetInnerHTML={{ __html: CSS }} />
			<div className="tiles">
				<StatTile
					label="Tox on hand"
					value={onHand == null ? 'Needs a count' : `${units(onHand)} units`}
					whisper={
						onHand == null
							? 'Count the vials on the shelf below'
							: `About ${vials(onHand / 100)} vials, from ${since}`
					}
					tone={onHand != null && onHand < 0 ? 'bad' : undefined}
				/>
				<StatTile
					label={`Bought since ${data.countedAt ? 'the count' : dateOf(data.usageFrom)}`}
					value={`${units(bought)} units`}
					whisper={`${vials(data.brands.reduce((sum, b) => sum + b.boughtVials, 0))} vials`}
				/>
				<StatTile
					label={`Used since ${data.countedAt ? 'the count' : dateOf(data.usageFrom)}`}
					value={`${units(used)} units`}
					whisper={`${units(noBrand)} of them with no brand`}
				/>
				<StatTile
					label="Orders read"
					value={data.ordersReadAt ? dayOf(data.ordersReadAt) : 'Not yet'}
					whisper="Evolus and McKesson order emails"
				/>
			</div>
			{data.countedAt ? null : (
				<p className="note">
					The page needs a first shelf count to give the units on hand. Until
					then, it shows the vials bought and the units used since{' '}
					{dateOf(data.usageFrom)}.
				</p>
			)}

			<section>
				<h2>
					By brand <span className="mini">since {since}</span>
				</h2>
				<div className="rtable-wrap">
					<table className="rtable">
						<thead>
							<tr>
								<th>Brand</th>
								<th className="num">Shelf count (vials)</th>
								<th className="num">Bought after (vials)</th>
								<th className="num">Used after (units)</th>
								<th className="num">On hand (units)</th>
								<th className="num">On hand (vials)</th>
							</tr>
						</thead>
						<tbody>
							{data.brands.map(b => (
								<tr key={b.brand}>
									<td>{BRAND_LABEL[b.brand]}</td>
									<td className="num">
										{b.countVials == null ? '-' : vials(b.countVials)}
									</td>
									<td className="num">{vials(b.boughtVials)}</td>
									<td className="num">{units(b.usedUnits)}</td>
									<td
										className={`num${b.onHandUnits != null && b.onHandUnits < 0 ? ' bad' : ''}`}
									>
										{b.onHandUnits == null ? '-' : units(b.onHandUnits)}
									</td>
									<td className="num">
										{b.onHandVials == null ? '-' : vials(b.onHandVials)}
									</td>
								</tr>
							))}
							<tr>
								<td>No brand</td>
								<td className="num dim">-</td>
								<td className="num dim">-</td>
								<td className="num">{units(noBrand)}</td>
								<td className="num dim">-</td>
								<td className="num dim">-</td>
							</tr>
						</tbody>
						{onHand == null ? null : (
							<tfoot>
								<tr>
									<td>Total</td>
									<td className="num dim">-</td>
									<td className="num">
										{vials(
											data.brands.reduce((sum, b) => sum + b.boughtVials, 0),
										)}
									</td>
									<td className="num">{units(used)}</td>
									<td className="num">{units(onHand)}</td>
									<td className="num">{vials(onHand / 100)}</td>
								</tr>
							</tfoot>
						)}
					</table>
				</div>
				<p className="note">
					Used comes from the units in each visit's Boulevard note, for example
					"Jeuveau 40 units": {data.chartedVisits} visits since{' '}
					{dateOf(data.usageFrom)}. No brand: {units(data.noBrandChart)} units
					from notes with no brand, and {units(data.noBrandPrice)} units from{' '}
					{data.priceCharges} tox charges with no units in the note (the list
					price ÷ $13). These come off the total only.
					{data.toxAndFillerNoChart
						? ` ${data.toxAndFillerNoChart} "Tox & Filler" charges have no units in the note, and are not in Used.`
						: ''}
				</p>
			</section>

			<section>
				<h2>Shelf count</h2>
				<p className="lede">
					Count the vials of each brand on the shelf and in the fridge. Type
					part of a vial as a decimal, for example 2.5.
				</p>
				<CountForm />
			</section>

			{data.allerganCharges.length ? (
				<section>
					<h2>
						Allergan charges with no units{' '}
						<span className="mini">Allergan sends no order emails</span>
					</h2>
					<p className="lede">
						Add the Botox vials of each order with "Add an order" below. A
						charge for filler needs no order.
					</p>
					<div className="rtable-wrap">
						<table className="rtable">
							<thead>
								<tr>
									<th>Date</th>
									<th>Card</th>
									<th className="num">Amount</th>
								</tr>
							</thead>
							<tbody>
								{data.allerganCharges.map(c => (
									<tr key={c.id}>
										<td>{dateOf(c.date)}</td>
										<td>
											{c.institution}
											{c.accountMask ? ` ${c.accountMask}` : ''}
										</td>
										<td className="num">{usd(c.amount, 2)}</td>
									</tr>
								))}
							</tbody>
						</table>
					</div>
				</section>
			) : null}

			<section>
				<h2>Add an order</h2>
				<p className="lede">
					For an order with no email, such as Allergan. Use the day that the
					order arrived. An order that arrives on the day of a shelf count is
					part of that count.
				</p>
				<AddOrderForm />
			</section>

			<section>
				<h2>
					Orders <span className="mini">tox only</span>
				</h2>
				<div className="rtable-wrap">
					<table className="rtable">
						<thead>
							<tr>
								<th>Arrives</th>
								<th>Supplier</th>
								<th>Order</th>
								<th>Product</th>
								<th className="num">Vials</th>
								<th className="num">Units</th>
								<th aria-label="Delete" />
							</tr>
						</thead>
						<tbody>
							{data.orders.map(o => (
								<tr key={o.id} className={o.afterCount ? undefined : 'dim'}>
									<td>{dateOf(o.arrivesOn)}</td>
									<td>{o.supplier}</td>
									<td>{o.orderNumber ?? 'Added by hand'}</td>
									<td>
										{o.product}
										{o.kind === 'reward' ? ' (free reward vials)' : ''}
									</td>
									<td className="num">{vials(o.quantity)}</td>
									<td className="num">
										{units(o.quantity * UNITS_PER_VIAL[o.brand])}
									</td>
									<td>
										{o.source === 'hand' ? <DeleteOrder id={o.id} /> : null}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
				<p className="note">
					Gray rows arrived before{' '}
					{data.countedAt ? 'the count' : dateOf(data.usageFrom)}, so they are
					not in "Bought after".
				</p>
			</section>

			<section>
				<h2>
					Used by month <span className="mini">units</span>
				</h2>
				<div className="rtable-wrap">
					<table className="rtable">
						<thead>
							<tr>
								<th>Month</th>
								{TOX_BRANDS.map(brand => (
									<th key={brand} className="num">
										{BRAND_LABEL[brand]}
									</th>
								))}
								<th className="num">No brand</th>
								<th className="num">Total</th>
							</tr>
						</thead>
						<tbody>
							{data.months.map(m => (
								<tr key={m.month}>
									<td>{monthOf(m.month)}</td>
									{TOX_BRANDS.map(brand => (
										<td key={brand} className="num">
											{units(m[brand])}
										</td>
									))}
									<td className="num">{units(m.noBrand)}</td>
									<td className="num">
										{units(m.jeuveau + m.dysport + m.botox + m.noBrand)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			</section>

			<details className="how">
				<summary>How the page gets the numbers</summary>
				<p>
					Bought: the Evolus order emails (Jeuveau, also the free reward vials)
					and the McKesson invoices (Dysport) in Sarah's Gmail, read once a day.
					Allergan (Botox) sends no order emails, so its orders are the ones
					added on this page.
				</p>
				<p>
					Used: the units in the note of each Boulevard visit with tox. A tox
					charge whose visit note has no units counts as its list price ÷ $13,
					with no brand.
				</p>
				<p>
					One vial is 100 units. A Dysport vial (300 Dysport units) also counts
					as 100 units, because the notes give Dysport on the same scale as the
					other brands.
				</p>
				<p>Filler and semaglutide are not on this page yet.</p>
			</details>
		</ReportPage>
	)
}

function FormStatus({
	data,
	busy,
}: {
	data?: InventoryFormResult
	busy: boolean
}) {
	if (busy || !data) return null
	return data.ok ? (
		<span className="saved">Saved</span>
	) : (
		<span className="error">{data.error}</span>
	)
}

function CountForm() {
	const fetcher = useFetcher<InventoryFormResult>()
	const busy = fetcher.state !== 'idle'
	return (
		<fetcher.Form method="post" className="inv-form">
			{TOX_BRANDS.map(brand => (
				<label key={brand}>
					{BRAND_LABEL[brand]} vials
					<input
						aria-label={`${BRAND_LABEL[brand]} vials`}
						name={brand}
						type="number"
						min="0"
						step="0.1"
						inputMode="decimal"
						required
					/>
				</label>
			))}
			<button name="intent" value="count" disabled={busy}>
				Save count
			</button>
			<FormStatus data={fetcher.data} busy={busy} />
		</fetcher.Form>
	)
}

function AddOrderForm() {
	const fetcher = useFetcher<InventoryFormResult>()
	const busy = fetcher.state !== 'idle'
	return (
		<fetcher.Form method="post" className="inv-form">
			<label>
				Date
				<input aria-label="Date" name="date" type="date" required />
			</label>
			<label>
				Brand
				<select name="brand" defaultValue="botox">
					{TOX_BRANDS.map(brand => (
						<option key={brand} value={brand}>
							{BRAND_LABEL[brand]}
						</option>
					))}
				</select>
			</label>
			<label>
				Vials
				<input
					aria-label="Vials"
					name="vials"
					type="number"
					min="0"
					step="0.1"
					inputMode="decimal"
					required
				/>
			</label>
			<button name="intent" value="add-order" disabled={busy}>
				Add order
			</button>
			<FormStatus data={fetcher.data} busy={busy} />
		</fetcher.Form>
	)
}

function DeleteOrder({ id }: { id: string }) {
	const fetcher = useFetcher<InventoryFormResult>()
	return (
		<fetcher.Form method="post">
			<input type="hidden" name="id" value={id} />
			<button
				name="intent"
				value="delete-order"
				disabled={fetcher.state !== 'idle'}
			>
				Delete
			</button>
		</fetcher.Form>
	)
}
