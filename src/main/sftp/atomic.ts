import { mkdtemp, rename, rm } from 'fs/promises'
import { dirname, join } from 'path'

/** Same filesystem as the target. Never open the previous file for writing. */
export async function receiveFile(destination: string, receive: (temp: string) => Promise<void>): Promise<string> {
  const dir = await mkdtemp(join(dirname(destination), '.pult-'))
  try {
    const temp = join(dir, 'download')
    await receive(temp)
    await rename(temp, destination)
    return destination
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  }
}
