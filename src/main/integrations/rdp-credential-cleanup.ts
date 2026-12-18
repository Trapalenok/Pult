import { effectiveRemote, remotePasswordOwner } from '@shared/inherit'
import { hostAddresses, type Host, type StoreSnapshot } from '@shared/types'
import { rdpDestination } from './mstsc'

function binding(store: StoreSnapshot, host: Host): { signature: string; targets: string[]; passwordOwner?: string; credentialId?: string } | undefined {
  const config = effectiveRemote(store.folders, host).rdp
  if (!config) return undefined
  const credential = config.credentialId ? store.credentials.find((item) => item.id === config.credentialId) : undefined
  const passwordOwner = remotePasswordOwner(store.folders, host, 'rdp', store.secretIds)
  return {
    signature: JSON.stringify({ config, credentialId: credential?.id, credentialUsername: credential?.username, passwordOwner }),
    targets: hostAddresses(host).map((address) => `TERMSRV/${rdpDestination(address, config.port ?? 3389)}`),
    passwordOwner,
    credentialId: config.credentialId
  }
}

/** Clear old Windows credentials if a host, address, port or inherited RDP access changes. */
export function rdpTargetsAfterStoreChange(before: StoreSnapshot, after: StoreSnapshot): string[] {
  const current = new Map(after.hosts.map((host) => [host.id, host]))
  const targets = new Set<string>()
  for (const host of before.hosts) {
    const old = binding(before, host)
    if (!old) continue
    const nextHost = current.get(host.id)
    const next = nextHost ? binding(after, nextHost) : undefined
    if (!next || old.signature !== next.signature || JSON.stringify(old.targets) !== JSON.stringify(next.targets))
      old.targets.forEach((target) => targets.add(target))
  }
  return [...targets]
}

/** The secret was changed or deleted in Pult, so mstsc must not keep using its old copy. */
export function rdpTargetsAfterSecretChange(store: StoreSnapshot, secretId: string): string[] {
  const targets = new Set<string>()
  for (const host of store.hosts) {
    const access = binding(store, host)
    if (access && (secretId === `rdp:${access.passwordOwner}` || secretId === access.credentialId))
      access.targets.forEach((target) => targets.add(target))
  }
  return [...targets]
}
