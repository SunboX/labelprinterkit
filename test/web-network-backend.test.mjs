// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test'
import assert from 'node:assert/strict'

import { E500, E550W, H500, Job, Media, P700, P750W, Resolution, WebNetworkBackend, WebNetworkError } from '../src/index.mjs'
import { NetworkPrinterEmulator } from '../src/node/testing/NetworkPrinterEmulator.mjs'

const FAST_TIMING = { acceptMs: 40, holdBaseMs: 120, holdPerLineMs: 0, holdPerPageMs: 0 }

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function makeRasterJob(media = Media.W18, lineCount = Resolution.LOW.minLength) {
    const lines = Array.from({ length: lineCount }, (_value, index) =>
        Uint8Array.from({ length: Math.ceil(media.printArea / 8) }, (_byte, column) => (index + column) & 0xff)
    )
    const job = new Job(media, { resolution: Resolution.LOW })
    job.addPage({
        width: media.printArea,
        resolution: Resolution.LOW,
        length: lines.length,
        lines: () => lines.map((line) => line.slice())
    })
    return job
}

// A fetch stand-in that behaves like a raw print port: it takes the request and never answers.
function createSilentPort() {
    const requests = []
    const fetchStub = (url, init = {}) =>
        new Promise((_resolve, reject) => {
            const request = { url: String(url), init, startedAt: Date.now(), abortedAt: null }
            requests.push(request)
            init.signal?.addEventListener('abort', () => {
                request.abortedAt = Date.now()
                reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
            })
        })
    return { fetch: fetchStub, requests }
}

function createPermissions(states) {
    const queue = Array.isArray(states) ? [...states] : [states]
    const names = []
    return {
        names,
        async query({ name }) {
            names.push(name)
            if (name !== 'local-network') {
                throw new TypeError(`Unknown permission ${name}`)
            }
            return { state: queue.length > 1 ? queue.shift() : queue[0] }
        }
    }
}

test('WebNetworkBackend validates and normalizes printer addresses', () => {
    assert.equal(WebNetworkBackend.normalizeHost(' 192.168.0.50 '), '192.168.0.50')
    assert.equal(WebNetworkBackend.normalizeHost('BRW0123456789AB.local'), 'brw0123456789ab.local')
    assert.equal(WebNetworkBackend.normalizeHost('http://192.168.0.50/general/status.html'), '192.168.0.50')
    assert.equal(WebNetworkBackend.resolveWebInterfaceUrl('labeler'), 'http://labeler/')

    for (const invalid of ['', '999.1.1.1', '1.2.3', '192.168.0.50:9100', 'user@host', 'ex ample.local', '[::1]', '-bad.local']) {
        assert.throws(() => WebNetworkBackend.normalizeHost(invalid), { name: 'WebNetworkError', code: 'INVALID_HOST' }, invalid)
    }
    assert.throws(() => new WebNetworkBackend({ host: '', fetch: () => {} }), { code: 'INVALID_HOST' })
})

test('WebNetworkBackend prints through an HTTP request to the raw port of a printer', async () => {
    const emulator = await new NetworkPrinterEmulator().start()
    try {
        const reference = []
        await new E550W({ write: async (data) => reference.push(...data), getStatus: async () => null }).print(makeRasterJob())

        const backend = new WebNetworkBackend({ host: emulator.host, port: emulator.rawPort, ...FAST_TIMING })
        const printer = new E550W(backend)
        await printer.print(makeRasterJob())

        // The connection stays open until the estimated print time is over.
        assert.equal(emulator.receivedJobs.length, 0)
        await sleep(250)
        assert.equal(emulator.receivedJobs.length, 1)

        const received = emulator.receivedJobs[0]
        const text = new TextDecoder('latin1').decode(received)
        const headerEnd = text.indexOf('\r\n\r\n') + 4
        assert.match(text.slice(0, headerEnd), /^POST \/ HTTP\/1\.1\r\n/)
        assert.doesNotMatch(text.slice(0, headerEnd), /referer|cookie/i)

        const body = received.slice(headerEnd)
        assert.equal(body.length, 0x10000 + reference.length)
        assert.ok(
            body.slice(0, 0x10000).every((byte) => byte === 0),
            'the body starts with the NUL preamble'
        )
        assert.deepEqual(Array.from(body.slice(0x10000)), reference)

        assert.equal(await printer.getStatus(), null)
    } finally {
        await emulator.stop()
    }
})

test('WebNetworkBackend marks its requests as local network requests without a preflight', async () => {
    const port = createSilentPort()
    const backend = new WebNetworkBackend({ host: '192.168.0.50', fetch: port.fetch, preambleBytes: 8, ...FAST_TIMING })
    await backend.write([0x1b, 0x40])
    await backend.getStatus()

    const [request] = port.requests
    assert.equal(request.url, 'http://192.168.0.50:9100/')
    assert.equal(request.init.method, 'POST')
    assert.equal(request.init.mode, 'no-cors')
    assert.equal(request.init.targetAddressSpace, 'local')
    assert.equal(request.init.credentials, 'omit')
    assert.equal(request.init.referrerPolicy, 'no-referrer')
    assert.equal(request.init.headers, undefined)
    assert.deepEqual(Array.from(request.init.body), [0, 0, 0, 0, 0, 0, 0, 0, 0x1b, 0x40])
    await sleep(150)
    assert.ok(request.abortedAt, 'the connection is closed after the hold time')
})

test('WebNetworkBackend keeps the connection open for the estimated print time', async () => {
    const port = createSilentPort()
    const backend = new WebNetworkBackend({
        host: '192.168.0.50',
        fetch: port.fetch,
        acceptMs: 20,
        holdBaseMs: 40,
        holdPerLineMs: 2,
        holdPerPageMs: 30
    })
    for (let line = 0; line < 50; line += 1) {
        await backend.write([0x47, 0x01, 0x00, 0xff])
    }
    await backend.write([0x0c])
    await backend.write([0x1a])
    await backend.getStatus()

    const [request] = port.requests
    await sleep(120)
    assert.equal(request.abortedAt, null, 'still open before 40 + 50 * 2 + 2 * 30 = 200 ms')
    await sleep(160)
    assert.ok(request.abortedAt - request.startedAt >= 190)
})

test('WebNetworkBackend sends the next job only after the previous connection was closed', async () => {
    const port = createSilentPort()
    const options = { host: '192.168.0.51', fetch: port.fetch, ...FAST_TIMING }
    const first = new WebNetworkBackend(options)
    const second = new WebNetworkBackend(options)
    await first.write([0x1a])
    await second.write([0x1a])

    await first.getStatus()
    const secondDone = second.getStatus()
    await sleep(30)
    assert.equal(port.requests.length, 1, 'the printer serves one connection at a time')
    await secondDone

    assert.equal(port.requests.length, 2)
    assert.ok(port.requests[0].abortedAt <= port.requests[1].startedAt)

    // Another printer is not held up.
    const other = new WebNetworkBackend({ ...options, host: '192.168.0.52' })
    await other.write([0x1a])
    await other.getStatus()
    assert.equal(port.requests.length, 3)
    await sleep(150)
})

test('WebNetworkBackend reports a request that fails before the printer took it', async () => {
    const failing = async () => {
        throw new TypeError('Failed to fetch')
    }
    const backend = new WebNetworkBackend({ host: '192.168.0.53', fetch: failing, ...FAST_TIMING })
    await backend.write([0x1a])
    await assert.rejects(backend.getStatus(), (error) => error instanceof WebNetworkError && error.code === 'PRINTER_UNREACHABLE')

    // The failed job must not block the next one.
    const port = createSilentPort()
    const retry = new WebNetworkBackend({ host: '192.168.0.53', fetch: port.fetch, ...FAST_TIMING })
    await retry.write([0x1a])
    await retry.getStatus()
    assert.equal(port.requests.length, 1)
    await sleep(150)
})

test('WebNetworkBackend refuses a target that answers like a web server', async () => {
    const answering = async () => ({ type: 'opaque', status: 0 })
    const backend = new WebNetworkBackend({ host: '192.168.0.54', fetch: answering, ...FAST_TIMING })
    await backend.write([0x1a])
    await assert.rejects(backend.getStatus(), { code: 'UNEXPECTED_RESPONSE' })
})

test('WebNetworkBackend reports a connection that is lost after the job was handed over', async () => {
    let failRequest
    const dropping = () =>
        new Promise((_resolve, reject) => {
            failRequest = () => reject(new TypeError('Failed to fetch'))
        })
    const errors = []
    const backend = new WebNetworkBackend({
        host: '192.168.0.55',
        fetch: dropping,
        onDeliveryError: (error) => errors.push(error),
        ...FAST_TIMING
    })
    await backend.write([0x1a])
    await backend.getStatus()
    assert.deepEqual(errors, [])

    failRequest()
    await sleep(20)
    assert.equal(errors.length, 1)
    assert.equal(errors[0].code, 'CONNECTION_LOST')
})

test('WebNetworkBackend explains a blocked request on a public page with the denied permission', async () => {
    const methods = []
    const blockedByBrowser = async (_url, init) => {
        methods.push(init.method || 'GET')
        throw new TypeError('Failed to fetch')
    }
    const backend = new WebNetworkBackend({
        host: '192.168.0.56',
        fetch: blockedByBrowser,
        permissions: createPermissions('denied'),
        location: { hostname: 'www.example.com' },
        ...FAST_TIMING
    })
    await backend.write([0x1a])

    await assert.rejects(backend.getStatus(), { code: 'ACCESS_BLOCKED' })
    assert.deepEqual(methods, ['POST'], 'the browser decides: the request is made, no extra probe')
})

test('WebNetworkBackend prints from a local page even when the browser reports the permission as denied', async () => {
    // Embedded browsers answer "denied" for every permission, yet a local page may reach the local network.
    const port = createSilentPort()
    const permissions = createPermissions('denied')
    const backend = new WebNetworkBackend({
        host: '192.168.0.56',
        fetch: port.fetch,
        permissions,
        location: { hostname: 'localhost' },
        ...FAST_TIMING
    })
    await backend.write([0x1a])
    await backend.getStatus()
    assert.equal(port.requests.length, 1)
    await sleep(150)

    const failing = new WebNetworkBackend({
        host: '192.168.0.56',
        fetch: async () => {
            throw new TypeError('Failed to fetch')
        },
        permissions,
        location: { hostname: 'localhost' },
        ...FAST_TIMING
    })
    await failing.write([0x1a])
    await assert.rejects(failing.getStatus(), { code: 'PRINTER_UNREACHABLE' })
})

test('WebNetworkBackend lets the browser ask for access before it sends a job from a public page', async () => {
    const calls = []
    const permissions = createPermissions(['prompt', 'prompt', 'granted'])
    const fetchStub = (url, init) => {
        calls.push({ url: String(url), method: init.method || 'GET' })
        if (!init.method) {
            return Promise.resolve({ type: 'opaque' })
        }
        return new Promise((_resolve, reject) =>
            init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
        )
    }
    const backend = new WebNetworkBackend({
        host: '192.168.0.57',
        fetch: fetchStub,
        permissions,
        location: { hostname: 'www.example.com' },
        ...FAST_TIMING
    })
    await backend.write([0x1a])
    await backend.getStatus()

    assert.deepEqual(calls, [
        { url: 'http://192.168.0.57/', method: 'GET' },
        { url: 'http://192.168.0.57:9100/', method: 'POST' }
    ])
    await sleep(150)

    // A denied prompt stops the job before anything reaches the print port.
    const deniedCalls = []
    const denied = new WebNetworkBackend({
        host: '192.168.0.57',
        fetch: async (url, init) => {
            deniedCalls.push(init.method || 'GET')
            throw new TypeError('Failed to fetch')
        },
        permissions: createPermissions(['prompt', 'prompt', 'denied']),
        location: { hostname: 'www.example.com' },
        ...FAST_TIMING
    })
    await denied.write([0x1a])
    await assert.rejects(denied.getStatus(), { code: 'ACCESS_BLOCKED' })
    assert.deepEqual(deniedCalls, ['GET'])
})

test('WebNetworkBackend does not send a job while the access question is still open', async () => {
    const calls = []
    const unanswered = new WebNetworkBackend({
        host: '192.168.0.60',
        fetch: async (_url, init) => {
            calls.push(init.method || 'GET')
            throw new TypeError('Failed to fetch')
        },
        permissions: createPermissions('prompt'),
        location: { hostname: 'www.example.com' },
        ...FAST_TIMING
    })
    await unanswered.write([0x1a])
    await assert.rejects(unanswered.getStatus(), { code: 'PRINTER_UNREACHABLE' })
    assert.deepEqual(calls, ['GET'], 'a job behind an open prompt would be reported as sent and then cut off')

    // A browser that knows the permission but lets the request pass without asking: go on and print.
    const port = createSilentPort()
    const passing = new WebNetworkBackend({
        host: '192.168.0.60',
        fetch: (url, init) => (init.method ? port.fetch(url, init) : Promise.resolve({ type: 'opaque' })),
        permissions: createPermissions('prompt'),
        location: { hostname: 'www.example.com' },
        ...FAST_TIMING
    })
    await passing.write([0x1a])
    await passing.getStatus()
    assert.equal(port.requests.length, 1)
    await sleep(150)
})

test('WebNetworkBackend skips the access request on local pages', async () => {
    for (const hostname of ['localhost', 'app.localhost', '127.0.0.1', '192.168.0.10', 'labels.local', '']) {
        const port = createSilentPort()
        const backend = new WebNetworkBackend({
            host: '192.168.0.58',
            fetch: port.fetch,
            permissions: createPermissions('prompt'),
            location: { hostname },
            ...FAST_TIMING
        })
        await backend.write([0x1a])
        await backend.getStatus()
        assert.deepEqual(
            port.requests.map((request) => request.init.method),
            ['POST'],
            hostname
        )
        await sleep(130)
    }
})

test('WebNetworkBackend.probe tells whether a device answers and whether the browser blocks access', async () => {
    const publicPage = { hostname: 'www.example.com' }
    const failingFetch = async () => {
        throw new TypeError('Failed to fetch')
    }

    const reachable = await WebNetworkBackend.probe({
        host: '192.168.0.59',
        fetch: async () => ({ type: 'opaque' }),
        permissions: createPermissions('granted'),
        location: publicPage
    })
    assert.deepEqual(reachable, { reachable: true, permission: 'granted', blocked: false })

    const unreachable = await WebNetworkBackend.probe({
        host: '192.168.0.59',
        fetch: failingFetch,
        permissions: null,
        location: publicPage
    })
    assert.deepEqual(unreachable, { reachable: false, permission: 'unsupported', blocked: false })

    const blocked = await WebNetworkBackend.probe({
        host: '192.168.0.59',
        fetch: failingFetch,
        permissions: createPermissions('denied'),
        location: publicPage
    })
    assert.deepEqual(blocked, { reachable: false, permission: 'denied', blocked: true })

    // On a local page a "denied" report says nothing: the request passes or fails on its own.
    const localPage = { hostname: 'localhost' }
    const localReachable = await WebNetworkBackend.probe({
        host: '192.168.0.59',
        fetch: async () => ({ type: 'opaque' }),
        permissions: createPermissions('denied'),
        location: localPage
    })
    assert.deepEqual(localReachable, { reachable: true, permission: 'denied', blocked: false })
    const localUnreachable = await WebNetworkBackend.probe({
        host: '192.168.0.59',
        fetch: failingFetch,
        permissions: createPermissions('denied'),
        location: localPage
    })
    assert.deepEqual(localUnreachable, { reachable: false, permission: 'denied', blocked: false })

    const port = createSilentPort()
    const startedAt = Date.now()
    const silent = await WebNetworkBackend.probe({ host: '192.168.0.59', fetch: port.fetch, permissions: null, timeoutMs: 50 })
    assert.equal(silent.reachable, false)
    assert.ok(Date.now() - startedAt < 1000)
    assert.equal(port.requests[0].url, 'http://192.168.0.59/')
    assert.equal(port.requests[0].init.mode, 'no-cors')
})

test('WebNetworkBackend.queryPermission falls back across permission names', async () => {
    const legacy = {
        async query({ name }) {
            if (name !== 'local-network-access') {
                throw new TypeError('unknown')
            }
            return { state: 'granted' }
        }
    }
    assert.equal(await WebNetworkBackend.queryPermission(legacy), 'granted')
    assert.equal(await WebNetworkBackend.queryPermission({ query: async () => Promise.reject(new TypeError('unknown')) }), 'unsupported')
    assert.equal(await WebNetworkBackend.queryPermission(null), 'unsupported')
})

test('printers skip status checks when the transport reports no status', async () => {
    const writes = []
    const printer = new E550W({ write: async (data) => writes.push(Uint8Array.from(data)), getStatus: async () => null })
    await printer.print(makeRasterJob(Media.W12))
    assert.deepEqual(Array.from(writes.at(-1)), [0x1a])
})

test('printer classes tell whether the model has a network interface', () => {
    assert.deepEqual(
        [P700, P750W, E500, E550W, H500].map((PrinterClass) => PrinterClass.hasNetworkInterface),
        [false, true, false, true, false]
    )
    // Subclasses made by applications keep the answer of their model.
    assert.equal(class extends E550W {}.hasNetworkInterface, true)
})

test('a network job tells the printer which tape it expects, so the printer can refuse another one', async () => {
    const writes = []
    const printer = new E550W({ write: async (data) => writes.push(Array.from(data)), getStatus: async () => null })
    await printer.print(makeRasterJob(Media.W12))

    const information = writes.find((bytes) => bytes[0] === 0x1b && bytes[1] === 0x69 && bytes[2] === 0x7a)
    // Flags: media type valid (0x02), media width valid (0x04), recovery on (0x80).
    assert.equal(information[3], 0x86)
    assert.equal(information[4], Media.W12.mediaType)
    assert.equal(information[5], 12)
})
