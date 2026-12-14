// SPDX-FileCopyrightText: 2026 André Fiedler
//
// SPDX-License-Identifier: GPL-3.0-or-later

import {
    AdvancedModeSettings,
    ErrorCodes,
    PowerState,
    Media,
    MediaType,
    NotificationCodes,
    PhaseTypes,
    Resolution,
    StatusCodes,
    TapeColor,
    TextColor,
    VariousModesSettings,
    getMedia,
    getPrinterModelId
} from './constants.mjs'
import { packbitsEncode } from './packbits.mjs'

export const PrinterErrorCode = Object.freeze({
    MEDIA_MISMATCH: 'MEDIA_MISMATCH'
})

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function concatBytes(...arrays) {
    const size = arrays.reduce((acc, arr) => acc + arr.length, 0)
    const out = new Uint8Array(size)
    let offset = 0
    for (const arr of arrays) {
        out.set(arr, offset)
        offset += arr.length
    }
    return out
}

export function encodeLine(bitmapLine, padding) {
    // Convert the line to an int, shift by padding bits, then PackBits compress.
    let line = 0n
    for (const byte of bitmapLine) {
        line = (line << 8n) | BigInt(byte)
    }
    line <<= BigInt(padding)
    const padded = new Uint8Array(16)
    let tmp = line
    for (let i = 15; i >= 0; i -= 1) {
        padded[i] = Number(tmp & 0xffn)
        tmp >>= 8n
    }
    const compressed = packbitsEncode(padded)
    const prefix = new Uint8Array(2)
    new DataView(prefix.buffer).setUint16(0, compressed.length, true)
    return concatBytes(prefix, compressed)
}

class ErrorState {
    constructor(byte1, byte2) {
        const value = byte1 | (byte2 << 8)
        // Raw 16-bit error word: low byte is error information 1, high byte error information 2.
        this.value = value
        this.flags = {}
        let knownBits = 0
        Object.entries(ErrorCodes).forEach(([key, code]) => {
            this.flags[key] = Boolean(value & code)
            knownBits |= code
        })
        // Bits no flag name exists for; they still mean the printer reports an error.
        this.unknownBits = value & ~knownBits
    }

    any() {
        return this.value !== 0
    }

    toString() {
        return `<Errors ${JSON.stringify(this.flags)}>`
    }
}

function describeMedia(media) {
    if (!media || media === Media.NO_MEDIA) {
        return 'no tape'
    }
    if (media === Media.UNSUPPORTED_MEDIA) {
        return 'an unsupported tape'
    }
    return `${media.width}mm tape`
}

function resolveMediaTypeName(mediaType) {
    return Object.entries(MediaType).find(([, value]) => value === mediaType)?.[0] || null
}

function resolveEnumName(enumObject, value) {
    return Object.entries(enumObject).find(([, candidate]) => candidate === value)?.[0] ?? null
}

function isKnownMedia(media) {
    return Boolean(media && media !== Media.NO_MEDIA && media !== Media.UNSUPPORTED_MEDIA)
}

function normalizeMediaDetails(media, fallbackWidth = 0, fallbackMediaType = null) {
    const knownMedia = isKnownMedia(media)
    const mediaType = knownMedia ? media.mediaType : (fallbackMediaType ?? media?.mediaType ?? null)
    return {
        width: knownMedia ? Number(media.width) || 0 : Number(fallbackWidth) || 0,
        mediaType: mediaType ?? null,
        mediaTypeName: resolveMediaTypeName(mediaType),
        mediaId: knownMedia ? media.id : null,
        isKnown: knownMedia
    }
}

function createPrinterStatusError(message, code = null, details = null) {
    const error = new Error(message)
    if (typeof code === 'string' && code) {
        error.code = code
    }
    if (details && typeof details === 'object') {
        error.details = details
    }
    return error
}

function createMediaMismatchError(message, status, expectedMedia) {
    return createPrinterStatusError(message, PrinterErrorCode.MEDIA_MISMATCH, {
        loadedMedia: status.mediaDetails,
        expectedMedia: normalizeMediaDetails(expectedMedia, expectedMedia?.width, expectedMedia?.mediaType)
    })
}

function createStatusError(status, expectedMedia) {
    const flags = status.errors.flags
    if (flags.COVER_OPEN) {
        return createPrinterStatusError('Printer cover is open. Close the cover and try again.')
    }
    if (flags.NO_MEDIA) {
        return createPrinterStatusError('No tape is loaded. Insert a tape cassette and try again.')
    }
    if (flags.CUTTER_JAM) {
        return createPrinterStatusError('Printer cutter jam detected. Clear the jam and try again.')
    }
    if (flags.OVERHEATING) {
        return createPrinterStatusError('Printer is overheating. Let it cool down, then try again.')
    }
    if (flags.WEAK_BATTERY) {
        return createPrinterStatusError('Printer battery is low. Charge or power the printer and try again.')
    }
    if (flags.END_OF_MEDIA) {
        return createPrinterStatusError('The tape has run out. Insert a new tape cassette and try again.')
    }
    if (flags.MEDIA_CANNOT_BE_FED) {
        return createPrinterStatusError('The tape cannot be fed. Check the tape cassette and try again.')
    }
    if (flags.HIGH_VOLTAGE_ADAPTER) {
        return createPrinterStatusError('A wrong AC adapter is connected. Use the adapter made for this printer and try again.')
    }
    if (flags.COMMUNICATION_ERROR || flags.COMMUNICATION_BUFFER_FULL || flags.EXPANSION_BUFFER_FULL) {
        return createPrinterStatusError(
            'Printer reported a communication error. Confirm the message on the printer or switch it off and on, then try again.'
        )
    }
    if (flags.PRINTER_TURNED_OFF) {
        return createPrinterStatusError('Printer is switched off. Switch it on and try again.')
    }
    if (flags.PRINTER_IN_USE) {
        return createPrinterStatusError('Printer is busy with another job. Wait until it has finished and try again.')
    }
    if (flags.SYSTEM_ERROR || flags.FAN_MOTOR_ERROR) {
        return createPrinterStatusError('Printer reported a hardware error. Switch it off and on, then try again.')
    }
    if (flags.REPLACE_MEDIA) {
        const loaded = describeMedia(status.media)
        const expected = describeMedia(expectedMedia)
        if (loaded !== expected && status.media !== Media.NO_MEDIA && status.media !== Media.UNSUPPORTED_MEDIA) {
            return createMediaMismatchError(
                `Loaded media mismatch: printer has ${loaded}, but this job expects ${expected}. Load ${expected} and retry.`,
                status,
                expectedMedia
            )
        }
        return createMediaMismatchError(
            `Loaded media is incompatible with this print job. The job expects ${expected}. Replace media and retry.`,
            status,
            expectedMedia
        )
    }

    if (expectedMedia && status.media !== expectedMedia) {
        const loaded = describeMedia(status.media)
        const expected = describeMedia(expectedMedia)
        return createMediaMismatchError(
            `Loaded media mismatch: printer has ${loaded}, but this job expects ${expected}. Load ${expected} and retry.`,
            status,
            expectedMedia
        )
    }

    if (!status.ready()) {
        return createPrinterStatusError(`Printer reported an error (${status.errors.toString()}).`)
    }

    return null
}

export class Status {
    constructor(data) {
        if (!data || data.length < 32) {
            throw new Error('Invalid status response')
        }
        this.model = data[4]
        this.power = Object.values(PowerState).find((v) => v === data[6]) ?? data[6]
        this.errors = new ErrorState(data[8], data[9])
        this.mediaWidth = data[10]
        this.mediaType = Object.values(MediaType).find((v) => v === data[11]) ?? data[11]
        this.status = Object.values(StatusCodes).find((v) => v === data[18]) ?? data[18]
        this.phase = data[19]
        // Detail of the phase: while editing 0 = ready to receive, 1 = feeding; while printing 0 = printing.
        this.phaseNumber = (data[20] << 8) | data[21]
        this.notification = Object.values(NotificationCodes).find((v) => v === data[22]) ?? data[22]
        this.tapeColor = Object.values(TapeColor).find((v) => v === data[24]) ?? data[24]
        this.textColor = Object.values(TextColor).find((v) => v === data[25]) ?? data[25]
        this._media = null
        this._mediaDetails = null
        // Keep the raw block so a status can be forwarded or stored unchanged.
        this.raw = Uint8Array.from(Array.from(data).slice(0, 32))
    }

    ready() {
        // An error status can arrive without any error bit this toolkit knows.
        return !this.errors.any() && this.status !== StatusCodes.ERROR_OCCURRED
    }

    get printing() {
        return this.phase === PhaseTypes.PRINTING
    }

    /**
     * Builds a JSON-friendly snapshot of this status, including the raw block.
     * `new Status(summary.bytes)` restores an equivalent status object.
     * @returns {{ bytes: number[], ready: boolean, printing: boolean, errors: string[], errorBits: number, modelCode: number, modelId: string | null, media: object, tapeColor: number, tapeColorName: string | null, textColor: number, textColorName: string | null, statusType: number, statusTypeName: string | null, power: number, powerName: string | null }}
     */
    toSummary() {
        return {
            bytes: Array.from(this.raw),
            ready: this.ready(),
            printing: this.printing,
            errors: Object.entries(this.errors.flags)
                .filter(([, active]) => active)
                .map(([name]) => name),
            // The raw error word, so bits without a name stay visible.
            errorBits: this.errors.value,
            modelCode: this.model,
            modelId: getPrinterModelId(this.model),
            media: { ...this.mediaDetails },
            tapeColor: this.tapeColor,
            tapeColorName: resolveEnumName(TapeColor, this.tapeColor),
            textColor: this.textColor,
            textColorName: resolveEnumName(TextColor, this.textColor),
            statusType: this.status,
            statusTypeName: resolveEnumName(StatusCodes, this.status),
            power: this.power,
            powerName: resolveEnumName(PowerState, this.power)
        }
    }

    get media() {
        if (!this._media) {
            this._media = getMedia(this.mediaWidth, this.mediaType)
        }
        return this._media
    }

    get mediaDetails() {
        if (!this._mediaDetails) {
            this._mediaDetails = normalizeMediaDetails(this.media, this.mediaWidth, this.mediaType)
        }
        return this._mediaDetails
    }
}

export class BasePrinter {
    constructor(backend) {
        this.backend = backend
    }
}

export class GenericPrinter extends BasePrinter {
    constructor(backend) {
        super(backend)
        this._supportedResolutions = [Resolution.LOW, Resolution.HIGH]
        this._featureHalfCut = true
    }

    /**
     * True for models with a built-in network interface (Wi-Fi/LAN), which the network backends can reach.
     * @returns {boolean}
     */
    static get hasNetworkInterface() {
        return false
    }

    async reset() {
        await this.backend.write(new Uint8Array(100)) // Invalidate command buffer
        await this.backend.write(new Uint8Array([0x1b, 0x40])) // Initialize
    }

    async getStatus() {
        return this._requestStatus({ reset: true, retries: 0, retryDelayMs: 0 })
    }

    async _requestStatus({ reset = false, retries = 0, retryDelayMs = 0 } = {}) {
        if (typeof this.backend.getStatus === 'function') {
            return this.backend.getStatus()
        }
        let attempt = 0
        let lastError = null
        while (attempt <= retries) {
            try {
                if (reset) {
                    await this.reset()
                }
                await this.backend.write(new Uint8Array([0x1b, 0x69, 0x53]))
                const data = await this.backend.read(32)
                if (!data) {
                    throw new Error('No response from printer')
                }
                return new Status(data)
            } catch (err) {
                lastError = err
                if (attempt === retries) {
                    throw lastError
                }
                if (retryDelayMs > 0) {
                    await sleep(retryDelayMs)
                }
                attempt += 1
            }
        }
        throw lastError || new Error('No response from printer')
    }

    _assertStatus(status, job) {
        // Transports without a return channel (WebNetworkBackend) report no status at all.
        if (!status) {
            return
        }
        const error = createStatusError(status, job.media)
        if (error) {
            throw error
        }
    }

    async print(job, { encodedPages = null } = {}) {
        if ([Media.NO_MEDIA, Media.UNSUPPORTED_MEDIA].includes(job.media)) {
            throw new Error('Unsupported media')
        }
        if (!this._supportedResolutions.some((res) => res.id === job.resolution.id)) {
            throw new Error('Resolution is not supported by this printer')
        }
        const selectedEncodedPages = Array.isArray(encodedPages) ? encodedPages : null

        const preStatus = await this._requestStatus({ reset: true, retries: 0, retryDelayMs: 0 })
        this._assertStatus(preStatus, job)

        await this.reset()

        const mediaType = new Uint8Array([job.media.mediaType])
        const mediaSize = new Uint8Array([job.media.width])
        const offset = job.media.lmargin

        let variousMode = 0
        if (job.autoCut) {
            variousMode |= VariousModesSettings.AUTO_CUT
        }
        if (job.mirrorPrinting) {
            variousMode |= VariousModesSettings.MIRROR_PRINTING
        }
        const variousModeBytes = new Uint8Array([variousMode])

        let advancedMode = 0
        if (job.halfCut) {
            if (!this._featureHalfCut) {
                throw new Error('Half cut is not supported by this printer')
            }
            advancedMode |= AdvancedModeSettings.HALF_CUT
        }
        if (!job.chain) {
            advancedMode |= AdvancedModeSettings.CHAIN_PRINTING
        }
        if (job.specialTape) {
            advancedMode |= AdvancedModeSettings.SPECIAL_TAPE
        }
        const margin = job.resolution.id === Resolution.HIGH.id ? Resolution.HIGH.margin : Resolution.LOW.margin
        if (job.resolution.id === Resolution.HIGH.id) {
            advancedMode |= AdvancedModeSettings.HIGH_RESOLUTION
        }
        const advancedModeBytes = new Uint8Array([advancedMode])
        const cutEach = new Uint8Array([job.cutEach])

        for (let i = 0; i < job.pages.length; i += 1) {
            const page = job.pages[i]
            // Switch to raster mode
            await this.backend.write(new Uint8Array([0x1b, 0x69, 0x61, 0x01]))

            const informationCommand = new Uint8Array([
                0x1b,
                0x69,
                0x7a,
                0x86,
                mediaType[0],
                mediaSize[0],
                0x00,
                0x00,
                0x00,
                0x00,
                0x00,
                0x00
            ])
            await this.backend.write(informationCommand)
            if (i === 0 && job.autoCut) {
                await this.backend.write(informationCommand)
            }

            await this.backend.write(new Uint8Array([0x1b, 0x69, 0x4d, variousModeBytes[0]]))
            await this.backend.write(new Uint8Array([0x1b, 0x69, 0x4b, advancedModeBytes[0]]))
            await this.backend.write(new Uint8Array([0x1b, 0x69, 0x64, margin[0], margin[1]]))

            if (job.autoCut) {
                await this.backend.write(new Uint8Array([0x1b, 0x69, 0x41, cutEach[0]]))
            }

            // Enable compression mode
            await this.backend.write(new Uint8Array([0x4d, 0x02]))

            const preEncodedLines = selectedEncodedPages?.[i]?.lines ?? null
            if (preEncodedLines) {
                if (!Array.isArray(preEncodedLines)) {
                    throw new Error('encodedPages[i].lines must be an array when provided')
                }
                if (preEncodedLines.length !== page.length) {
                    throw new Error('Pre-encoded page line count does not match page length')
                }
                for (const encodedLine of preEncodedLines) {
                    const payload = encodedLine instanceof Uint8Array ? encodedLine : new Uint8Array(encodedLine)
                    await this.backend.write(concatBytes(new Uint8Array([0x47]), payload))
                }
            } else {
                for (const line of page.lines()) {
                    const encoded = encodeLine(line, offset)
                    await this.backend.write(concatBytes(new Uint8Array([0x47]), encoded))
                }
            }

            await this.backend.write(new Uint8Array([0x5a]))

            if (i < job.pages.length - 1) {
                await this.backend.write(new Uint8Array([0x0c]))
            }
        }

        await this.backend.write(new Uint8Array([0x1a]))

        const postStatus = await this._requestStatus({ reset: false, retries: 5, retryDelayMs: 150 })
        this._assertStatus(postStatus, job)
    }
}

export class P700 extends GenericPrinter {}
export class P750W extends GenericPrinter {
    /**
     * This model has a built-in Wi-Fi interface.
     * @returns {boolean}
     */
    static get hasNetworkInterface() {
        return true
    }
}

export class H500 extends GenericPrinter {
    constructor(backend) {
        super(backend)
        this._supportedResolutions = [Resolution.LOW]
        this._featureHalfCut = false
    }
}

export class E500 extends H500 {}
export class E550W extends P750W {}
