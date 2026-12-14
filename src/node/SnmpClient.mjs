// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import dgram from 'node:dgram'
import { SnmpCodec, SnmpErrorStatus, SnmpPduType, SnmpVersion } from './SnmpCodec.mjs'

const MISSING_VALUE_TYPES = new Set(['no-such-object', 'no-such-instance', 'end-of-mib-view', 'null'])

/**
 * Small read-only SNMP client (GET and broadcast GET) on top of UDP.
 */
export class SnmpClient {
    #community
    #version
    #port
    #timeoutMs
    #retries
    #createSocket
    #nextRequestId

    /**
     * @param {{ community?: string, version?: number, port?: number, timeoutMs?: number, retries?: number, createSocket?: () => import('node:dgram').Socket }} [options={}]
     */
    constructor({ community = 'public', version = SnmpVersion.V2C, port = 161, timeoutMs = 1500, retries = 1, createSocket } = {}) {
        this.#community = community
        this.#version = version
        this.#port = port
        this.#timeoutMs = timeoutMs
        this.#retries = retries
        this.#createSocket = typeof createSocket === 'function' ? createSocket : () => dgram.createSocket('udp4')
        // Start at a random id so stale answers from an earlier process are not mistaken for ours.
        this.#nextRequestId = Math.floor(Math.random() * 0x3fffffff) + 1
    }

    /**
     * Reads the given object identifiers from one agent.
     * Identifiers the agent does not know are simply missing from the result.
     * @param {string} host
     * @param {string[]} oids
     * @param {{ port?: number, timeoutMs?: number, retries?: number }} [options={}]
     * @returns {Promise<Map<string, { type: string, value: unknown }>>}
     */
    async get(host, oids, options = {}) {
        const result = new Map()
        let pending = Array.from(new Set(oids))
        // SNMPv1 fails the whole request on one unknown identifier, so drop the reported one and ask again.
        while (pending.length) {
            const response = await this.#requestWithRetries(host, pending, options)
            if (response.errorStatus === SnmpErrorStatus.NO_ERROR) {
                for (const varbind of response.varbinds) {
                    if (!MISSING_VALUE_TYPES.has(varbind.type)) {
                        result.set(varbind.oid, { type: varbind.type, value: varbind.value })
                    }
                }
                return result
            }
            const failedIndex = response.errorIndex - 1
            if (response.errorStatus !== SnmpErrorStatus.NO_SUCH_NAME || failedIndex < 0 || failedIndex >= pending.length) {
                throw new Error(`SNMP request to ${host} failed with error status ${response.errorStatus}`)
            }
            pending = pending.filter((_oid, index) => index !== failedIndex)
        }
        return result
    }

    /**
     * Reads a whole subtree with GETNEXT requests, in the agent's own order.
     * @param {string} host
     * @param {string} rootOid subtree to read, for example `1.3.6.1.2.1.43.18`
     * @param {{ port?: number, timeoutMs?: number, retries?: number, maxEntries?: number }} [options={}]
     * @returns {Promise<Map<string, { type: string, value: unknown }>>}
     */
    async walk(host, rootOid, { maxEntries = 512, ...options } = {}) {
        const root = SnmpClient.#normalizeOid(rootOid)
        const result = new Map()
        let current = root
        while (result.size < maxEntries) {
            const response = await this.#requestWithRetries(host, [current], { ...options, pduType: SnmpPduType.GET_NEXT_REQUEST })
            // SNMPv1 reports the end of the tree as "no such name".
            if (response.errorStatus === SnmpErrorStatus.NO_SUCH_NAME) {
                break
            }
            if (response.errorStatus !== SnmpErrorStatus.NO_ERROR) {
                throw new Error(`SNMP request to ${host} failed with error status ${response.errorStatus}`)
            }
            const varbind = response.varbinds[0]
            const next = SnmpClient.#normalizeOid(varbind?.oid)
            const insideSubtree = next.startsWith(`${root}.`)
            // An agent that does not move forward would loop forever.
            if (!varbind || !insideSubtree || MISSING_VALUE_TYPES.has(varbind.type) || SnmpClient.compareOids(next, current) <= 0) {
                break
            }
            result.set(next, { type: varbind.type, value: varbind.value })
            current = next
        }
        return result
    }

    /**
     * Orders two object identifiers numerically, arc by arc.
     * @param {string} left
     * @param {string} right
     * @returns {number} negative, zero or positive like a sort comparator
     */
    static compareOids(left, right) {
        const a = SnmpClient.#normalizeOid(left).split('.')
        const b = SnmpClient.#normalizeOid(right).split('.')
        for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
            const difference = Number(a[index]) - Number(b[index])
            if (difference !== 0) return difference
        }
        return a.length - b.length
    }

    /**
     * Sends one GET to several (broadcast) addresses and collects every answer within the time window.
     * The request is repeated during the window because broadcast frames get lost easily, above all on
     * Wi-Fi, where a device in power-save mode misses some of them.
     * @param {string[]} addresses
     * @param {string[]} oids
     * @param {{ port?: number, windowMs?: number, repeats?: number }} [options={}]
     * @returns {Promise<Array<{ address: string, values: Map<string, { type: string, value: unknown }> }>>}
     */
    async broadcast(addresses, oids, { port = this.#port, windowMs = this.#timeoutMs, repeats = 3 } = {}) {
        const targets = Array.from(new Set(addresses)).filter(Boolean)
        if (!targets.length) {
            return []
        }
        const requestId = this.#allocateRequestId()
        const payload = SnmpCodec.encodeGetRequest({ oids, requestId, community: this.#community, version: this.#version })
        const socket = this.#createSocket()
        const responders = new Map()

        try {
            await new Promise((resolve, reject) => {
                socket.once('error', reject)
                socket.bind(0, () => {
                    socket.off('error', reject)
                    resolve()
                })
            })
            socket.setBroadcast(true)
            socket.on('message', (message, remote) => {
                const decoded = SnmpClient.#tryDecode(message)
                if (!decoded || decoded.requestId !== requestId || decoded.pduType !== SnmpPduType.GET_RESPONSE) {
                    return
                }
                const values = new Map()
                for (const varbind of decoded.varbinds) {
                    if (!MISSING_VALUE_TYPES.has(varbind.type)) {
                        values.set(varbind.oid, { type: varbind.type, value: varbind.value })
                    }
                }
                // The first answer per address wins; agents may repeat themselves on several interfaces.
                if (!responders.has(remote.address)) {
                    responders.set(remote.address, values)
                }
            })
            // A send can fail per interface (for example a link without broadcast route); keep the others going.
            socket.on('error', () => {})
            // Spread the repeats over the first part of the window so late answers still arrive in time.
            const sendCount = Math.max(1, Math.floor(repeats) || 1)
            const pauseMs = sendCount > 1 ? Math.floor(windowMs / (sendCount + 1)) : 0
            for (let attempt = 0; attempt < sendCount; attempt += 1) {
                await Promise.all(
                    targets.map(
                        (address) =>
                            new Promise((resolve) => {
                                socket.send(payload, port, address, () => resolve())
                            })
                    )
                )
                if (attempt < sendCount - 1) {
                    await new Promise((resolve) => setTimeout(resolve, pauseMs))
                }
            }
            await new Promise((resolve) => setTimeout(resolve, Math.max(0, windowMs - pauseMs * (sendCount - 1))))
        } finally {
            SnmpClient.#closeSocket(socket)
        }

        return Array.from(responders, ([address, values]) => ({ address, values }))
    }

    /**
     * Converts an octet-string value into trimmed text.
     * @param {{ type: string, value: unknown } | undefined} entry
     * @returns {string}
     */
    static toText(entry) {
        if (!entry) {
            return ''
        }
        if (entry.value instanceof Uint8Array) {
            // Agents pad fixed-width fields with NULs or spaces.
            return new TextDecoder('latin1').decode(entry.value).replace(/\0+$/g, '').trim()
        }
        return entry.value == null ? '' : String(entry.value).trim()
    }

    /**
     * Returns the raw bytes of an octet-string value.
     * @param {{ type: string, value: unknown } | undefined} entry
     * @returns {Uint8Array | null}
     */
    static toBytes(entry) {
        return entry?.value instanceof Uint8Array ? entry.value : null
    }

    /**
     * Sends a GET or GETNEXT and retries on timeout.
     * @param {string} host
     * @param {string[]} oids
     * @param {{ port?: number, timeoutMs?: number, retries?: number, pduType?: number }} options
     * @returns {Promise<ReturnType<typeof SnmpCodec.decodeMessage>>}
     */
    async #requestWithRetries(
        host,
        oids,
        { port = this.#port, timeoutMs = this.#timeoutMs, retries = this.#retries, pduType = SnmpPduType.GET_REQUEST }
    ) {
        let lastError = null
        for (let attempt = 0; attempt <= retries; attempt += 1) {
            try {
                return await this.#request(host, oids, port, timeoutMs, pduType)
            } catch (error) {
                lastError = error
            }
        }
        throw lastError || new Error(`SNMP request to ${host} failed`)
    }

    /**
     * Sends one request and waits for the matching response.
     * @param {string} host
     * @param {string[]} oids
     * @param {number} port
     * @param {number} timeoutMs
     * @param {number} [pduType=SnmpPduType.GET_REQUEST]
     * @returns {Promise<ReturnType<typeof SnmpCodec.decodeMessage>>}
     */
    #request(host, oids, port, timeoutMs, pduType = SnmpPduType.GET_REQUEST) {
        const requestId = this.#allocateRequestId()
        const payload = SnmpCodec.encodeGetRequest({ oids, requestId, community: this.#community, version: this.#version, pduType })
        const socket = this.#createSocket()

        return new Promise((resolve, reject) => {
            let settled = false
            /**
             * Settles the request exactly once and releases the socket.
             * @param {() => void} complete
             */
            const finish = (complete) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                SnmpClient.#closeSocket(socket)
                complete()
            }
            const timer = setTimeout(() => finish(() => reject(new Error(`SNMP request to ${host} timed out`))), timeoutMs)

            socket.on('error', (error) => finish(() => reject(error)))
            socket.on('message', (message) => {
                const decoded = SnmpClient.#tryDecode(message)
                if (decoded && decoded.requestId === requestId && decoded.pduType === SnmpPduType.GET_RESPONSE) {
                    finish(() => resolve(decoded))
                }
            })
            socket.send(payload, port, host, (error) => {
                if (error) {
                    finish(() => reject(error))
                }
            })
        })
    }

    /**
     * Strips the leading dot some tools print in front of object identifiers.
     * @param {string | undefined} oid
     * @returns {string}
     */
    static #normalizeOid(oid) {
        return String(oid || '').replace(/^\./, '')
    }

    /**
     * Returns the next request id, wrapping inside the positive 31-bit range.
     * @returns {number}
     */
    #allocateRequestId() {
        const requestId = this.#nextRequestId
        this.#nextRequestId = requestId >= 0x7ffffffe ? 1 : requestId + 1
        return requestId
    }

    /**
     * Decodes a datagram and ignores anything that is not valid SNMP.
     * @param {Uint8Array} message
     * @returns {ReturnType<typeof SnmpCodec.decodeMessage> | null}
     */
    static #tryDecode(message) {
        try {
            return SnmpCodec.decodeMessage(message)
        } catch (_error) {
            return null
        }
    }

    /**
     * Closes a socket and ignores "already closed" failures.
     * @param {import('node:dgram').Socket} socket
     */
    static #closeSocket(socket) {
        try {
            socket.close()
        } catch (_error) {
            // The socket was never bound or is closed already.
        }
    }
}
