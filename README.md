# SolidState

A graph-based realtime replication engine for creating offline first multiplayer applications. SolidState can replicate data peer-to-peer, through a persitent triplestore, or on Solid PODs.

## Usage

```js
import SolidState from 'solidstate-kv'

const store = SolidState({
  graph: 'thoughtloom/my-site',                      // PouchDB name
  session: { info: { webId }, fetch: authFetch },    // omit for local-only
  context: siteContext,                              // JSON-LD context for pod RDF
  container: 'thoughtloom-data/my-site/',            // under the storage root
  legacy: { archivePath: 'thoughtloom-archive/my-site-0.2.nq' }, // migrate a 0.2 graph
})

store.on('outside-change', ({ id }) => console.warn('pod copy changed elsewhere', id))
const { ok, error } = await store.ready   // never rejects
await store.post({ '@id': 'uuid:1', title: { en: 'Hello' } })
await store.idle()          // everything written so far has reached the pod
await store.close()         // on sign-out or when switching sites; await it before re-creating
```

Await `close()` before creating a new store with the same graph name. PouchDB shares one database connection per name, so a `close()` that finishes after the new store opens closes the new store's connection too.

See CHANGELOG.md for what changed in each release, including breaking changes.

### Projecting into someone else's pod

By default a store projects into the signed-in person's pod: solidstate reads `pim:storage` from their WebID profile. Pass `storage` (a storage root URL) to project somewhere else, such as the pod of a site's owner when the signed-in person is an editor:

```js
const store = SolidState({
  graph: 'thoughtloom/s-…',                          // PouchDB name
  session: { info: { webId }, fetch: authFetch },    // the editor signs every request
  context: siteContext,
  container: 'thoughtloom-data/hello-nl/',
  storage: ownerStorageRoot,                         // the owner's pod, e.g. 'https://ruth.example/'
  sync: { url, fetch: authFetch },
})
```

The session's fetch signs every request, so that pod must grant the signed-in person access to the store's container. They don't need access to any folder above it: those may answer 401 or 403. The container itself must answer, or start-up fails. Don't combine `storage` with `legacy`: a 0.2 graph is always read from the signed-in WebID's origin, so migrating only makes sense in your own pod.

Each projection record names the container it was written to. When a store's container changes (a new `storage`, after an ownership transfer), every node is written to the new one on the next start, without preconditions and without `outside-change` events. With a sync server, those writes wait until live replication's pull from the sync server has first caught up (whether or not this device's pushes get through), so a device that is behind never puts an older revision there. `idle()` doesn't wait for them: it resolves to `{ held }`, how many nodes are still held. Records from before 0.6 name no container: each device takes them to be for the container its store projected into when it first ran 0.6, so upgrading re-projects nothing, and a later move re-projects them too. Start a store once on 0.6 before you move it. solidstate never empties the old container; that's the app's job.

While devices project the same store into different containers, each keeps its own pod up to date, deletions included. Outside changes aren't detected in either pod until every device projects into the same container. Meanwhile every `idle()` re-writes the nodes another device projected last, so don't call it in a tight loop.

Without a sync server, `pull()` leaves nodes whose record is for another container to the projector, and starts learning a container's habits afresh when the store moves.

### Outside changes

With a sync server, `outside-change` means the pod's copy of a node differs in content from what this device would write for it. A copy that only has a new ETag (another device wrote the same content) is adopted quietly. Start-up reports a difference only once live replication's pull has caught up, because it may be another device's edit still on its way. Until then the node is held: nothing of it is written to the pod. If the sync server is lost right after start-up, held nodes wait until the pull first catches up (after `resync()`, or at the next start). A device that wrote to the pod and went offline before its edit reached the sync server looks like an outside change to the others until it reconnects. Without a sync server, start-up pulls instead, and a changed pod copy is merged rather than reported.

## Development

To develop…

```
npm ci
npm run dev
npm run test:dev
```

To release…

```
npm release
```

## Notes

Solid Pods are downstream from local device stores. The idea is that Solid pods only reflect data states that are contemporaneous with the users authenticated session.

Starting with a simple use case,

```
[ User A Device ] => [ User Pod ]
```

This gets more complex when we want to add additional users and/or additional devices.

```
[ User A Device ] => [ User Pod ]
      ||
[ Sync Server ]
      ||
[ User B Device ] => [ User Pod ]
```

However, Local stores _may_ need to pull data from a solid pod as an upstream source in the case of multiple user devices, or a cleared device storage:

```
[ User Device A ] => [ User Pod ] => [ User Device B ]
```

The alternative to this is to connect to a sync server:

```
[ User Device A ] => [ User Pod ]
      ||                 ^
[ Sync Server ]          ||
      ||                 ||
[ User B Device ] ========|
```

Ideally a single-user sync will avoid a sync server. We'll see.

Can we encrypt the sync server, maybe with a shared secret? When inviting a user to share a graph, the two required bits of information would be the graph url and the graph secret.


