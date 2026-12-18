export interface ShutdownResources {
  ssh: number
  remoteWindows: number
  opening: boolean
}

/** Close the main window by quitting the app. A cancelled warning leaves every connection intact. */
export function closeMainWindow(
  state: { quitting: boolean },
  resources: ShutdownResources,
  preventDefault: () => void,
  confirm: () => boolean,
  quit: () => void
): void {
  if (state.quitting) return
  preventDefault()
  if ((resources.ssh > 0 || resources.remoteWindows > 0 || resources.opening) && !confirm()) return
  state.quitting = true
  quit()
}
