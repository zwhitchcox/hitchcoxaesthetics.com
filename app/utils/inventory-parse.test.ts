import { expect, test } from 'vitest'
import {
	parseEvolusOrder,
	parseMcKessonInvoice,
	parseToxChart,
	toxBrand,
} from '#app/utils/inventory-parse.ts'

// The text of an Evolus "Order Confirmation" email after the HTML is removed.
const EVOLUS_EMAIL = `
 Evolus - Order Confirmation
 Order O-245134
 Thanks for your order!
 ORDER DETAILS
 Ordered On
 9/23/26
 Order #
 O-245134
 Order Status
 Submitted
 ORDER SUMMARY
 20 Vials Jeuveau®
 $549.00 $449.00/ Vial
 Tier 5 Pricing Upgrade
 $10,980.00 $8,980.00
 5 Reward Vials Jeuveau®
 $0/ Vial
 $2,745.00 $0.00
 Expected Delivery Thursday, September 24
 Standard Overnight
 Subtotal
 $13,725.00
 Total
 $8,980.00
 Total Saved
 $4,745.00
`

test('an Evolus email gives its paid and reward vials', () => {
	expect(parseEvolusOrder(EVOLUS_EMAIL)).toEqual([
		{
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
		},
		{
			supplier: 'evolus',
			orderNumber: 'O-245134',
			orderedOn: '2026-09-23',
			arrivesOn: '2026-09-24',
			product: 'Jeuveau®',
			brand: 'jeuveau',
			kind: 'reward',
			quantity: 5,
			unit: 'vial',
			priceUsd: 0,
		},
	])
})

test('an Evolus filler order has no tox brand, and a delivery in January is next year', () => {
	const lines = parseEvolusOrder(`
 Ordered On 12/30/25 Order # O-177296
 ORDER SUMMARY
 6 Syringes Evolysse™️ Form
 $325.00 $300.00/ Syringe
 Tier 8 Pricing Upgrade
 $1,950.00 $1,800.00
 Expected Delivery Friday, January 2
 Subtotal $1,800.00`)
	expect(lines).toEqual([
		expect.objectContaining({
			orderNumber: 'O-177296',
			orderedOn: '2025-12-30',
			arrivesOn: '2026-01-02',
			product: 'Evolysse™️ Form',
			brand: null,
			quantity: 6,
			unit: 'syringe',
			priceUsd: 1800,
		}),
	])
})

test('an email with no order number gives no lines', () => {
	expect(parseEvolusOrder('Your Evolus rewards balance went up.')).toEqual([])
})

// `pdftotext -layout` of a McKesson Specialty Care invoice (the item part).
const MCKESSON_INVOICE = `
                                                                    Billing No.            Billing Date        Customer No.
                                                                    344178604              11-30-2026          1234567
Sales Order No.           NDC/UDI                Material No.                 Bill Qty     Unit Price        Tax          Extended
  Order Date             MFR Item No.            Material Description         Unit                                        Amount

  4016475305             00299-5962-30          5005281                              5        615.78           0.00        3,078.90
  11-24-2026                                    Dysport 300iu sdv 1/ea               EA

                                                                    Total Invoice Amount:                         3,078.90
`

test('a McKesson invoice gives the Dysport vials, billed on the billing date', () => {
	expect(parseMcKessonInvoice(MCKESSON_INVOICE)).toEqual([
		{
			supplier: 'mckesson',
			orderNumber: '344178604',
			orderedOn: '2026-11-24',
			arrivesOn: '2026-11-30',
			product: 'Dysport 300iu sdv 1/ea',
			brand: 'dysport',
			kind: 'paid',
			quantity: 5,
			unit: 'vial',
			priceUsd: 3078.9,
		},
	])
})

test('the tox brand of a product name', () => {
	expect(toxBrand('Jeuveau®')).toBe('jeuveau')
	expect(toxBrand('Dysport 300iu sdv 1/ea')).toBe('dysport')
	expect(toxBrand('BOTOX Cosmetic 100U')).toBe('botox')
	expect(toxBrand('Juvederm Ultra XC')).toBeNull()
})

test('chart notes give the units by brand', () => {
	expect(parseToxChart('Jeuveau 40 units')).toEqual({ jeuveau: 40 })
	expect(parseToxChart('Jeaveau 24 units')).toEqual({ jeuveau: 24 })
	expect(
		parseToxChart('Dysport 30 units glabella. Botox 12 units forehead'),
	).toEqual({
		dysport: 30,
		botox: 12,
	})
	// A brand named after the units, with no brand before them.
	expect(parseToxChart('10 units, Botox')).toEqual({ botox: 10 })
	expect(parseToxChart('Lip flip 6 units')).toEqual({ unknown: 6 })
	expect(parseToxChart('Juvederm 1 syringe, Jeuveau 20u')).toEqual({
		jeuveau: 20,
	})
})

test('chart notes with no units give null', () => {
	expect(parseToxChart(null)).toBeNull()
	expect(parseToxChart('')).toBeNull()
	expect(parseToxChart('Jeuveau, pt prefers afternoon appointments')).toBeNull()
	expect(parseToxChart('Under eyes 2 syringes')).toBeNull()
})
