// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

const HEADER_LENGTH = 12
const POINTER_MASK = 0xc0
const MAX_NAME_JUMPS = 32
const CLASS_INTERNET = 1
// In a multicast DNS question the top bit of the class asks for a unicast answer.
const UNICAST_RESPONSE_BIT = 0x8000
// In a multicast DNS answer the top bit of the class marks a record that replaces cached ones.
const CACHE_FLUSH_BIT = 0x8000

/**
 * Record types this toolkit reads from DNS service discovery answers.
 */
export const DnsRecordType = Object.freeze({
    A: 1,
    PTR: 12,
    TXT: 16,
    SRV: 33
})

/**
 * Minimal DNS message codec for multicast service discovery.
 * It encodes questions and decodes the address, pointer, text and service records of an answer.
 */
export class DnsCodec {
    /**
     * Encodes a query with one question per entry.
     * @param {Array<{ name: string, type: number }>} questions
     * @param {{ id?: number, unicastResponse?: boolean }} [options={}]
     * @returns {Uint8Array}
     */
    static encodeQuery(questions, { id = 0, unicastResponse = true } = {}) {
        const parts = [
            new Uint8Array([(id >> 8) & 0xff, id & 0xff, 0, 0, (questions.length >> 8) & 0xff, questions.length & 0xff, 0, 0, 0, 0, 0, 0])
        ]
        for (const question of questions) {
            const questionClass = CLASS_INTERNET | (unicastResponse ? UNICAST_RESPONSE_BIT : 0)
            parts.push(DnsCodec.encodeName(question.name))
            parts.push(
                new Uint8Array([(question.type >> 8) & 0xff, question.type & 0xff, (questionClass >> 8) & 0xff, questionClass & 0xff])
            )
        }
        return DnsCodec.#concat(parts)
    }

    /**
     * Encodes a response without name compression. Used by emulated responders in tests.
     * @param {Array<{ name: string, type: number, ttl?: number, data: unknown }>} records
     * @param {{ id?: number }} [options={}]
     * @returns {Uint8Array}
     */
    static encodeResponse(records, { id = 0 } = {}) {
        // Flags 0x8400: response, authoritative answer.
        const parts = [
            new Uint8Array([(id >> 8) & 0xff, id & 0xff, 0x84, 0, 0, 0, (records.length >> 8) & 0xff, records.length & 0xff, 0, 0, 0, 0])
        ]
        for (const record of records) {
            const data = DnsCodec.#encodeData(record.type, record.data)
            const header = new Uint8Array(10)
            const view = new DataView(header.buffer)
            view.setUint16(0, record.type)
            view.setUint16(2, CLASS_INTERNET | CACHE_FLUSH_BIT)
            view.setUint32(4, record.ttl ?? 120)
            view.setUint16(8, data.length)
            parts.push(DnsCodec.encodeName(record.name), header, data)
        }
        return DnsCodec.#concat(parts)
    }

    /**
     * Encodes a domain name as length-prefixed labels.
     * @param {string} name
     * @returns {Uint8Array}
     */
    static encodeName(name) {
        const encoder = new TextEncoder()
        const parts = []
        for (const label of String(name || '').split('.')) {
            if (!label) continue
            const bytes = encoder.encode(label)
            if (bytes.length > 63) {
                throw new Error(`DNS label is longer than 63 bytes: ${label}`)
            }
            parts.push(new Uint8Array([bytes.length]), bytes)
        }
        parts.push(new Uint8Array([0]))
        return DnsCodec.#concat(parts)
    }

    /**
     * Decodes a DNS message. Records of other types are returned with their raw data.
     * @param {Uint8Array} bytes
     * @returns {{ id: number, isResponse: boolean, questions: Array<{ name: string, type: number }>, records: Array<{ name: string, type: number, ttl: number, cacheFlush: boolean, data: unknown }> }}
     */
    static decodeMessage(bytes) {
        const message = bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || [])
        if (message.length < HEADER_LENGTH) {
            throw new Error('DNS message is shorter than its header')
        }
        const view = new DataView(message.buffer, message.byteOffset, message.byteLength)
        const questionCount = view.getUint16(4)
        const recordCount = view.getUint16(6) + view.getUint16(8) + view.getUint16(10)
        let offset = HEADER_LENGTH

        const questions = []
        for (let index = 0; index < questionCount; index += 1) {
            const name = DnsCodec.#readName(message, offset)
            DnsCodec.#assertAvailable(message, name.next, 4)
            questions.push({ name: name.value, type: view.getUint16(name.next) })
            offset = name.next + 4
        }

        const records = []
        for (let index = 0; index < recordCount; index += 1) {
            const name = DnsCodec.#readName(message, offset)
            DnsCodec.#assertAvailable(message, name.next, 10)
            const type = view.getUint16(name.next)
            const recordClass = view.getUint16(name.next + 2)
            const ttl = view.getUint32(name.next + 4)
            const length = view.getUint16(name.next + 8)
            const start = name.next + 10
            DnsCodec.#assertAvailable(message, start, length)
            records.push({
                name: name.value,
                type,
                ttl,
                cacheFlush: Boolean(recordClass & CACHE_FLUSH_BIT),
                data: DnsCodec.#decodeData(message, view, type, start, length)
            })
            offset = start + length
        }

        return { id: view.getUint16(0), isResponse: Boolean(message[2] & 0x80), questions, records }
    }

    /**
     * Encodes the data of one record.
     * @param {number} type
     * @param {unknown} data address text, target name, service object or text entries, depending on the type
     * @returns {Uint8Array}
     */
    static #encodeData(type, data) {
        if (type === DnsRecordType.A) {
            return Uint8Array.from(String(data).split('.'), (octet) => Number(octet) & 0xff)
        }
        if (type === DnsRecordType.PTR) {
            return DnsCodec.encodeName(String(data))
        }
        if (type === DnsRecordType.SRV) {
            const { priority = 0, weight = 0, port = 0, target = '' } = data || {}
            const head = new Uint8Array(6)
            const view = new DataView(head.buffer)
            view.setUint16(0, priority)
            view.setUint16(2, weight)
            view.setUint16(4, port)
            return DnsCodec.#concat([head, DnsCodec.encodeName(target)])
        }
        if (type === DnsRecordType.TXT) {
            const encoder = new TextEncoder()
            const entries = Object.entries(data || {}).map(([key, value]) => encoder.encode(`${key}=${value}`))
            return DnsCodec.#concat(entries.flatMap((entry) => [new Uint8Array([entry.length]), entry]))
        }
        return Uint8Array.from(data || [])
    }

    /**
     * Decodes the data of one record.
     * @param {Uint8Array} message
     * @param {DataView} view
     * @param {number} type
     * @param {number} start
     * @param {number} length
     * @returns {unknown}
     */
    static #decodeData(message, view, type, start, length) {
        if (type === DnsRecordType.A && length === 4) {
            return Array.from(message.subarray(start, start + 4)).join('.')
        }
        if (type === DnsRecordType.PTR) {
            return DnsCodec.#readName(message, start).value
        }
        if (type === DnsRecordType.SRV && length >= 7) {
            return {
                priority: view.getUint16(start),
                weight: view.getUint16(start + 2),
                port: view.getUint16(start + 4),
                target: DnsCodec.#readName(message, start + 6).value
            }
        }
        if (type === DnsRecordType.TXT) {
            return DnsCodec.#decodeText(message.subarray(start, start + length))
        }
        return message.slice(start, start + length)
    }

    /**
     * Decodes the `key=value` strings of a text record. Keys are lower-cased; a key without `=` maps to an empty string.
     * @param {Uint8Array} data
     * @returns {Record<string, string>}
     */
    static #decodeText(data) {
        const decoder = new TextDecoder()
        const entries = {}
        let offset = 0
        while (offset < data.length) {
            const length = data[offset]
            const text = decoder.decode(data.subarray(offset + 1, offset + 1 + length))
            offset += 1 + length
            if (!text) continue
            const separator = text.indexOf('=')
            const key = (separator < 0 ? text : text.slice(0, separator)).toLowerCase()
            // The first occurrence of a key wins, as the service discovery rules demand.
            if (key && !Object.hasOwn(entries, key)) {
                entries[key] = separator < 0 ? '' : text.slice(separator + 1)
            }
        }
        return entries
    }

    /**
     * Reads a possibly compressed domain name.
     * @param {Uint8Array} message
     * @param {number} offset
     * @returns {{ value: string, next: number }} the name and the offset behind it in the record
     */
    static #readName(message, offset) {
        const decoder = new TextDecoder()
        const labels = []
        let position = offset
        let next = -1
        let jumps = 0
        for (;;) {
            DnsCodec.#assertAvailable(message, position, 1)
            const length = message[position]
            if (length === 0) {
                position += 1
                break
            }
            if ((length & POINTER_MASK) === POINTER_MASK) {
                DnsCodec.#assertAvailable(message, position, 2)
                // The record continues behind the first pointer; later pointers only move the read position.
                if (next < 0) next = position + 2
                jumps += 1
                if (jumps > MAX_NAME_JUMPS) {
                    throw new Error('DNS name has too many compression pointers')
                }
                position = ((length & ~POINTER_MASK) << 8) | message[position + 1]
                continue
            }
            DnsCodec.#assertAvailable(message, position + 1, length)
            labels.push(decoder.decode(message.subarray(position + 1, position + 1 + length)))
            position += 1 + length
        }
        return { value: labels.join('.'), next: next < 0 ? position : next }
    }

    /**
     * Throws when a read would run past the end of the message.
     * @param {Uint8Array} message
     * @param {number} offset
     * @param {number} length
     */
    static #assertAvailable(message, offset, length) {
        if (offset < 0 || offset + length > message.length) {
            throw new Error('DNS message is truncated')
        }
    }

    /**
     * Joins byte arrays.
     * @param {Uint8Array[]} parts
     * @returns {Uint8Array}
     */
    static #concat(parts) {
        const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
        let offset = 0
        for (const part of parts) {
            out.set(part, offset)
            offset += part.length
        }
        return out
    }
}
