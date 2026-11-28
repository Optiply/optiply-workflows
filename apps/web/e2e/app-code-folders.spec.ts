import { expect, type Page, test } from '@playwright/test'
import { openEditorPanel, signIn, trpcMutate } from './helpers'

/** The app's saved draft definition. */
async function draft(page: Page, slug: string) {
  const saved = await page.request.get(
    `/api/trpc/apps.get?input=${encodeURIComponent(JSON.stringify({ json: { slug } }))}`,
  )
  return (await saved.json()).result.data.json.draftDefinition as {
    codeFolders?: string[]
    queries: { name: string; folder?: string }[]
    transformers?: { name: string; folder?: string }[]
    variables?: { name: string; folder?: string }[]
  }
}

/**
 * Folders in the Code panel (session 64): a new folder, an item moved into it by its menu and another by drag and
 * drop (kinds mix), a rename, folding (remembered after a reload), and deleting the folder (nothing deleted).
 */
test('organize queries, transformers and variables in folders', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', (e) => errors.push(e.message))
  await signIn(page)
  const slug = `folders-${Date.now()}`
  const app = await trpcMutate<{ id: string }>(page, 'apps.create', { slug, name: 'Code folders' })
  await trpcMutate(page, 'apps.saveDraft', {
    id: app.id,
    revision: 1,
    definition: {
      schemaVersion: 1,
      components: [],
      queries: [
        { name: 'loadUsage', kind: 'js', code: 'return 1' },
        { name: 'saveSettings', kind: 'js', code: 'return 2' },
      ],
      transformers: [{ name: 'usageTotals', code: 'return 3' }],
      variables: [{ name: 'selected' }],
    },
  })
  await page.goto(`/apps/${slug}/edit`)
  await openEditorPanel(page, 'Code')

  // A new, empty folder.
  await page.getByTitle('New folder').click()
  await page.getByLabel('Folder name').fill('a/b')
  await expect(page.getByText('A folder name has no /')).toBeVisible()
  await page.getByLabel('Folder name').fill('Usage')
  await page.getByLabel('Folder name').press('Enter')
  const usage = page.getByTestId('code-folder-Usage')
  await expect(usage).toContainText('Empty')

  // A query moves in by its menu; a transformer by drag and drop.
  await page.getByTestId('code-item-loadUsage').hover()
  await page.getByTestId('code-item-loadUsage').getByTitle('Move to folder').click()
  await page.getByRole('menuitemradio', { name: 'Usage' }).click()
  await expect(usage.getByTestId('code-item-loadUsage')).toBeVisible()
  // Dragged up over a top-level query (the Queries section lights up) and dropped on the folder: only the folder
  // was lit at the drop, and nothing stays lit after it.
  const queries = page.locator('section', { has: page.getByRole('heading', { name: 'Queries' }) })
  const center = async (l: ReturnType<Page['locator']>) => {
    const b = (await l.boundingBox())!
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
  }
  const from = await center(
    page.getByTestId('code-item-usageTotals').getByRole('button', { name: /usageTotals/ }),
  )
  const via = await center(
    page.getByTestId('code-item-saveSettings').getByRole('button', { name: /saveSettings/ }),
  )
  const to = await center(usage.getByRole('button', { name: /^Usage folder/ }))
  await page.mouse.move(from.x, from.y)
  await page.mouse.down()
  await page.mouse.move(via.x, via.y, { steps: 8 })
  // Chromium sends dragover on the next move after entering.
  await page.mouse.move(via.x + 2, via.y)
  await expect(queries).toHaveClass(/ring-accent/)
  await page.mouse.move(to.x, to.y, { steps: 8 })
  await page.mouse.move(to.x + 2, to.y)
  await expect(usage).toHaveClass(/ring-accent/)
  await expect(queries).not.toHaveClass(/ring-accent/)
  await page.mouse.up()
  await expect(usage.getByTestId('code-item-usageTotals')).toBeVisible()
  await expect(queries).not.toHaveClass(/ring-accent/)
  await expect(usage).not.toHaveClass(/ring-accent/)
  await expect(usage.getByRole('button', { name: 'Usage folder, 2 items' })).toBeVisible()

  // "New folder…" from an item's menu makes the folder with the item in it.
  await page.getByTestId('code-item-selected').hover()
  await page.getByTestId('code-item-selected').getByTitle('Move to folder').click()
  await page.getByRole('menuitem', { name: 'New folder…' }).click()
  await page.getByLabel('Folder name').fill('State')
  await page.getByLabel('Folder name').press('Enter')
  await expect(page.getByTestId('code-folder-State').getByTestId('code-item-selected')).toBeVisible()

  // A drop anywhere in a folder puts the item in it: on its empty hint, or on an item inside.
  await page
    .getByTestId('code-item-saveSettings')
    .getByRole('button', { name: /saveSettings/ })
    .dragTo(page.getByTestId('code-folder-State').getByTestId('code-item-selected'))
  await expect(page.getByTestId('code-folder-State').getByTestId('code-item-saveSettings')).toBeVisible()
  await page.getByTitle('New folder').click()
  await page.getByLabel('Folder name').fill('Later')
  await page.getByLabel('Folder name').press('Enter')
  await page
    .getByTestId('code-item-saveSettings')
    .getByRole('button', { name: /saveSettings/ })
    .dragTo(page.getByTestId('code-folder-Later').getByText(/^Empty/))
  await expect(page.getByTestId('code-folder-Later').getByTestId('code-item-saveSettings')).toBeVisible()
  // Dropped on its section, it leaves its folder.
  await page
    .getByTestId('code-item-saveSettings')
    .getByRole('button', { name: /saveSettings/ })
    .dragTo(page.getByRole('heading', { name: 'Variables' }))
  await expect(page.getByTestId('code-folder-Later')).toContainText('Empty')
  await page.getByTestId('code-folder-Later').hover()
  await page.getByTestId('folder-menu-Later').click()
  await page.getByRole('menuitem', { name: 'Delete folder' }).click()

  // Undo (which rebuilds the panel) leaves a folder folded, though the item open is inside it.
  await usage.getByRole('button', { name: /loadUsage/ }).click()
  await expect(page.getByTestId('query-loadUsage')).toBeVisible()
  const usageHeader = usage.getByRole('button', { name: /^Usage folder/ })
  await usageHeader.click()
  await expect(usageHeader).toHaveAttribute('aria-expanded', 'false')
  await page.getByTitle('New folder').click()
  await page.getByLabel('Folder name').fill('Undone')
  await page.getByLabel('Folder name').press('Enter')
  await expect(page.getByTestId('code-folder-Undone')).toBeVisible()
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByTestId('code-folder-Undone')).toBeHidden()
  await expect(usageHeader).toHaveAttribute('aria-expanded', 'false')
  await usageHeader.click()

  // Rename keeps the contents.
  await usage.hover()
  await page.getByTestId('folder-menu-Usage').click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await page.getByLabel('Folder name').fill('Usage dashboard')
  await page.getByLabel('Folder name').press('Enter')
  const renamed = page.getByTestId('code-folder-Usage dashboard')
  await expect(renamed.getByTestId('code-item-loadUsage')).toBeVisible()

  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 10000 })
  let def = await draft(page, slug)
  expect(def.codeFolders).toEqual(['Usage dashboard', 'State'])
  expect(def.queries.find((q) => q.name === 'loadUsage')?.folder).toBe('Usage dashboard')
  expect(def.queries.find((q) => q.name === 'saveSettings')?.folder).toBeUndefined()
  expect(def.transformers?.[0]?.folder).toBe('Usage dashboard')
  expect(def.variables?.[0]?.folder).toBe('State')

  // Folding is remembered after a reload; opening an item inside unfolds it.
  await renamed.getByRole('button', { name: /^Usage dashboard folder/ }).click()
  await expect(renamed.getByTestId('code-item-loadUsage')).toBeHidden()
  await page.reload()
  await openEditorPanel(page, 'Code')
  await expect(renamed.getByRole('button', { name: /^Usage dashboard folder/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  )
  await expect(renamed.getByTestId('code-item-loadUsage')).toBeHidden()

  // Deleting a folder moves what was in it to the top level.
  await renamed.hover()
  await page.getByTestId('folder-menu-Usage dashboard').click()
  await page.getByRole('menuitem', { name: 'Delete folder' }).click()
  await expect(renamed).toBeHidden()
  await expect(page.getByTestId('code-item-loadUsage')).toBeVisible()
  await expect(page.getByTestId('code-item-usageTotals')).toBeVisible()
  await expect(page.getByText('Saved', { exact: true })).toBeVisible({ timeout: 10000 })
  def = await draft(page, slug)
  expect(def.codeFolders).toEqual(['State'])
  expect(def.queries.every((q) => q.folder === undefined)).toBe(true)
  expect(def.transformers?.[0]?.folder).toBeUndefined()
  expect(errors).toEqual([])
})
