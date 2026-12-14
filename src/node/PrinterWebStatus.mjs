// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

const STATUS_PAGE_PATH = '/general/status.html'
const HTML_ENTITIES = Object.freeze({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })

/**
 * Reads the public status page of the printer's built-in web interface.
 * The page needs no login and shows the display text and the loaded tape; every other page asks for
 * the administrator password. The printer sends no CORS headers, so a web page cannot read it.
 */
export class PrinterWebStatus {
    #fetch
    #timeoutMs

    /**
     * @param {{ fetch?: typeof fetch, timeoutMs?: number }} [options={}]
     */
    constructor({ fetch: fetchImplementation, timeoutMs = 4000 } = {}) {
        this.#fetch = fetchImplementation || ((...args) => globalThis.fetch(...args))
        this.#timeoutMs = timeoutMs
    }

    /**
     * Fetches and parses the status page.
     * @param {string} host
     * @param {{ port?: number }} [options={}]
     * @returns {Promise<ReturnType<typeof PrinterWebStatus.parse>>}
     */
    async read(host, { port = 80 } = {}) {
        const response = await this.#fetch(`http://${host}:${port}${STATUS_PAGE_PATH}`, {
            // English labels keep the `fields` keys stable; the fixed fields do not depend on them.
            headers: { 'Accept-Language': 'en' },
            signal: AbortSignal.timeout(this.#timeoutMs)
        })
        if (!response.ok) {
            throw new Error(`Printer web interface at ${host} answered with HTTP ${response.status}`)
        }
        const status = PrinterWebStatus.parse(await response.text())
        if (!status) {
            throw new Error(`Printer web interface at ${host} returned no status page`)
        }
        return status
    }

    /**
     * Parses the status page. Returns `null` for a page that is not a status page.
     * @param {string} html
     * @returns {{ name: string, deviceStatus: string, deviceStatusLevel: string, emulation: string, mediaStatus: string, mediaName: string, mediaWidth: number | null, fields: Record<string, string> } | null}
     */
    static parse(html) {
        const page = String(html || '')
        const monitor = /id="moni_data"[^>]*>\s*<span class="([^"]*)"[^>]*>([^<]*)</.exec(page)
        if (!monitor) {
            return null
        }
        // Plain label/value pairs follow in a fixed order: emulation, media status, media type.
        const fields = {}
        const values = []
        for (const match of page.matchAll(/<dt>([^<]*)<\/dt>\s*<dd>([^<]*)<\/dd>/g)) {
            const value = PrinterWebStatus.#decodeText(match[2])
            fields[PrinterWebStatus.#decodeText(match[1])] = value
            values.push(value)
        }
        const [emulation = '', mediaStatus = '', mediaName = ''] = values
        const width = /^(\d+(?:\.\d+)?)\s*mm/i.exec(mediaName)

        return {
            name: PrinterWebStatus.#decodeText((/id="modelName"[^>]*>\s*<h1>([^<]*)</.exec(page) || [])[1]),
            deviceStatus: PrinterWebStatus.#decodeText(monitor[2]),
            // The page marks the text with a class such as `moniOk` or `moniError`.
            deviceStatusLevel: (/\bmoni([A-Z]\w*)/.exec(monitor[1]) || [, ''])[1].toLowerCase(),
            emulation,
            mediaStatus,
            mediaName,
            mediaWidth: width ? Number(width[1]) : null,
            fields
        }
    }

    /**
     * Decodes the character references the page uses and trims the padding.
     * @param {string | undefined} text
     * @returns {string}
     */
    static #decodeText(text) {
        return String(text || '')
            .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
            .replace(/&(\w+);/g, (match, name) => HTML_ENTITIES[name] ?? match)
            .trim()
    }
}
