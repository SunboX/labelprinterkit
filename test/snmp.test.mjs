// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import test from 'node:test'
import assert from 'node:assert/strict'

import { BrotherSnmpOids, SnmpClient, SnmpCodec, SnmpErrorStatus, SnmpPduType, SnmpVersion } from '../src/node/index.mjs'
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

test('SnmpCodec encodes a v1 GET request byte for byte', () => {
    const encoded = SnmpCodec.encodeGetRequest({ oids: ['1.3.6.1.2.1.1.1.0'], requestId: 1, version: SnmpVersion.V1 })

    assert.equal(
        hex(encoded),
        '30 26 02 01 00 04 06 70 75 62 6c 69 63 a0 19 02 01 01 02 01 00 02 01 00 30 0e 30 0c 06 08 2b 06 01 02 01 01 01 00 05 00'
    )
})

test('SnmpCodec encodes object identifier arcs above 127 in base 128', () => {
    assert.equal(hex(SnmpCodec.encodeOid('1.3.6.1.4.1.2435.3.3')), '2b 06 01 04 01 93 03 03 03')
    assert.equal(SnmpCodec.decodeOid(SnmpCodec.encodeOid(BrotherSnmpOids.STATUS_BLOCK)), BrotherSnmpOids.STATUS_BLOCK)
    assert.throws(() => SnmpCodec.encodeOid('1'), /Invalid object identifier/)
})

test('SnmpCodec round-trips responses with long values and mixed types', () => {
    const longValue = Uint8Array.from({ length: 300 }, (_value, index) => index % 251)
    const encoded = SnmpCodec.encodeMessage({
        version: SnmpVersion.V2C,
        community: 'public',
        pduType: SnmpPduType.GET_RESPONSE,
        requestId: 0x12345678,
        varbinds: [
            { oid: '1.3.6.1.2.1.1.1.0', type: 'octet-string', value: 'Brother' },
            { oid: '1.3.6.1.2.1.1.2.0', type: 'oid', value: '1.3.6.1.4.1.2435.2.3.9.1' },
            { oid: '1.3.6.1.2.1.1.7.0', type: 'integer', value: -129 },
            { oid: '1.3.6.1.2.1.1.8.0', type: 'octet-string', value: longValue },
            { oid: '1.3.6.1.2.1.1.9.0', type: 'no-such-object' }
        ]
    })
    const decoded = SnmpCodec.decodeMessage(encoded)

    assert.equal(decoded.version, SnmpVersion.V2C)
    assert.equal(decoded.community, 'public')
    assert.equal(decoded.pduType, SnmpPduType.GET_RESPONSE)
    assert.equal(decoded.requestId, 0x12345678)
    assert.equal(decoded.errorStatus, SnmpErrorStatus.NO_ERROR)
    assert.equal(new TextDecoder().decode(decoded.varbinds[0].value), 'Brother')
    assert.deepEqual(decoded.varbinds[1], { oid: '1.3.6.1.2.1.1.2.0', type: 'oid', value: '1.3.6.1.4.1.2435.2.3.9.1' })
    assert.equal(decoded.varbinds[2].value, -129)
    assert.deepEqual(decoded.varbinds[3].value, longValue)
    assert.equal(decoded.varbinds[4].type, 'no-such-object')
})

test('SnmpCodec rejects truncated messages', () => {
    const encoded = SnmpCodec.encodeGetRequest({ oids: ['1.3.6.1.2.1.1.1.0'], requestId: 7 })

    assert.throws(() => SnmpCodec.decodeMessage(encoded.subarray(0, encoded.length - 4)), /Invalid SNMP message/)
    assert.throws(() => SnmpCodec.decodeMessage(new Uint8Array([0x02, 0x01, 0x00])), /Invalid SNMP message/)
})

test('SnmpClient reads values and leaves unknown identifiers out', async () => {
    await withEmulator({}, async (emulator) => {
        const client = new SnmpClient({ port: emulator.snmpPort, timeoutMs: 500 })
        const values = await client.get(emulator.host, [BrotherSnmpOids.DEVICE_DESCR, '1.3.6.1.2.1.99.99.0'])

        assert.equal(SnmpClient.toText(values.get(BrotherSnmpOids.DEVICE_DESCR)), 'Brother PT-E550W')
        assert.equal(values.has('1.3.6.1.2.1.99.99.0'), false)
    })
})

test('SnmpClient drops identifiers an SNMPv1 agent rejects and keeps the rest', async () => {
    await withEmulator({}, async (emulator) => {
        const client = new SnmpClient({ port: emulator.snmpPort, timeoutMs: 500, version: SnmpVersion.V1 })
        const values = await client.get(emulator.host, ['1.3.6.1.2.1.99.99.0', BrotherSnmpOids.SERIAL_NUMBER])

        assert.deepEqual(Array.from(values.keys()), [BrotherSnmpOids.SERIAL_NUMBER])
        assert.equal(SnmpClient.toText(values.get(BrotherSnmpOids.SERIAL_NUMBER)), 'E0Z000001')
    })
})

test('SnmpClient retries after a lost request and fails once retries are used up', async () => {
    await withEmulator({}, async (emulator) => {
        const client = new SnmpClient({ port: emulator.snmpPort, timeoutMs: 80, retries: 1 })

        emulator.dropNextSnmpRequests(1)
        const values = await client.get(emulator.host, [BrotherSnmpOids.SYS_NAME])
        assert.equal(SnmpClient.toText(values.get(BrotherSnmpOids.SYS_NAME)), 'BRW000000000001')

        emulator.dropNextSnmpRequests(2)
        await assert.rejects(client.get(emulator.host, [BrotherSnmpOids.SYS_NAME]), /timed out/)
    })
})

test('SnmpClient broadcast collects one answer per responding address', async () => {
    await withEmulator({}, async (emulator) => {
        const client = new SnmpClient({ port: emulator.snmpPort })
        const responders = await client.broadcast([emulator.host, emulator.host], [BrotherSnmpOids.SYS_OBJECT_ID], { windowMs: 150 })

        assert.equal(responders.length, 1)
        assert.equal(responders[0].address, emulator.host)
        assert.equal(responders[0].values.get(BrotherSnmpOids.SYS_OBJECT_ID).value, '1.3.6.1.4.1.2435.2.3.9.1')
    })
})

test('SnmpClient broadcast repeats the request so a lost frame does not hide a device', async () => {
    await withEmulator({}, async (emulator) => {
        const client = new SnmpClient({ port: emulator.snmpPort })

        emulator.dropNextSnmpRequests(1)
        const once = await client.broadcast([emulator.host], [BrotherSnmpOids.SYS_OBJECT_ID], { windowMs: 150, repeats: 1 })
        assert.deepEqual(once, [])

        emulator.dropNextSnmpRequests(2)
        const repeated = await client.broadcast([emulator.host], [BrotherSnmpOids.SYS_OBJECT_ID], { windowMs: 200 })
        assert.equal(repeated.length, 1)
        assert.equal(repeated[0].address, emulator.host)
    })
})
