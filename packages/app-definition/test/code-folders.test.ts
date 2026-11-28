import { describe, expect, it } from 'vitest'
import {
  addCodeFolder,
  appDefinitionSchema,
  codeFolderNameReason,
  codeFolderNames,
  moveCodeFolder,
  removeCode,
  removeCodeFolder,
  renameCodeFolder,
  setCodeFolder,
  validateApp,
} from '../src'
import { app, sqlQuery } from './helpers'

/** Two queries in `usage`, a transformer in `settings`, a variable and a query at the top level. */
const filed = () =>
  app({
    codeFolders: ['usage', 'settings'],
    queries: [
      sqlQuery('a', 'select 1', 'auto', { folder: 'usage' }),
      sqlQuery('b', 'select 2', 'auto', { folder: 'usage' }),
      sqlQuery('c', 'select 3'),
    ],
    transformers: [{ name: 't', code: 'return 1', folder: 'settings' }],
    variables: [{ name: 'v' }],
  })

describe('Code panel folders', () => {
  it('lists codeFolders first, then folders only items name, each once', () => {
    const def = {
      ...filed(),
      codeFolders: ['settings', 'settings'],
      variables: [{ name: 'v', folder: 'pasted' }],
    }
    expect(codeFolderNames(def)).toEqual(['settings', 'usage', 'pasted'])
    expect(codeFolderNames(app())).toEqual([])
  })

  it('takes folder names of 1–80 characters, without / or spaces at either end', () => {
    const ok = (folder: string) => appDefinitionSchema.safeParse(app({ codeFolders: [folder] })).success
    expect(ok('usage_dashboard')).toBe(true)
    expect(ok('Usage dashboard (old)')).toBe(true)
    expect(ok('x')).toBe(true)
    expect(ok('')).toBe(false)
    expect(ok(' usage')).toBe(false)
    expect(ok('usage ')).toBe(false)
    expect(ok('a/b')).toBe(false)
    expect(ok('x'.repeat(81))).toBe(false)
  })

  it('says why a name is refused', () => {
    const def = filed()
    expect(codeFolderNameReason(def, 'new')).toBeNull()
    expect(codeFolderNameReason(def, '  ')).toMatch(/name/)
    expect(codeFolderNameReason(def, 'a/b')).toMatch(/\//)
    expect(codeFolderNameReason(def, ' x')).toMatch(/spaces/)
    expect(codeFolderNameReason(def, 'usage')).toMatch(/already/)
    // Renaming a folder to its own name is fine.
    expect(codeFolderNameReason(def, 'usage', 'usage')).toBeNull()
  })

  it('adds an empty folder at the end, once', () => {
    const def = addCodeFolder(filed(), 'later')
    expect(def.codeFolders).toEqual(['usage', 'settings', 'later'])
    expect(addCodeFolder(def, 'later').codeFolders).toEqual(['usage', 'settings', 'later'])
    expect(validateApp(def).ok).toBe(true)
  })

  it('moves an item into a folder, a new one, or back to the top level', () => {
    let def = setCodeFolder(filed(), 'c', 'settings')
    expect(def.queries.find((q) => q.name === 'c')?.folder).toBe('settings')
    def = setCodeFolder(def, 'v', 'state')
    expect(def.variables?.[0]?.folder).toBe('state')
    expect(def.codeFolders).toEqual(['usage', 'settings', 'state'])
    def = setCodeFolder(def, 't', null)
    expect(def.transformers?.[0]).toEqual({ name: 't', code: 'return 1' })
    // The folder it left stays, though empty now.
    expect(codeFolderNames(def)).toContain('settings')
  })

  it('keeps a folder only an item named (pasted, imported) when the item leaves it or is deleted', () => {
    const imported = app({
      queries: [sqlQuery('a', 'select 1', 'auto', { folder: 'cs_data' }), sqlQuery('b', 'select 2')],
      transformers: [{ name: 't', code: 'return 1', folder: 'temp' }],
    })
    const out = setCodeFolder(imported, 'a', null)
    expect(out.queries[0]?.folder).toBeUndefined()
    expect(codeFolderNames(out)).toEqual(['cs_data', 'temp'])
    const deleted = removeCode(imported, 't')
    expect(deleted.transformers).toEqual([])
    expect(codeFolderNames(deleted)).toEqual(['cs_data', 'temp'])
    // Nothing changes when nothing moves: no list written.
    expect(setCodeFolder(imported, 'b', null)).toBe(imported)
    expect(setCodeFolder(imported, 'a', 'cs_data')).toBe(imported)
    expect(setCodeFolder(imported, 'missing', 'x')).toBe(imported)
    expect(removeCode(imported, 'b').codeFolders).toBeUndefined()
  })

  it('renames a folder in place, with what is in it', () => {
    const def = renameCodeFolder(filed(), 'usage', 'usage_dashboard')
    expect(def.codeFolders).toEqual(['usage_dashboard', 'settings'])
    expect(def.queries.map((q) => q.folder)).toEqual(['usage_dashboard', 'usage_dashboard', undefined])
    expect(def.transformers?.[0]?.folder).toBe('settings')
  })

  it('removes a folder, moving what was in it to the top level', () => {
    let def = removeCodeFolder(filed(), 'usage')
    expect(def.codeFolders).toEqual(['settings'])
    expect(def.queries.every((q) => q.folder === undefined)).toBe(true)
    expect(def.queries).toHaveLength(3)
    def = removeCodeFolder(def, 'settings')
    expect(def.codeFolders).toBeUndefined()
    expect(def.transformers?.[0]?.folder).toBeUndefined()
  })

  it('saves after a folder edit even with more than 200 folders only items named', () => {
    const many = app({
      queries: Array.from({ length: 250 }, (_, i) =>
        sqlQuery(`q${i}`, 'select 1', 'auto', { folder: `f${i}` }),
      ),
    })
    const edited = addCodeFolder(many, 'new')
    expect(edited.codeFolders).toHaveLength(251)
    expect(appDefinitionSchema.safeParse(edited).success).toBe(true)
  })

  it('reorders folders', () => {
    const def = addCodeFolder(filed(), 'later')
    expect(moveCodeFolder(def, 'later', 0).codeFolders).toEqual(['later', 'usage', 'settings'])
    expect(moveCodeFolder(def, 'usage', 99).codeFolders).toEqual(['settings', 'later', 'usage'])
    expect(moveCodeFolder(def, 'missing', 0)).toBe(def)
  })

  it('warns about a folder listed twice (concurrent adds), without blocking, and the next edit drops it', () => {
    const twice = { ...filed(), codeFolders: ['usage', 'settings', 'usage'] }
    const result = validateApp(twice)
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ severity: 'warning', code: 'duplicate_folder', path: ['codeFolders', 2] }),
    )
    expect(result.ok).toBe(true)
    expect(codeFolderNames(twice)).toEqual(['usage', 'settings'])
    expect(addCodeFolder(twice, 'new').codeFolders).toEqual(['usage', 'settings', 'new'])
    expect(setCodeFolder(twice, 'c', 'usage').codeFolders).toEqual(['usage', 'settings'])
    // A folder only an item names is fine (pasted, or written in Git).
    expect(validateApp({ ...filed(), codeFolders: undefined }).ok).toBe(true)
  })
})
