// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

const DEFAULT_COMPLETION_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_START_GRACE_MS = 2500
const DEFAULT_POLL_INTERVAL_MS = 500

/**
 * Base class for transports that deliver a whole print job at once and read status out of band,
 * as network printers do: the raw print port accepts data but never answers.
 *
 * Writes are collected until the printer class asks for the post-print status. The job is sent
 * at that point and, by default, the status is returned only once the printer has finished
 * printing, so errors that occur during the print (tape end, cutter jam) reach the caller.
 *
 * Subclasses implement `_sendJob(data)` and `_readStatus()`.
 */
export class BufferedJobBackend {
    #chunks = []
    #pendingByteLength = 0
    #waitForCompletion
    #completionTimeoutMs
    #startGraceMs
    #pollIntervalMs

    /**
     * @param {{ waitForCompletion?: boolean, completionTimeoutMs?: number, startGraceMs?: number, pollIntervalMs?: number }} [options={}]
     */
    constructor({
        waitForCompletion = true,
        completionTimeoutMs = DEFAULT_COMPLETION_TIMEOUT_MS,
        startGraceMs = DEFAULT_START_GRACE_MS,
        pollIntervalMs = DEFAULT_POLL_INTERVAL_MS
    } = {}) {
        this.#waitForCompletion = Boolean(waitForCompletion)
        this.#completionTimeoutMs = completionTimeoutMs
        this.#startGraceMs = startGraceMs
        this.#pollIntervalMs = pollIntervalMs
    }

    /**
     * Number of bytes waiting for the next flush.
     * @returns {number}
     */
    get pendingByteLength() {
        return this.#pendingByteLength
    }

    /**
     * Queues bytes for the current job.
     * @param {Uint8Array | ArrayLike<number>} data
     * @returns {Promise<void>}
     */
    async write(data) {
        const payload = data instanceof Uint8Array ? data.slice() : Uint8Array.from(data)
        this.#chunks.push(payload)
        this.#pendingByteLength += payload.length
    }

    /**
     * These transports are write-only; status comes from `getStatus()`.
     * @returns {Promise<null>}
     */
    async read() {
        return null
    }

    /**
     * Sends everything queued so far as one job.
     * @returns {Promise<number>} number of bytes sent
     */
    async flush() {
        if (!this.#pendingByteLength) {
            return 0
        }
        const data = new Uint8Array(this.#pendingByteLength)
        let offset = 0
        for (const chunk of this.#chunks) {
            data.set(chunk, offset)
            offset += chunk.length
        }
        this.#chunks = []
        this.#pendingByteLength = 0
        await this._sendJob(data)
        return data.length
    }

    /**
     * Returns the printer status. When job data is queued it is sent first and, unless
     * `waitForCompletion` is off, the status is the one reported after printing has ended.
     * @returns {Promise<import('../printers.mjs').Status>}
     */
    async getStatus() {
        const bytesSent = await this.flush()
        if (bytesSent > 0 && this.#waitForCompletion) {
            return this.waitUntilIdle()
        }
        return this._readStatus()
    }

    /**
     * Polls the status until the printer is no longer printing, reports an error, or the timeout expires.
     * @param {{ timeoutMs?: number, startGraceMs?: number, pollIntervalMs?: number }} [options={}]
     * @returns {Promise<import('../printers.mjs').Status>} the last status read
     */
    async waitUntilIdle({
        timeoutMs = this.#completionTimeoutMs,
        startGraceMs = this.#startGraceMs,
        pollIntervalMs = this.#pollIntervalMs
    } = {}) {
        const startedAt = Date.now()
        let sawPrinting = false
        let lastStatus = null
        let lastError = null

        while (true) {
            try {
                lastStatus = await this._readStatus()
                lastError = null
            } catch (error) {
                // A busy printer may skip a status request; keep polling until the timeout.
                lastError = error
            }
            const elapsedMs = Date.now() - startedAt
            if (lastStatus && !lastError) {
                if (!lastStatus.ready()) {
                    return lastStatus
                }
                if (lastStatus.printing) {
                    sawPrinting = true
                } else if (sawPrinting || elapsedMs >= startGraceMs) {
                    // Idle before the grace period ends only counts once printing was seen:
                    // right after the job arrives the printer may not have started yet.
                    return lastStatus
                }
            }
            if (elapsedMs >= timeoutMs) {
                if (lastStatus) {
                    return lastStatus
                }
                throw lastError || new Error('Printer status is not available')
            }
            await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
        }
    }

    /**
     * Drops queued data. No connection is kept open between jobs.
     * @returns {Promise<void>}
     */
    async close() {
        this.#chunks = []
        this.#pendingByteLength = 0
    }

    /**
     * Delivers one complete job to the printer.
     * @param {Uint8Array} _data
     * @returns {Promise<void>}
     */
    async _sendJob(_data) {
        throw new Error('_sendJob() is not implemented')
    }

    /**
     * Reads the current printer status.
     * @returns {Promise<import('../printers.mjs').Status>}
     */
    async _readStatus() {
        throw new Error('_readStatus() is not implemented')
    }
}
