import { expect, test } from '@playwright/test'
import { block, canvasSettled, signIn, trpcMutate, trpcQuery } from './helpers'

/**
 * The start trigger's "Also use as defaults" switch is stored with its test input, and a workflow is renamed by
 * clicking its name in the breadcrumb.
 */

interface Got {
  name: string
  draftDefinition: { blocks: { name: string; config?: Record<string, unknown> }[] }
}

test('the test input as defaults, and renaming from the breadcrumb', async ({ page }) => {
  await signIn(page)
  const slug = `defaults-${Date.now().toString(36)}`
  const flow = await trpcMutate<{ id: string }>(page, 'workflows.create', { slug, name: slug })
  await trpcMutate(page, 'workflows.saveDraft', {
    id: flow.id,
    revision: 1,
    definition: {
      schemaVersion: 1,
      blocks: [{ name: 'startTrigger', type: 'startTrigger', config: { testInput: { shop: 'mitari' } } }],
      edges: [],
    },
  })
  await page.goto(`/workflows/${flow.id}`)
  await expect(block(page, 'startTrigger')).toBeVisible()
  await canvasSettled(page)
  const get = () => trpcQuery<Got>(page, 'workflows.get', { id: flow.id })
  const config = async () => (await get()).draftDefinition.blocks[0]?.config

  await test.step('ticking the switch saves it beside the test input; unticking removes it', async () => {
    const box = block(page, 'startTrigger').getByLabel(
      'Also use as defaults in scheduled, webhook and other runs',
    )
    await box.check()
    await expect.poll(config).toEqual({ testInput: { shop: 'mitari' }, testInputAsDefault: true })
    await box.uncheck()
    await expect.poll(config).toEqual({ testInput: { shop: 'mitari' } })
  })

  await test.step('a click on the name in the breadcrumb renames the workflow; Escape keeps the old name', async () => {
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumbs' })
    await crumbs.getByRole('button', { name: slug }).click()
    await crumbs.getByLabel('Name').fill('Throwaway')
    await crumbs.getByLabel('Name').press('Escape')
    await expect(crumbs.getByRole('button', { name: slug })).toBeVisible()
    // Nothing was saved: not even by the blur as the field went.
    await page.waitForTimeout(500)
    expect((await get()).name).toBe(slug)

    await crumbs.getByRole('button', { name: slug }).click()
    await crumbs.getByLabel('Name').fill('Renamed workflow')
    await crumbs.getByLabel('Name').press('Enter')
    await expect(crumbs.getByRole('button', { name: 'Renamed workflow' })).toBeVisible()
    await expect.poll(async () => (await get()).name).toBe('Renamed workflow')
  })

  await trpcMutate(page, 'workflows.delete', { id: flow.id }).catch(() => {})
})
