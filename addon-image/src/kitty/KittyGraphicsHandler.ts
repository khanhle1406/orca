/**
 * Copyright (c) 2026 The xterm.js authors. All rights reserved.
 * @license MIT
 */

import { IDisposable } from '@xterm/xterm';
import { IApcHandler, IImageAddonOptions, IResetHandler, ITerminalExt, ImageLayer } from '../Types';
import { ImageRenderer } from '../ImageRenderer';
import { CELL_SIZE_DEFAULT } from '../ImageStorage';
import { imageType } from '../IIPMetrics';
import { KittyImageStorage } from './KittyImageStorage';
import Base64Decoder, { type DecodeStatus } from 'xterm-wasm-parts/lib/base64/Base64Decoder.wasm';
import {
  KittyAction,
  KittyFormat,
  KittyCompression,
  IKittyCommand,
  IPendingTransmission,
  IKittyImageData,
  KittyPixelConstants,
  parseKittyCommand
} from './KittyGraphicsTypes';

const enum Constants {
  // Held memory in base64 decoder between images; zero matches IIPHandler's wasm memory cap.
  DECODER_KEEP_DATA = 0,
  DECODER_INITIAL_DATA = 262144, // 256KB
  // Local mirror of const enum (esbuild can't inline const enums from external packages)
  DECODER_OK = 0,
  // Maximum control data size
  MAX_CONTROL_DATA_SIZE = 512,
  // Semicolon codepoint
  SEMICOLON = 0x3B
}

const DECODER_OK = Constants.DECODER_OK as unknown as DecodeStatus.OK;
const MAX_CONCURRENT_PNG_DECODES = 1;

const MAX_CONTENT_CACHE_ENTRIES = 4;
const MAX_CONTENT_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_CONTENT_CACHE_ITEM_BYTES = 2 * 1024 * 1024;

interface IContentCacheEntry {
  key: string;
  rawBytes: Uint8Array;
  bitmap: ImageBitmap;
  width: number;
  height: number;
  byteSize: number;
  refs: number;
  bufferType: 'alternate' | 'normal';
}

interface IPendingFileDisplay {
  kittyId: number;
  storageId: number;
  bufferType: 'alternate' | 'normal';
  cmd: IKittyCommand;
  onSettled?: () => void;
}

interface IPendingPngDecode {
  generation: number;
  storageId: number;
  kittyId: number;
  imageEntry?: IKittyImageData;
  bufferType: 'alternate' | 'normal';
  blob: Blob;
  rawBytes?: Uint8Array;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  quiet: number;
  placementId: number | undefined;
  respondOnComplete: boolean;
}

function hashPngBytes(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  let h1 = 0x811c9dc5 ^ len;
  let h2 = 0x9e3779b1 ^ len;
  const step = Math.max(1, Math.floor(len / 4096));
  for (let i = 0; i < len; i += step) {
    const b = bytes[i];
    h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (b + (i & 0xff)), 0x85ebca6b) >>> 0;
  }
  return `${len}:${h1}:${h2}`;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const len = a.byteLength;
  const words = len >>> 2;
  if (words > 0 && a.byteOffset % 4 === 0 && b.byteOffset % 4 === 0) {
    const a32 = new Uint32Array(a.buffer, a.byteOffset, words);
    const b32 = new Uint32Array(b.buffer, b.byteOffset, words);
    for (let i = 0; i < words; i++) {
      if (a32[i] !== b32[i]) return false;
    }
    for (let i = words << 2; i < len; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

// Kitty graphics protocol handler with streaming base64 decoding.
export class KittyGraphicsHandler implements IApcHandler, IResetHandler, IDisposable {
  private _aborted = false;
  private _generation = 0;
  private _inFlightDecodes = 0;
  private _activeDecodeCount = 0;
  private readonly _pendingDecodes: IPendingPngDecode[] = [];
  private readonly _fileReads = new Map<AbortController, IPendingFileDisplay | undefined>();
  private _decodeError = false;

  private _activeDecoder: Base64Decoder | null = null;
  private readonly _idleDecoders: Base64Decoder[] = [];
  private readonly _contentCache: Map<string, IContentCacheEntry> = new Map();
  private _contentCacheBytes = 0;
  private readonly _maxEncodedBytes: number;
  private readonly _initialEncodedBytes: number;

  // Streaming related states

  // True while receiving control data (before semicolon).
  private _inControlData = true;

  // Buffer for control data.
  private _controlData = new Uint32Array(Constants.MAX_CONTROL_DATA_SIZE);
  private _controlLength = 0;

  // Pre-calculated encoded size limit
  private _encodedSizeLimit = 0;
  private _totalEncodedSize = 0;

  // Parsed command. These are the control data before semicolon.
  private _parsedCommand: IKittyCommand | null = null;

  // Storage related states

  private _pendingTransmissions: Map<number, IPendingTransmission> = new Map();
  // Tracks the pending key of the most recently started chunked upload.
  // Per spec, subsequent chunks only need m= (and optionally q=), without i=.
  // When a chunk arrives with no i=, this key is used to find the pending upload.
  private _lastPendingKey: number | undefined;

  constructor(
    private readonly _opts: IImageAddonOptions,
    private readonly _renderer: ImageRenderer,
    private readonly _kittyStorage: KittyImageStorage,
    private readonly _coreTerminal: ITerminalExt
  ) {
    // Convert decoded size limit -> max encoded bytes.
    this._maxEncodedBytes = Math.ceil(this._opts.kittySizeLimit * 4 / 3);
    this._initialEncodedBytes = Math.min(Constants.DECODER_INITIAL_DATA, this._maxEncodedBytes);
    this._kittyStorage.onWipeAlternate = () => {
      this._cancelFileDisplays(file => file.bufferType === 'alternate');
      this._clearContentCache('alternate');
    };
    this._kittyStorage.onStorageImageDeleted = (storageId: number) => {
      for (let i = this._pendingDecodes.length - 1; i >= 0; --i) {
        if (this._pendingDecodes[i].storageId === storageId) {
          this._skipPendingDecode(i);
        }
      }
    };
  }

  public get isDecoding(): boolean {
    return this._inFlightDecodes > 0 || this._pendingDecodes.length > 0 || this._pendingTransmissions.size > 0;
  }

  private _acquireDecoder(): Base64Decoder {
    const reused = this._idleDecoders.pop();
    if (reused) {
      reused.init();
      return reused;
    }
    const created = new Base64Decoder(Constants.DECODER_KEEP_DATA, this._maxEncodedBytes, this._initialEncodedBytes);
    created.init();
    return created;
  }

  private _recycleDecoder(decoder: Base64Decoder): void {
    decoder.release();
    if (this._idleDecoders.length < 2) {
      this._idleDecoders.push(decoder);
    }
  }

  private _releaseContentEntry(entry: IContentCacheEntry): void {
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0) {
      entry.bitmap.close();
    }
  }

  private _clearContentCache(bufferType?: 'alternate' | 'normal'): void {
    for (const [k, entry] of [...this._contentCache.entries()]) {
      if (bufferType && entry.bufferType !== bufferType) continue;
      this._contentCache.delete(k);
      this._contentCacheBytes = Math.max(0, this._contentCacheBytes - entry.byteSize);
      this._releaseContentEntry(entry);
    }
  }

  private _storeInContentCache(
    rawBytes: Uint8Array,
    bitmap: ImageBitmap,
    bufferType: 'alternate' | 'normal'
  ): { bitmap: ImageBitmap; onRelease: () => void } | undefined {
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_CONTENT_CACHE_ITEM_BYTES) {
      return undefined;
    }
    const key = hashPngBytes(rawBytes);
    const existing = this._contentCache.get(key);
    if (existing && bytesEqual(existing.rawBytes, rawBytes)) {
      if (existing.bitmap !== bitmap) {
        bitmap.close();
      }
      return this._retainContentEntry(existing);
    }
    const bitmapBytes = bitmap.width * bitmap.height * 4;
    const itemSize = rawBytes.byteLength + bitmapBytes;
    if (itemSize > MAX_CONTENT_CACHE_BYTES) {
      return undefined;
    }
    while (
      this._contentCache.size >= MAX_CONTENT_CACHE_ENTRIES
      || this._contentCacheBytes + itemSize > MAX_CONTENT_CACHE_BYTES
    ) {
      const oldest = this._contentCache.entries().next().value as [string, IContentCacheEntry] | undefined;
      if (!oldest) break;
      this._contentCache.delete(oldest[0]);
      this._contentCacheBytes = Math.max(0, this._contentCacheBytes - oldest[1].byteSize);
      this._releaseContentEntry(oldest[1]);
    }
    if (existing && this._contentCache.get(key) === existing) {
      this._contentCache.delete(key);
      this._contentCacheBytes = Math.max(0, this._contentCacheBytes - existing.byteSize);
      this._releaseContentEntry(existing);
    }
    const entry: IContentCacheEntry = {
      key,
      rawBytes,
      bitmap,
      width: bitmap.width,
      height: bitmap.height,
      byteSize: itemSize,
      refs: 1,
      bufferType
    };
    this._contentCache.set(key, entry);
    this._contentCacheBytes += itemSize;
    return this._retainContentEntry(entry);
  }

  private _lookupContentCache(rawBytes: Uint8Array): { bitmap: ImageBitmap; width: number; height: number; onRelease: () => void } | undefined {
    if (this._contentCache.size === 0 || rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_CONTENT_CACHE_ITEM_BYTES) {
      return undefined;
    }
    const key = hashPngBytes(rawBytes);
    const entry = this._contentCache.get(key);
    if (!entry || !bytesEqual(entry.rawBytes, rawBytes)) {
      return undefined;
    }
    this._contentCache.delete(key);
    this._contentCache.set(key, entry);
    const lease = this._retainContentEntry(entry);
    return { bitmap: lease.bitmap, width: entry.width, height: entry.height, onRelease: lease.onRelease };
  }

  private _retainContentEntry(entry: IContentCacheEntry): { bitmap: ImageBitmap; onRelease: () => void } {
    entry.refs += 1;
    let released = false;
    return {
      bitmap: entry.bitmap,
      onRelease: () => {
        if (released) return;
        released = true;
        this._releaseContentEntry(entry);
      }
    };
  }

  public reset(): void {
    this._generation++;
    this._pendingDecodes.length = 0;
    for (const [c, file] of this._fileReads) {
      c.abort();
      file?.onSettled?.();
    }
    this._fileReads.clear();
    this._cleanupAllPending();
    if (this._activeDecoder) {
      this._recycleDecoder(this._activeDecoder);
      this._activeDecoder = null;
    }
    for (const d of this._idleDecoders) {
      d.release();
    }
    this._idleDecoders.length = 0;
    this._clearContentCache();
    this._kittyStorage.reset();
  }

  public dispose(): void {
    this.reset();
  }

  private _removePendingEntry(key: number): void {
    this._pendingTransmissions.delete(key);
    if (this._lastPendingKey === key) {
      this._lastPendingKey = undefined;
    }
  }

  private _cleanupAllPending(): void {
    for (const pending of this._pendingTransmissions.values()) {
      this._recycleDecoder(pending.decoder);
    }
    this._pendingTransmissions.clear();
    this._lastPendingKey = undefined;
  }

  public start(): void {
    this._aborted = false;
    this._decodeError = false;
    this._inControlData = true;
    this._controlLength = 0;
    this._parsedCommand = null;
    // Pre-calculate encoded limit once: base64 is 4 bytes encoded → 3 bytes decoded
    this._encodedSizeLimit = this._maxEncodedBytes;
    this._totalEncodedSize = 0;
    this._activeDecoder = null;
  }

  public put(data: Uint32Array, start: number, end: number): void {
    if (this._aborted) return;

    if (!this._inControlData) {
      this._streamPayload(data, start, end);
    } else {
      // Scan for semicolon
      let controlEnd = end;
      for (let i = start; i < end; i++) {
        if (data[i] === Constants.SEMICOLON) {
          this._inControlData = false;
          controlEnd = i;
          break;
        }
      }

      // Copy control data
      const copyLength = controlEnd - start;
      if (this._controlLength + copyLength > Constants.MAX_CONTROL_DATA_SIZE) {
        this._aborted = true;
        return;
      }
      this._controlData.set(data.subarray(start, controlEnd), this._controlLength);
      this._controlLength += copyLength;

      if (!this._inControlData) {
        // Found semicolon - parse control data early for validation
        this._parsedCommand = parseKittyCommand(this._parseControlDataString());

        // Early validation: i+I conflict
        if (this._parsedCommand.id !== undefined && this._parsedCommand.imageNumber !== undefined) {
          this._sendResponse(this._parsedCommand.id, 'EINVAL:cannot specify both i and I keys', this._parsedCommand.quiet ?? 0);
          this._aborted = true;
          return;
        }

        if (this._parsedCommand.transmission === 'f' && this._parsedCommand.more === 1) {
          this._sendResponse(this._parsedCommand.id ?? 0, 'EINVAL:chunked file path', this._parsedCommand.quiet ?? 0);
          this._aborted = true;
          return;
        }

        // Delete action doesn't need payload - skip streaming
        if (this._parsedCommand.action === KittyAction.DELETE) {
          return;
        }

        // Stream remaining as payload
        const payloadStart = controlEnd + 1;
        if (payloadStart < end) {
          this._streamPayload(data, payloadStart, end);
        }
      }
    }
  }

  // Stream payload bytes into the base64 decoder.
  private _streamPayload(data: Uint32Array, start: number, end: number): void {
    if (this._aborted) return;

    // Check size limit (compare encoded bytes against pre-calculated limit)
    // Include cumulative size from pending transmission for multi-chunk images.
    // Per spec, subsequent chunks may omit i=, so fall back to _lastPendingKey.
    const pendingKey = this._parsedCommand?.id ?? this._lastPendingKey ?? 0;
    const pending = this._pendingTransmissions.get(pendingKey);
    const previousEncodedSize = pending?.totalEncodedSize ?? 0;
    this._totalEncodedSize += end - start;
    const cumulativeEncodedSize = previousEncodedSize + this._totalEncodedSize;
    if (cumulativeEncodedSize > this._encodedSizeLimit) {
      const decoderToRelease = this._activeDecoder ?? pending?.decoder;
      if (decoderToRelease) {
        this._recycleDecoder(decoderToRelease);
      }
      this._activeDecoder = null;
      if (pending) {
        this._removePendingEntry(pendingKey);
      }
      this._aborted = true;
      return;
    }

    if (this._decodeError) return;

    if (pending?.decoder && !this._activeDecoder) {
      this._activeDecoder = pending.decoder;
    }
    if (!this._activeDecoder) {
      // Budget WASM capacity, including one page of decoder state and rounding.
      const decoderCapacity = this._maxEncodedBytes + 131072;
      if (decoderCapacity > this._opts.storageLimit * 1000000) {
        this._aborted = true;
        if (this._parsedCommand?.id !== undefined) {
          this._sendResponse(this._parsedCommand.id, 'ENOMEM:pending image budget exceeded', this._parsedCommand.quiet ?? 0);
        }
        return;
      }
      const maxPending = Math.max(1, Math.floor(this._opts.storageLimit * 1000000 / decoderCapacity));
      while (this._pendingTransmissions.size >= maxPending) {
        const oldest = this._pendingTransmissions.entries().next().value;
        if (!oldest) break;
        this._recycleDecoder(oldest[1].decoder);
        this._removePendingEntry(oldest[0]);
        if (oldest[1].cmd.id !== undefined) {
          this._sendResponse(oldest[1].cmd.id, 'ENOMEM:pending image budget exceeded', oldest[1].cmd.quiet ?? 0);
        }
      }
      let decoder: Base64Decoder;
      try {
        decoder = this._acquireDecoder();
      } catch (e) {
        // Why: wasm memory exhaustion must drop this image, not throw out of the parser and wedge the write queue.
        console.warn('KITTY: could not allocate decoder', e);
        this._aborted = true;
        if (this._parsedCommand?.id !== undefined) {
          this._sendResponse(this._parsedCommand.id, 'ENOMEM:could not allocate decoder', this._parsedCommand.quiet ?? 0);
        }
        return;
      }
      this._activeDecoder = decoder;
    }

    if (this._activeDecoder.put(data.subarray(start, end)) !== DECODER_OK) {
      this._recycleDecoder(this._activeDecoder);
      this._activeDecoder = null;
      this._decodeError = true;
      if (pending) {
        this._removePendingEntry(pendingKey);
      }
    }
  }

  public end(success: boolean): boolean | Promise<boolean> {
    if (this._aborted || !success) {
      if (this._activeDecoder) {
        this._recycleDecoder(this._activeDecoder);
        this._activeDecoder = null;
      }
      return true;
    }

    // No semicolon = no payload (delete, capability query)
    if (this._inControlData) {
      return this._handleNoPayloadCommand();
    }

    // Use command parsed early in put() - i+I already validated there
    const cmd = this._parsedCommand!;

    // Delete action was handled by skipping payload - just execute
    if (cmd.action === KittyAction.DELETE) {
      return this._handleDelete(cmd);
    }

    // Per spec, subsequent chunks may omit i=, so fall back to _lastPendingKey.
    const pendingKey = cmd.id ?? this._lastPendingKey ?? 0;
    const isMoreComing = cmd.more === 1;
    const pending = this._pendingTransmissions.get(pendingKey);

    if (isMoreComing) {
      if (this._activeDecoder) {
        if (pending) {
          pending.totalEncodedSize += this._totalEncodedSize;
          pending.decodeError = pending.decodeError || this._decodeError;
        } else {
          this._pendingTransmissions.set(pendingKey, {
            cmd: { ...cmd },
            decoder: this._activeDecoder,
            totalEncodedSize: this._totalEncodedSize,
            decodeError: this._decodeError
          });
        }
        this._lastPendingKey = pendingKey;
        this._activeDecoder = null;
      }
      return true;
    }

    // Final chunk received — clear the last pending key
    if (pending) {
      this._lastPendingKey = undefined;
    }

    let decodeError = this._decodeError;
    let finalCmd = cmd;
    let decoder = this._activeDecoder;

    if (pending) {
      finalCmd = pending.cmd;
      decoder = pending.decoder;
      decodeError = decodeError || pending.decodeError;
      this._pendingTransmissions.delete(pendingKey);
    }

    let imageBytes = new Uint8Array(0);
    if (decoder) {
      if (decoder.end() !== DECODER_OK) {
        decodeError = true;
      }
      imageBytes = decoder.data8;
    }
    this._activeDecoder = null;

    // Handle command first — handlers create Blob/ImageData from imageBytes,
    // which copies the data. Only then is it safe to release the decoder's
    // wasm memory that imageBytes points into.
    const result = this._handleCommandWithBytesAndCmd(finalCmd, imageBytes, decodeError);
    if (decoder) {
      this._recycleDecoder(decoder);
    }
    return result;
  }

  private _cancelFileDisplays(matches: (file: IPendingFileDisplay) => boolean): void {
    for (const [controller, file] of this._fileReads) {
      if (!file || !matches(file)) continue;
      this._fileReads.delete(controller);
      controller.abort();
      this._kittyStorage.discardPendingPlacement(file.kittyId, file.storageId);
      if (file.cmd.id !== undefined) {
        this._sendResponse(file.kittyId, 'OK', file.cmd.quiet ?? 0, file.cmd.placementId);
      }
      file.onSettled?.();
    }
  }

  private _removeFilePlacements(id?: number, placementId?: number): void {
    for (const file of this._fileReads.values()) {
      if (file && (id === undefined || file.kittyId === id)
        && (placementId === undefined || file.cmd.placementId === placementId)) {
        this._kittyStorage.discardPendingPlacement(file.kittyId, file.storageId);
      }
    }
  }

  private _handleFile(cmd: IKittyCommand, bytes: Uint8Array, decodeError: boolean): boolean | Promise<boolean> {
    const reader = this._opts.readKittyFile;
    const action = cmd.action ?? 't';
    if (!reader) {
      this._sendResponse(cmd.id ?? 0, 'ENOTSUP:file transmission unavailable', cmd.quiet ?? 0);
      return true;
    }
    const offset = cmd.fileOffset ?? 0;
    const length = cmd.fileSize;
    if (decodeError || bytes.length === 0 || bytes.length > 4096 || cmd.more === 1
      || !['t', 'T', 'q'].includes(action) || !Number.isSafeInteger(offset) || offset < 0
      || (length !== undefined && (!Number.isSafeInteger(length) || length <= 0 || length > this._opts.kittySizeLimit))) {
      this._sendResponse(cmd.id ?? 0, 'EINVAL:invalid file transmission', cmd.quiet ?? 0);
      return true;
    }
    let path: string;
    try {
      path = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      if (path.includes('\0')) throw new Error('invalid file path');
    } catch {
      this._sendResponse(cmd.id ?? 0, 'EINVAL:file transmission failed', cmd.quiet ?? 0);
      return true;
    }

    const generation = this._generation;
    const controller = new AbortController();

    if (
      action === KittyAction.TRANSMIT_DISPLAY
      && cmd.unicodePlaceholder !== 1
      && (cmd.format ?? KittyFormat.RGBA) === KittyFormat.PNG
      && Boolean(window.createImageBitmap)
      && !cmd.compression
      && !(cmd.xOffset && cmd.xOffset > 0)
      && !(cmd.yOffset && cmd.yOffset > 0)
      && cmd.columns !== undefined && cmd.columns > 0
      && cmd.rows !== undefined && cmd.rows > 0
    ) {
      const cw = this._renderer.dimensions?.css.cell.width || CELL_SIZE_DEFAULT.width;
      const ch = this._renderer.dimensions?.css.cell.height || CELL_SIZE_DEFAULT.height;
      const destW = Math.max(1, Math.floor(cmd.columns * cw));
      const destH = Math.max(1, Math.floor(cmd.rows * ch));
      if (destW * destH > this._opts.pixelLimit) {
        this._sendResponse(cmd.id ?? 0, 'EINVAL:image exceeds pixel limit', cmd.quiet ?? 0, cmd.placementId);
        return true;
      }
      const kittyId = this._kittyStorage.allocateImageId(cmd.id);
      const layer: ImageLayer = (cmd.zIndex !== undefined && cmd.zIndex < 0) ? 'bottom' : 'top';
      const zIndex = cmd.zIndex ?? 0;
      const scrolling = cmd.cursorMovement !== 1;
      const buffer = this._coreTerminal._core.buffer;
      const savedX = buffer.x;
      const pendingPixels = destW * destH;
      const storageId = this._kittyStorage.addPendingImage(
        kittyId, scrolling, layer, zIndex, cmd.columns, cmd.rows, pendingPixels,
        { scaleToGrid: true, cropX: cmd.x, cropY: cmd.y, cropW: cmd.sourceWidth, cropH: cmd.sourceHeight }, false
      );
      if (!storageId) {
        if (cmd.id !== undefined) this._sendResponse(kittyId, 'ENOMEM:image exceeds storage limit', cmd.quiet ?? 0, cmd.placementId);
        return true;
      }
      if (scrolling) {
        buffer.x = Math.min(savedX + cmd.columns, this._coreTerminal.cols);
      }
      const bufferType = this._coreTerminal.buffer.active.type;
      const respond = cmd.id !== undefined;
      const file: IPendingFileDisplay = { kittyId, storageId, cmd, bufferType };
      this._fileReads.set(controller, file);
      void (async (): Promise<void> => {
        try {
          const data = await reader({ path, offset, length, signal: controller.signal });
          if (generation !== this._generation || controller.signal.aborted) return;
          if (data.byteLength === 0 || data.byteLength > Math.min(this._opts.kittySizeLimit, this._opts.storageLimit * 1000000)
            || (length !== undefined && data.byteLength !== length)) {
            throw new Error('invalid file extent');
          }
          const metrics = imageType(data.subarray(0, 32));
          if (
            metrics.mime !== 'image/png'
            || !(metrics.width > 0)
            || !(metrics.height > 0)
            || metrics.width * metrics.height > this._opts.pixelLimit
          ) {
            throw new Error('invalid PNG');
          }
          const rect = this._resolveCropRect(metrics.width, metrics.height, cmd);
          if (!rect) throw new Error('invalid source rectangle');
          const blob = new Blob([data as BlobPart], { type: 'image/png' });
          // Storage IDs follow command order, even if reads finish in reverse.
          this._cancelFileDisplays(older => older.kittyId === kittyId && older.storageId < storageId);
          const placed = this._kittyStorage.hasStorageImage(storageId);
          this._kittyStorage.storeImage(kittyId, {
            data: blob,
            width: metrics.width,
            height: metrics.height,
            pngValid: true,
            format: KittyFormat.PNG,
            compression: ''
          }, false, placed ? storageId : undefined);
          if (!placed) {
            if (respond) this._sendResponse(kittyId, 'OK', cmd.quiet ?? 0, cmd.placementId);
            return;
          }
          const imgEntry = this._kittyStorage.getImage(kittyId);
          const cached = this._lookupContentCache(data);
          if (cached) {
            this._kittyStorage.setDecodedBitmap(kittyId, cached.bitmap, bufferType, cached.onRelease);
            const lease = this._kittyStorage.retainDecodedBitmap(kittyId);
            if (lease) {
              if (!this._kittyStorage.completePendingImage(storageId, lease.bitmap, {
                cropX: rect.cropX, cropY: rect.cropY, cropW: rect.cropW, cropH: rect.cropH,
                sharedBitmap: true, onRelease: lease.onRelease
              })) {
                lease.onRelease();
              }
            }
            if (respond) this._sendResponse(kittyId, 'OK', cmd.quiet ?? 0, cmd.placementId);
            return;
          }
          const rawCopy = data.byteLength <= MAX_CONTENT_CACHE_ITEM_BYTES ? data.slice() : undefined;
          this._enqueuePngDecode({
            generation,
            storageId,
            kittyId,
            imageEntry: imgEntry,
            bufferType,
            blob,
            rawBytes: rawCopy,
            cropX: rect.cropX,
            cropY: rect.cropY,
            cropW: rect.cropW,
            cropH: rect.cropH,
            quiet: cmd.quiet ?? 0,
            placementId: cmd.placementId,
            respondOnComplete: respond
          });
        } catch {
          if (generation === this._generation && !controller.signal.aborted) {
            this._kittyStorage.discardPendingPlacement(kittyId, storageId);
            if (respond) {
              this._sendResponse(kittyId, 'EINVAL:file transmission failed', cmd.quiet ?? 0, cmd.placementId);
            }
          }
        } finally {
          if (this._fileReads.delete(controller)) file.onSettled?.();
        }
      })();
      return true;
    }

    this._fileReads.set(controller, undefined);
    return (async () => {
      try {
        const data = await reader({ path, offset, length, signal: controller.signal });
        if (generation !== this._generation || controller.signal.aborted) return true;
        if (data.byteLength === 0 || data.byteLength > Math.min(this._opts.kittySizeLimit, this._opts.storageLimit * 1000000)
          || (length !== undefined && data.byteLength !== length)) throw new Error('invalid file extent');
        return await this._handleCommandWithBytesAndCmd({ ...cmd, transmission: 'd' }, data, false);
      } catch {
        if (generation === this._generation && !controller.signal.aborted) {
          this._sendResponse(cmd.id ?? 0, 'EINVAL:file transmission failed', cmd.quiet ?? 0);
        }
        return true;
      } finally {
        this._fileReads.delete(controller);
      }
    })();
  }

  // Command handling

  private _parseControlDataString(): string {
    let str = '';
    for (let i = 0; i < this._controlLength; i++) {
      str += String.fromCodePoint(this._controlData[i]);
    }
    return str;
  }

  private _handleNoPayloadCommand(): boolean | Promise<boolean> {
    const cmd = parseKittyCommand(this._parseControlDataString());

    // Per spec: specifying both i and I is an error
    if (cmd.id !== undefined && cmd.imageNumber !== undefined) {
      this._sendResponse(cmd.id, 'EINVAL:cannot specify both i and I keys', cmd.quiet ?? 0);
      return true;
    }

    const action = cmd.action ?? 't';

    switch (action) {
      case KittyAction.DELETE:
        return this._handleDelete(cmd);
      case KittyAction.QUERY:
        return this._handleQuery(cmd, new Uint8Array(0), false);
      case KittyAction.PLACEMENT:
        return this._handlePlacement(cmd);
      default:
        // TODO: Implement remaining actions when needed:
        // - a=f (frame): animation frame operations
        // - a=a (animation): animation control
        // - a=c (compose): compose images
        if (cmd.id !== undefined) {
          this._sendResponse(cmd.id, 'EINVAL:unsupported action', cmd.quiet ?? 0);
        }
        return true;
    }
  }

  private _handleCommandWithBytesAndCmd(cmd: IKittyCommand, bytes: Uint8Array, decodeError: boolean): boolean | Promise<boolean> {
    if (cmd.transmission === 'f') return this._handleFile(cmd, bytes, decodeError);
    const action = cmd.action ?? 't';

    switch (action) {
      case KittyAction.TRANSMIT: {
        const result = this._handleTransmit(cmd, bytes, decodeError);
        // Only send response when _handleTransmit didn't already respond
        // (it handles unsupported transmission medium responses internally)
        if ((cmd.transmission ?? 'd') === 'd' && cmd.id !== undefined) {
          if (decodeError) {
            this._sendResponse(cmd.id, 'EINVAL:invalid base64 data', cmd.quiet ?? 0);
          } else if (bytes.length > 0) {
            this._sendResponse(cmd.id, 'OK', cmd.quiet ?? 0);
          }
        }
        return result;
      }
      case KittyAction.TRANSMIT_DISPLAY:
        return this._handleTransmitDisplay(cmd, bytes, decodeError);
      case KittyAction.QUERY:
        return this._handleQuery(cmd, bytes, decodeError);
      case KittyAction.PLACEMENT:
        // a=p ignores any payload — image data was already transmitted
        return this._handlePlacement(cmd);
      default:
        // TODO: Implement remaining actions when needed:
        // - a=f (frame): animation frame operations
        // - a=a (animation): animation control
        // - a=c (compose): compose images
        if (cmd.id !== undefined) {
          this._sendResponse(cmd.id, 'EINVAL:unsupported action', cmd.quiet ?? 0);
        }
        return true;
    }
  }

  private _handlePlacement(cmd: IKittyCommand): boolean | Promise<boolean> {
    if (cmd.id === undefined) {
      return true;
    }
    const id = cmd.id;
    for (const pending of this._fileReads.values()) {
      if (pending?.kittyId !== id) continue;
      const generation = this._generation;
      // Only a dependent put pauses the parser. Admission and cancellation both wake it.
      return new Promise<void>(resolve => {
        pending.onSettled = resolve;
      }).then(() => generation === this._generation ? this._handlePlacement(cmd) : true);
    }
    const image = this._kittyStorage.getImage(id);
    if (!image) {
      this._sendResponse(id, 'ENOENT:image not found', cmd.quiet ?? 0, cmd.placementId);
      return true;
    }
    if (cmd.unicodePlaceholder !== 1 && this._tryPlaceCached(image, cmd)) {
      this._sendResponse(id, 'OK', cmd.quiet ?? 0, cmd.placementId);
      return true;
    }
    if (cmd.unicodePlaceholder !== 1 && this._tryScheduleAsyncPngDisplay(image, cmd, true, cmd.placementId)) {
      return true;
    }
    const result = cmd.unicodePlaceholder === 1
      ? this._placeVirtual(image, cmd)
      : this._displayImage(image, cmd);
    return result.then(success => {
      this._sendResponse(id, success ? 'OK' : 'EINVAL:image rendering failed', cmd.quiet ?? 0, cmd.placementId);
      return true;
    });
  }

  private _handleTransmit(
    cmd: IKittyCommand,
    bytes: Uint8Array,
    decodeError: boolean,
    retainVirtual = false,
    outStored?: { id: number; rawCopy?: Uint8Array }
  ): boolean {
    const transmission = cmd.transmission ?? 'd';
    if (transmission !== 'd') {
      if (cmd.id !== undefined) {
        this._sendResponse(cmd.id, 'EINVAL:unsupported transmission medium', cmd.quiet ?? 0);
      }
      return true;
    }

    if (decodeError || bytes.length === 0) return true;

    const format = (cmd.format ?? KittyFormat.RGBA) as 24 | 32 | 100;
    const compression = cmd.compression ?? '';
    let width = cmd.width ?? 0;
    let height = cmd.height ?? 0;
    let pngValid: boolean | undefined;
    const isPng = format === KittyFormat.PNG && !compression;
    if (isPng) {
      const header = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice(0, 32);
      const metrics = imageType(header);
      pngValid = metrics.mime === 'image/png' && metrics.width > 0 && metrics.height > 0;
      if (pngValid) {
        width = metrics.width;
        height = metrics.height;
      }
    }
    if (cmd.id !== undefined && this._fileReads.size) {
      this._cancelFileDisplays(file => file.kittyId === cmd.id);
    }
    const storedId = this._kittyStorage.storeImage(cmd.id, {
      data: new Blob([bytes as BlobPart], { type: isPng ? 'image/png' : '' }),
      width,
      height,
      pngValid,
      format,
      compression
    }, retainVirtual);
    if (isPng && pngValid) {
      const cached = this._lookupContentCache(bytes);
      if (cached) {
        const bufType = this._coreTerminal.buffer.active.type;
        this._kittyStorage.setDecodedBitmap(storedId, cached.bitmap, bufType, cached.onRelease);
      } else if (outStored && bytes.byteLength <= MAX_CONTENT_CACHE_ITEM_BYTES) {
        outStored.rawCopy = bytes.slice();
      }
    }
    if (outStored) {
      outStored.id = storedId;
    }
    return true;
  }

  private _handleTransmitDisplay(cmd: IKittyCommand, bytes: Uint8Array, decodeError: boolean): boolean | Promise<boolean> {
    if (decodeError) {
      if (cmd.id !== undefined) {
        this._sendResponse(cmd.id, 'EINVAL:invalid base64 data', cmd.quiet ?? 0);
      }
      return true;
    }

    const virtual = cmd.unicodePlaceholder === 1;
    const outStored: { id: number; rawCopy?: Uint8Array } = { id: 0 };
    this._handleTransmit(cmd, bytes, decodeError, virtual, outStored);

    const id = outStored.id || cmd.id || this._kittyStorage.lastImageId;
    const image = this._kittyStorage.getImage(id);
    if (image) {
      if (!virtual && this._tryPlaceCached(image, cmd)) {
        if (cmd.id !== undefined) {
          this._sendResponse(id, 'OK', cmd.quiet ?? 0, cmd.placementId);
        }
        return true;
      }
      if (!virtual && this._tryScheduleAsyncPngDisplay(image, cmd, cmd.id !== undefined, cmd.placementId, outStored.rawCopy)) {
        return true;
      }
      const result = virtual
        ? this._placeVirtual(image, cmd, true)
        : this._displayImage(image, cmd);
      if (cmd.id !== undefined) {
        return result.then(success => {
          this._sendResponse(id, success ? 'OK' : 'EINVAL:image rendering failed', cmd.quiet ?? 0);
          return true;
        });
      }
      return result.then(() => true);
    }
    return true;
  }

  private _handleQuery(cmd: IKittyCommand, bytes: Uint8Array, decodeError: boolean): boolean {
    const id = cmd.id ?? 0;
    const quiet = cmd.quiet ?? 0;

    const transmission = cmd.transmission ?? 'd';
    if (transmission !== 'd') {
      this._sendResponse(id, 'EINVAL:unsupported transmission medium', quiet);
      return true;
    }

    // Check decode error first (invalid base64)
    if (decodeError) {
      this._sendResponse(id, 'EINVAL:invalid base64 data', quiet);
      return true;
    }

    // Capability query (no payload) - just respond OK
    if (bytes.length === 0) {
      this._sendResponse(id, 'OK', quiet);
      return true;
    }

    const format = cmd.format ?? KittyFormat.RGBA;

    if (format === KittyFormat.PNG) {
      this._sendResponse(id, 'OK', quiet);
    } else {
      const width = cmd.width ?? 0;
      const height = cmd.height ?? 0;

      if (!width || !height) {
        this._sendResponse(id, 'EINVAL:width and height required for raw pixel data', quiet);
        return true;
      }

      const bytesPerPixel = format === KittyFormat.RGBA ? KittyPixelConstants.BYTES_PER_PIXEL_RGBA : KittyPixelConstants.BYTES_PER_PIXEL_RGB;
      const expectedBytes = width * height * bytesPerPixel;

      if (bytes.length < expectedBytes) {
        this._sendResponse(id, `EINVAL:insufficient pixel data`, quiet);
        return true;
      }

      this._sendResponse(id, 'OK', quiet);
    }
    return true;
  }

  private _handleDelete(cmd: IKittyCommand): boolean {
    // Per spec: default delete selector is 'a' (delete all visible placements)
    const selector = cmd.deleteSelector ?? 'a';

    switch (selector) {
      case 'a':
        this._removeFilePlacements();
        this._kittyStorage.deletePhysicalPlacements();
        break;
      case 'A':
        this._cancelFileDisplays(() => true);
        this._cleanupAllPending();
        this._clearContentCache();
        this._kittyStorage.deleteAll(true);
        break;
      case 'i':
      case 'I':
        if (cmd.id !== undefined) {
          if (selector === 'I') {
            this._cancelFileDisplays(file => file.kittyId === cmd.id
              && (cmd.placementId === undefined || cmd.placementId === file.cmd.placementId));
            const pending = this._pendingTransmissions.get(cmd.id);
            if (pending) this._recycleDecoder(pending.decoder);
            this._removePendingEntry(cmd.id);
            this._kittyStorage.deleteById(cmd.id, cmd.placementId);
          } else {
            this._removeFilePlacements(cmd.id, cmd.placementId);
            this._kittyStorage.deletePlacementsById(cmd.id, cmd.placementId);
          }
        }
        break;
      default:
        // Unsupported selectors (c, n, p, q, r, x, y, z, f) — ignore for now
        break;
    }
    return true;
  }

  private _sendResponse(id: number, message: string, quiet: number, placementId?: number): void {
    const isOk = message === 'OK';
    if (isOk && quiet >= 1) return;
    if (!isOk && quiet >= 2) return;

    const pPart = placementId ? `,p=${placementId}` : '';
    const response = `\x1b_Gi=${id}${pPart};${message}\x1b\\`;
    this._coreTerminal._core.coreService.triggerDataEvent(response);
  }

  // Image display

  private _resolveCropRect(origWidth: number, origHeight: number, cmd: IKittyCommand): { cropX: number; cropY: number; cropW: number; cropH: number } | undefined {
    const cropX = Math.max(0, cmd.x ?? 0);
    const cropY = Math.max(0, cmd.y ?? 0);
    const maxCropW = Math.max(0, origWidth - cropX);
    const maxCropH = Math.max(0, origHeight - cropY);
    const cropW = Math.max(0, Math.min(cmd.sourceWidth || maxCropW, maxCropW));
    const cropH = Math.max(0, Math.min(cmd.sourceHeight || maxCropH, maxCropH));
    if (cropW === 0 || cropH === 0) {
      return undefined;
    }
    return { cropX, cropY, cropW, cropH };
  }

  private _tryPlaceCached(image: IKittyImageData, cmd: IKittyCommand): boolean {
    if (!image.decodedBitmap) {
      return false;
    }
    const cw = this._renderer.dimensions?.css.cell.width || CELL_SIZE_DEFAULT.width;
    const ch = this._renderer.dimensions?.css.cell.height || CELL_SIZE_DEFAULT.height;
    const xOffset = Math.min(Math.max(0, cmd.xOffset ?? 0), cw - 1);
    const yOffset = Math.min(Math.max(0, cmd.yOffset ?? 0), ch - 1);
    if (xOffset !== 0 || yOffset !== 0) {
      return false;
    }
    const origWidth = image.width > 0 ? image.width : image.decodedBitmap.width;
    const origHeight = image.height > 0 ? image.height : image.decodedBitmap.height;
    const rect = this._resolveCropRect(origWidth, origHeight, cmd);
    if (!rect) {
      return false;
    }
    const { cropX, cropY, cropW, cropH } = rect;
    const grid = this._placementGrid({ width: cropW, height: cropH }, cmd, cw, ch);
    const w = (cmd.columns !== undefined || cmd.rows !== undefined)
      ? Math.max(1, Math.floor(grid.cols * cw))
      : cropW;
    const h = (cmd.columns !== undefined || cmd.rows !== undefined)
      ? Math.max(1, Math.floor(grid.rows * ch))
      : cropH;
    if (w * h > this._opts.pixelLimit) {
      return false;
    }
    const lease = this._kittyStorage.retainDecodedBitmap(image.id);
    if (!lease) {
      return false;
    }
    this._commitBitmap(image.id, lease.bitmap, grid.cols, grid.rows, cmd, {
      cropX,
      cropY,
      cropW,
      cropH,
      sharedBitmap: true,
      onRelease: lease.onRelease
    });
    return true;
  }

  private _skipPendingDecode(index: number): void {
    const [job] = this._pendingDecodes.splice(index, 1);
    if (job.respondOnComplete && job.generation === this._generation) {
      this._sendResponse(job.kittyId, 'OK', job.quiet, job.placementId);
    }
  }

  private _enqueuePngDecode(job: IPendingPngDecode): void {
    for (let i = this._pendingDecodes.length - 1; i >= 0; --i) {
      if (this._pendingDecodes[i].kittyId === job.kittyId) {
        this._skipPendingDecode(i);
      }
    }
    this._pendingDecodes.push(job);
    this._pumpPendingDecodes();
  }

  private _tryScheduleAsyncPngDisplay(
    image: IKittyImageData,
    cmd: IKittyCommand,
    respondOnComplete: boolean,
    responsePlacementId?: number,
    rawBytesCopy?: Uint8Array
  ): boolean {
    if (image.format !== KittyFormat.PNG || image.compression === KittyCompression.ZLIB || image.pngValid !== true || !window.createImageBitmap) {
      return false;
    }
    const cw = this._renderer.dimensions?.css.cell.width || CELL_SIZE_DEFAULT.width;
    const ch = this._renderer.dimensions?.css.cell.height || CELL_SIZE_DEFAULT.height;
    const xOffset = Math.min(Math.max(0, cmd.xOffset ?? 0), cw - 1);
    const yOffset = Math.min(Math.max(0, cmd.yOffset ?? 0), ch - 1);
    if (xOffset !== 0 || yOffset !== 0) {
      return false;
    }
    const origWidth = image.width;
    const origHeight = image.height;
    if (!(origWidth > 0) || !(origHeight > 0) || origWidth * origHeight > this._opts.pixelLimit) {
      if (respondOnComplete) {
        this._sendResponse(image.id, 'EINVAL:image rendering failed', cmd.quiet ?? 0, responsePlacementId);
      }
      return true;
    }
    const rect = this._resolveCropRect(origWidth, origHeight, cmd);
    if (!rect) {
      if (respondOnComplete) {
        this._sendResponse(image.id, 'EINVAL:image rendering failed', cmd.quiet ?? 0, responsePlacementId);
      }
      return true;
    }
    const { cropX, cropY, cropW, cropH } = rect;
    const grid = this._placementGrid({ width: cropW, height: cropH }, cmd, cw, ch);
    const imgCols = grid.cols;
    const imgRows = grid.rows;
    const w = (cmd.columns !== undefined || cmd.rows !== undefined)
      ? Math.max(1, Math.floor(imgCols * cw))
      : cropW;
    const h = (cmd.columns !== undefined || cmd.rows !== undefined)
      ? Math.max(1, Math.floor(imgRows * ch))
      : cropH;
    if (w * h > this._opts.pixelLimit) {
      if (respondOnComplete) {
        this._sendResponse(image.id, 'EINVAL:image rendering failed', cmd.quiet ?? 0, responsePlacementId);
      }
      return true;
    }

    const buffer = this._coreTerminal._core.buffer;
    const savedX = buffer.x;
    const bufferType = this._coreTerminal.buffer.active.type;
    const layer: ImageLayer = (cmd.zIndex !== undefined && cmd.zIndex < 0) ? 'bottom' : 'top';
    const zIndex = cmd.zIndex ?? 0;
    const scrolling = cmd.cursorMovement !== 1;
    const scaleToGrid = cmd.columns !== undefined || cmd.rows !== undefined;
    const storageId = this._kittyStorage.addPendingImage(
      image.id, scrolling, layer, zIndex, imgCols, imgRows, w * h,
      { cropX, cropY, cropW: scaleToGrid ? cmd.sourceWidth : cropW, cropH: scaleToGrid ? cmd.sourceHeight : cropH, scaleToGrid }
    );
    if (!storageId) {
      if (respondOnComplete) this._sendResponse(image.id, 'ENOMEM:image exceeds storage limit', cmd.quiet ?? 0, responsePlacementId);
      return true;
    }
    if (scrolling) {
      buffer.x = Math.min(savedX + imgCols, this._coreTerminal.cols);
    }
    this._enqueuePngDecode({
      generation: this._generation,
      storageId,
      kittyId: image.id,
      imageEntry: image,
      bufferType,
      blob: image.data,
      rawBytes: rawBytesCopy,
      cropX,
      cropY,
      cropW,
      cropH,
      quiet: cmd.quiet ?? 0,
      placementId: responsePlacementId,
      respondOnComplete
    });
    return true;
  }

  private _attachDecodedBitmapToJob(
    job: IPendingPngDecode,
    bitmap: ImageBitmap,
    externalRelease?: () => void
  ): void {
    const isCurrentEntry = !job.imageEntry || this._kittyStorage.getImage(job.kittyId) === job.imageEntry;
    if (!isCurrentEntry) {
      if (!this._kittyStorage.completePendingImage(job.storageId, bitmap, {
        cropX: job.cropX,
        cropY: job.cropY,
        cropW: job.cropW,
        cropH: job.cropH,
        sharedBitmap: Boolean(externalRelease),
        onRelease: externalRelease
      })) {
        if (externalRelease) externalRelease();
        else bitmap.close();
      }
      if (job.respondOnComplete) {
        this._sendResponse(job.kittyId, 'OK', job.quiet, job.placementId);
      }
      return;
    }
    this._kittyStorage.setDecodedBitmap(job.kittyId, bitmap, job.bufferType, externalRelease);
    const lease = this._kittyStorage.retainDecodedBitmap(job.kittyId);
    if (lease) {
      if (!this._kittyStorage.completePendingImage(job.storageId, lease.bitmap, {
        cropX: job.cropX,
        cropY: job.cropY,
        cropW: job.cropW,
        cropH: job.cropH,
        sharedBitmap: true,
        onRelease: lease.onRelease
      })) {
        lease.onRelease();
      }
    }
    if (job.respondOnComplete) {
      this._sendResponse(job.kittyId, 'OK', job.quiet, job.placementId);
    }
  }

  private _pumpPendingDecodes(): void {
    while (this._activeDecodeCount < MAX_CONCURRENT_PNG_DECODES && this._pendingDecodes.length > 0) {
      const job = this._pendingDecodes.pop()!;
      if (job.generation !== this._generation) {
        continue;
      }
      if (!this._kittyStorage.hasStorageImage(job.storageId)) {
        if (job.respondOnComplete) {
          this._sendResponse(job.kittyId, 'OK', job.quiet, job.placementId);
        }
        continue;
      }
      if (job.rawBytes) {
        const cached = this._lookupContentCache(job.rawBytes);
        if (cached) {
          this._attachDecodedBitmapToJob(job, cached.bitmap, cached.onRelease);
          continue;
        }
      }
      this._activeDecodeCount++;
      this._inFlightDecodes++;
      const decodePromise = createImageBitmap(job.blob);
      const finishDecode = (failed: boolean): void => {
        this._activeDecodeCount = Math.max(0, this._activeDecodeCount - 1);
        this._inFlightDecodes = Math.max(0, this._inFlightDecodes - 1);
        if (failed && job.generation === this._generation && this._inFlightDecodes === 0 && this._pendingDecodes.length === 0) {
          this._renderer.refreshAll();
        }
        this._pumpPendingDecodes();
      };
      decodePromise.then(
        bitmap => {
          try {
            if (
              job.generation !== this._generation
              || (job.bufferType === 'alternate' && this._coreTerminal.buffer.active.type !== 'alternate')
            ) {
              bitmap.close();
              return;
            }
            const cachedLease = job.rawBytes
              ? this._storeInContentCache(job.rawBytes, bitmap, job.bufferType)
              : undefined;
            if (cachedLease) {
              this._attachDecodedBitmapToJob(job, cachedLease.bitmap, cachedLease.onRelease);
            } else {
              this._attachDecodedBitmapToJob(job, bitmap);
            }
          } finally {
            finishDecode(false);
          }
        },
        () => {
          try {
            if (job.generation === this._generation) {
              this._kittyStorage.discardPendingPlacement(job.kittyId, job.storageId);
              if (job.respondOnComplete) {
                this._sendResponse(job.kittyId, 'EINVAL:image rendering failed', job.quiet, job.placementId);
              }
            }
          } finally {
            finishDecode(true);
          }
        }
      );
    }
  }

  private _displayImage(image: IKittyImageData, cmd: IKittyCommand): Promise<boolean> {
    return this._decodeAndDisplay(image, cmd)
      .then(() => true)
      .catch(() => false);
  }

  private async _decodeAndDisplay(image: IKittyImageData, cmd: IKittyCommand): Promise<void> {
    const generation = this._generation;
    this._inFlightDecodes++;
    let bitmap: ImageBitmap | undefined;
    let committed = false;

    try {
      const cw = this._renderer.dimensions?.css.cell.width || CELL_SIZE_DEFAULT.width;
      const ch = this._renderer.dimensions?.css.cell.height || CELL_SIZE_DEFAULT.height;
      const xOffset = Math.min(Math.max(0, cmd.xOffset ?? 0), cw - 1);
      const yOffset = Math.min(Math.max(0, cmd.yOffset ?? 0), ch - 1);

      let imgCols: number;
      let imgRows: number;
      let w: number;
      let h: number;
      let origWidth: number;
      let origHeight: number;
      let cropX = 0;
      let cropY = 0;
      let cropW: number;
      let cropH: number;

      if (image.format === KittyFormat.PNG && image.compression !== KittyCompression.ZLIB && Boolean(window.createImageBitmap)) {
        if (image.pngValid === false) {
          throw new RangeError('PNG exceeds pixel limit or has invalid dimensions');
        }
        if (image.pngValid === true) {
          origWidth = image.width;
          origHeight = image.height;
        } else {
          const header = new Uint8Array(await image.data.slice(0, 32).arrayBuffer());
          if (generation !== this._generation) throw new Error('image decode canceled');
          const metrics = imageType(header);
          if (metrics.mime !== 'image/png' || !(metrics.width > 0) || !(metrics.height > 0)) {
            throw new RangeError('PNG exceeds pixel limit or has invalid dimensions');
          }
          origWidth = metrics.width;
          origHeight = metrics.height;
        }
        if (origWidth * origHeight > this._opts.pixelLimit) {
          throw new RangeError('PNG exceeds pixel limit or has invalid dimensions');
        }
        const rect = this._resolveCropRect(origWidth, origHeight, cmd);
        if (!rect) {
          throw new Error('invalid source rectangle');
        }
        ({ cropX, cropY, cropW, cropH } = rect);
        const grid = this._placementGrid({ width: cropW, height: cropH }, cmd, cw, ch);
        imgCols = grid.cols;
        imgRows = grid.rows;
        w = cropW;
        h = cropH;
        if (cmd.columns !== undefined || cmd.rows !== undefined) {
          w = Math.max(1, Math.floor(imgCols * cw));
          h = Math.max(1, Math.floor(imgRows * ch));
        }
        if (w * h > this._opts.pixelLimit) {
          throw new Error('image exceeds pixel limit');
        }
        bitmap = await createImageBitmap(image.data);
        if (generation !== this._generation) throw new Error('image decode canceled');
        const bufTypePng = this._coreTerminal.buffer.active.type;
        if (xOffset === 0 && yOffset === 0) {
          this._kittyStorage.setDecodedBitmap(image.id, bitmap, bufTypePng);
          const lease = this._kittyStorage.retainDecodedBitmap(image.id);
          if (lease) {
            this._commitBitmap(image.id, lease.bitmap, imgCols, imgRows, cmd, {
              cropX, cropY, cropW, cropH, sharedBitmap: true, onRelease: lease.onRelease
            });
            bitmap = undefined;
            committed = true;
            return;
          }
        }
      } else {
        bitmap = await this._createBitmap(image);
        if (generation !== this._generation) throw new Error('image decode canceled');
        origWidth = bitmap.width;
        origHeight = bitmap.height;
        cropX = Math.max(0, cmd.x ?? 0);
        cropY = Math.max(0, cmd.y ?? 0);
        const cropped = this._cropImage(bitmap, cmd);
        bitmap = cropped instanceof Promise ? await cropped : cropped;
        cropW = bitmap.width;
        cropH = bitmap.height;

        const grid = this._placementGrid(bitmap, cmd, cw, ch);
        imgCols = grid.cols;
        imgRows = grid.rows;
        w = bitmap.width;
        h = bitmap.height;
        if (cmd.columns !== undefined || cmd.rows !== undefined) {
          w = Math.max(1, Math.floor(imgCols * cw));
          h = Math.max(1, Math.floor(imgRows * ch));
        }
        if (w * h > this._opts.pixelLimit) {
          throw new Error('image exceeds pixel limit');
        }
        if (w !== bitmap.width || h !== bitmap.height) {
          const scaled = await createImageBitmap(bitmap, { resizeWidth: w, resizeHeight: h });
          bitmap.close();
          bitmap = scaled;
        }
      }

      if (xOffset !== 0 || yOffset !== 0) {
        // Per spec: X/Y is not added to c/r area. When c/r are explicit, the
        // total placement area remains c*cw × r*ch pixels and the offset image
        // is clipped to fit. When c/r are unset, the padded canvas determines
        // the natural cell dimensions.
        const isPngBranch = image.format === KittyFormat.PNG && image.compression !== KittyCompression.ZLIB && Boolean(window.createImageBitmap);
        const canvasW = (cmd.columns !== undefined) ? Math.max(1, Math.floor(imgCols * cw)) : w + xOffset;
        const canvasH = (cmd.rows !== undefined) ? Math.max(1, Math.floor(imgRows * ch)) : h + yOffset;
        const offsetCanvas = ImageRenderer.createCanvas(window.document, canvasW, canvasH);
        const offsetCtx = offsetCanvas.getContext('2d');
        if (!offsetCtx) {
          throw new Error('Failed to create offset canvas context');
        }
        if (isPngBranch) {
          offsetCtx.drawImage(bitmap, cropX, cropY, cropW, cropH, xOffset, yOffset, w, h);
        } else {
          offsetCtx.drawImage(bitmap, xOffset, yOffset);
        }

        const offsetBitmap = await createImageBitmap(offsetCanvas);
        offsetCanvas.width = offsetCanvas.height = 0;
        bitmap.close();
        bitmap = offsetBitmap;
        w = bitmap.width;
        h = bitmap.height;
        if (w * h > this._opts.pixelLimit) {
          throw new Error('image exceeds pixel limit');
        }
        if (cmd.columns === undefined) {
          imgCols = Math.ceil(bitmap.width / cw);
        }
        if (cmd.rows === undefined) {
          imgRows = Math.ceil(bitmap.height / ch);
        }
      }

      if (generation !== this._generation) throw new Error('image decode canceled');
      const bufType = this._coreTerminal.buffer.active.type;
      if (
        xOffset === 0
        && yOffset === 0
        && cropX === 0
        && cropY === 0
        && cropW === origWidth
        && cropH === origHeight
        && bitmap.width === origWidth
        && bitmap.height === origHeight
      ) {
        this._kittyStorage.setDecodedBitmap(image.id, bitmap, bufType);
        const lease = this._kittyStorage.retainDecodedBitmap(image.id);
        if (lease) {
          this._commitBitmap(image.id, lease.bitmap, imgCols, imgRows, cmd, {
            cropX, cropY, cropW, cropH, sharedBitmap: true, onRelease: lease.onRelease
          });
          bitmap = undefined;
        }
      }
      if (bitmap) {
        this._commitBitmap(image.id, bitmap, imgCols, imgRows, cmd, {
          cropX: xOffset === 0 && yOffset === 0 ? 0 : undefined,
          cropY: xOffset === 0 && yOffset === 0 ? 0 : undefined,
          cropW: xOffset === 0 && yOffset === 0 ? bitmap.width : undefined,
          cropH: xOffset === 0 && yOffset === 0 ? bitmap.height : undefined
        });
        bitmap = undefined;
      }
      committed = true;
    } catch (e) {
      bitmap?.close();
      throw e;
    } finally {
      this._inFlightDecodes--;
      if (!committed && this._inFlightDecodes === 0) {
        this._renderer.refreshAll();
      }
    }
  }

  private _commitBitmap(
    kittyId: number,
    bitmap: ImageBitmap,
    imgCols: number,
    imgRows: number,
    cmd: IKittyCommand,
    cropOpts?: {
      cropX?: number;
      cropY?: number;
      cropW?: number;
      cropH?: number;
      sharedBitmap?: boolean;
      onRelease?: () => void;
    }
  ): number {
    const buffer = this._coreTerminal._core.buffer;
    const savedX = buffer.x;
    const layer: ImageLayer = (cmd.zIndex !== undefined && cmd.zIndex < 0) ? 'bottom' : 'top';
    const zIndex = cmd.zIndex ?? 0;
    const scrolling = cmd.cursorMovement !== 1;
    const scaleToGrid =
      (cmd.columns !== undefined || cmd.rows !== undefined)
      && !(cmd.xOffset && cmd.xOffset > 0)
      && !(cmd.yOffset && cmd.yOffset > 0);
    const storageId = this._kittyStorage.addImage(kittyId, bitmap, scrolling, layer, zIndex, imgCols, imgRows, {
      ...cropOpts,
      scaleToGrid
    });
    if (scrolling) {
      buffer.x = Math.min(savedX + imgCols, this._coreTerminal.cols);
    }
    return storageId;
  }

  // Keep the uncropped path synchronous to preserve its parser scheduling.
  private _cropImage(bitmap: ImageBitmap, cmd: IKittyCommand): ImageBitmap | Promise<ImageBitmap> {
    const rect = this._resolveCropRect(bitmap.width, bitmap.height, cmd);
    if (!rect) {
      throw new Error('invalid source rectangle');
    }
    const { cropX, cropY, cropW, cropH } = rect;
    if (cropX !== 0 || cropY !== 0 || cropW !== bitmap.width || cropH !== bitmap.height) {
      return createImageBitmap(bitmap, cropX, cropY, cropW, cropH).then(cropped => {
        bitmap.close();
        return cropped;
      });
    }
    return bitmap;
  }

  // An omitted grid dimension follows the source aspect ratio.
  private _placementGrid(size: { width: number; height: number }, cmd: IKittyCommand, cw: number, ch: number): { cols: number; rows: number } {
    if (cmd.columns !== undefined && cmd.rows !== undefined) {
      return { cols: cmd.columns, rows: cmd.rows };
    }
    if (cmd.columns !== undefined) {
      return { cols: cmd.columns, rows: Math.max(1, Math.ceil((size.height / size.width) * (cmd.columns * cw) / ch)) };
    }
    if (cmd.rows !== undefined) {
      return { cols: Math.max(1, Math.ceil((size.width / size.height) * (cmd.rows * ch) / cw)), rows: cmd.rows };
    }
    return { cols: Math.ceil(size.width / cw), rows: Math.ceil(size.height / ch) };
  }

  private async _placeVirtual(image: IKittyImageData, cmd: IKittyCommand, replaces = false): Promise<boolean> {
    const generation = this._generation;
    const isCurrent = (): boolean => generation === this._generation && this._kittyStorage.getImage(image.id) === image;
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await this._createBitmap(image);
      if (!isCurrent()) throw new Error('image decode canceled');
      const cropped = this._cropImage(bitmap, cmd);
      bitmap = cropped instanceof Promise ? await cropped : cropped;

      const cw = this._renderer.dimensions?.css.cell.width || CELL_SIZE_DEFAULT.width;
      const ch = this._renderer.dimensions?.css.cell.height || CELL_SIZE_DEFAULT.height;
      const { cols, rows } = this._placementGrid(bitmap, cmd, cw, ch);

      if (bitmap.width * bitmap.height > this._opts.pixelLimit) {
        throw new Error('image exceeds pixel limit');
      }

      if (!isCurrent()) throw new Error('image decode canceled');
      this._kittyStorage.addVirtualPlacement(image.id, cmd.placementId ?? 0, bitmap, cols, rows);
      bitmap = undefined;  // ownership transferred to storage
      if (replaces) this._kittyStorage.discardVirtualPlacements(image.id, cmd.placementId ?? 0);
      return true;
    } catch {
      bitmap?.close();
      if (replaces && isCurrent()) this._kittyStorage.discardVirtualPlacements(image.id);
      return false;
    }
  }

  // Create ImageBitmap from already-decoded image data.
  private async _createBitmap(image: IKittyImageData): Promise<ImageBitmap> {
    let bytes: Uint8Array = new Uint8Array(await image.data.arrayBuffer());

    if (image.compression === KittyCompression.ZLIB) {
      bytes = await this._decompressZlib(bytes);
    }

    if (image.format === KittyFormat.PNG) {
      const metrics = imageType(bytes);
      // IHDR dimensions are parsed with signed shifts, so a value >= 0x80000000 comes
      // back negative and a bare `>` pixel-limit test passes it; require positive.
      if (metrics.mime !== 'image/png' || !(metrics.width > 0) || !(metrics.height > 0) || metrics.width * metrics.height > this._opts.pixelLimit) {
        throw new RangeError('PNG exceeds pixel limit or has invalid dimensions');
      }
      const blob = new Blob([bytes as BlobPart], { type: 'image/png' });
      if (!window.createImageBitmap) {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        return new Promise<ImageBitmap>((resolve, reject) => {
          img.addEventListener('load', () => {
            URL.revokeObjectURL(url);
            const canvas = ImageRenderer.createCanvas(window.document, img.width, img.height);
            canvas.getContext('2d')?.drawImage(img, 0, 0);
            createImageBitmap(canvas).then(resolve).catch(reject);
          });
          img.addEventListener('error', () => {
            URL.revokeObjectURL(url);
            reject(new Error('Failed to load image'));
          });
          img.src = url;
        });
      }
      return createImageBitmap(blob);
    }

    // Raw pixel data
    const width = image.width;
    const height = image.height;

    if (!width || !height) {
      throw new Error('Width and height required for raw pixel data');
    }

    const bytesPerPixel = image.format === KittyFormat.RGBA ? KittyPixelConstants.BYTES_PER_PIXEL_RGBA : KittyPixelConstants.BYTES_PER_PIXEL_RGB;
    const expectedBytes = width * height * bytesPerPixel;

    if (bytes.length < expectedBytes) {
      throw new Error('Insufficient pixel data');
    }

    const pixelCount = width * height;

    if (image.format === KittyFormat.RGBA) {
      // RGBA: use bytes directly — no copy needed
      return createImageBitmap(new ImageData(new Uint8ClampedArray(bytes.buffer as ArrayBuffer, bytes.byteOffset, pixelCount * KittyPixelConstants.BYTES_PER_PIXEL_RGBA), width, height));
    }

    // RGB→RGBA: interleave alpha using uint32 block processing (4 pixels per iteration).
    // 3 uint32 reads + 4 uint32 writes per 4 pixels vs 28 byte reads/writes — ~6x faster.
    // Assumes little-endian (all modern browsers/Node.js).
    const data = new Uint8ClampedArray(pixelCount * KittyPixelConstants.BYTES_PER_PIXEL_RGBA);
    const src32 = new Uint32Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 4));
    const dst32 = new Uint32Array(data.buffer);
    const alignedPixels = pixelCount & ~3;  // round down to multiple of 4

    let srcOffset = 0;
    let dstOffset = 0;
    for (let i = 0; i < alignedPixels; i += 4) {
      const b0 = src32[srcOffset++];
      const b1 = src32[srcOffset++];
      const b2 = src32[srcOffset++];
      // Little-endian: pixel bytes are [R,G,B] → uint32 ABGR layout
      dst32[dstOffset++] = 0xFF000000 | b0;
      dst32[dstOffset++] = 0xFF000000 | (b0 >>> 24) | (b1 << 8);
      dst32[dstOffset++] = 0xFF000000 | (b1 >>> 16) | (b2 << 16);
      dst32[dstOffset++] = 0xFF000000 | (b2 >>> 8);
    }

    // Handle remaining 1–3 pixels
    let srcByte = alignedPixels * KittyPixelConstants.BYTES_PER_PIXEL_RGB;
    let dstByte = alignedPixels * KittyPixelConstants.BYTES_PER_PIXEL_RGBA;
    for (let i = alignedPixels; i < pixelCount; i++) {
      data[dstByte]     = bytes[srcByte];
      data[dstByte + 1] = bytes[srcByte + 1];
      data[dstByte + 2] = bytes[srcByte + 2];
      data[dstByte + 3] = KittyPixelConstants.ALPHA_OPAQUE;
      srcByte += KittyPixelConstants.BYTES_PER_PIXEL_RGB;
      dstByte += KittyPixelConstants.BYTES_PER_PIXEL_RGBA;
    }

    return createImageBitmap(new ImageData(data, width, height));
  }

  private async _decompressZlib(compressed: Uint8Array): Promise<Uint8Array> {
    try {
      return await this._decompress(compressed, 'deflate');
    } catch (error) {
      if (error instanceof RangeError) throw error;
      return await this._decompress(compressed, 'deflate-raw');
    }
  }

  private async _decompress(compressed: Uint8Array, format: 'deflate' | 'deflate-raw'): Promise<Uint8Array> {
    const limit = Math.min(this._opts.kittySizeLimit, this._opts.pixelLimit * 4, this._opts.storageLimit * 1000000);
    let offsetIn = 0;
    // Bound inflation within one native transform before its output is budgeted.
    const source = new ReadableStream<BufferSource>({
      pull(controller) {
        if (offsetIn >= compressed.length) {
          controller.close();
          return;
        }
        const end = Math.min(offsetIn + 4096, compressed.length);
        controller.enqueue(new Uint8Array(compressed.subarray(offsetIn, end)));
        offsetIn = end;
      }
    });
    const reader = source.pipeThrough(new DecompressionStream(format)).getReader();
    const chunks: Uint8Array[] = [];
    let totalLength = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalLength += value.byteLength;
        if (totalLength > limit) {
          await reader.cancel().catch(() => {});
          throw new RangeError('decompressed image exceeds byte limit');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }

    const result = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.length;
    }
    return result;
  }

  public get images(): ReadonlyMap<number, IKittyImageData> {
    return this._kittyStorage.images;
  }

  public get _kittyIdToStorageId(): ReadonlyMap<number, number> {
    return this._kittyStorage.kittyIdToStorageId;
  }

  public get pendingTransmissions(): ReadonlyMap<number, IPendingTransmission> {
    return this._pendingTransmissions;
  }
}
