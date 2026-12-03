import { describe, it, expect, vi } from 'vitest'
import PouchDB from 'pouchdb'
import SolidState, { threeWayMerge } from '../index.js'
import { createFakePod } from './test/fake-pod.js'
import { memoryDb, twoPods } from './test/helpers.js'
import { nodeUrl } from './layout.js'
import { nodeToNQuads } from './rdf.js'
import { readProjection } from './projections.js'

const ctx = { '@base': 'https://e.x/v/', '@vocab': '#' }

// A second handle on the server's database (memory databases are shared by
// name) that fails every request while `down`, as an unreachable server does.
// With `once`, only the first request fails; the link is up from then on.
const flaky = (server, { once = false } = {}) => {
  const handle = new PouchDB(server.name, { adapter: 'memory' })
  const link = { down: true, remote: handle }
  for (const method of ['info', 'get', 'put', 'revsDiff', 'bulkDocs', 'bulkGet', 'allDocs']) {
    const real = handle[method].bind(handle)
    handle[method] = (...args) => {
      if (!link.down) return real(...args)
      if (once) link.down = false
      return Promise.reject(Object.assign(new Error('offline'), { status: 0 }))
    }
  }
  return link
}

const setup = () => {
  const pod = createFakePod()
  const server = memoryDb()
  const site = `s-${crypto.randomUUID()}`
  const containerUrl = `${pod.storage}thoughtloom-data/${site}/`
  const device = (name, extra = {}) =>
    SolidState({
      graph: `${site}-${name}`,
      session: { info: { webId: pod.webId }, fetch: pod.fetch },
      context: ctx,
      container: `thoughtloom-data/${site}/`,
      pouch: { adapter: 'memory' },
      sync: { remote: server },
      ...extra,
    })
  return { pod, server, containerUrl, device }
}

describe('several devices through a sync server', () => {
  it('an edit to a doc another device already has reaches it', async () => {
    const { device } = setup()
    const a = device('a')
    const b = device('b')
    await Promise.all([a.ready, b.ready])
    await a.post({ '@id': 'n1', title: 'First' })
    await vi.waitFor(async () => expect((await b.get('n1'))?.title).toBe('First'))
    await a.put('n1', { title: 'Second' })
    await vi.waitFor(async () => expect((await b.get('n1'))?.title).toBe('Second'))
    await a.dispose()
    await b.dispose()
  })

  it('the pod gets the doc once, with no outside-change on the second device', async () => {
    const { device, pod, containerUrl } = setup()
    const a = device('a')
    const b = device('b')
    const outside = []
    b.on('outside-change', (e) => outside.push(e))
    await Promise.all([a.ready, b.ready])
    await a.post({ '@id': 'n1', title: 'Once' })
    await a.idle()
    // Any second write, even of the same content, would change the ETag.
    const etag = pod.files.get(nodeUrl(containerUrl, 'n1')).etag
    await vi.waitFor(async () => expect(await b.get('n1')).not.toBeNull())
    await b.idle()
    expect(pod.files.get(nodeUrl(containerUrl, 'n1')).etag).toBe(etag)
    expect(pod.files.get(nodeUrl(containerUrl, 'n1')).body).toContain('"Once"')
    expect(outside).toEqual([])
    await a.dispose()
    await b.dispose()
  })

  it('a deletion reaches other devices and the pod', async () => {
    const { device, pod, containerUrl } = setup()
    const a = device('a')
    const b = device('b')
    await Promise.all([a.ready, b.ready])
    await a.post({ '@id': 'n1', title: 'Doomed' })
    await vi.waitFor(async () => expect(await b.get('n1')).not.toBeNull())
    await b.delete('n1')
    await vi.waitFor(async () => expect(await a.get('n1')).toBeNull())
    await a.idle()
    await b.idle()
    await vi.waitFor(() => expect(pod.files.has(nodeUrl(containerUrl, 'n1'))).toBe(false))
    await a.dispose()
    await b.dispose()
  })

  // It still sends one HEAD per node (checking for outside changes), but no GETs.
  it('a fresh device gets the content from the server, not by GETting each pod resource', async () => {
    const { device, pod, containerUrl, server } = setup()
    const a = device('a')
    await a.ready
    for (const n of ['n1', 'n2', 'n3']) await a.post({ '@id': n, title: n })
    await a.idle()
    // Three docs and three projection records have reached the server.
    await vi.waitFor(async () => expect((await server.allDocs()).rows.length).toBe(6))
    const before = pod.requests('GET').filter((r) => r.url.startsWith(containerUrl) && !r.url.endsWith('/')).length
    const c = device('c')
    await c.ready
    expect((await c.get('n2'))?.title).toBe('n2')
    const after = pod.requests('GET').filter((r) => r.url.startsWith(containerUrl) && !r.url.endsWith('/')).length
    expect(after).toBe(before)
    await a.dispose()
    await c.dispose()
  })

  it('concurrent edits become a conflict the store can show and resolve', async () => {
    const { device, server } = setup()
    const a = device('a')
    await a.ready
    await a.post({ '@id': 'n1', title: 'Base', body: 'Body' })
    await vi.waitFor(async () => expect(await server.get('n1').catch(() => null)).toBeTruthy())
    await a.dispose()
    // Two devices edit their own copies while apart, then both reach the server.
    const apart = memoryDb()
    await server.replicate.to(apart)
    const onServer = await server.get('n1')
    await server.put({ ...onServer, title: 'From A' })
    const offline = await apart.get('n1')
    await apart.put({ ...offline, body: 'From B' })
    await apart.replicate.to(server)
    const fresh = device('fresh')
    await fresh.ready
    await vi.waitFor(async () => expect(await fresh.conflicts('n1')).not.toBeNull())
    const c = await fresh.conflicts('n1')
    const { merged, clashes } = threeWayMerge(c.others[0].base, c.winner, c.others[0].doc)
    expect(clashes).toEqual([])
    expect(merged).toMatchObject({ title: 'From A', body: 'From B' })
    await fresh.resolve('n1', merged, c)
    expect(await fresh.conflicts('n1')).toBeNull()
    await fresh.dispose()
  })

  it('compacts on start when nothing is conflicted', async () => {
    const { device } = setup()
    const a = device('a')
    const compacted = []
    a.on('compacted', (e) => compacted.push(e))
    await a.ready
    await vi.waitFor(() => expect(compacted).toHaveLength(1))
    await a.dispose()
  })

  // The pod import would give every node a revision of its own, which would
  // collide with the server's once it's back; and the pod round trip isn't
  // exact (a one-item array comes back as a plain value), so they'd clash.
  it('does not import the pod while the server is unreachable, so nothing conflicts once it is back', async () => {
    const { device, server, pod, containerUrl } = setup()
    const a = device('a')
    await a.ready
    await a.post({ '@id': 'n1', title: 'Shared', tags: ['only'] })
    await a.idle()
    await vi.waitFor(async () => expect(await server.get('n1').catch(() => null)).toBeTruthy())
    await a.dispose()
    expect(pod.files.has(nodeUrl(containerUrl, 'n1'))).toBe(true)

    const link = flaky(server)
    const b = device('b', { sync: { remote: link.remote } })
    const conflicted = []
    b.on('conflicted', (e) => conflicted.push(e))
    expect((await b.ready).ok).toBe(true)
    expect(await b.get('n1')).toBeNull()

    link.down = false
    await vi.waitFor(async () => expect((await b.get('n1'))?.title).toBe('Shared'), { timeout: 10_000 })
    await b.idle()
    expect(await b.conflicts('n1')).toBeNull()
    expect(conflicted).toEqual([])
    await b.dispose()
  }, 15_000)

  it('does not migrate a 0.2 graph while the server is unreachable', async () => {
    const { device, server, pod } = setup()
    const legacyUrl = `${pod.origin}/legacy-${crypto.randomUUID()}`
    await pod.fetch(legacyUrl, {
      method: 'PUT',
      body: '<https://solidstate.rdf.systems/a> <https://solidstate.rdf.systems/title> "A" .',
    })
    const link = flaky(server)
    const b = device('b', {
      sync: { remote: link.remote },
      legacy: { path: legacyUrl.slice(pod.origin.length + 1), archivePath: 'archive/legacy-0.2.nq' },
    })
    const migrated = []
    b.on('migrated', (e) => migrated.push(e))
    expect((await b.ready).ok).toBe(true)
    expect(migrated).toEqual([])
    expect(await b.get('a')).toBeNull()
    expect(pod.files.has(legacyUrl)).toBe(true)
    await b.dispose()
  })

  it('without sync it behaves as 0.3 (no replication events)', async () => {
    const { pod } = setup()
    const s = SolidState({
      graph: `solo-${crypto.randomUUID()}`,
      session: { info: { webId: pod.webId }, fetch: pod.fetch },
      context: ctx,
      container: 'thoughtloom-data/solo/',
      pouch: { adapter: 'memory' },
    })
    const seen = []
    s.on('replication', (e) => seen.push(e))
    expect((await s.ready).ok).toBe(true)
    await s.post({ '@id': 'x', title: 'y' })
    await s.idle()
    expect(seen).toEqual([])
    await s.dispose()
  })
})

describe('outside changes at start-up', () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  // Device a is cut off from the server; the test carries its changes there,
  // and so decides what device b has when b starts.
  const twoDevices = () => {
    const { device, pod, containerUrl, server } = setup()
    const a = device('a', { sync: { remote: memoryDb() } })
    // Never closed: memory databases share one connection per name.
    const carry = (options) => new PouchDB(a.config.graph, { adapter: 'memory' }).replicate.to(server, options)
    const graphB = a.config.graph.replace(/-a$/, '-b')
    const url = nodeUrl(containerUrl, 'n1')
    const outside = []
    const errors = []
    // b's pod fetch runs `onGet(n)` before its n-th GET of n1 (1: the import's
    // look, 2: the re-check's) and counts its PUTs of n1.
    const startB = (onGet = () => {}) => {
      let gets = 0
      const puts = { count: 0 }
      const fetch = async (u, init = {}) => {
        const method = init.method ?? 'GET'
        if (String(u) === url && method === 'GET') await onGet(++gets)
        if (String(u) === url && method === 'PUT') puts.count += 1
        return pod.fetch(u, init)
      }
      const b = device('b', { session: { info: { webId: pod.webId }, fetch } })
      b.on('outside-change', (e) => outside.push(e))
      b.on('sync-error', (e) => errors.push(e))
      return { b, puts }
    }
    return { device, pod, server, a, carry, graphB, url, outside, errors, startB }
  }

  // a's first revision and its record are on the server; a's second revision
  // is on the pod.
  const editedOnA = async (t) => {
    await t.a.ready
    await t.a.post({ '@id': 'n1', title: 'First' })
    await t.a.idle()
    await t.carry()
    await t.a.put('n1', { title: 'Second' })
    await t.a.idle()
  }

  // A crash between a PUT and its record leaves the pod holding this device's
  // revision under an ETag it never recorded.
  it('adopts a pod copy that holds this device’s revision, without a report', async () => {
    const { device, pod, containerUrl } = setup()
    const url = nodeUrl(containerUrl, 'n1')
    const first = device('solo')
    await first.ready
    await first.post({ '@id': 'n1', title: 'First' })
    await first.idle()
    await first.close()
    const db = new PouchDB(first.config.graph, { adapter: 'memory' })
    const doc = await db.get('n1')
    const { rev } = await db.put({ ...doc, title: 'Second' })
    await pod.fetch(url, { method: 'PUT', body: await nodeToNQuads({ '@id': 'n1', title: 'Second' }, ctx) })
    const puts = pod.requests('PUT').length
    const again = device('solo')
    const outside = []
    again.on('outside-change', (e) => outside.push(e))
    expect((await again.ready).ok).toBe(true)
    await again.idle()
    expect(outside).toEqual([])
    expect(pod.requests('PUT')).toHaveLength(puts)
    expect(await readProjection(db, 'n1')).toMatchObject({ rev, etag: pod.files.get(url).etag })
    await again.close()
  })

  it('waits for replication before reporting: another device’s edit and record arrive after the import', async () => {
    const t = twoDevices()
    await editedOnA(t)
    // b starts with 'First'. a's edit and its record reach the server while
    // b imports, so b's import finds the pod changed.
    const { b } = t.startB(async (n) => {
      if (n === 1) await t.carry()
    })
    // A listener that throws must not stop the re-check.
    b.on('replication', () => {
      throw new Error('a listener bug')
    })
    expect((await b.ready).ok).toBe(true)
    await vi.waitFor(async () => expect((await b.get('n1'))?.title).toBe('Second'))
    // Released after the re-check: b's next edit reaches the pod.
    await b.put('n1', { title: 'Third' })
    await vi.waitFor(() => expect(t.pod.files.get(t.url).body).toContain('"Third"'))
    await b.close()
    await t.a.close()
    expect(t.outside).toEqual([])
  })

  it('holds a node with an unprojected local edit until the re-check', async () => {
    const t = twoDevices()
    await editedOnA(t)
    // b got a's edit but not its record, then edited it offline.
    await t.carry({ doc_ids: ['n1'] })
    const bDb = new PouchDB(t.graphB, { adapter: 'memory' })
    await bDb.replicate.from(t.server)
    await bDb.put({ ...(await bDb.get('n1')), title: 'Third' })
    // a's record reaches the server while b imports.
    const { b } = t.startB(async (n) => {
      if (n === 1) await t.carry()
    })
    expect((await b.ready).ok).toBe(true)
    await vi.waitFor(() => expect(t.pod.files.get(t.url).body).toContain('"Third"'))
    await b.close()
    await t.a.close()
    expect(t.outside).toEqual([])
  })

  it('holds a never-projected node until the re-check', async () => {
    const t = twoDevices()
    await t.a.ready
    await t.a.post({ '@id': 'n1', title: 'First' })
    await t.a.idle()
    // a's first revision reaches the server without its record; a edits on.
    await t.carry({ doc_ids: ['n1'] })
    await t.a.put('n1', { title: 'Second' })
    await t.a.idle()
    const { b, puts } = t.startB(async (n) => {
      if (n === 1) await t.carry()
    })
    expect((await b.ready).ok).toBe(true)
    await vi.waitFor(async () => expect((await b.get('n1'))?.title).toBe('Second'))
    await b.idle()
    await b.close()
    await t.a.close()
    expect(puts.count).toBe(0)
    expect(t.pod.files.get(t.url).body).toContain('"Second"')
    expect(t.outside).toEqual([])
  })

  // a's revision reaches the server while b imports; its record never does.
  // b's re-check finds its GET of the pod copy held at a gate.
  const slowRecheck = async () => {
    const t = twoDevices()
    await editedOnA(t)
    let reach
    let open
    const reached = new Promise((resolve) => { reach = resolve })
    const gate = new Promise((resolve) => { open = resolve })
    const { b, puts } = t.startB(async (n) => {
      if (n === 1) await t.carry({ doc_ids: ['n1'] })
      if (n === 2) {
        reach()
        await gate
      }
    })
    expect((await b.ready).ok).toBe(true)
    await reached
    return { ...t, b, puts, open }
  }

  it('writes nothing of a held node while its re-check is slow, then projects the edit made meanwhile', async () => {
    const { b, puts, open, pod, url, outside, a } = await slowRecheck()
    await b.put('n1', { title: 'Third' })
    await b.idle()
    expect(puts.count).toBe(0)
    open()
    await vi.waitFor(() => expect(pod.files.get(url).body).toContain('"Third"'))
    await b.close()
    await a.close()
    expect(outside).toEqual([])
  })

  it('close() waits for a re-check in progress', async () => {
    const { b, open, errors, a } = await slowRecheck()
    let closed = false
    const closing = b.close().then(() => { closed = true })
    await sleep(50)
    expect(closed).toBe(false)
    open()
    await closing
    await a.close()
    expect(errors).toEqual([])
  })

  it('still reports a pod copy changed outside solidstate, once replication has caught up', async () => {
    const { device, pod, containerUrl } = setup()
    const a = device('a')
    await a.ready
    await a.post({ '@id': 'n1', title: 'Mine' })
    await a.idle()
    await a.close()
    pod.touch(nodeUrl(containerUrl, 'n1'), '<https://e.x/v/n1> <https://e.x/v/#title> "Edited elsewhere" .')
    const again = device('a')
    const outside = []
    again.on('outside-change', (e) => outside.push(e))
    expect((await again.ready).ok).toBe(true)
    await vi.waitFor(() => expect(outside).toEqual([{ id: 'n1', url: nodeUrl(containerUrl, 'n1') }]))
    await again.close()
  })
})

// A site transfer: each device re-points its store from nk's pod to Ruth's,
// one device at a time, through one sync server. A record for the old pod
// lets a device write the new one without preconditions, so a device that
// hasn't caught up must not: it would put an older revision there (or delete
// a newer one), and nothing would heal it.
describe('devices moving to another pod', () => {
  const moving = () => {
    const { nk, ruth, session } = twoPods()
    const server = memoryDb()
    const site = `s-${crypto.randomUUID()}`
    const container = `thoughtloom-data/${site}/`
    const open = (name, extra = {}) =>
      SolidState({
        graph: `${site}-${name}`, session, context: ctx, container, pouch: { adapter: 'memory' }, sync: { remote: server }, ...extra,
      })
    const to = `${ruth.storage}${container}`
    return { nk, ruth, server, open, url: nodeUrl(to, 'n1') }
  }

  // Both devices have n1 and its record for nk's pod. b closes; a moves to
  // Ruth's pod and edits n1 there. Returns a, still open, and b's graph.
  const aMovesAndEdits = async (t) => {
    const a = t.open('a')
    const b = t.open('b')
    await Promise.all([a.ready, b.ready])
    await a.post({ '@id': 'n1', title: 'First' })
    await a.idle()
    const bDb = new PouchDB(b.config.graph, { adapter: 'memory' })
    const first = (await new PouchDB(a.config.graph, { adapter: 'memory' }).get('n1'))._rev
    await vi.waitFor(async () => {
      expect((await bDb.get('n1').catch(() => null))?._rev).toBe(first)
      expect((await readProjection(bDb, 'n1'))?.rev).toBe(first)
    })
    await b.close()
    await a.close()
    const moved = t.open('a', { storage: t.ruth.storage })
    const outside = []
    moved.on('outside-change', (e) => outside.push(e))
    expect((await moved.ready).ok).toBe(true)
    await vi.waitFor(() => expect(t.ruth.files.get(t.url)?.body).toContain('"First"'))
    await moved.put('n1', { title: 'Second' })
    await vi.waitFor(() => expect(t.ruth.files.get(t.url)?.body).toContain('"Second"'))
    const rev = (await new PouchDB(moved.config.graph, { adapter: 'memory' }).get('n1'))._rev
    await vi.waitFor(async () => expect((await readProjection(t.server, 'n1'))?.rev).toBe(rev))
    // Never closed: memory databases share one connection per name.
    return { a: moved, outside, bDb: new PouchDB(b.config.graph, { adapter: 'memory' }) }
  }

  // b moves while the server refuses it, then catches up.
  const bMovesOffline = async (t) => {
    const link = flaky(t.server)
    const b = t.open('b', { storage: t.ruth.storage, sync: { remote: link.remote } })
    const outside = []
    b.on('outside-change', (e) => outside.push(e))
    expect((await b.ready).ok).toBe(true)
    const { held } = await b.idle()
    return { b, link, outside, held }
  }

  it('a device behind on the node and its record does not put an older revision into the new pod', async () => {
    const t = moving()
    const { a, outside } = await aMovesAndEdits(t)
    const { b, link, outside: outsideB, held } = await bMovesOffline(t)
    expect(held).toBe(1)
    expect(t.ruth.files.get(t.url).body).toContain('"Second"')
    link.down = false
    await vi.waitFor(async () => expect((await b.get('n1'))?.title).toBe('Second'), { timeout: 10_000 })
    await vi.waitFor(async () => expect(await b.idle()).toEqual({ held: 0 }))
    expect(t.ruth.files.get(t.url).body).toContain('"Second"')
    // a's next edit finds the pod as a left it.
    await a.put('n1', { title: 'Third' })
    await a.idle()
    expect(t.ruth.files.get(t.url).body).toContain('"Third"')
    await vi.waitFor(async () => expect((await b.get('n1'))?.title).toBe('Third'))
    await b.close()
    await a.close()
    expect(outside).toEqual([])
    expect(outsideB).toEqual([])
  }, 15_000)

  it('a device that deleted a node it is behind on does not delete the newer copy from the new pod', async () => {
    const t = moving()
    const { a, outside, bDb } = await aMovesAndEdits(t)
    // b deleted n1 while it was away; a's edit, which b hasn't seen, wins.
    await bDb.remove(await bDb.get('n1'))
    const { b, link, outside: outsideB } = await bMovesOffline(t)
    expect(t.ruth.files.get(t.url)?.body).toContain('"Second"')
    link.down = false
    await vi.waitFor(async () => expect((await b.get('n1'))?.title).toBe('Second'), { timeout: 10_000 })
    await b.idle()
    expect(t.ruth.files.get(t.url)?.body).toContain('"Second"')
    await a.put('n1', { title: 'Third' })
    await a.idle()
    expect(t.ruth.files.get(t.url).body).toContain('"Third"')
    await b.close()
    await a.close()
    expect(outside).toEqual([])
    expect(outsideB).toEqual([])
  }, 15_000)

  // PouchDB's combined sync pauses as soon as the push has nothing to send,
  // before the pull has brought anything: that must not count as caught up.
  it('a device whose catch-up failed holds its older revision until live replication has pulled', async () => {
    const t = moving()
    const { a, outside } = await aMovesAndEdits(t)
    // Only b's catch-up fails; the server is up when live replication starts.
    const link = flaky(t.server, { once: true })
    const b = t.open('b', { storage: t.ruth.storage, sync: { remote: link.remote } })
    const outsideB = []
    b.on('outside-change', (e) => outsideB.push(e))
    const states = []
    b.on('replication', (e) => states.push(e.state))
    expect((await b.ready).ok).toBe(true)
    await vi.waitFor(async () => expect((await b.get('n1'))?.title).toBe('Second'), { timeout: 10_000 })
    await vi.waitFor(() => expect(states).toContain('idle'))
    await b.idle()
    expect(t.ruth.files.get(t.url).body).toContain('"Second"')
    // a's next edit finds the pod as a left it.
    await a.put('n1', { title: 'Third' })
    await a.idle()
    expect(t.ruth.files.get(t.url).body).toContain('"Third"')
    await b.close()
    await a.close()
    expect(outside).toEqual([])
    expect(outsideB).toEqual([])
  }, 15_000)

  // A device that can't push (a server refusing its writes) but has pulled
  // everything is caught up: what it held must not wait for its pushes.
  it('a device whose pushes keep failing writes what it held once the pull has caught up', async () => {
    const t = moving()
    const a = t.open('a')
    const b = t.open('b')
    await Promise.all([a.ready, b.ready])
    await a.post({ '@id': 'n1', title: 'First' })
    await a.idle()
    const bDb = new PouchDB(b.config.graph, { adapter: 'memory' })
    const first = (await new PouchDB(a.config.graph, { adapter: 'memory' }).get('n1'))._rev
    await vi.waitFor(async () => expect((await readProjection(bDb, 'n1'))?.rev).toBe(first))
    await b.close()
    await a.close()
    const moved = t.open('a', { storage: t.ruth.storage })
    expect((await moved.ready).ok).toBe(true)
    await vi.waitFor(() => expect(t.ruth.files.get(t.url)?.body).toContain('"First"'))
    const to = `${t.ruth.storage}${moved.config.container}`
    await vi.waitFor(async () => expect((await readProjection(t.server, 'n1'))?.target).toBe(to))
    // b edited n1 while away. Its record is for nk's pod, so the edit waits
    // until b has a's record for Ruth's. (A new handle: closing b closed the
    // other.)
    const away = new PouchDB(b.config.graph, { adapter: 'memory' })
    await away.put({ ...(await away.get('n1')), title: 'Edited on b' })
    const link = flaky(t.server, { once: true })
    link.remote.bulkDocs = () => Promise.reject(Object.assign(new Error('server error'), { status: 500 }))
    const b2 = t.open('b', { storage: t.ruth.storage, sync: { remote: link.remote } })
    const states = []
    b2.on('replication', (e) => states.push(e.state))
    const outside = []
    b2.on('outside-change', (e) => outside.push(e))
    expect((await b2.ready).ok).toBe(true)
    await vi.waitFor(() => expect(t.ruth.files.get(t.url).body).toContain('"Edited on b"'), { timeout: 10_000 })
    expect(t.ruth.requests('PUT', 'n1').at(-1).headers['if-match']).toBeDefined()
    expect(states).not.toContain('idle')
    expect((await t.server.get('n1')).title).toBe('First')
    await b2.close()
    await moved.close()
    expect(outside).toEqual([])
  }, 15_000)
})

describe('store lifecycle with a sync server', () => {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  // A sync server that never answers; `reached` resolves on its first request.
  const silent = () => {
    let reach
    const reached = new Promise((resolve) => { reach = resolve })
    const fetch = () => {
      reach()
      return new Promise(() => {})
    }
    return { sync: { url: `https://sync.invalid/db/${crypto.randomUUID()}`, fetch }, reached }
  }

  it('does not compact a conflicted store (compaction would drop the merge base)', async () => {
    const { device, server } = setup()
    await server.bulkDocs(
      [
        { _id: 'n1', _rev: '1-base', '@id': 'n1', title: 'Base' },
        { _id: 'n1', _rev: '2-aaaa', _revisions: { start: 2, ids: ['aaaa', 'base'] }, '@id': 'n1', title: 'From A' },
        { _id: 'n1', _rev: '2-bbbb', _revisions: { start: 2, ids: ['bbbb', 'base'] }, '@id': 'n1', title: 'From B' },
      ],
      { new_edits: false },
    )
    const a = device('a')
    const compacted = []
    a.on('compacted', (e) => compacted.push(e))
    expect((await a.ready).ok).toBe(true)
    expect(await a.conflicts('n1')).not.toBeNull()
    // dispose waits for a compaction in progress.
    await a.dispose()
    expect(compacted).toEqual([])
  })

  it('close() right after start-up waits for the compaction', async () => {
    const { device } = setup()
    const a = device('a')
    const compacted = []
    const errors = []
    a.on('compacted', (e) => compacted.push(e))
    a.on('sync-error', (e) => errors.push(e))
    await a.post({ '@id': 'n1', title: 'x' })
    expect((await a.ready).ok).toBe(true)
    await a.close()
    expect(compacted).toHaveLength(1)
    await sleep(50)
    expect(errors).toEqual([])
  })

  it('dispose during a catch-up that never returns resolves quickly', async () => {
    const { device } = setup()
    const { sync, reached } = silent()
    const a = device('a', { sync })
    await reached
    const started = Date.now()
    await a.dispose()
    expect(Date.now() - started).toBeLessThan(1000)
    expect(await a.ready).toEqual({ ok: false, disposed: true })
  })

  it('resync() during the catch-up does not cut it short', async () => {
    const { device } = setup()
    const { sync, reached } = silent()
    const a = device('a', { sync })
    await reached
    a.resync()
    expect(await Promise.race([a.ready, sleep(200).then(() => 'still catching up')])).toBe('still catching up')
    await a.dispose()
  })

  it('after dispose, writes do not reach the server, even after resync()', async () => {
    const { device, server } = setup()
    const a = device('a')
    expect((await a.ready).ok).toBe(true)
    await a.dispose()
    await a.post({ '@id': 'late', title: 'x' })
    await sleep(100)
    await expect(server.get('late')).rejects.toMatchObject({ status: 404 })
    a.resync()
    await a.post({ '@id': 'later', title: 'x' })
    await sleep(100)
    await expect(server.get('later')).rejects.toMatchObject({ status: 404 })
  })

  // Live replication starts once the projector is watching, at the end of
  // start-up. Here the projector's start is held up (a slow PUT) to give
  // replication started too early the time to show.
  it('starts live replication only once the projector has started', async () => {
    const { device, pod } = setup()
    const order = []
    const fetch = async (url, init) => {
      if (init?.method === 'PUT' && String(url).endsWith('/n1')) {
        await vi.waitFor(() => expect(order).toContain('replication'), { timeout: 300 }).catch(() => {})
      }
      return pod.fetch(url, init)
    }
    const a = device('a', { session: { info: { webId: pod.webId }, fetch } })
    a.on('ready', () => order.push('ready'))
    a.on('replication', () => order.push('replication'))
    await a.post({ '@id': 'n1', title: 'x' })
    expect((await a.ready).ok).toBe(true)
    await vi.waitFor(() => expect(order).toContain('replication'))
    expect(order[0]).toBe('ready')
    await a.dispose()
  })
})

describe('two devices projecting into two pods, as during a transfer', () => {
  // nk's laptop still projects into nk's pod; nk's desktop has been
  // re-pointed to Ruth's. Both replicate through one server.
  const overlap = () => {
    const { nk, ruth, session } = twoPods()
    const server = memoryDb()
    const site = `s-${crypto.randomUUID()}`
    const container = `thoughtloom-data/${site}/`
    const graph = (name) => `${site}-${name}`
    const outside = []
    const conflicted = []
    const device = (name, storage, extra = {}) => {
      const store = SolidState({
        graph: graph(name), session, context: ctx, container, storage,
        pouch: { adapter: 'memory' }, sync: { remote: server }, ...extra,
      })
      store.on('outside-change', (e) => outside.push(e))
      store.on('conflicted', (e) => conflicted.push(e))
      return store
    }
    // Push (or pull) everything now, as live replication soon would, through
    // a second handle on the device's database. Never close these handles:
    // memory databases share one connection per name, so that would close
    // the device's own.
    const flush = (name, to = server) => new PouchDB(graph(name), { adapter: 'memory' }).replicate.to(to)
    const pull = (name) => new PouchDB(graph(name), { adapter: 'memory' }).replicate.from(server)
    return {
      nk, ruth, server, device, flush, pull, outside, conflicted,
      old: `${nk.storage}${container}`, next: `${ruth.storage}${container}`,
    }
  }

  it('keeps both pods right while the devices overlap, and the new pod right once both have moved', async () => {
    const { nk, ruth, device, flush, pull, outside, old, next } = overlap()
    const laptop = device('laptop', nk.storage)
    await laptop.ready
    for (const id of ['n1', 'n2', 'n3', 'n4']) await laptop.post({ '@id': id, title: id })
    await laptop.idle()
    await flush('laptop')

    const desktop = device('desktop', ruth.storage)
    await desktop.ready
    await desktop.idle()
    for (const id of ['n1', 'n2', 'n3', 'n4']) expect(ruth.files.has(nodeUrl(next, id))).toBe(true)
    // The laptop has the desktop's records, which name Ruth's pod, so its own
    // writes go through the "record for another container" path.
    await flush('desktop')
    await pull('laptop')

    await laptop.put('n1', { title: 'laptop edit' })
    await laptop.delete('n3')
    await desktop.put('n2', { title: 'desktop edit' })
    await desktop.delete('n4')
    const right = (pod, container) => {
      expect(pod.files.get(nodeUrl(container, 'n1'))?.body).toContain('"laptop edit"')
      expect(pod.files.get(nodeUrl(container, 'n2'))?.body).toContain('"desktop edit"')
      expect(pod.files.has(nodeUrl(container, 'n3'))).toBe(false)
      expect(pod.files.has(nodeUrl(container, 'n4'))).toBe(false)
    }
    await vi.waitFor(async () => {
      await laptop.idle()
      await desktop.idle()
      right(nk, old)
      right(ruth, next)
    }, { timeout: 5000 })

    // The laptop is re-pointed too: same local database, Ruth's pod.
    await laptop.close()
    const moved = device('laptop', ruth.storage)
    expect((await moved.ready).ok).toBe(true)
    await moved.idle()
    right(ruth, next)
    // close() waits for any look again at suspected outside changes.
    await moved.close()
    await desktop.close()
    expect(outside).toEqual([])
  }, 15_000)

  it('a deletion in the old pod reaches the new one when it arrives before the projector watches', async () => {
    const { nk, ruth, device, flush, pull, outside, old, next } = overlap()
    const laptop = device('laptop', nk.storage)
    await laptop.ready
    for (const id of ['n1', 'n2']) await laptop.post({ '@id': id, title: id })
    await laptop.idle()
    await flush('laptop')
    const desktop = device('desktop', ruth.storage)
    await desktop.ready
    await desktop.idle()
    await flush('desktop')
    await desktop.close()
    // The laptop has the desktop's records, which name Ruth's pod.
    await pull('laptop')

    // With the desktop away, the laptop deletes n2 from nk's pod.
    await laptop.delete('n2')
    await laptop.idle()
    expect(nk.files.has(nodeUrl(old, 'n2'))).toBe(false)
    await flush('laptop')

    // The deletion comes in with the desktop's catch-up, before its projector
    // starts watching for changes.
    const back = device('desktop', ruth.storage)
    expect((await back.ready).ok).toBe(true)
    await back.idle()
    expect(ruth.files.has(nodeUrl(next, 'n2'))).toBe(false)
    expect(ruth.files.has(nodeUrl(next, 'n1'))).toBe(true)
    expect(outside).toEqual([])
    await laptop.close()
    await back.close()
  }, 15_000)

  // The desktop's first DELETE fails (a 503), so it retries after the
  // record dropped in nk's pod has arrived: only that tombstone says Ruth's
  // copy is left over.
  it('a device on the new pod deletes its copy after the record was dropped in the old pod', async () => {
    const { nk, ruth, device, flush, pull, outside, old, next } = overlap()
    // The laptop is still on the old database; the desktop is on the new one
    // (`server`). Changes cross only when the test copies them.
    const laptop = device('laptop', nk.storage, { sync: { remote: memoryDb() } })
    await laptop.ready
    for (const id of ['n1', 'n2']) await laptop.post({ '@id': id, title: id })
    await laptop.idle()
    await flush('laptop')
    const desktop = device('desktop', ruth.storage)
    await desktop.ready
    await desktop.idle()
    await flush('desktop')
    // The laptop has the desktop's records, which name Ruth's pod.
    await pull('laptop')

    await laptop.delete('n2')
    await laptop.idle()
    expect(nk.files.has(nodeUrl(old, 'n2'))).toBe(false)
    ruth.failNext('DELETE', 503, 1, 'n2')
    await flush('laptop')
    await vi.waitFor(() => expect(ruth.requests('DELETE', 'n2')).toHaveLength(1))
    expect(ruth.files.has(nodeUrl(next, 'n2'))).toBe(true)
    await vi.waitFor(() => expect(ruth.files.has(nodeUrl(next, 'n2'))).toBe(false), { timeout: 5000 })
    expect(ruth.files.has(nodeUrl(next, 'n1'))).toBe(true)
    expect(outside).toEqual([])
    await laptop.close()
    await desktop.close()
  }, 15_000)

  // S4's flow: tl-sync freezes the old database and replicates it into a new
  // one under Ruth's name. Each device then re-opens its store on the new
  // database and Ruth's pod, and pushes what it hadn't synced.
  it('moves devices onto a copy of the database with no false conflicts', async () => {
    const { nk, ruth, server, device, flush, outside, conflicted, next } = overlap()
    const laptop = device('laptop', nk.storage)
    await laptop.ready
    for (const id of ['n1', 'n2', 'n3']) await laptop.post({ '@id': id, title: id })
    await laptop.idle()
    await flush('laptop')
    // Frozen: the laptop's edit stays on the laptop.
    await laptop.dispose()
    await laptop.put('n1', { title: 'unsynced edit' })
    await laptop.close()

    const moved = memoryDb()
    await server.replicate.to(moved)
    const desktop = device('desktop', ruth.storage, { sync: { remote: moved } })
    expect((await desktop.ready).ok).toBe(true)
    await desktop.put('n2', { title: 'desktop edit' })
    const laptopAgain = device('laptop', ruth.storage, { sync: { remote: moved } })
    expect((await laptopAgain.ready).ok).toBe(true)

    await vi.waitFor(async () => {
      expect((await desktop.get('n1'))?.title).toBe('unsynced edit')
      expect((await laptopAgain.get('n2'))?.title).toBe('desktop edit')
      await desktop.idle()
      await laptopAgain.idle()
      expect(ruth.files.get(nodeUrl(next, 'n1'))?.body).toContain('"unsynced edit"')
      expect(ruth.files.get(nodeUrl(next, 'n2'))?.body).toContain('"desktop edit"')
      expect(ruth.files.get(nodeUrl(next, 'n3'))?.body).toContain('"n3"')
    }, { timeout: 5000 })
    for (const store of [desktop, laptopAgain]) {
      for (const id of ['n1', 'n2', 'n3']) expect(await store.conflicts(id)).toBeNull()
    }
    await desktop.close()
    await laptopAgain.close()
    expect(conflicted).toEqual([])
    expect(outside).toEqual([])
  }, 15_000)
})
