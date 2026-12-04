import { afterEach, expect, test, vi } from 'vitest'
import { prisma } from '#app/utils/db.server.ts'
import { syncPlaidTransactions } from '#app/utils/plaid-sync.server.ts'

const plaid = vi.hoisted(() => ({ transactionsGet: vi.fn() }))
vi.mock('plaid', () => ({
	Configuration: class {},
	PlaidEnvironments: { production: 'https://production.plaid.com' },
	PlaidApi: class {
		transactionsGet = plaid.transactionsGet
	},
}))

afterEach(() => {
	vi.unstubAllEnvs()
})

test('a connection that needs a new login does not stop the others, and the error has no secret', async () => {
	vi.stubEnv('PLAID_CLIENT_ID', 'client')
	vi.stubEnv('PLAID_SECRET', 'SECRET-XYZ')
	vi.stubEnv(
		'PLAID_TOKENS_JSON',
		JSON.stringify([
			{
				itemId: 'fh',
				accessToken: 'access-production-FH',
				institutionName: 'First Horizon Bank',
				owner: 'zane',
			},
			{
				itemId: 'rh',
				accessToken: 'access-production-RH',
				institutionName: 'Robinhood',
				owner: 'zane',
			},
		]),
	)
	plaid.transactionsGet.mockImplementation(
		async ({ access_token }: { access_token: string }) => {
			if (access_token === 'access-production-FH') {
				// The Plaid SDK's error carries the request: the secret and the token.
				throw Object.assign(new Error('Request failed with status code 400'), {
					config: {
						headers: { 'PLAID-SECRET': 'SECRET-XYZ' },
						data: JSON.stringify({ access_token }),
					},
					response: {
						status: 400,
						data: { error_code: 'ITEM_LOGIN_REQUIRED' },
					},
				})
			}
			return {
				data: {
					accounts: [
						{
							account_id: 'rh-6659',
							mask: '6659',
							name: 'Robinhood individual',
							type: 'investment',
							subtype: 'brokerage',
							balances: { current: 4924.93, available: 2782.87 },
						},
					],
					transactions: [],
					total_transactions: 0,
				},
			}
		},
	)

	const error = await syncPlaidTransactions().then(
		() => null,
		(e: Error) => e,
	)

	const balances = await prisma.plaidAccountBalance.findMany({
		select: { accountId: true, institution: true, type: true, current: true },
	})
	expect(balances).toEqual([
		{
			accountId: 'rh-6659',
			institution: 'Robinhood',
			type: 'investment',
			current: 4924.93,
		},
	])
	expect(error?.message).toBe(
		'Plaid sync failed: First Horizon Bank (zane): needs a new login (ITEM_LOGIN_REQUIRED)',
	)
	expect(error?.message).not.toContain('SECRET-XYZ')
	expect(error?.message).not.toContain('access-production')
})
