import { afterEach, expect, test, vi } from 'vitest'
import { action } from '#app/routes/resources+/inventory-orders-sync.ts'
import { prisma } from '#app/utils/db.server.ts'
import {
	handleInventoryForm,
	loadInventory,
} from '#app/utils/inventory.server.ts'

const TOKEN = 'test-inventory-token'

function post(body: unknown, token = TOKEN) {
	vi.stubEnv('INVENTORY_SYNC_TOKEN', TOKEN)
	return action({
		request: new Request('http://localhost/resources/inventory-orders-sync', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${token}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify(body),
		}),
		params: {},
		context: {},
	})
}

const JEUVEAU = {
	supplier: 'evolus',
	orderNumber: 'O-245134',
	orderedOn: '2026-09-23',
	arrivesOn: '2026-09-24',
	product: 'Jeuveau®',
	brand: 'jeuveau',
	kind: 'paid',
	quantity: 20,
	unit: 'vial',
	priceUsd: 8980,
}

afterEach(() => {
	vi.unstubAllEnvs()
})

test('the sync refuses a wrong token and a bad payload', async () => {
	expect((await post({ lines: [JEUVEAU] }, 'wrong')).status).toBe(401)
	expect(
		(await post({ lines: [{ ...JEUVEAU, quantity: 'twenty' }] })).status,
	).toBe(400)
	expect(await prisma.inventoryOrderLine.count()).toBe(0)
})

test('a second post of the same email changes nothing', async () => {
	const lines = [
		JEUVEAU,
		{ ...JEUVEAU, kind: 'reward', quantity: 5, priceUsd: 0 },
	]
	expect((await post({ lines })).status).toBe(200)
	expect((await post({ lines })).status).toBe(200)
	const rows = await prisma.inventoryOrderLine.findMany({
		orderBy: { kind: 'asc' },
		select: { id: true, source: true, quantity: true },
	})
	expect(rows).toEqual([
		{ id: 'evolus:O-245134:Jeuveau®:paid', source: 'email', quantity: 20 },
		{ id: 'evolus:O-245134:Jeuveau®:reward', source: 'email', quantity: 5 },
	])
	const read = await prisma.blvdSyncState.findUnique({
		where: { key: 'inventory-orders-read' },
	})
	expect(read?.value).toMatch(/^\d{4}-\d{2}-\d{2}T/)
})

async function visit(
	id: string,
	startAt: string,
	services: string[],
	toxUnits: Record<string, number> | null,
) {
	await prisma.blvdAppointment.create({
		data: {
			id,
			locationId: 'loc',
			startAt: new Date(startAt),
			state: 'FINAL',
			services: JSON.stringify(services.map(name => ({ name, price: null }))),
			toxUnits: toxUnits ? JSON.stringify(toxUnits) : null,
		},
	})
}

async function charge(
	appointmentId: string,
	at: string,
	itemName: string,
	listCents: number,
) {
	await prisma.blvdRevenueItem.create({
		data: {
			externalId: `${appointmentId}:${itemName}`,
			boulevardAppointmentId: appointmentId,
			occurredAt: new Date(at),
			itemName,
			grossAmountUsd: (listCents / 100) * 0.8,
			rawPayload: JSON.stringify({ line: { initialPrice: listCents } }),
		},
	})
}

test('on hand = the count + vials bought after it - units charted after it', async () => {
	// Before the count: does not change on hand.
	await visit(
		'urn:blvd:Appointment:a',
		'2026-11-01T15:00:00Z',
		['Existing Client Tox'],
		{
			jeuveau: 40,
		},
	)
	await prisma.inventoryCount.createMany({
		data: [
			{
				countedAt: new Date('2026-11-10T20:00:00Z'),
				brand: 'jeuveau',
				vials: 3,
			},
			{
				countedAt: new Date('2026-11-10T20:00:00Z'),
				brand: 'dysport',
				vials: 1.5,
			},
			{ countedAt: new Date('2026-11-10T20:00:00Z'), brand: 'botox', vials: 0 },
		],
	})
	expect(
		(await post({ lines: [{ ...JEUVEAU, arrivesOn: '2026-11-19' }] })).status,
	).toBe(200)
	// After the count: a charted visit with two brands.
	await visit(
		'urn:blvd:Appointment:b',
		'2026-11-20T15:00:00Z',
		['Existing Client Tox'],
		{
			jeuveau: 30,
			dysport: 20,
		},
	)
	// A consultation that turned into tox: charted, and its charge is covered.
	await visit(
		'urn:blvd:Appointment:c',
		'2026-11-21T15:00:00Z',
		['Consultation'],
		{
			botox: 10,
		},
	)
	await charge(
		'urn:blvd:Appointment:c',
		'2026-11-21T16:00:00Z',
		'New Client Tox (Botox)',
		13000,
	)
	// A filler visit whose note names earlier tox: not counted.
	await visit(
		'urn:blvd:Appointment:d',
		'2026-11-22T15:00:00Z',
		['Existing Client Filler'],
		{
			jeuveau: 50,
		},
	)
	// A tox charge with no chart: list price / $13, no brand.
	await visit(
		'urn:blvd:Appointment:e',
		'2026-11-23T15:00:00Z',
		['Existing Client Tox'],
		null,
	)
	await charge(
		'urn:blvd:Appointment:e',
		'2026-11-23T16:00:00Z',
		'Existing Client Tox',
		52000,
	)
	// Tox & Filler with no chart: counted, no units.
	await charge(
		'urn:blvd:Appointment:f',
		'2026-11-24T16:00:00Z',
		'New Client Tox & Filler',
		90000,
	)
	// An Allergan charge after the count, and an Allē payout (money in).
	await prisma.plaidTransaction.createMany({
		data: [
			{
				id: 'p1',
				itemId: 'i',
				owner: 'sarah',
				institution: 'Capital One',
				accountId: 'a',
				accountMask: '4009',
				date: '2026-11-25',
				amount: 1968,
				name: 'ALLERGAN',
			},
			{
				id: 'p2',
				itemId: 'i',
				owner: 'sarah',
				institution: 'Bank of America',
				accountId: 'b',
				date: '2026-11-26',
				amount: -40,
				name: 'Alle (Allergan L DES:Alle',
			},
		],
	})

	const page = await loadInventory()
	expect(page.countedAt).toBe('2026-11-10T20:00:00.000Z')
	expect(page.brands).toEqual([
		expect.objectContaining({
			brand: 'jeuveau',
			boughtVials: 20,
			usedUnits: 30,
			onHandUnits: 2270,
		}),
		expect.objectContaining({
			brand: 'dysport',
			boughtVials: 0,
			usedUnits: 20,
			onHandUnits: 130,
		}),
		expect.objectContaining({
			brand: 'botox',
			boughtVials: 0,
			usedUnits: 10,
			onHandUnits: -10,
		}),
	])
	expect(page.noBrandPrice).toBe(40)
	expect(page.toxAndFillerNoChart).toBe(1)
	expect(page.allerganCharges.map(c => c.amount)).toEqual([1968])

	// Sarah adds the Allergan order: the charge drops off, Botox goes up.
	expect(
		await handleInventoryForm(
			form({
				intent: 'add-order',
				date: '2026-11-25',
				brand: 'botox',
				vials: '3',
			}),
		),
	).toEqual({ ok: true })
	const after = await loadInventory()
	expect(after.allerganCharges).toEqual([])
	expect(after.brands.find(b => b.brand === 'botox')?.onHandUnits).toBe(290)
})

test('a count needs a number for each brand', async () => {
	expect(
		await handleInventoryForm(
			form({ intent: 'count', jeuveau: '2', dysport: '' }),
		),
	).toEqual({
		ok: false,
		error: 'Type the vials of each brand: 0 or more.',
	})
	expect(
		await handleInventoryForm(
			form({ intent: 'count', jeuveau: '2.5', dysport: '1', botox: '0' }),
		),
	).toEqual({ ok: true })
	expect(await prisma.inventoryCount.count()).toBe(3)
})

function form(values: Record<string, string>) {
	const data = new FormData()
	for (const [key, value] of Object.entries(values)) data.set(key, value)
	return data
}
