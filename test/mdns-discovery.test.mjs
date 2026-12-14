// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test'
import assert from 'node:assert/strict'

import { DnsCodec, DnsRecordType, MdnsPrinterDiscovery, PrinterServiceTypes } from '../src/node/index.mjs'
import { NetworkPrinterEmulator } from '../src/node/testing/NetworkPrinterEmulator.mjs'

function hex(bytes) {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(' ')
}

async function withEmulator(options, run) {
    const emulator = await new NetworkPrinterEmulator(options).start()
    try {
        return await run(emulator)
    } finally {
        await emulator.stop()
    }
}

test('DnsCodec encodes a service query that asks for a direct answer', () => {
    const query = DnsCodec.encodeQuery([{ name: '_printer._tcp.local', type: DnsRecordType.PTR }])

    assert.equal(
        hex(query),
        '00 00 00 00 00 01 00 00 00 00 00 00 08 5f 70 72 69 6e 74 65 72 04 5f 74 63 70 05 6c 6f 63 61 6c 00 00 0c 80 01'
    )
    assert.throws(() => DnsCodec.encodeName(`${'a'.repeat(64)}.local`), /longer than 63 bytes/)
})

test('DnsCodec round-trips pointer, service, text and address records', () => {
    const message = DnsCodec.decodeMessage(
        DnsCodec.encodeResponse(
            [
                { name: '_pdl-datastream._tcp.local', type: DnsRecordType.PTR, data: 'Brother PT-E550W._pdl-datastream._tcp.local' },
                {
                    name: 'Brother PT-E550W._pdl-datastream._tcp.local',
                    type: DnsRecordType.SRV,
                    data: { port: 9100, target: 'BRN000000000001.local' }
                },
                {
                    name: 'Brother PT-E550W._pdl-datastream._tcp.local',
                    type: DnsRecordType.TXT,
                    data: { usb_MDL: 'PT-E550W', Binary: 'T', usb_mdl: 'ignored' }
                },
                { name: 'BRN000000000001.local', type: DnsRecordType.A, ttl: 30, data: '192.168.0.50' }
            ],
            { id: 0x1234 }
        )
    )

    assert.equal(message.id, 0x1234)
    assert.equal(message.isResponse, true)
    assert.deepEqual(
        message.records.map((record) => record.data),
        [
            'Brother PT-E550W._pdl-datastream._tcp.local',
            { priority: 0, weight: 0, port: 9100, target: 'BRN000000000001.local' },
            // Keys are case-insensitive and the first occurrence wins.
            { usb_mdl: 'PT-E550W', binary: 'T' },
            '192.168.0.50'
        ]
    )
    assert.equal(message.records[3].ttl, 30)
    assert.equal(message.records[3].cacheFlush, true)
})

test('DnsCodec follows compression pointers and rejects loops and truncated messages', () => {
    // One answer whose name points back to the question name at offset 12.
    const compressed = Uint8Array.from([
        0, 0, 0x84, 0, 0, 1, 0, 1, 0, 0, 0, 0, 4, 0x68, 0x6f, 0x73, 0x74, 5, 0x6c, 0x6f, 0x63, 0x61, 0x6c, 0, 0, 1, 0, 1, 0xc0, 12, 0, 1, 0,
        1, 0, 0, 0, 120, 0, 4, 10, 0, 0, 7
    ])
    const message = DnsCodec.decodeMessage(compressed)

    assert.deepEqual(message.questions, [{ name: 'host.local', type: DnsRecordType.A }])
    assert.equal(message.records[0].name, 'host.local')
    assert.equal(message.records[0].data, '10.0.0.7')

    const loop = Uint8Array.from([0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 12, 0, 1, 0, 1])
    assert.throws(() => DnsCodec.decodeMessage(loop), /too many compression pointers/)
    assert.throws(() => DnsCodec.decodeMessage(compressed.subarray(0, 40)), /truncated/)
    assert.throws(() => DnsCodec.decodeMessage(new Uint8Array(4)), /shorter than its header/)
})

test('MdnsPrinterDiscovery finds a printer with its print services', async () => {
    await withEmulator({}, async (emulator) => {
        const printers = await new MdnsPrinterDiscovery().discover({ addresses: [emulator.host], port: emulator.mdnsPort, windowMs: 200 })

        assert.equal(printers.length, 1)
        assert.deepEqual(
            { ...printers[0], services: printers[0].services.map((service) => [service.type, service.port]) },
            {
                name: 'Brother PT-E550W',
                model: 'PT-E550W',
                modelId: 'E550W',
                supported: true,
                host: emulator.host,
                hostName: 'BRW000000000001.local',
                port: emulator.rawPort,
                adminUrl: 'http://BRW000000000001.local./',
                services: [
                    [PrinterServiceTypes.RAW, emulator.rawPort],
                    [PrinterServiceTypes.LPD, 515]
                ]
            }
        )
        assert.equal(printers[0].services[1].txt.rp, 'BINARY_P1')
    })
})

test('MdnsPrinterDiscovery asks again for records a printer left out of its first answer', async () => {
    await withEmulator({ mdnsFullAnswers: false }, async (emulator) => {
        const discovery = new MdnsPrinterDiscovery()
        const target = { addresses: [emulator.host], port: emulator.mdnsPort, windowMs: 200 }

        // A single round only learns that the service exists, not where it is.
        assert.deepEqual(await discovery.discover({ ...target, repeats: 1 }), [])

        const printers = await discovery.discover({ ...target, repeats: 2, serviceTypes: [PrinterServiceTypes.RAW] })
        assert.equal(printers.length, 1)
        assert.equal(printers[0].port, emulator.rawPort)
        assert.equal(printers[0].model, 'PT-E550W')
        // Without an address record the sender of the answer is taken as the printer.
        assert.equal(printers[0].host, emulator.host)
    })
})

test('MdnsPrinterDiscovery skips other vendors unless asked for all printers', async () => {
    await withEmulator({ name: 'Example LaserJet 400' }, async (emulator) => {
        const discovery = new MdnsPrinterDiscovery()
        const target = { addresses: [emulator.host], port: emulator.mdnsPort, windowMs: 150 }

        assert.deepEqual(await discovery.discover(target), [])

        const [other] = await discovery.discover({ ...target, brotherOnly: false })
        assert.equal(other.name, 'Example LaserJet 400')
        assert.equal(other.model, 'LaserJet 400')
        assert.equal(other.supported, false)
    })
})

test('MdnsPrinterDiscovery.collectPrinters merges the services of one host and flags unsupported models', () => {
    const instance = (type) => `Brother PT-P950NW.${type}.local`
    const records = [PrinterServiceTypes.RAW, PrinterServiceTypes.LPD, PrinterServiceTypes.HTTP].flatMap((type, index) => [
        { name: `${type}.local`, type: DnsRecordType.PTR, data: instance(type) },
        { name: instance(type), type: DnsRecordType.SRV, data: { port: [9100, 515, 80][index], target: 'BRN000000000002.local' } },
        { name: instance(type), type: DnsRecordType.TXT, data: index === 2 ? {} : { ty: 'Brother PT-P950NW' } }
    ])
    records.push({ name: 'brn000000000002.LOCAL', type: DnsRecordType.A, data: '192.168.0.51' })
    const printers = MdnsPrinterDiscovery.collectPrinters(records)

    assert.equal(printers.length, 1)
    assert.equal(printers[0].host, '192.168.0.51')
    assert.equal(printers[0].model, 'PT-P950NW')
    assert.equal(printers[0].modelId, null)
    assert.equal(printers[0].supported, false)
    assert.deepEqual(
        printers[0].services.map((service) => service.type),
        [PrinterServiceTypes.RAW, PrinterServiceTypes.LPD, PrinterServiceTypes.HTTP]
    )
})

test('MdnsPrinterDiscovery.resolveLocalAddresses lists external IPv4 addresses', () => {
    const addresses = MdnsPrinterDiscovery.resolveLocalAddresses({
        lo0: [{ family: 'IPv4', internal: true, address: '127.0.0.1' }],
        en0: [
            { family: 'IPv6', internal: false, address: 'fe80::1' },
            { family: 'IPv4', internal: false, address: '192.168.0.20' }
        ],
        en1: [{ family: 4, internal: false, address: '10.20.30.40' }]
    })

    assert.deepEqual(addresses, ['192.168.0.20', '10.20.30.40'])
})
