import type { restoreSession } from '@silentsuite/core'

export type NativeAccount = Awaited<ReturnType<typeof restoreSession>>
export type NativeCollectionManager = ReturnType<NativeAccount['getCollectionManager']>
export type NativeCollection = Awaited<ReturnType<NativeCollectionManager['fetch']>>
export type NativeItemManager = ReturnType<NativeCollectionManager['getItemManager']>
export type NativeItem = Awaited<ReturnType<NativeItemManager['fetch']>>

export interface EncryptedItemWire {
  uid: string
  version: number
  encryptionKey: string | null
  etag: string | null
  content: { uid: string; meta: string; deleted: boolean; chunks: [string, string | null][] }
}

function binary(value: Uint8Array): string {
  let result = ''
  for (let offset = 0; offset < value.length; offset += 8192) {
    result += String.fromCharCode(...value.subarray(offset, offset + 8192))
  }
  return btoa(result)
}

/** SDK 0.43.1's ItemManager.transaction uses this same serializer before MessagePack encoding. */
export function serializeNativeItem(item: NativeItem): EncryptedItemWire {
  const { uid, version, encryptionKey, etag, content } = item.encryptedItem.serialize()
  return {
    uid, version, etag: etag ?? null, encryptionKey: encryptionKey == null ? null : binary(encryptionKey),
    content: {
      uid: content.uid, meta: binary(content.meta), deleted: content.deleted,
      chunks: content.chunks.map(([chunkUid, bytes]) => [chunkUid, bytes == null ? null : binary(bytes)]),
    },
  }
}
