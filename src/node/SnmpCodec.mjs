// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

const TAG_INTEGER = 0x02
const TAG_OCTET_STRING = 0x04
const TAG_NULL = 0x05
const TAG_OBJECT_IDENTIFIER = 0x06
const TAG_SEQUENCE = 0x30
const TAG_IP_ADDRESS = 0x40
const TAG_COUNTER32 = 0x41
const TAG_GAUGE32 = 0x42
const TAG_TIME_TICKS = 0x43
const TAG_OPAQUE = 0x44
const TAG_COUNTER64 = 0x46
const TAG_NO_SUCH_OBJECT = 0x80
const TAG_NO_SUCH_INSTANCE = 0x81
const TAG_END_OF_MIB_VIEW = 0x82

// Value types that encode as unsigned integers; all of them decode to the type `unsigned`.
const UNSIGNED_TAGS = Object.freeze({
    counter: TAG_COUNTER32,
    gauge: TAG_GAUGE32,
    unsigned: TAG_GAUGE32,
    'time-ticks': TAG_TIME_TICKS
})

/**
 * SNMP protocol versions as carried in the message header.
 */
export const SnmpVersion = Object.freeze({
    V1: 0,
    V2C: 1
})

/**
 * PDU tags used by the read-only subset this toolkit speaks.
 */
export const SnmpPduType = Object.freeze({
    GET_REQUEST: 0xa0,
    GET_NEXT_REQUEST: 0xa1,
    GET_RESPONSE: 0xa2
})

/**
 * SNMP error-status values relevant for GET handling.
 */
export const SnmpErrorStatus = Object.freeze({
    NO_ERROR: 0,
    TOO_BIG: 1,
    NO_SUCH_NAME: 2,
    BAD_VALUE: 3,
    READ_ONLY: 4,
    GENERAL_ERROR: 5
})

/**
 * Minimal BER codec for SNMP v1/v2c GET requests and responses.
 * It deliberately covers only what printer discovery and status reads need.
 */
export class SnmpCodec {
    /**
     * Encodes a GET request for the given object identifiers.
     * @param {{ oids: string[], requestId: number, community?: string, version?: number, pduType?: number }} options
     * @returns {Uint8Array}
     */
    static encodeGetRequest({ oids, requestId, community = 'public', version = SnmpVersion.V2C, pduType = SnmpPduType.GET_REQUEST }) {
        const varbinds = (Array.isArray(oids) ? oids : []).map((oid) => ({ oid, type: 'null', value: null }))
        return SnmpCodec.encodeMessage({ version, community, pduType, requestId, errorStatus: 0, errorIndex: 0, varbinds })
    }

    /**
     * Encodes a complete SNMP message. Responses are supported so tests and emulators can answer requests.
     * @param {{ version?: number, community?: string, pduType: number, requestId: number, errorStatus?: number, errorIndex?: number, varbinds?: Array<{ oid: string, type?: string, value?: unknown }> }} message
     * @returns {Uint8Array}
     */
    static encodeMessage({
        version = SnmpVersion.V2C,
        community = 'public',
        pduType,
        requestId,
        errorStatus = 0,
        errorIndex = 0,
        varbinds = []
    }) {
        const encodedVarbinds = varbinds.map((varbind) =>
            SnmpCodec.#encodeTlv(
                TAG_SEQUENCE,
                SnmpCodec.#concat([
                    SnmpCodec.#encodeTlv(TAG_OBJECT_IDENTIFIER, SnmpCodec.encodeOid(varbind.oid)),
                    SnmpCodec.#encodeValue(varbind)
                ])
            )
        )
        const pdu = SnmpCodec.#encodeTlv(
            pduType,
            SnmpCodec.#concat([
                SnmpCodec.#encodeInteger(requestId),
                SnmpCodec.#encodeInteger(errorStatus),
                SnmpCodec.#encodeInteger(errorIndex),
                SnmpCodec.#encodeTlv(TAG_SEQUENCE, SnmpCodec.#concat(encodedVarbinds))
            ])
        )
        return SnmpCodec.#encodeTlv(
            TAG_SEQUENCE,
            SnmpCodec.#concat([
                SnmpCodec.#encodeInteger(version),
                SnmpCodec.#encodeTlv(TAG_OCTET_STRING, new TextEncoder().encode(String(community))),
                pdu
            ])
        )
    }

    /**
     * Decodes an SNMP message into a plain object.
     * @param {Uint8Array} bytes
     * @returns {{ version: number, community: string, pduType: number, requestId: number, errorStatus: number, errorIndex: number, varbinds: Array<{ oid: string, type: string, value: unknown }> }}
     */
    static decodeMessage(bytes) {
        const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
        const message = SnmpCodec.#readTlv(data, 0)
        if (message.tag !== TAG_SEQUENCE) {
            throw new Error('Invalid SNMP message: missing outer sequence')
        }
        const header = SnmpCodec.#readChildren(message.value)
        if (header.length < 3) {
            throw new Error('Invalid SNMP message: incomplete header')
        }
        const pdu = header[2]
        const pduFields = SnmpCodec.#readChildren(pdu.value)
        if (pduFields.length < 4) {
            throw new Error('Invalid SNMP message: incomplete PDU')
        }
        const varbinds = SnmpCodec.#readChildren(pduFields[3].value).map((entry) => {
            const [oidField, valueField] = SnmpCodec.#readChildren(entry.value)
            if (!oidField || !valueField) {
                throw new Error('Invalid SNMP message: malformed variable binding')
            }
            return { oid: SnmpCodec.decodeOid(oidField.value), ...SnmpCodec.#decodeValue(valueField) }
        })
        return {
            version: SnmpCodec.#decodeInteger(header[0].value),
            community: new TextDecoder().decode(header[1].value),
            pduType: pdu.tag,
            requestId: SnmpCodec.#decodeInteger(pduFields[0].value),
            errorStatus: SnmpCodec.#decodeInteger(pduFields[1].value),
            errorIndex: SnmpCodec.#decodeInteger(pduFields[2].value),
            varbinds
        }
    }

    /**
     * Encodes a dotted object identifier into its BER content bytes.
     * @param {string} oid
     * @returns {Uint8Array}
     */
    static encodeOid(oid) {
        const arcs = String(oid || '')
            .replace(/^\./, '')
            .split('.')
            .map((part) => Number(part))
        if (arcs.length < 2 || arcs.some((arc) => !Number.isInteger(arc) || arc < 0)) {
            throw new Error(`Invalid object identifier: ${oid}`)
        }
        const bytes = [arcs[0] * 40 + arcs[1]]
        for (const arc of arcs.slice(2)) {
            // Base-128 with the continuation bit set on every byte but the last.
            const chunk = [arc & 0x7f]
            let rest = Math.floor(arc / 128)
            while (rest > 0) {
                chunk.unshift((rest & 0x7f) | 0x80)
                rest = Math.floor(rest / 128)
            }
            bytes.push(...chunk)
        }
        return Uint8Array.from(bytes)
    }

    /**
     * Decodes BER object identifier content bytes into dotted notation.
     * @param {Uint8Array} bytes
     * @returns {string}
     */
    static decodeOid(bytes) {
        if (!bytes || !bytes.length) {
            return ''
        }
        const arcs = [Math.floor(bytes[0] / 40), bytes[0] % 40]
        let current = 0
        for (const byte of bytes.subarray(1)) {
            current = current * 128 + (byte & 0x7f)
            if (!(byte & 0x80)) {
                arcs.push(current)
                current = 0
            }
        }
        return arcs.join('.')
    }

    /**
     * Encodes one variable binding value.
     * @param {{ type?: string, value?: unknown }} varbind
     * @returns {Uint8Array}
     */
    static #encodeValue({ type = 'null', value = null }) {
        if (type === 'integer') {
            return SnmpCodec.#encodeInteger(Number(value) || 0)
        }
        if (type === 'octet-string') {
            const content = typeof value === 'string' ? new TextEncoder().encode(value) : Uint8Array.from(value || [])
            return SnmpCodec.#encodeTlv(TAG_OCTET_STRING, content)
        }
        if (type === 'oid') {
            return SnmpCodec.#encodeTlv(TAG_OBJECT_IDENTIFIER, SnmpCodec.encodeOid(String(value)))
        }
        if (type === 'ip-address') {
            const octets = String(value || '0.0.0.0')
                .split('.')
                .map((octet) => Number(octet) & 0xff)
            return SnmpCodec.#encodeTlv(TAG_IP_ADDRESS, Uint8Array.from(octets))
        }
        if (UNSIGNED_TAGS[type]) {
            return SnmpCodec.#encodeTlv(UNSIGNED_TAGS[type], SnmpCodec.#encodeUnsigned(value))
        }
        if (type === 'no-such-object') {
            return SnmpCodec.#encodeTlv(TAG_NO_SUCH_OBJECT, new Uint8Array(0))
        }
        if (type === 'no-such-instance') {
            return SnmpCodec.#encodeTlv(TAG_NO_SUCH_INSTANCE, new Uint8Array(0))
        }
        if (type === 'end-of-mib-view') {
            return SnmpCodec.#encodeTlv(TAG_END_OF_MIB_VIEW, new Uint8Array(0))
        }
        return SnmpCodec.#encodeTlv(TAG_NULL, new Uint8Array(0))
    }

    /**
     * Decodes one variable binding value.
     * @param {{ tag: number, value: Uint8Array }} field
     * @returns {{ type: string, value: unknown }}
     */
    static #decodeValue(field) {
        switch (field.tag) {
            case TAG_INTEGER:
                return { type: 'integer', value: SnmpCodec.#decodeInteger(field.value) }
            case TAG_OCTET_STRING:
                return { type: 'octet-string', value: field.value.slice() }
            case TAG_OBJECT_IDENTIFIER:
                return { type: 'oid', value: SnmpCodec.decodeOid(field.value) }
            case TAG_NULL:
                return { type: 'null', value: null }
            case TAG_IP_ADDRESS:
                return { type: 'ip-address', value: Array.from(field.value).join('.') }
            case TAG_COUNTER32:
            case TAG_GAUGE32:
            case TAG_TIME_TICKS:
            case TAG_COUNTER64:
                return { type: 'unsigned', value: SnmpCodec.#decodeUnsigned(field.value) }
            case TAG_OPAQUE:
                return { type: 'opaque', value: field.value.slice() }
            case TAG_NO_SUCH_OBJECT:
                return { type: 'no-such-object', value: null }
            case TAG_NO_SUCH_INSTANCE:
                return { type: 'no-such-instance', value: null }
            case TAG_END_OF_MIB_VIEW:
                return { type: 'end-of-mib-view', value: null }
            default:
                return { type: 'unknown', value: field.value.slice() }
        }
    }

    /**
     * Encodes a signed integer in the shortest two's complement form.
     * @param {number} value
     * @returns {Uint8Array}
     */
    static #encodeInteger(value) {
        let rest = BigInt(Math.trunc(Number(value) || 0))
        const bytes = []
        while (true) {
            const byte = Number(rest & 0xffn)
            bytes.unshift(byte)
            rest >>= 8n
            // Stop once the remaining bits are pure sign extension of the top byte.
            if ((rest === 0n && !(byte & 0x80)) || (rest === -1n && byte & 0x80)) {
                break
            }
        }
        return SnmpCodec.#encodeTlv(TAG_INTEGER, Uint8Array.from(bytes))
    }

    /**
     * Encodes an unsigned integer (counters, gauges, time ticks) with a leading zero where the top bit is set.
     * @param {unknown} value
     * @returns {Uint8Array}
     */
    static #encodeUnsigned(value) {
        let rest = BigInt(Math.max(0, Math.trunc(Number(value) || 0)))
        const bytes = []
        do {
            bytes.unshift(Number(rest & 0xffn))
            rest >>= 8n
        } while (rest > 0n)
        if (bytes[0] & 0x80) {
            bytes.unshift(0)
        }
        return Uint8Array.from(bytes)
    }

    /**
     * Decodes a two's complement integer.
     * @param {Uint8Array} bytes
     * @returns {number}
     */
    static #decodeInteger(bytes) {
        if (!bytes.length) {
            return 0
        }
        let value = bytes[0] & 0x80 ? -1n : 0n
        for (const byte of bytes) {
            value = (value << 8n) | BigInt(byte)
        }
        return Number(value)
    }

    /**
     * Decodes an unsigned integer (counters, gauges, time ticks).
     * @param {Uint8Array} bytes
     * @returns {number}
     */
    static #decodeUnsigned(bytes) {
        let value = 0n
        for (const byte of bytes) {
            value = (value << 8n) | BigInt(byte)
        }
        return Number(value)
    }

    /**
     * Wraps content bytes into a tag-length-value triple.
     * @param {number} tag
     * @param {Uint8Array} content
     * @returns {Uint8Array}
     */
    static #encodeTlv(tag, content) {
        const length = content.length
        let header
        if (length < 0x80) {
            header = [tag, length]
        } else if (length <= 0xff) {
            header = [tag, 0x81, length]
        } else {
            header = [tag, 0x82, (length >> 8) & 0xff, length & 0xff]
        }
        const out = new Uint8Array(header.length + length)
        out.set(header, 0)
        out.set(content, header.length)
        return out
    }

    /**
     * Reads one tag-length-value triple at the given offset.
     * @param {Uint8Array} data
     * @param {number} offset
     * @returns {{ tag: number, value: Uint8Array, end: number }}
     */
    static #readTlv(data, offset) {
        if (offset + 2 > data.length) {
            throw new Error('Invalid SNMP message: truncated field')
        }
        const tag = data[offset]
        let length = data[offset + 1]
        let cursor = offset + 2
        if (length & 0x80) {
            const lengthBytes = length & 0x7f
            if (lengthBytes === 0 || lengthBytes > 4 || cursor + lengthBytes > data.length) {
                throw new Error('Invalid SNMP message: unsupported length encoding')
            }
            length = 0
            for (let index = 0; index < lengthBytes; index += 1) {
                length = length * 256 + data[cursor + index]
            }
            cursor += lengthBytes
        }
        const end = cursor + length
        if (end > data.length) {
            throw new Error('Invalid SNMP message: field exceeds message size')
        }
        return { tag, value: data.subarray(cursor, end), end }
    }

    /**
     * Splits constructed content into its child fields.
     * @param {Uint8Array} content
     * @returns {Array<{ tag: number, value: Uint8Array, end: number }>}
     */
    static #readChildren(content) {
        const children = []
        let offset = 0
        while (offset < content.length) {
            const child = SnmpCodec.#readTlv(content, offset)
            children.push(child)
            offset = child.end
        }
        return children
    }

    /**
     * Concatenates byte arrays.
     * @param {Uint8Array[]} parts
     * @returns {Uint8Array}
     */
    static #concat(parts) {
        const size = parts.reduce((total, part) => total + part.length, 0)
        const out = new Uint8Array(size)
        let offset = 0
        for (const part of parts) {
            out.set(part, offset)
            offset += part.length
        }
        return out
    }
}
