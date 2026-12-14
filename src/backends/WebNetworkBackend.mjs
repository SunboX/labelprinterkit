// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import { BufferedJobBackend } from './BufferedJobBackend.mjs'

const DEFAULT_RAW_PORT = 9100
const DEFAULT_PREAMBLE_BYTES = 0x10000
const DEFAULT_ACCEPT_MS = 4000
const DEFAULT_HOLD_BASE_MS = 8000
const DEFAULT_HOLD_PER_LINE_MS = 15
const DEFAULT_HOLD_PER_PAGE_MS = 3000
const DEFAULT_PROBE_TIMEOUT_MS = 4000
const PERMISSION_PROMPT_TIMEOUT_MS = 120000
// Chrome first shipped one permission and later split it; ask for the specific one first.
const PERMISSION_NAMES = ['local-network', 'local-network-access']
const RASTER_LINE_COMMANDS = new Set([0x47, 0x5a])
const PAGE_END_COMMANDS = new Set([0x0c, 0x1a])
const IPV4_PATTERN = /^\d{1,3}(\.\d{1,3}){3}$/
const HOSTNAME_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/

/**
 * Error raised when a network printer cannot be reached from the browser.
 *
 * Codes: `INVALID_HOST`, `ACCESS_BLOCKED` (the browser denies local network access),
 * `PRINTER_UNREACHABLE` (the request failed; a browser cannot tell why),
 * `UNEXPECTED_RESPONSE` (an HTTP server answered, so this is not a raw print port),
 * `CONNECTION_LOST` (the connection failed after the job was handed over).
 */
export class WebNetworkError extends Error {
    /**
     * @param {string} code
     * @param {string} message
     */
    constructor(code, message) {
        super(message)
        this.name = 'WebNetworkError'
        this.code = code
    }
}

/**
 * Browser backend for network (Wi-Fi/LAN) printers that needs no server and no proxy.
 *
 * A web page cannot open a TCP socket, but it can send an HTTP request to the printer's raw print
 * port (TCP 9100). The printer does not speak HTTP: it reads the request as a byte stream. The
 * request line and headers are meaningless to it, and the body starts with a run of NUL bytes
 * (the protocol's "invalidate" command) long enough to finish any command the header text may
 * have started by accident. After that the regular raster job follows.
 *
 * Consequences of this transport:
 * - Nothing can be read back. There is no status, no media check and no error report;
 *   `getStatus()` resolves to `null`.
 * - The printer never answers, so the request stays open. It is closed after the time the job
 *   needs to print, because the printer serves only one connection at a time.
 * - On an HTTPS page, Chrome/Edge 142 or newer ask the user once for access to the local network.
 *   Browsers without that permission block the request as mixed content.
 */
export class WebNetworkBackend extends BufferedJobBackend {
    static #queues = new Map()

    #host
    #port
    #fetch
    #permissions
    #location
    #preambleBytes
    #acceptMs
    #holdBaseMs
    #holdPerLineMs
    #holdPerPageMs
    #onDeliveryError
    #lineCount = 0
    #pageCount = 0

    /**
     * @param {{ host: string, port?: number, fetch?: typeof fetch, permissions?: { query: Function } | null, location?: { hostname?: string } | null, preambleBytes?: number, acceptMs?: number, holdBaseMs?: number, holdPerLineMs?: number, holdPerPageMs?: number, onDeliveryError?: (error: WebNetworkError) => void }} options
     */
    constructor({
        host,
        port = DEFAULT_RAW_PORT,
        fetch: fetchImplementation,
        permissions,
        location,
        preambleBytes = DEFAULT_PREAMBLE_BYTES,
        acceptMs = DEFAULT_ACCEPT_MS,
        holdBaseMs = DEFAULT_HOLD_BASE_MS,
        holdPerLineMs = DEFAULT_HOLD_PER_LINE_MS,
        holdPerPageMs = DEFAULT_HOLD_PER_PAGE_MS,
        onDeliveryError
    } = {}) {
        // There is no status to poll, so the base class must not wait for the end of the print.
        super({ waitForCompletion: false })
        this.#host = WebNetworkBackend.normalizeHost(host)
        this.#port = port
        this.#fetch = WebNetworkBackend.#resolveFetch(fetchImplementation)
        this.#permissions = permissions
        this.#location = location
        this.#preambleBytes = Math.max(0, Math.floor(preambleBytes) || 0)
        this.#acceptMs = acceptMs
        this.#holdBaseMs = holdBaseMs
        this.#holdPerLineMs = holdPerLineMs
        this.#holdPerPageMs = holdPerPageMs
        this.#onDeliveryError = typeof onDeliveryError === 'function' ? onDeliveryError : null
    }

    /**
     * Printer host this backend sends to.
     * @returns {string}
     */
    get host() {
        return this.#host
    }

    /**
     * Returns true when the runtime can send requests at all.
     * @returns {boolean}
     */
    static isSupported() {
        return typeof globalThis.fetch === 'function'
    }

    /**
     * Validates a printer address and returns it in canonical form.
     * Accepts an IPv4 address or a host name; a pasted `http://host/path` is reduced to the host.
     * @param {unknown} host
     * @returns {string}
     */
    static normalizeHost(host) {
        const candidate = String(host ?? '')
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//, '')
            .replace(/\/.*$/, '')
        const isIpv4 = IPV4_PATTERN.test(candidate) && candidate.split('.').every((part) => Number(part) <= 255)
        // A name made only of digits and dots is a malformed IPv4 address, not a host name.
        const isHostname = candidate.length <= 253 && HOSTNAME_PATTERN.test(candidate) && !/^[\d.]+$/.test(candidate)
        if (!isIpv4 && !isHostname) {
            throw new WebNetworkError('INVALID_HOST', `"${String(host ?? '')}" is not a valid printer address.`)
        }
        return candidate
    }

    /**
     * Address of the printer's built-in web page, which shows its state and the loaded tape.
     * @param {string} host
     * @returns {string}
     */
    static resolveWebInterfaceUrl(host) {
        return `http://${WebNetworkBackend.normalizeHost(host)}/`
    }

    /**
     * Reads the browser's local network permission for this page.
     * @param {{ query: Function } | null} [permissions]
     * @returns {Promise<'granted' | 'denied' | 'prompt' | 'unsupported'>}
     */
    static async queryPermission(permissions = globalThis.navigator?.permissions) {
        if (typeof permissions?.query !== 'function') {
            return 'unsupported'
        }
        for (const name of PERMISSION_NAMES) {
            try {
                const status = await permissions.query({ name })
                if (status?.state) {
                    return status.state
                }
            } catch (_error) {
                // The browser does not know this permission name; try the next one.
            }
        }
        return 'unsupported'
    }

    /**
     * Checks whether a device answers at the address, using the web server most network printers run.
     * The answer itself cannot be read; only "something answered" is known. On a public HTTPS page
     * this request also makes the browser ask for local network access.
     *
     * The request is always made: the browser decides whether it may pass. The reported permission
     * only explains a failure (`blocked`), because embedded browsers report "denied" for pages that
     * are in fact allowed to reach the local network.
     * @param {{ host: string, fetch?: typeof fetch, permissions?: { query: Function } | null, location?: { hostname?: string } | null, timeoutMs?: number }} options
     * @returns {Promise<{ reachable: boolean, permission: 'granted' | 'denied' | 'prompt' | 'unsupported', blocked: boolean }>}
     */
    static async probe({ host, fetch: fetchImplementation, permissions, location, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = {}) {
        const url = WebNetworkBackend.resolveWebInterfaceUrl(host)
        const fetchFunction = WebNetworkBackend.#resolveFetch(fetchImplementation)
        const isPublicPage = WebNetworkBackend.#isPublicPage(location)
        const permissionBefore = await WebNetworkBackend.queryPermission(permissions)
        // While the browser shows its permission prompt the request waits; give the user time to answer.
        const waitsForPrompt = permissionBefore === 'prompt' && isPublicPage
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), waitsForPrompt ? Math.max(timeoutMs, PERMISSION_PROMPT_TIMEOUT_MS) : timeoutMs)
        let reachable = false
        try {
            await fetchFunction(url, { ...WebNetworkBackend.#createRequestInit(), signal: controller.signal })
            reachable = true
        } catch (_error) {
            reachable = false
        } finally {
            clearTimeout(timer)
        }
        const permission = await WebNetworkBackend.queryPermission(permissions)
        return { reachable, permission, blocked: !reachable && isPublicPage && permission === 'denied' }
    }

    /**
     * Queues bytes for the current job and counts raster lines and pages to estimate the print time.
     * @param {Uint8Array | ArrayLike<number>} data
     * @returns {Promise<void>}
     */
    async write(data) {
        const command = data?.[0]
        if (RASTER_LINE_COMMANDS.has(command)) {
            this.#lineCount += 1
        } else if (PAGE_END_COMMANDS.has(command)) {
            this.#pageCount += 1
        }
        await super.write(data)
    }

    /**
     * Drops queued data and the counters that belong to it.
     * @returns {Promise<void>}
     */
    async close() {
        this.#lineCount = 0
        this.#pageCount = 0
        await super.close()
    }

    /**
     * Sends one job as the body of an HTTP request to the raw print port.
     * Resolves once the printer has taken the connection; rejects when the request fails first.
     * @param {Uint8Array} data
     * @returns {Promise<void>}
     */
    async _sendJob(data) {
        const holdMs = this.#holdBaseMs + this.#lineCount * this.#holdPerLineMs + Math.max(1, this.#pageCount) * this.#holdPerPageMs
        this.#lineCount = 0
        this.#pageCount = 0

        const release = await this.#enterQueue()
        try {
            await this.#ensureAccess()
        } catch (error) {
            release()
            throw error
        }

        const body = new Uint8Array(this.#preambleBytes + data.length)
        body.set(data, this.#preambleBytes)
        const controller = new AbortController()
        const outcome = this.#fetch(`http://${this.#host}:${this.#port}/`, {
            ...WebNetworkBackend.#createRequestInit(),
            method: 'POST',
            body,
            signal: controller.signal
        }).then(
            () => ({ kind: 'response' }),
            (error) => ({ kind: 'error', error })
        )

        let acceptTimer
        const accepted = new Promise((resolve) => {
            acceptTimer = setTimeout(() => resolve({ kind: 'pending' }), this.#acceptMs)
        })
        const first = await Promise.race([outcome, accepted])
        clearTimeout(acceptTimer)

        if (first.kind !== 'pending') {
            release()
            throw await this.#describeFailure(first, false)
        }

        // The printer reads the job and never answers. Close the connection once the print must
        // be over; until then the next job for this printer waits, because the printer serves
        // one connection at a time and closing early would cut the job short.
        const holdTimer = setTimeout(() => controller.abort(), Math.max(0, holdMs - this.#acceptMs))
        outcome.then(async (late) => {
            clearTimeout(holdTimer)
            release()
            if (!controller.signal.aborted) {
                this.#onDeliveryError?.(await this.#describeFailure(late, true))
            }
        })
    }

    /**
     * No status is available on this transport.
     * @returns {Promise<null>}
     */
    async _readStatus() {
        return null
    }

    /**
     * Waits until earlier jobs for the same printer have released their connection.
     * @returns {Promise<() => void>} function that releases this job's place
     */
    async #enterQueue() {
        const key = `${this.#host}:${this.#port}`
        const previous = WebNetworkBackend.#queues.get(key) || Promise.resolve()
        let release = () => {}
        const current = new Promise((resolve) => {
            release = resolve
        })
        const tail = previous.then(() => current)
        WebNetworkBackend.#queues.set(key, tail)
        tail.then(() => {
            if (WebNetworkBackend.#queues.get(key) === tail) {
                WebNetworkBackend.#queues.delete(key)
            }
        })
        await previous
        return release
    }

    /**
     * Makes sure the browser's permission prompt is answered before a job is sent.
     * A job that waits behind an open prompt would count as taken by the printer and would then
     * be closed by its own connection timer.
     *
     * Only an undecided permission on a public page needs this step. In every other case the
     * request itself shows whether the browser lets it pass.
     * @returns {Promise<void>}
     */
    async #ensureAccess() {
        if (!WebNetworkBackend.#isPublicPage(this.#location)) {
            return
        }
        if ((await WebNetworkBackend.queryPermission(this.#permissions)) !== 'prompt') {
            return
        }
        const probe = await WebNetworkBackend.probe({
            host: this.#host,
            fetch: this.#fetch,
            permissions: this.#permissions,
            location: this.#location
        })
        if (probe.permission === 'denied') {
            throw WebNetworkBackend.#createAccessBlockedError()
        }
        // Still undecided and nothing answered: the prompt was left open or dismissed, or the printer is off.
        if (probe.permission === 'prompt' && !probe.reachable) {
            throw this.#createUnreachableError()
        }
    }

    /**
     * Turns a finished request into an error. A request to a print port is never expected to finish.
     * @param {{ kind: string, error?: unknown }} result
     * @param {boolean} wasAccepted true when the failure came after the job was handed over
     * @returns {Promise<WebNetworkError>}
     */
    async #describeFailure(result, wasAccepted) {
        if (result.kind === 'response') {
            return new WebNetworkError(
                'UNEXPECTED_RESPONSE',
                `${this.#host}:${this.#port} answered like a web server. It is not a raw print port, so nothing was printed.`
            )
        }
        const isPublicPage = WebNetworkBackend.#isPublicPage(this.#location)
        if (isPublicPage && (await WebNetworkBackend.queryPermission(this.#permissions)) === 'denied') {
            return WebNetworkBackend.#createAccessBlockedError()
        }
        if (wasAccepted) {
            return new WebNetworkError('CONNECTION_LOST', `The connection to ${this.#host} was lost before the print could have finished.`)
        }
        return this.#createUnreachableError()
    }

    /**
     * Creates the error for a request that failed for a reason the browser does not reveal.
     * @returns {WebNetworkError}
     */
    #createUnreachableError() {
        return new WebNetworkError(
            'PRINTER_UNREACHABLE',
            `The printer at ${this.#host} could not be reached, or the browser blocked the request to the local network.`
        )
    }

    /**
     * Creates the error for a denied local network permission.
     * @returns {WebNetworkError}
     */
    static #createAccessBlockedError() {
        return new WebNetworkError('ACCESS_BLOCKED', 'The browser denies this page access to devices on the local network.')
    }

    /**
     * Request options shared by print and probe requests.
     * `no-cors` keeps the request free of a preflight, which a printer could not answer;
     * `targetAddressSpace` tells Chrome before name resolution that the target is on the local network.
     * @returns {RequestInit}
     */
    static #createRequestInit() {
        return {
            mode: 'no-cors',
            cache: 'no-store',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            targetAddressSpace: 'local'
        }
    }

    /**
     * Returns true when the page itself is served from the public internet. Only such pages get
     * the browser's local network prompt; local pages may talk to the network directly.
     * @param {{ hostname?: string } | null} [location]
     * @returns {boolean}
     */
    static #isPublicPage(location = globalThis.location) {
        const hostname = String(location?.hostname || '').toLowerCase()
        if (!hostname) {
            return false
        }
        if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname === '[::1]') {
            return false
        }
        if (IPV4_PATTERN.test(hostname)) {
            const [first, second] = hostname.split('.').map(Number)
            const isLocalAddress =
                first === 127 ||
                first === 10 ||
                (first === 172 && second >= 16 && second <= 31) ||
                (first === 192 && second === 168) ||
                (first === 169 && second === 254)
            return !isLocalAddress
        }
        return true
    }

    /**
     * Picks the fetch implementation, bound so it can be called detached.
     * @param {typeof fetch | undefined} fetchImplementation
     * @returns {typeof fetch}
     */
    static #resolveFetch(fetchImplementation) {
        if (typeof fetchImplementation === 'function') {
            return fetchImplementation
        }
        if (typeof globalThis.fetch !== 'function') {
            throw new Error('fetch is not available in this environment')
        }
        return globalThis.fetch.bind(globalThis)
    }
}
