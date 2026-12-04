import { AccountBoundaryChangedError } from '@/app/lib/account-epoch'

/** Wait until this transaction can write, then check the account boundary. */
export function withAccountStorageGuard(
  store: IDBObjectStore,
  current: (() => boolean) | undefined,
  write: () => void,
): void {
  if (!current) {
    write()
    return
  }
  if (!current()) throw new AccountBoundaryChangedError()
  const barrier = () => store.getKey('silentsuite-account-boundary')
  barrier().onsuccess = () => {
    if (!current()) {
      store.transaction.abort()
      return
    }
    try {
      write()
      barrier().onsuccess = () => { if (!current()) store.transaction.abort() }
    } catch {
      store.transaction.abort()
    }
  }
}
