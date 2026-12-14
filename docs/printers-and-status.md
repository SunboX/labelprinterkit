<!--
SPDX-FileCopyrightText: 2026 André Fiedler

SPDX-License-Identifier: CC-BY-SA-4.0
-->

# Printers And Status

## Printer Classes

- `BasePrinter`: shared backend holder.
- `GenericPrinter`: full raster protocol implementation.
- `P700`, `P750W`: `GenericPrinter` aliases.
- `H500`: low-resolution-only variant (no half-cut support).
- `E500`, `E550W`: aliases for `H500`/`P750W`.

## Print Lifecycle

`GenericPrinter.print(job, options?)` does:

1. Validate job media/resolution support.
2. Request pre-flight status and fail early on printer/media errors.
3. Reset printer and send raster commands/page lines.
4. Send final print command.
5. Request post-print status and fail on late errors.

`options.encodedPages` can be provided to skip inline per-line compression:

- `encodedPages[i].lines` should contain prebuilt line payloads from `encodeLine(...)`.
- When present, printer transmission uses those payloads directly.

`PrinterClass.hasNetworkInterface` (static) is `true` for models with built-in Wi-Fi (`P750W`, `E550W`) and `false` otherwise. Use it to offer only reachable models for a network backend.

Status requests use `_requestStatus(...)`; for non-custom backends this sends `ESC i S` and parses a 32-byte response. Backends with their own `getStatus()` (the network backends) are asked directly. A backend without a return channel (`WebNetworkBackend`) reports `null`; the media and error checks around a print are skipped in that case.

## Status Object

`new Status(data)` parses:

- `errors` (bit flags from two bytes; `errors.value` is the raw 16-bit word, `errors.unknownBits` the part no flag names)
- `power` (byte 6, see `PowerState`), for example `AC_ADAPTER`
- `mediaWidth`, `mediaType`, derived `media`
- `mediaDetails` for normalized loaded-media inspection, including unsupported cassette widths/types
- `status`, `notification`
- `phase` (see `PhaseTypes`) and the derived `printing` flag
- `phaseNumber`: detail of the phase (while editing `0` = ready to receive, `1` = feeding)
- `raw`: the unmodified 32-byte block
- `tapeColor`, `textColor`

Helpers:

- `status.ready()`: true when no bit of the two error bytes is set and the status type is not `ERROR_OCCURRED`.
- `status.media`: resolved media profile via `getMedia(...)`.
- `status.mediaDetails`: normalized `{ width, mediaType, mediaTypeName, mediaId, isKnown }` details.
- `status.printing`: true while the printer reports the printing phase.
- `status.toSummary()`: JSON-friendly snapshot (`ready`, `printing`, `errors`, `errorBits`, `modelId`, `media`, color names, `power`/`powerName`, raw `bytes`). `new Status(summary.bytes)` restores the status.

## User-Facing Errors

Media and printer conditions are mapped to readable messages (for example media mismatch, no media, cover open, overheating).

Structured mismatch errors also expose:

- `error.code === PrinterErrorCode.MEDIA_MISMATCH`
- `error.details.loadedMedia`
- `error.details.expectedMedia`

See `printer-status-errors.md` for the full message mapping.

## Raster Helpers

- `encodeLine(bitmapLine, padding)`: packs one page line into protocol payload (PackBits-compressed and length-prefixed).
