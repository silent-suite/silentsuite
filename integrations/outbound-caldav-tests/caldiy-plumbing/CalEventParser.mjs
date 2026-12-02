// The synthetic event has no meeting location, booking links or form responses.
export function getLocation(event) {
  if (event.location) throw new Error('Unexpected fixture location');
  return undefined;
}

export function getRichDescription(event) {
  return event.calendarDescription;
}
