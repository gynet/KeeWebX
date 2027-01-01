# Mesh client profiles

A Mesh client is an admitted instance with its own signing key. Two clients can
share a display name, browser and computer. A tab or window reusing the same
identity store refers to the same client. Changing the display name or launching
the Web app in standalone mode does not create a second membership.

| Example label | Profile type | Verified network role |
| --- | --- | --- |
| iPhone · KeeWebX PWA | `pwa` | `owner` |
| Firefox · KeeWebX Web | `web` | `member` |
| Firefox · Connect Userscript | `userscript` | `connect` |
| Chrome · Connect Extension | `extension` | `connect` |
| Mac mini · Headless | `headless` | `headless` |

These are example combinations supported by the contract. Extension support in
the type system does not imply that a Chrome extension is available. A Web or
PWA client can be a member or the network owner. The vault owner is a separate
authority for each vault.

## Verify the identity before reading a profile

1. For ordinary clients, verify the current roster with locally pinned
   `networkId` and `ownerKey` using `verifyDeviceRoster`. Resolve the client
   with `rosterClient(roster, authenticatedPeerKey)`. Reverify after reading a
   snapshot from storage. For a restricted Connect client, call
   `verifyConnectMember` from `@keewebx/mesh/connect` with the current expected
   admission and scope. Connect stays outside the sync and backup roster.
2. Call `signClientProfile(identity, binding, revision, details)` for the local
   identity. Only the device name, client type, app version, capability hints
   and optional VAPID public key are self-reported. A signature authenticates
   the reporter. It cannot attest to an operating system or application build.
3. Verify received data with `verifyClientProfile(value, binding)`. Protocol 1
   signs the network, owner, client, admission, role, Connect scope when
   applicable, revision and details. Role and scope come from the verified
   binding. Unknown fields are rejected. The wire profile omits the site,
   private keys, subscription URLs and credentials.
4. Recheck the session and current admission at commit time. Compare verified
   snapshots using `newerClientProfile`. A positive revision increases only
   within a binding, independently of the roster and vault versions. Replays
   are ignored. Different details at the same revision are rejected. Discard
   old profiles on transfer or replacement before accepting the new binding.

An old signature can remain valid after revocation. Always enforce the live
membership, vault grant and site policy for the requested operation. Never
infer access, presence, sync state or approval from a profile. A client
advertising `push.send.v1` must use a separate P-256 public key. The key alone
authorizes no notifications.

## Compatibility

The Web app advertises `profileProtocol: 1` for direct exchange with older
browsers. Peers that support `profileGossip: 1` compare profile revisions for
the same verified roster. The first slot represents the owner. The remaining
slots follow the signed member order. A null slot declines delivery until the
browser has a private introduction. Peers forward up to eight missing profiles
per round with their original signatures. A second signature from the
profile author binds forwarding to that exact roster. After a roster change,
forwarding waits for the author to renew that proof. This prevents replay
even if ownership returns to an earlier owner. Grants, withdrawals and
introductions take priority within the 64 KiB frame limit.

Already introduced browsers can exchange updates when the owner and Headless
are offline. A Headless node can also retain signed profiles in a private
`client-profiles.json` file. After restart it waits for a verified roster and
rechecks each profile against the current admission before forwarding it.
A profile cannot introduce a peer, prove presence or change a local alias.
Older clients continue syncing without these fields.

Restricted Connect clients do not participate in roster gossip. A configured
Headless sender and its approved receiver exchange private subscription
information on their authenticated, encrypted link. The profile cache and
forwarded updates exclude that information.

Run the contract tests locally from this directory with
`bun test ./tests/client-profile.test.ts`.
