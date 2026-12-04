/**
 * Reads the supplier order emails in sarah@hitchcoxaesthetics.com and posts
 * the order lines to the Inventory page (/resources/inventory-orders-sync).
 *
 *   Evolus   "Order Confirmation" emails: Jeuveau vials, reward vials too.
 *   McKesson "Invoice <billing no>" emails: the PDF invoice, Dysport vials.
 *
 * Only this laptop can read Sarah's Gmail (~/.local/bin/google-business-token
 * reads the token from the keychain), so no Gmail token is on the server. The
 * LaunchAgent com.zwhitchcox.sha-inventory-orders runs this once a day
 * (other/launchd/com.zwhitchcox.sha-inventory-orders.plist); its log is
 * ~/.local/state/sha-inventory-orders/launchd.log. Each run reads all the
 * emails again: the route stores each line once.
 *
 *   npx tsx scripts/inventory-orders-sync.ts            read and post
 *   npx tsx scripts/inventory-orders-sync.ts --dry-run  read and print the lines
 *
 * Env (.env): INVENTORY_SYNC_TOKEN (the same value as the Fly secret);
 * INVENTORY_SYNC_URL to post somewhere other than the live site.
 */
import 'dotenv/config'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
	parseEvolusOrder,
	parseMcKessonInvoice,
	type OrderLine,
} from '#app/utils/inventory-parse.ts'

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages'
const EVOLUS_QUERY = 'from:no-reply@evolus.com subject:"Order Confirmation"'
const MCKESSON_QUERY =
	'from:Do_Not_Reply@mckesson.com subject:Invoice has:attachment'
const PDFTOTEXT = fs.existsSync('/opt/homebrew/bin/pdftotext')
	? '/opt/homebrew/bin/pdftotext'
	: 'pdftotext'

type Part = {
	mimeType?: string
	filename?: string
	body?: { data?: string; attachmentId?: string }
	parts?: Part[]
}

const token = execFileSync(
	path.join(os.homedir(), '.local/bin/google-business-token'),
	{
		encoding: 'utf8',
	},
).trim()

async function gmail<T>(url: string): Promise<T> {
	const res = await fetch(url, {
		headers: { Authorization: `Bearer ${token}` },
	})
	if (!res.ok) throw new Error(`Gmail ${res.status} for ${url.split('?')[0]}`)
	return (await res.json()) as T
}

async function messageIds(query: string) {
	const ids: string[] = []
	let pageToken: string | undefined
	do {
		const params = new URLSearchParams({ q: query, maxResults: '100' })
		if (pageToken) params.set('pageToken', pageToken)
		const page = await gmail<{
			messages?: Array<{ id: string }>
			nextPageToken?: string
		}>(`${GMAIL}?${params}`)
		ids.push(...(page.messages ?? []).map(m => m.id))
		pageToken = page.nextPageToken
	} while (pageToken)
	return ids
}

function* allParts(part: Part): Generator<Part> {
	yield part
	for (const child of part.parts ?? []) yield* allParts(child)
}

const decode = (data: string) => Buffer.from(data, 'base64url')

const ENTITIES: Record<string, string> = {
	nbsp: ' ',
	amp: '&',
	lt: '<',
	gt: '>',
	quot: '"',
	apos: "'",
	reg: '®',
	trade: '™',
	copy: '©',
}

function htmlToText(html: string) {
	return html
		.replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ')
		.replace(/<[^>]+>/g, ' ')
		.replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
			String.fromCodePoint(parseInt(hex, 16)),
		)
		.replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
		.replace(
			/&([a-z]+);/gi,
			(entity, name: string) => ENTITIES[name.toLowerCase()] ?? entity,
		)
}

async function evolusLines() {
	const lines: OrderLine[] = []
	for (const id of await messageIds(EVOLUS_QUERY)) {
		const message = await gmail<{ payload: Part }>(`${GMAIL}/${id}?format=full`)
		const parts = [...allParts(message.payload)]
		const html = parts.find(p => p.mimeType === 'text/html' && p.body?.data)
		const plain = parts.find(p => p.mimeType === 'text/plain' && p.body?.data)
		const text = html
			? htmlToText(decode(html.body!.data!).toString('utf8'))
			: plain
				? decode(plain.body!.data!).toString('utf8')
				: ''
		lines.push(...parseEvolusOrder(text))
	}
	return lines
}

async function mckessonLines() {
	const lines: OrderLine[] = []
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inventory-orders-'))
	try {
		for (const id of await messageIds(MCKESSON_QUERY)) {
			const message = await gmail<{ payload: Part }>(
				`${GMAIL}/${id}?format=full`,
			)
			for (const part of allParts(message.payload)) {
				if (!/\.pdf$/i.test(part.filename ?? '') || !part.body?.attachmentId)
					continue
				const attachment = await gmail<{ data: string }>(
					`${GMAIL}/${id}/attachments/${part.body.attachmentId}`,
				)
				const file = path.join(dir, `${id}.pdf`)
				fs.writeFileSync(file, decode(attachment.data))
				const text = execFileSync(PDFTOTEXT, ['-layout', file, '-'], {
					encoding: 'utf8',
					stdio: ['ignore', 'pipe', 'ignore'],
				})
				lines.push(...parseMcKessonInvoice(text))
			}
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true })
	}
	return lines
}

const lines = [...(await evolusLines()), ...(await mckessonLines())]
const tox = lines.filter(l => l.brand)
const summary = `${lines.length} order lines (${tox.length} tox, ${tox.reduce((s, l) => s + l.quantity, 0)} tox vials)`

if (process.argv.includes('--dry-run')) {
	for (const l of lines) {
		console.log(
			[
				l.arrivesOn,
				l.supplier,
				l.orderNumber,
				l.product,
				l.kind,
				l.quantity,
				l.priceUsd,
			].join(' | '),
		)
	}
	console.log(`${new Date().toISOString()} dry run: ${summary}`)
} else {
	const syncToken = process.env.INVENTORY_SYNC_TOKEN?.trim()
	if (!syncToken) throw new Error('INVENTORY_SYNC_TOKEN is not in .env')
	const base = (
		process.env.INVENTORY_SYNC_URL || 'https://hitchcoxaesthetics.com'
	).replace(/\/$/, '')
	const res = await fetch(`${base}/resources/inventory-orders-sync`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${syncToken}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ lines }),
	})
	if (!res.ok)
		throw new Error(`Inventory sync failed: ${res.status} ${await res.text()}`)
	console.log(`${new Date().toISOString()} posted ${summary}`)
}
