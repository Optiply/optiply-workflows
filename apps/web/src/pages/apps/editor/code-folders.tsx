import {
  type AppDefinition,
  addCodeFolder,
  codeFolderNameReason,
  moveCodeFolder,
  removeCodeFolder,
  renameCodeFolder,
  setCodeFolder,
} from '@ow/app-definition'
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Pencil,
  Trash2,
} from 'lucide-react'
import { type DragEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { Button, Input, Menu, MenuItem, MenuSeparator, RowActions, RowMenu } from '@/components/ui'
import { cn } from '@/lib/utils'
import { useAppEditor } from './store'

/** Drag data: a query, transformer or variable by name, or a folder (to reorder) by name. */
const ITEM_TYPE = 'application/x-ow-code-item'
const FOLDER_TYPE = 'application/x-ow-code-folder'

/** What a drag carries, for an item row (its name) or a folder row. */
export function dragStart(e: DragEvent, kind: 'item' | 'folder', name: string) {
  e.dataTransfer.setData(kind === 'item' ? ITEM_TYPE : FOLDER_TYPE, name)
  e.dataTransfer.effectAllowed = 'move'
}

/**
 * A drop target for code items: `onItem` gets the dropped item's name, `onFolder` a dropped folder's. Returns the
 * props to spread and whether a drag is over it (to highlight it).
 */
export function useDropTarget(
  onItem: ((name: string) => void) | null,
  onFolder: ((name: string) => void) | null = null,
) {
  const [over, setOver] = useState(false)
  // A drop on a target nested inside this one (a folder in its section) stops there, and no dragleave follows a
  // drop: any drop or drag's end on the page clears the highlight.
  useEffect(() => {
    if (!over) return
    const clear = () => setOver(false)
    document.addEventListener('drop', clear, true)
    document.addEventListener('dragend', clear, true)
    return () => {
      document.removeEventListener('drop', clear, true)
      document.removeEventListener('dragend', clear, true)
    }
  }, [over])
  const accepts = (e: DragEvent) =>
    (onItem && e.dataTransfer.types.includes(ITEM_TYPE)) ||
    (onFolder && e.dataTransfer.types.includes(FOLDER_TYPE))
  return {
    over,
    props: {
      'data-drop-target': '',
      // Entering a drop target nested in this one (a folder in its section): only the inner one lights up.
      onDragEnter: (e: DragEvent) => {
        const inner = (e.target as Element).closest?.('[data-drop-target]')
        if (inner && inner !== e.currentTarget) setOver(false)
      },
      onDragOver: (e: DragEvent) => {
        if (!accepts(e)) return
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = 'move'
        setOver(true)
      },
      onDragLeave: (e: DragEvent) => {
        if (!(e.currentTarget as Node).contains(e.relatedTarget as Node | null)) setOver(false)
      },
      onDrop: (e: DragEvent) => {
        setOver(false)
        if (!accepts(e)) return
        e.preventDefault()
        e.stopPropagation()
        const item = e.dataTransfer.getData(ITEM_TYPE)
        const folder = e.dataTransfer.getData(FOLDER_TYPE)
        if (item && onItem) onItem(item)
        else if (folder && onFolder) onFolder(folder)
      },
    },
  }
}

/** The item last open in each app's Code panel (by storage key), kept across the panel's remounts. */
const lastOpened = new Map<string, string | null>()

/**
 * Which folders are folded shut, remembered per app in this browser. Opening an item (from the palette, a problem,
 * the graph) unfolds its folder.
 */
export function useFoldedFolders(
  openItem: string | null,
  openFolder: string | null,
): {
  folded: (folder: string) => boolean
  toggle: (folder: string) => void
  rename: (from: string, to: string) => void
} {
  const appId = useAppEditor((s) => s.appId)
  const key = `ow.appEditor.foldedCodeFolders.${appId ?? 'new'}`
  const [names, setNames] = useState<string[]>(() => {
    try {
      const stored = JSON.parse(localStorage.getItem(key) ?? '[]')
      return Array.isArray(stored) ? stored.filter((n): n is string => typeof n === 'string') : []
    } catch {
      return []
    }
  })
  const save = (next: string[]) => {
    setNames(next)
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next))
      else localStorage.removeItem(key)
    } catch {
      // Not remembered: private windows may refuse storage.
    }
  }
  // biome-ignore lint/correctness/useExhaustiveDependencies: unfold only when another item opens
  useEffect(() => {
    // Undo and redo remount the panel: the item open before is remembered outside it, so only a newly opened
    // item unfolds its folder (not one a person folded with it open).
    if (lastOpened.get(key) === openItem) return
    lastOpened.set(key, openItem)
    if (openFolder !== null && names.includes(openFolder)) save(names.filter((n) => n !== openFolder))
  }, [openItem])
  return {
    folded: (folder) => names.includes(folder),
    toggle: (folder) => save(names.includes(folder) ? names.filter((n) => n !== folder) : [...names, folder]),
    rename: (from, to) => {
      if (names.includes(from)) save(names.map((n) => (n === from ? to : n)))
    },
  }
}

/** A folder: its row (fold, rename, reorder, delete) and, unfolded, what's in it. */
export function FolderRow({
  name,
  index,
  count,
  folded,
  onToggle,
  onRenamed,
  last,
  children,
}: {
  name: string
  index: number
  count: number
  folded: boolean
  onToggle: () => void
  /** After a rename, so the folded state follows. */
  onRenamed: (to: string) => void
  last: boolean
  children: ReactNode
}) {
  const readOnly = useAppEditor((s) => s.readOnly)
  const update = useAppEditor((s) => s.update)
  const [renaming, setRenaming] = useState(false)
  const drop = useDropTarget(
    readOnly ? null : (item) => update((def) => setCodeFolder(def, item, name)),
    readOnly ? null : (folder) => update((def) => moveCodeFolder(def, folder, index)),
  )
  const Icon = folded ? Folder : FolderOpen
  return (
    // The whole folder takes drops, header and contents: a drop on an item inside (or on the empty hint) puts the
    // dragged item in this folder, never through to the section around it (which takes items out of folders).
    <li
      data-testid={`code-folder-${name}`}
      {...drop.props}
      className={cn('rounded', drop.over && 'bg-accent-soft/50 ring-1 ring-accent')}
    >
      {renaming ? (
        <FolderNameInput
          initial={name}
          except={name}
          onDone={(to) => {
            setRenaming(false)
            if (to === null || to === name) return
            update((def) => renameCodeFolder(def, name, to))
            onRenamed(to)
          }}
        />
      ) : (
        <div className={cn('group flex items-center rounded', !drop.over && 'hover:bg-canvas')}>
          <button
            type="button"
            draggable={!readOnly}
            onDragStart={(e) => dragStart(e, 'folder', name)}
            onClick={onToggle}
            aria-expanded={!folded}
            aria-label={`${name} folder, ${count} ${count === 1 ? 'item' : 'items'}`}
            className="flex min-w-0 flex-1 items-center gap-1.5 px-1 py-1 text-left text-xs font-medium text-ink"
          >
            {folded ? (
              <ChevronRight className="size-3 shrink-0 text-muted" />
            ) : (
              <ChevronDown className="size-3 shrink-0 text-muted" />
            )}
            <Icon className="size-3.5 shrink-0 text-muted" />
            <span className="min-w-0 flex-1 truncate">{name}</span>
            <span className="text-[10px] text-muted tabular-nums">{count}</span>
          </button>
          {!readOnly && (
            <RowActions>
              <RowMenu label={`folder ${name}`} testId={`folder-menu-${name}`}>
                <MenuItem icon={<Pencil />} onClick={() => setRenaming(true)}>
                  Rename
                </MenuItem>
                <MenuItem
                  disabled={index === 0}
                  onClick={() => update((def) => moveCodeFolder(def, name, index - 1))}
                >
                  Move up
                </MenuItem>
                <MenuItem
                  disabled={last}
                  onClick={() => update((def) => moveCodeFolder(def, name, index + 1))}
                >
                  Move down
                </MenuItem>
                <MenuSeparator />
                <MenuItem
                  danger
                  icon={<Trash2 />}
                  title="What's in it moves out of the folder; nothing is deleted"
                  onClick={() => update((def) => removeCodeFolder(def, name))}
                >
                  Delete folder
                </MenuItem>
              </RowMenu>
            </RowActions>
          )}
        </div>
      )}
      {!folded && (
        <ul className="ml-2 flex flex-col border-l border-border/60 pl-0.5">
          {children}
          {count === 0 && (
            <li className="px-2 py-1 text-[11px] text-muted">
              {readOnly ? 'Empty' : 'Empty: drag queries, transformers or variables here'}
            </li>
          )}
        </ul>
      )}
    </li>
  )
}

/**
 * A folder's name being typed: Enter (or leaving the field) keeps a good name, Escape gives up. `onDone(null)`
 * when given up or left empty.
 */
export function FolderNameInput({
  initial = '',
  except,
  onDone,
}: {
  initial?: string
  /** The folder being renamed (its own name is fine). */
  except?: string
  onDone: (name: string | null) => void
}) {
  const definition = useAppEditor((s) => s.definition)
  const [value, setValue] = useState(initial)
  const reason = value.trim() ? codeFolderNameReason(definition, value, except) : null
  // Enter, then the field's blur as it goes: answered once.
  const done = useRef(false)
  const finish = (keep: boolean) => {
    if (done.current) return
    done.current = true
    onDone(keep && value.trim() && !reason ? value : null)
  }
  return (
    <div className="px-1 py-0.5">
      <Input
        autoFocus
        aria-label="Folder name"
        aria-invalid={reason !== null}
        placeholder="Folder name"
        value={value}
        maxLength={80}
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !reason) finish(true)
          if (e.key === 'Escape') finish(false)
        }}
        onBlur={() => finish(true)}
        className="h-7 text-xs"
      />
      {reason && <p className="mt-0.5 px-1 text-[11px] text-danger">{reason}</p>}
    </div>
  )
}

/** The button starting a new folder (in the Queries header). */
export function NewFolderButton({ onClick }: { onClick: () => void }) {
  return (
    <Button size="icon" variant="ghost" title="New folder" onClick={onClick}>
      <FolderPlus className="size-3.5" />
    </Button>
  )
}

/** An item's "Move to folder" menu: each folder, the top level, or a new folder. */
export function MoveToFolderMenu({
  name,
  folder,
  folders,
  onNewFolder,
}: {
  name: string
  /** The folder it's in, null at the top level. */
  folder: string | null
  folders: string[]
  onNewFolder: () => void
}) {
  const update = useAppEditor((s) => s.update)
  const move = (to: string | null) => update((def: AppDefinition) => setCodeFolder(def, name, to))
  return (
    <Menu
      label={`Move ${name} to a folder`}
      trigger={(props) => (
        <Button size="icon" variant="ghost" className="size-5" title="Move to folder" {...props}>
          <FolderInput className="size-3" />
        </Button>
      )}
    >
      {folders.map((f) => (
        <MenuItem key={f} icon={<Folder />} checked={f === folder} onClick={() => move(f)}>
          {f}
        </MenuItem>
      ))}
      {folder !== null && (
        <MenuItem icon={<FolderUp />} onClick={() => move(null)}>
          Out of the folder
        </MenuItem>
      )}
      {(folders.length > 0 || folder !== null) && <MenuSeparator />}
      <MenuItem icon={<FolderPlus />} onClick={onNewFolder}>
        New folder…
      </MenuItem>
    </Menu>
  )
}

/** Adds a new folder, putting `item` in it when one was being moved. */
export function addFolder(def: AppDefinition, name: string, item: string | null): AppDefinition {
  return item ? setCodeFolder(def, item, name) : addCodeFolder(def, name)
}
