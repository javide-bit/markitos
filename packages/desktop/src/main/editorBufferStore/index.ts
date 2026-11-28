import fs from 'fs'
import path from 'path'
import writeFileAtomic from 'write-file-atomic'
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron'
import { TypedEmitter } from '@shared/types/typedEmitter'

interface EditorBufferStorePaths {
  editorBufferStorePath: string
}

interface BufferStoreEntry {
  id: string
  filePath: string
}

interface BufferStoreContent {
  tabs: Array<{ isSaved: boolean; [key: string]: unknown }>
  [key: string]: unknown
}

// Marker written once the legacy (never-cleaned) buffer stores were moved
// aside. Bump the version to force another one-time migration.
const BUFFER_STORE_MARKER = '.layout-version'
const BUFFER_STORE_LAYOUT_VERSION = 2

// No instance-level events emitted; kept as TypedEmitter for parity with the
// other main classes.
type EditorBufferStoreEvents = Record<string, unknown[]>

class EditorBufferStore extends TypedEmitter<EditorBufferStoreEvents> {
  editorBufferStorePath: string
  bufferStores: Record<string, BufferStoreEntry> | null
  serviceName: string
  encryptKeys: string[]
  discardedIds: Set<string>

  constructor(paths: EditorBufferStorePaths) {
    super()

    const { editorBufferStorePath } = paths
    this.editorBufferStorePath = editorBufferStorePath
    // Object of paths to buffer stores. Buffer stores are NOT held in memory
    // for performance reasons — they are read from disk when needed and
    // written to disk when updated.
    this.bufferStores = null
    this.serviceName = 'marktext'
    this.encryptKeys = []
    this.discardedIds = new Set()

    this.init()
  }

  init(): void {
    if (!fs.existsSync(this.editorBufferStorePath)) {
      fs.mkdirSync(this.editorBufferStorePath, { recursive: true })
    }
    this.migrateLegacyBufferStores()
    this._listenForIpcMain()
  }

  getAll(): Record<string, BufferStoreEntry> {
    return this.getAllBufferStores()
  }

  getAllBufferStores(): Record<string, BufferStoreEntry> {
    if (!this.bufferStores) {
      this.bufferStores = this.findEditorBufferStores(this.editorBufferStorePath)
    }

    return this.bufferStores
  }

  clearBufferStoresWithAllSaved(): void {
    this.bufferStores = this.getAllBufferStores()

    for (const id in this.bufferStores) {
      try {
        const buffer = this.readBufferStoreFile(this.bufferStores[id].filePath)
        const allSaved = buffer.tabs.every((file) => file.isSaved)
        if (buffer.tabs.length === 0 || allSaved) {
          try {
            fs.unlinkSync(this.bufferStores[id].filePath)
          } catch (e) {
            console.error('Failed to delete buffer store file during clear', e)
          }
        }
      } catch (e) {
        console.error('Failed to read buffer store file during clear', e)
      }
    }
  }

  /**
   * Discard the buffer store of a window that the user closed on purpose.
   *
   * By the time a window is closed normally every unsaved document has been
   * resolved by the user (saved or explicitly discarded), so there is nothing
   * left to recover. Keeping the file around made those documents reappear as
   * "ghost" tabs on the next start. Buffer stores therefore only survive an
   * abnormal exit (crash, killed process), which is what they are meant for.
   */
  discard(restoreBufferId: string | undefined): void {
    if (!restoreBufferId) {
      return
    }

    // A debounced renderer update may still arrive after the window is gone;
    // never let it recreate the file.
    this.discardedIds.add(restoreBufferId)

    const filePath =
      this.bufferStores?.[restoreBufferId]?.filePath ??
      path.join(this.editorBufferStorePath, `${restoreBufferId}_editor_buffer_store.json`)

    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath)
      }
    } catch (e) {
      console.error('Failed to delete buffer store file on window close', e)
    }

    if (this.bufferStores) {
      delete this.bufferStores[restoreBufferId]
    }
  }

  /**
   * One-time cleanup of buffer stores written by versions that never deleted
   * them on close. They are moved aside (not deleted) so no content is lost.
   */
  migrateLegacyBufferStores(): void {
    const markerPath = path.join(this.editorBufferStorePath, BUFFER_STORE_MARKER)
    if (fs.existsSync(markerPath)) {
      return
    }

    try {
      const legacy = this.findEditorBufferStores(this.editorBufferStorePath)
      const ids = Object.keys(legacy)
      if (ids.length) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        const backupDir = path.join(this.editorBufferStorePath, 'legacy-backup', stamp)
        fs.mkdirSync(backupDir, { recursive: true })
        for (const id of ids) {
          const { filePath } = legacy[id]
          fs.renameSync(filePath, path.join(backupDir, path.basename(filePath)))
        }
      }
      fs.writeFileSync(markerPath, String(BUFFER_STORE_LAYOUT_VERSION), 'utf8')
    } catch (e) {
      console.error('Failed to migrate legacy buffer stores', e)
    }
  }

  findEditorBufferStores(dir: string): Record<string, BufferStoreEntry> {
    const results: Record<string, BufferStoreEntry> = {}
    if (!fs.existsSync(dir)) {
      return results
    }

    const entries = fs.readdirSync(dir, { withFileTypes: true })

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)

      if (entry.isFile() && entry.name.endsWith('_editor_buffer_store.json')) {
        const id = entry.name.replace('_editor_buffer_store.json', '')
        results[id] = { id, filePath: fullPath }
      }
    }

    return results
  }

  getBufferStoreInfo(restoreBufferId: string): BufferStoreEntry {
    if (!this.bufferStores) {
      this.bufferStores = this.findEditorBufferStores(this.editorBufferStorePath)
    }

    if (!this.bufferStores[restoreBufferId]) {
      this.bufferStores[restoreBufferId] = {
        id: restoreBufferId,
        filePath: path.join(
          this.editorBufferStorePath,
          `${restoreBufferId}_editor_buffer_store.json`
        )
      }
    }

    return this.bufferStores[restoreBufferId]
  }

  readBufferStoreFile(filePath: string): BufferStoreContent {
    const content = fs.readFileSync(filePath, 'utf8')
    if (!content.trim()) {
      throw new Error('Buffer store file is empty.')
    }

    const buffer = JSON.parse(content) as BufferStoreContent
    if (!buffer || !Array.isArray(buffer.tabs)) {
      throw new Error('Invalid editor buffer state.')
    }

    return buffer
  }

  writeBufferStoreFile(filePath: string, newState: unknown): void {
    // Durable atomic write: write-file-atomic writes to a temp file, fsyncs it,
    // then renames it over the target. The previous temp-file + rename here was
    // namespace-atomic (crash-safe) but omitted the fsync, so a power loss could
    // still leave this crash-recovery buffer — which holds unsaved tab content —
    // truncated or zero-filled, the same gap the document save path had (#3786).
    writeFileAtomic.sync(filePath, JSON.stringify(newState), 'utf8')
  }

  updateBufferState(e: IpcMainInvokeEvent, newState: unknown): boolean {
    const win = BrowserWindow.fromWebContents(e.sender)
    const restoreBufferId = (win as unknown as { restoreBufferId?: string })?.restoreBufferId

    if (!restoreBufferId) {
      console.warn('No restoreBufferId found for window, skipping buffer state update')
      return false
    }

    if (this.discardedIds.has(restoreBufferId)) {
      return false
    }

    const bufferStore = this.getBufferStoreInfo(restoreBufferId)
    this.writeBufferStoreFile(bufferStore.filePath, newState)
    return true
  }

  getUnUsedBufferUUID(): string {
    if (!this.bufferStores) {
      this.bufferStores = this.findEditorBufferStores(this.editorBufferStorePath)
    }

    let uuid: string
    do {
      uuid = crypto.randomUUID()
    } while (uuid in this.bufferStores)

    return uuid
  }

  _listenForIpcMain(): void {
    ipcMain.handle('update-buffer-state', (e, newState) => {
      return this.updateBufferState(e, newState)
    })
  }
}

export default EditorBufferStore
