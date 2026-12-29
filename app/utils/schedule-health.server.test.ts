import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const sendSMS = vi.fn(async (_args: { to: string; body: string }) => ({
	status: 'success' as string,
	error: undefined as string | undefined,
}))
vi.mock('#app/utils/sms.server.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#app/utils/sms.server.ts')>()),
	sendSMS: (args: { to: string; body: string }) => sendSMS(args),
}))

/** Schedule id to the error of its last 3 runs, or null when they completed. */
let schedules: Record<string, string | null> = {}
vi.mock('@temporalio/client', () => ({
	Connection: { connect: async () => ({ close: async () => {} }) },
	Client: class {
		schedule = {
			async *list() {
				for (const scheduleId of Object.keys(schedules)) yield { scheduleId }
			},
			getHandle: (id: string) => ({
				describe: async () => ({
					state: { paused: false },
					info: {
						recentActions: [1, 2, 3].map(n => ({
							action: {
								workflow: { workflowId: id, firstExecutionRunId: `${n}` },
							},
						})),
					},
				}),
			}),
		}
		workflow = {
			getHandle: (id: string) => ({
				describe: async () => ({
					status: { name: schedules[id] ? 'FAILED' : 'COMPLETED' },
				}),
				result: async () => {
					throw new Error('Workflow execution failed', {
						cause: new Error(schedules[id]!),
					})
				},
			}),
		}
	},
}))

import { prisma } from '#app/utils/db.server.ts'
import {
	planScheduleAlert,
	runScheduleHealthCheck,
} from '#app/utils/schedule-health.server.ts'

// 2026-12-28 7:00 PM ET.
const NOW = Date.parse('2026-12-29T00:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000
const LOGIN = 'Plaid sync failed: First Horizon (zane): needs a new login'

const bank = { scheduleId: 'plaid-sync', newestError: LOGIN }
const ads = { scheduleId: 'google-ads-spend-sync', newestError: 'HTTP 429' }
const known = { sentAt: NOW, errors: { 'plaid-sync': LOGIN } }

describe('planScheduleAlert', () => {
	test('the text says that the job system works, and names the failing job', () => {
		const plan = planScheduleAlert({
			failing: [bank],
			schedulesChecked: 31,
			state: { sentAt: 0, errors: {} },
			now: NOW,
		})
		expect(plan.body).toBe(
			[
				'SHA website: 1 of 31 background jobs keeps failing. The job system itself works.',
				'plaid-sync: Plaid sync failed: First Horizon (zane): needs a new login',
				'Next text in 7 days, or when something new fails.',
			].join('\n'),
		)
		expect(plan.state).toEqual(known)
	})

	test('a known failure is quiet for 6 days, and texts again on day 7', () => {
		const onDay = (days: number, seconds = 0) =>
			planScheduleAlert({
				failing: [bank],
				schedulesChecked: 31,
				state: known,
				now: NOW + days * DAY + seconds * 1000,
			})
		for (const days of [1, 2, 3, 4, 5, 6]) {
			expect(onDay(days).body).toBeNull()
			expect(onDay(days).state).toEqual(known)
		}
		// The daily run can start some seconds earlier than a week ago.
		expect(onDay(7, -5).body).toContain('plaid-sync')
		expect(onDay(7, -5).state.sentAt).toBe(NOW + 7 * DAY - 5000)
	})

	test('a new failing job texts at once, and the text lists every failing job', () => {
		const plan = planScheduleAlert({
			failing: [bank, ads],
			schedulesChecked: 31,
			state: known,
			now: NOW + DAY,
		})
		expect(plan.body).toContain('2 of 31 background jobs keep failing')
		expect(plan.body).toContain('plaid-sync: ')
		expect(plan.body).toContain('google-ads-spend-sync: HTTP 429')
	})

	test('a new error of a known job texts at once', () => {
		const both = `${LOGIN}; Bank of America (sarah): needs a new login`
		const plan = planScheduleAlert({
			failing: [{ ...bank, newestError: both }],
			schedulesChecked: 31,
			state: known,
			now: NOW + DAY,
		})
		expect(plan.body).toContain('Bank of America (sarah)')
	})

	test('a job that recovered and fails again is new', () => {
		const recovered = planScheduleAlert({
			failing: [],
			schedulesChecked: 31,
			state: known,
			now: NOW + DAY,
		})
		expect(recovered.body).toBeNull()
		const again = planScheduleAlert({
			failing: [bank],
			schedulesChecked: 31,
			state: recovered.state,
			now: NOW + 3 * DAY,
		})
		expect(again.body).toContain('plaid-sync')
	})
})

describe('runScheduleHealthCheck', () => {
	const clearState = () =>
		prisma.blvdSyncState.deleteMany({ where: { key: 'schedule-health-alert' } })

	beforeEach(async () => {
		await clearState()
		schedules = { 'plaid-sync': LOGIN, 'reviews-fetch': null }
		vi.stubEnv('TEMPORAL_ADDRESS', 'temporal.test:7233')
		vi.stubEnv('SCHEDULE_ALERT_SMS_TO', '+15555550100')
	})
	afterEach(async () => {
		await clearState()
		sendSMS.mockClear()
		vi.unstubAllEnvs()
	})

	test('texts the first time and stays quiet the second time', async () => {
		expect(await runScheduleHealthCheck()).toEqual({
			schedulesChecked: 2,
			failing: [bank],
			smsSent: true,
		})
		expect(await runScheduleHealthCheck()).toMatchObject({
			failing: [bank],
			smsSent: false,
		})
		expect(sendSMS).toHaveBeenCalledTimes(1)
		expect(sendSMS.mock.calls[0]![0].body).toContain('1 of 2 background jobs')
	})

	test('a text that could not be sent is tried again', async () => {
		sendSMS.mockResolvedValueOnce({ status: 'error', error: 'Twilio is down' })
		await expect(runScheduleHealthCheck()).rejects.toThrow('Twilio is down')
		expect(await runScheduleHealthCheck()).toMatchObject({ smsSent: true })
		expect(sendSMS).toHaveBeenCalledTimes(2)
	})
})
