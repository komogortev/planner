// The Commitments widget in a real browser: switched on from Widgets, lists a Task with its date group, Done and Undo.
import { expect, test } from '@playwright/test'
import { TEST_TOKEN } from './ports.mjs'

test('Commitments: switch on, consult, done, undo', async ({ page }, info) => {
  await page.addInitScript((t) => localStorage.setItem('planner.signIn.token', t), TEST_TOKEN)
  const name = `Commitment ${Date.now()}`
  await page.goto('widgets')
  const sw = page.getByTestId('widget-toggle-system-commitments')
  await expect(sw).toHaveAttribute('aria-checked', 'false')
  await sw.click()
  await expect(sw).toHaveAttribute('aria-checked', 'true')
  await page.goto('dashboard')
  await page.getByTestId('daily-add-open').click()
  await page.getByTestId('daily-add-input').fill(name)
  await page.getByTestId('daily-add').click()
  const card = page.getByTestId('commitments-card')
  await expect(card).toBeVisible()
  if (await card.getByTestId('commitments-more').count()) await card.getByTestId('commitments-more').click()
  const row = card.getByTestId('commitments-undated').getByTestId('commitment').filter({ hasText: name })
  await expect(row).toHaveCount(1)
  await expect(row.getByTestId('commitment-done')).toHaveCount(0) // no action until the row is tapped
  await row.getByTestId('commitment-text').click()
  await page.screenshot({ path: info.outputPath('commitments.png') })
  await row.getByTestId('commitment-done').click()
  await expect(row).toHaveCount(0)
  await card.getByTestId('commitments-undo').click()
  await expect(row).toHaveCount(1)
})
