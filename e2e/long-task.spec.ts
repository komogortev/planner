// INPUT-TYPES T1 in a real browser: a pasted brief of several lines becomes one Task, shows whole on a second device, is edited
// in place with its lines, and stands as one line in Edit summary. Same local pair as capture-and-journal.spec.ts.
import { expect, test, type Page } from '@playwright/test'
import { TEST_TOKEN } from './ports.mjs'

const signIn = (page: Page) => page.addInitScript((t) => localStorage.setItem('planner.signIn.token', t), TEST_TOKEN)

test('a multi-line Task: paste, second device, edit, summary', async ({ page, browser }, info) => {
  await signIn(page)
  const name = `Brief ${Date.now()}`
  const brief = `${name}\n\n- first step\n  - indented\n${'a longer line of plain words '.repeat(12).trim()}`
  expect(brief.length).toBeGreaterThan(300)
  await page.goto('dashboard')
  await page.getByTestId('daily-add-open').click()
  // A paste, not fill(): the browser's own path for text with line breaks.
  await page.getByTestId('daily-add-input').evaluate((el, text) => {
    el.focus()
    document.execCommand('insertText', false, text)
  }, brief)
  await page.getByTestId('daily-add').click()
  const row = page.getByTestId('daily-task').filter({ hasText: name })
  await expect(row).toHaveCount(1)
  const body = row.locator('.body')
  expect(await body.textContent()).toBe(brief)
  const short = (await body.boundingBox())!.height
  await page.screenshot({ path: info.outputPath('1-short.png') })
  await row.getByTestId('daily-task-text').click()
  expect((await body.boundingBox())!.height).toBeGreaterThan(short) // cut to three lines until tapped
  await page.screenshot({ path: info.outputPath('2-open.png') })

  // A second device with an empty database pulls it whole.
  await expect(async () => {
    const ctx = await browser.newContext({ baseURL: info.project.use.baseURL })
    try {
      const other = await ctx.newPage()
      await signIn(other)
      await other.goto('dashboard')
      await expect(other.getByTestId('daily-task').first()).toBeVisible({ timeout: 8_000 })
      if (await other.getByTestId('daily-more').count()) await other.getByTestId('daily-more').click()
      expect(await other.getByTestId('daily-task').filter({ hasText: name }).locator('.body').textContent()).toBe(brief)
    } finally { await ctx.close() }
  }).toPass({ timeout: 40_000 })

  // Edit in place: Enter breaks the line, Ctrl+Enter saves.
  const text = row.getByTestId('daily-task-text')
  await text.click()
  const box = page.getByTestId('daily-task-input')
  await expect(box).toBeFocused()
  await expect(box).toHaveValue(brief)
  expect(await box.evaluate((el: HTMLTextAreaElement) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1) // as tall as its text
  await box.press('Control+End')
  await box.press('Enter')
  await box.pressSequentially('last step')
  await page.screenshot({ path: info.outputPath('3-edit.png') })
  await box.press('Control+Enter')
  await expect(box).toHaveCount(0)
  expect(await body.textContent()).toBe(`${brief}\nlast step`)

  // Leaving the box saves too, and Escape does not.
  await text.click() // the save closed the row: one tap opens it, the next edits
  await text.click()
  await box.press('Control+End')
  await box.pressSequentially('!')
  await page.getByTestId('daily-card').locator('h3').click()
  await expect(box).toHaveCount(0)
  await expect(body).toHaveText(/last step!$/)
  await text.click()
  await text.click()
  await box.pressSequentially('dropped')
  await box.press('Escape')
  await expect(box).toHaveCount(0)
  await expect(body).toHaveText(/last step!$/)

  // Edit summary: the Task is one line; renaming it keeps the rest.
  await page.getByTestId('daily-card').getByTestId('card-menu-system-today').click()
  await page.getByTestId('daily-edit-summary').click()
  const summary = page.getByTestId('daily-summary-text')
  const lines = (await summary.inputValue()).split('\n')
  expect(lines.filter((l) => l.includes('step'))).toEqual([])
  await summary.fill(lines.join('\n').replace(name, `${name} renamed`))
  await page.getByTestId('daily-summary-preview').click()
  await expect(page.getByTestId('daily-summary-plan').locator('li')).toHaveText([`Edit: “${name} …” → “${name} renamed …” (its other lines stay)`])
  await page.getByTestId('daily-summary-save').click()
  await expect(body).toHaveText(/last step!$/)
  expect(await body.textContent()).toBe(`${brief.replace(name, `${name} renamed`)}\nlast step!`)
})

test('Enter in the add box still adds a one-line Task; Shift+Enter breaks the line', async ({ page }) => {
  await signIn(page)
  const name = `Quick ${Date.now()}`
  await page.goto('dashboard')
  await page.getByTestId('daily-add-open').click()
  const add = page.getByTestId('daily-add-input')
  await add.pressSequentially(name)
  await add.press('Shift+Enter')
  await add.pressSequentially('second')
  await add.press('Enter')
  await expect(add).toHaveValue('')
  expect(await page.getByTestId('daily-task').filter({ hasText: name }).locator('.body').textContent()).toBe(`${name}\nsecond`)
})

test('Done after a refused edit keeps the Task open, the text and the reason', async ({ page }) => {
  await signIn(page)
  const name = `Refused ${Date.now()}`
  await page.goto('dashboard')
  await page.getByTestId('daily-add-open').click()
  await page.getByTestId('daily-add-input').fill(name)
  await page.getByTestId('daily-add').click()
  const row = page.getByTestId('daily-task').filter({ hasText: name })
  await row.getByTestId('daily-task-text').click()
  await row.getByTestId('daily-task-text').click()
  const box = page.getByTestId('daily-task-input')
  await box.fill('x'.repeat(1001))
  await page.getByTestId('daily-done').click()
  await expect(page.getByTestId('daily-error')).toContainText('Your edit is not saved. A task is at most 1000 characters; this is 1001.')
  await expect(box).toHaveValue('x'.repeat(1001))
  await box.fill(`${name} fixed`) // a good edit and the same tap: saved, then done
  await page.getByTestId('daily-done').click()
  await expect(page.getByTestId('daily-undo-line')).toContainText('Done')
  await expect(box).toHaveCount(0)
})
