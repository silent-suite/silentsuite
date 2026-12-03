// Display identifiers cannot collide with the SDK's base64url collection or item UIDs.
export function isConnectedId(id?: string | null): boolean {
  return id?.startsWith('caldav:') === true
}
