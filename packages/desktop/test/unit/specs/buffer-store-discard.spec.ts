import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const senderWindows = new Map<unknown, { restoreBufferId?: string }>()

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    fromWebContents: (sender: unknown) => senderWindows.get(sender) ?? null
  }
}))

const { default: EditorBufferStore } = await import('main_renderer/editorBufferStore')

const dirs: string[] = []
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'mt-buf-discard-'))
  dirs.push(d)
  return d
}

const storeFile = (dir: string, id: string): string =>
  path.join(dir, `${id}_editor_buffer_store.json`)

const writeStore = (dir: string, id: string, isSaved: boolean): void => {
  writeFileSync(storeFile(dir, id), JSON.stringify({ tabs: [{ isSaved, markdown: 'x' }] }))
}

afterEach(() => {
  senderWindows.clear()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('EditorBufferStore — closed windows are not restored', () => {
  it('moves buffer stores left by older versions aside once, without deleting them', () => {
    const dir = tempDir()
    writeStore(dir, 'a', false)
    writeStore(dir, 'b', true)

    const store = new EditorBufferStore({ editorBufferStorePath: dir })

    expect(store.getAll()).toEqual({})
    const backups = readdirSync(path.join(dir, 'legacy-backup'))
    expect(backups).toHaveLength(1)
    expect(readdirSync(path.join(dir, 'legacy-backup', backups[0])).sort()).toEqual([
      'a_editor_buffer_store.json',
      'b_editor_buffer_store.json'
    ])

    // Second start: a crash-recovery buffer written afterwards must survive.
    writeStore(dir, 'c', false)
    const again = new EditorBufferStore({ editorBufferStorePath: dir })
    expect(Object.keys(again.getAll())).toEqual(['c'])
  })

  it('deletes the buffer of a window closed by the user, even with unsaved tabs', () => {
    const dir = tempDir()
    const store = new EditorBufferStore({ editorBufferStorePath: dir })
    writeStore(dir, 'win1', false)
    store.bufferStores = null

    store.discard('win1')

    expect(existsSync(storeFile(dir, 'win1'))).toBe(false)
    expect(store.getAll()).toEqual({})
  })

  it('ignores late buffer updates from a discarded window', () => {
    const dir = tempDir()
    const store = new EditorBufferStore({ editorBufferStorePath: dir })
    const sender = {}
    senderWindows.set(sender, { restoreBufferId: 'win2' })

    expect(store.updateBufferState({ sender } as never, { tabs: [] })).toBe(true)
    expect(existsSync(storeFile(dir, 'win2'))).toBe(true)

    store.discard('win2')
    expect(store.updateBufferState({ sender } as never, { tabs: [] })).toBe(false)
    expect(existsSync(storeFile(dir, 'win2'))).toBe(false)
  })

  it('is a no-op without a buffer id', () => {
    const store = new EditorBufferStore({ editorBufferStorePath: tempDir() })
    expect(() => store.discard(undefined)).not.toThrow()
  })
})
