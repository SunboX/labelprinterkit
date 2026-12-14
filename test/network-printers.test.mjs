// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test'
import assert from 'node:assert/strict'

import { E550W, Job, Media, MediaType, PrinterModelCodes, Resolution, Status, getPrinterModelId } from '../src/index.mjs'
import { NetworkPrinterDiscovery, NetworkPrinterProbe, SnmpClient, TcpBackend } from '../src/node/index.mjs'
import { NetworkPrinterEmulator } from '../src/node/testing/NetworkPrinterEmulator.mjs'

async function withEmulator(options, run) {
    const emulator = await new NetworkPrinterEmulator(options).start()
    try {
        return await run(emulator, new SnmpClient({ port: emulator.snmpPort, timeoutMs: 500 }))
    } finally {
        await emulator.stop()
    }
}

function makeRasterJob(media = Media.W18) {
    const lines = Array.from({ length: Resolution.LOW.minLength }, (_value, index) =>
        Uint8Array.from({ length: Math.ceil(media.printArea / 8) }, (_byte, column) => (index + column) & 0xff)
    )
    const job = new Job(media, { resolution: Resolution.LOW })
    job.addPage({ width: media.printArea, resolution: Resolution.LOW, length: lines.length, lines: () => lines.map((line) => line.slice()) })
    return job
}

class RecordingBackend {
    constructor(statusBytes) {
        this.statusBytes = statusBytes
        this.writes = []
    }

    async write(data) {
        this.writes.push(Uint8Array.from(data))
    }

    async getStatus() {
        return new Status(this.statusBytes)
    }
}

test('getPrinterModelId maps status model codes to printer class ids', () => {
    assert.equal(getPrinterModelId(PrinterModelCodes.E550W), 'E550W')
    assert.equal(getPrinterModelId(0x68), 'P750W')
    assert.equal(getPrinterModelId(0x01), null)
})

test('Status keeps the raw block and summarizes it for transport', () => {
    const block = new NetworkPrinterEmulator({ mediaWidth: 12, errorHigh: 0x10 }).buildStatusBlock()
    const summary = new Status(block).toSummary()

    assert.deepEqual(summary.bytes, Array.from(block))
    assert.equal(summary.ready, false)
    assert.deepEqual(summary.errors, ['COVER_OPEN'])
    assert.equal(summary.modelId, 'E550W')
    assert.equal(summary.media.mediaId, 'W12')
    assert.equal(summary.tapeColorName, 'WHITE')
    assert.equal(summary.textColorName, 'BLACK')
    assert.equal(summary.statusTypeName, 'STATUS_REPLY')
    assert.deepEqual(new Status(summary.bytes).toSummary(), summary)
})

test('NetworkPrinterProbe reads identity, firmware and status of a label printer', async () => {
    await withEmulator({}, async (emulator, snmpClient) => {
        const probe = new NetworkPrinterProbe({ snmpClient })
        const printer = await probe.inspect(emulator.host, { port: emulator.rawPort })

        assert.equal(printer.name, 'Brother PT-E550W')
        assert.equal(printer.model, 'PT-E550W')
        assert.equal(printer.modelId, 'E550W')
        assert.equal(printer.supported, true)
        assert.equal(printer.serialNumber, 'E0Z000001')
        assert.equal(printer.nodeName, 'BRW000000000001')
        assert.equal(printer.macAddress, '02:00:00:00:00:01')
        assert.equal(printer.port, emulator.rawPort)
        assert.equal(printer.firmwareVersion, '1.32')
        assert.deepEqual(printer.firmware, [
            { name: 'FP-BOOT', id: 'BOOT', version: '1.00', raw: 'V0100ALL_USA' },
            { name: 'FP-MAIN', id: 'MAIN', version: '1.32', raw: 'V0132ALL_USA' }
        ])
        assert.equal(printer.status.media.mediaId, 'W18')
        assert.equal(printer.status.ready, true)
    })
})

test('NetworkPrinterProbe reads the firmware list in order even when requested concurrently', async () => {
    await withEmulator({}, async (emulator, snmpClient) => {
        const probe = new NetworkPrinterProbe({ snmpClient })
        const [first, second] = await Promise.all([probe.readFirmware(emulator.host), probe.readFirmware(emulator.host)])

        assert.deepEqual(
            first.map((entry) => entry.id),
            ['BOOT', 'MAIN']
        )
        assert.deepEqual(second, first)
    })
})

test('NetworkPrinterProbe ignores devices without a label printer status block', async () => {
    await withEmulator({ labelPrinter: false, name: 'Brother HL-L2350DW' }, async (emulator, snmpClient) => {
        const probe = new NetworkPrinterProbe({ snmpClient })

        assert.equal(await probe.inspect(emulator.host), null)
        await assert.rejects(probe.readStatusBytes(emulator.host), /did not return a status block/)
    })
})

test('NetworkPrinterProbe flags label printers the toolkit has no printer class for', async () => {
    await withEmulator({ name: 'Brother PT-P950NW', modelCode: 0x70 }, async (emulator, snmpClient) => {
        const printer = await new NetworkPrinterProbe({ snmpClient }).inspect(emulator.host)

        assert.equal(printer.model, 'PT-P950NW')
        assert.equal(printer.modelId, null)
        assert.equal(printer.supported, false)
    })
})

test('NetworkPrinterProbe.parseFirmwareEntry rejects blocks that are not firmware entries', () => {
    assert.equal(NetworkPrinterProbe.parseFirmwareEntry(new Uint8Array(128)), null)
    assert.equal(NetworkPrinterProbe.parseFirmwareEntry(new Uint8Array(8)), null)
    assert.equal(NetworkPrinterProbe.parseFirmwareEntry(null), null)
})

test('NetworkPrinterDiscovery derives directed broadcast addresses from external IPv4 interfaces', () => {
    const addresses = NetworkPrinterDiscovery.resolveBroadcastAddresses({
        lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1', netmask: '255.0.0.0' }],
        en0: [
            { family: 'IPv6', internal: false, address: 'fe80::1', netmask: 'ffff:ffff:ffff:ffff::' },
            { family: 'IPv4', internal: false, address: '192.168.0.20', netmask: '255.255.255.0' }
        ],
        en1: [{ family: 4, internal: false, address: '10.20.30.40', netmask: '255.255.252.0' }],
        en2: [{ family: 'IPv4', internal: false, address: '192.168.0.7', netmask: '255.255.255.0' }]
    })

    assert.deepEqual(addresses, ['192.168.0.255', '10.20.31.255'])
})

test('NetworkPrinterDiscovery finds Brother label printers and skips other devices', async () => {
    await withEmulator({}, async (emulator, snmpClient) => {
        const discovery = new NetworkPrinterDiscovery({ snmpClient })
        const printers = await discovery.discover({ addresses: [emulator.host], windowMs: 150 })

        assert.equal(printers.length, 1)
        assert.equal(printers[0].host, emulator.host)
        assert.equal(printers[0].modelId, 'E550W')
    })
    await withEmulator({ enterpriseOid: '1.3.6.1.4.1.674.10898.2.100' }, async (emulator, snmpClient) => {
        const discovery = new NetworkPrinterDiscovery({ snmpClient })

        assert.deepEqual(await discovery.discover({ addresses: [emulator.host], windowMs: 150 }), [])
    })
})

test('TcpBackend sends the same byte stream a direct connection would receive', async () => {
    await withEmulator({}, async (emulator, snmpClient) => {
        const probe = new NetworkPrinterProbe({ snmpClient })
        const backend = new TcpBackend({ host: emulator.host, port: emulator.rawPort, probe })
        const reference = new RecordingBackend(emulator.buildStatusBlock())

        await new E550W(reference).print(makeRasterJob())
        await new E550W(backend).print(makeRasterJob())

        assert.equal(backend.pendingByteLength, 0)
        assert.equal(emulator.receivedJobs.length, 1)
        assert.deepEqual(emulator.receivedJobs[0], Uint8Array.from(reference.writes.flatMap((chunk) => Array.from(chunk))))
    })
})

test('TcpBackend reports loaded media mismatches before sending anything', async () => {
    await withEmulator({ mediaWidth: 12, mediaType: MediaType.LAMINATED_TAPE }, async (emulator, snmpClient) => {
        const backend = new TcpBackend({ host: emulator.host, port: emulator.rawPort, probe: new NetworkPrinterProbe({ snmpClient }) })

        await assert.rejects(new E550W(backend).print(makeRasterJob(Media.W18)), /printer has 12mm tape, but this job expects 18mm tape/)
        assert.equal(emulator.receivedJobs.length, 0)
    })
})

test('TcpBackend resolves a print only after the printer left the printing phase', async () => {
    await withEmulator({ printDurationMs: 250 }, async (emulator, snmpClient) => {
        const probe = new NetworkPrinterProbe({ snmpClient })
        const backend = new TcpBackend({ host: emulator.host, port: emulator.rawPort, probe, pollIntervalMs: 20 })
        const startedAt = Date.now()

        await new E550W(backend).print(makeRasterJob())

        assert.ok(Date.now() - startedAt >= 250, 'print() must not resolve while the printer still prints')
        assert.equal((await probe.readStatus(emulator.host)).printing, false)
    })
})

test('TcpBackend reports errors that occur while the job prints', async () => {
    await withEmulator({ printDurationMs: 5000 }, async (emulator, snmpClient) => {
        const probe = new NetworkPrinterProbe({ snmpClient })
        const backend = new TcpBackend({ host: emulator.host, port: emulator.rawPort, probe, pollIntervalMs: 20 })
        const printing = new E550W(backend).print(makeRasterJob())

        // Cutter jam (error bit 0x04) after the job has been accepted.
        setTimeout(() => emulator.setState({ errorLow: 0x04 }), 80)

        await assert.rejects(printing, /cutter jam/i)
        assert.equal(emulator.receivedJobs.length, 1)
    })
})

test('TcpBackend can skip waiting for completion', async () => {
    await withEmulator({ printDurationMs: 5000 }, async (emulator, snmpClient) => {
        const probe = new NetworkPrinterProbe({ snmpClient })
        const backend = new TcpBackend({ host: emulator.host, port: emulator.rawPort, probe, waitForCompletion: false })
        const startedAt = Date.now()

        await new E550W(backend).print(makeRasterJob())

        assert.ok(Date.now() - startedAt < 2000)
        assert.equal((await backend.getStatus()).printing, true)
    })
})

test('BufferedJobBackend.waitUntilIdle tolerates missed status reads and gives up after the timeout', async () => {
    await withEmulator({}, async (emulator) => {
        const flakyClient = new SnmpClient({ port: emulator.snmpPort, timeoutMs: 40, retries: 0 })
        const backend = new TcpBackend({ host: emulator.host, port: emulator.rawPort, probe: new NetworkPrinterProbe({ snmpClient: flakyClient }) })

        emulator.dropNextSnmpRequests(2)
        const status = await backend.waitUntilIdle({ startGraceMs: 0, pollIntervalMs: 10, timeoutMs: 2000 })
        assert.equal(status.ready(), true)

        emulator.dropNextSnmpRequests(1000)
        await assert.rejects(backend.waitUntilIdle({ startGraceMs: 0, pollIntervalMs: 10, timeoutMs: 120 }), /timed out/)
    })
})

test('TcpBackend.send fails when nothing listens on the raw port', async () => {
    const emulator = await new NetworkPrinterEmulator().start()
    const closedPort = emulator.rawPort
    await emulator.stop()

    await assert.rejects(TcpBackend.send({ host: '127.0.0.1', port: closedPort, data: new Uint8Array([1, 2, 3]), connectTimeoutMs: 500 }))
})
