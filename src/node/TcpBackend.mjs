// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import net from 'node:net'
import { BufferedJobBackend } from '../backends/BufferedJobBackend.mjs'
import { NetworkPrinterProbe } from './NetworkPrinterProbe.mjs'

const DEFAULT_RAW_PORT = 9100

/**
 * Node.js backend for network printers: raster data goes to the raw TCP port, status comes from SNMP.
 */
export class TcpBackend extends BufferedJobBackend {
    #host
    #port
    #probe
    #connectTimeoutMs

    /**
     * @param {{ host: string, port?: number, probe?: NetworkPrinterProbe, connectTimeoutMs?: number, waitForCompletion?: boolean, completionTimeoutMs?: number, startGraceMs?: number, pollIntervalMs?: number }} options
     */
    constructor({ host, port = DEFAULT_RAW_PORT, probe, connectTimeoutMs = 5000, ...completionOptions } = {}) {
        super(completionOptions)
        if (!host) {
            throw new Error('TcpBackend requires a printer host')
        }
        this.#host = host
        this.#port = port
        this.#probe = probe || new NetworkPrinterProbe()
        this.#connectTimeoutMs = connectTimeoutMs
    }

    /**
     * Printer host this backend sends to.
     * @returns {string}
     */
    get host() {
        return this.#host
    }

    /**
     * Sends one job over a fresh TCP connection.
     * @param {Uint8Array} data
     * @returns {Promise<void>}
     */
    async _sendJob(data) {
        await TcpBackend.send({ host: this.#host, port: this.#port, data, connectTimeoutMs: this.#connectTimeoutMs })
    }

    /**
     * Reads the printer status over SNMP.
     * @returns {Promise<import('../printers.mjs').Status>}
     */
    async _readStatus() {
        return this.#probe.readStatus(this.#host)
    }

    /**
     * Opens a connection, sends one job and closes the connection again.
     * @param {{ host: string, port?: number, data: Uint8Array, connectTimeoutMs?: number, closeTimeoutMs?: number }} options
     * @returns {Promise<number>} number of bytes sent
     */
    static send({ host, port = DEFAULT_RAW_PORT, data, connectTimeoutMs = 5000, closeTimeoutMs = 10000 }) {
        const payload = Buffer.from(data)
        return new Promise((resolve, reject) => {
            const socket = net.createConnection({ host, port })
            let settled = false
            let closeTimer = null
            /**
             * Settles the send exactly once and tears the socket down.
             * @param {Error | null} error
             */
            const finish = (error) => {
                if (settled) return
                settled = true
                clearTimeout(closeTimer)
                socket.destroy()
                if (error) {
                    reject(error)
                } else {
                    resolve(payload.length)
                }
            }

            socket.setTimeout(connectTimeoutMs, () => finish(new Error(`Connection to ${host}:${port} timed out`)))
            socket.once('error', (error) => finish(error))
            socket.once('connect', () => {
                // Printing can outlast any idle timeout, so only the connect phase is guarded.
                socket.setTimeout(0)
                socket.end(payload, () => {
                    // All data is handed to the network stack; give the printer a moment to close its side.
                    closeTimer = setTimeout(() => finish(null), closeTimeoutMs)
                })
            })
            socket.once('close', () => finish(null))
        })
    }
}
