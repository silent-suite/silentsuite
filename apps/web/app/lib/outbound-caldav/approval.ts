import type { Grant } from './control'

export type ApprovalState = 'approved' | 'needs_confirmation' | 'mismatch'

export async function writeGrantApproval(_grant: Grant): Promise<void> {}

export async function deleteGrantApproval(_grantId: string): Promise<void> {}

export function grantApprovalState(_grant: Grant): ApprovalState {
  return 'approved'
}
