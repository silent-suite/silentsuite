import { nativeSource, type AssertCurrent } from './native'
import type { NativeCollectionManager } from './wire'

export function nativeCalendar(manager: NativeCollectionManager, uid: string, assertCurrent: AssertCurrent) {
  return nativeSource(manager, uid, 'events', assertCurrent)
}
