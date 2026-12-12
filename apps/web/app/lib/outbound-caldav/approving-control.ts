import { createOwnerControl, type ControlScope, type OwnerControl } from './control'
import type { NativeAccount } from './wire'

/**
 * Owner control that keeps each share's encrypted approval in step with the server: a new share is
 * approved for exactly the sources the server confirmed, or revoked again, and a revoked share's
 * approval is removed.
 */
export function approvingControl(
  scope: ControlScope & { account: NativeAccount }, owner: OwnerControl = createOwnerControl(scope),
): OwnerControl {
  const context = { account: scope.account, assertCurrent: scope.assertCurrent }
  return {
    ...owner,
    async create(input) {
      const created = await owner.create(input)
      try {
        const { writeGrantApproval } = await import('./approval')
        await writeGrantApproval(created.grant, context)
      } catch (error) {
        // Publishers never publish a share without an approval, so do not leave one behind.
        await owner.revoke(created.grant.id).catch(() => undefined)
        throw error
      }
      return created
    },
    async revoke(id) {
      await owner.revoke(id)
      try {
        const { deleteGrantApproval } = await import('./approval')
        await deleteGrantApproval(id, context)
      } catch {
        // Best effort: an approval left for a revoked share approves nothing.
      }
    },
  }
}
