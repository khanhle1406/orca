/**
 * Copyright (c) 2020 The xterm.js authors. All rights reserved.
 * @license MIT
 */

import { IDisposable } from '@xterm/xterm';
import { ImageRenderer } from './ImageRenderer';
import type {
  ITerminalExt, IImageAddonOptions, IImageSpec, ICellSize, IAddImageOpts
} from './Types';
import type { IBufferLine } from 'common/buffer/Types';
import { CellData } from 'common/buffer/CellData';

// fallback default cell size
export const CELL_SIZE_DEFAULT: ICellSize = {
  width: 7,
  height: 14
};

class ImageTileInfo {
  constructor(
    public imageId = -1,
    public tileId = -1) {
  }
}

/**
 * ImageStorage - extension of CoreTerminal:
 * - hold image data
 * - write/read image data to/from buffer
 *
 * TODO: image composition for overwrites
 */
function isImageBitmap(img: HTMLCanvasElement | ImageBitmap | undefined): img is ImageBitmap {
  return Boolean(img && typeof (img as ImageBitmap).close === 'function');
}

interface IFallback {
  placement: IImageSpec;
  bitmap: ImageBitmap;
  onRelease?: () => void;
  cropX?: number;
  cropY?: number;
  cropW?: number;
  cropH?: number;
}

function releaseFallback(fallback: IFallback): void {
  if (fallback.onRelease) fallback.onRelease();
  else fallback.bitmap.close();
}

function matchesPlacement(fallback: IFallback, target: IImageSpec): boolean {
  const { placement, bitmap, cropX = 0, cropY = 0, cropW, cropH } = fallback;
  return placement.bufferType === target.bufferType
    && placement.layer === target.layer
    && placement.zIndex === target.zIndex
    && placement.cols === target.cols
    && placement.rows === target.rows
    && placement.placedCol === target.placedCol
    && placement.placedRow === target.placedRow
    && placement.placedRows === target.placedRows
    && placement.scaleToGrid === target.scaleToGrid
    && (target.scaleToGrid || (placement.origCellSize.width === target.origCellSize.width
      && placement.origCellSize.height === target.origCellSize.height))
    && cropX === (target.cropX ?? 0)
    && cropY === (target.cropY ?? 0)
    && (cropW ?? bitmap.width) === (target.cropW || bitmap.width - cropX)
    && (cropH ?? bitmap.height) === (target.cropH || bitmap.height - cropY);
}

export class ImageStorage implements IDisposable {
  // storage
  private _images: Map<number, IImageSpec> = new Map();
  // last used id
  private _lastId = 0;
  // last evicted id
  private _lowestId = 0;
  // whether a full clear happened before
  private _fullyCleared = false;
  // whether render should do a full clear
  private _needsFullClear = false;
  // hard limit of stored pixels (fallback limit of 10 MB)
  private _pixelLimit: number = 2500000;
  private _workCell: CellData = new CellData();
  private _erasedFallback: IFallback | undefined;
  private _erasedFallbackTimer: ReturnType<typeof setTimeout> | undefined;

  private _viewportMetrics: { cols: number, rows: number };
  public onImageAdded: (() => void) | undefined;
  public onImageDeleted: ((storageId: number) => void) | undefined;
  // Placeholder cells carry image references in text and colors, not tile attributes.
  public onRenderLine: ((line: IBufferLine, row: number, cols: number) => void) | undefined;
  public retainLayers: (() => boolean) | undefined;

  constructor(
    private _terminal: ITerminalExt,
    private _renderer: ImageRenderer,
    private _opts: IImageAddonOptions
  ) {
    try {
      this.setLimit(this._opts.storageLimit);
    } catch (e: unknown) {
      if (e instanceof Error) {
        console.error(e.message);
      }
      console.warn(`storageLimit is set to ${this.getLimit()} MB`);
    }
    this._viewportMetrics = {
      cols: this._terminal.cols,
      rows: this._terminal.rows
    };
  }

  public dispose(): void {
    this.reset();
  }

  private _clearErasedFallback(bufferType?: 'alternate' | 'normal', refreshIfEmpty = false): void {
    if (!this._erasedFallback) {
      return;
    }
    if (bufferType && this._erasedFallback.placement.bufferType !== bufferType) {
      return;
    }
    if (this._erasedFallbackTimer !== undefined) {
      clearTimeout(this._erasedFallbackTimer);
      this._erasedFallbackTimer = undefined;
    }
    const stashed = this._erasedFallback;
    this._erasedFallback = undefined;
    releaseFallback(stashed);
    if (refreshIfEmpty) {
      this._renderer.refreshAll();
    }
  }

  private _detachFallback(id: number, spec: IImageSpec): IFallback | undefined {
    let result: IFallback;
    if (isImageBitmap(spec.orig)) {
      result = {
        placement: spec, bitmap: spec.orig, onRelease: spec.onRelease,
        cropX: spec.cropX, cropY: spec.cropY, cropW: spec.cropW, cropH: spec.cropH
      };
      spec.onRelease = undefined;
      this._delImg(id, false);
    } else if (spec.fallback) {
      result = {
        placement: spec, bitmap: spec.fallback, onRelease: spec.fallbackOnRelease,
        cropX: spec.fallbackCropX, cropY: spec.fallbackCropY, cropW: spec.fallbackCropW, cropH: spec.fallbackCropH
      };
      spec.fallback = undefined;
      spec.fallbackOnRelease = undefined;
      this._delImg(id);
    } else {
      return undefined;
    }
    spec.marker?.dispose();
    return result;
  }

  private _stashErasedFallback(id: number, spec: IImageSpec): void {
    const fallback = this._detachFallback(id, spec);
    if (!fallback) {
      this.deleteImage(id);
      return;
    }
    this._clearErasedFallback();
    this._erasedFallback = fallback;
    this._erasedFallbackTimer = setTimeout(() => {
      this._erasedFallbackTimer = undefined;
      this._clearErasedFallback(undefined, true);
    }, 100);
  }

  private _takeErasedFallback(target: IImageSpec): IFallback | undefined {
    const stashed = this._erasedFallback;
    if (!stashed) return undefined;
    if (!matchesPlacement(stashed, target)) {
      this._clearErasedFallback(undefined, true);
      return undefined;
    }
    if (this._erasedFallbackTimer !== undefined) {
      clearTimeout(this._erasedFallbackTimer);
      this._erasedFallbackTimer = undefined;
    }
    this._erasedFallback = undefined;
    return stashed;
  }

  public reset(): void {
    this._clearErasedFallback();
    for (const id of [...this._images.keys()]) {
      this.deleteImage(id);
    }
    this._renderer.clearAll();
  }

  public getLimit(): number {
    return this._pixelLimit * 4 / 1000000;
  }

  public setLimit(value: number): void {
    if (value < 0.5 || value > 1000) {
      throw RangeError('invalid storageLimit, should be at least 0.5 MB and not exceed 1G');
    }
    this._pixelLimit = (value / 4 * 1000000) >>> 0;
    this._evictOldest(0);
  }

  public getUsage(): number {
    return this._getStoredPixels() * 4 / 1000000;
  }

  private _getStoredPixels(): number {
    let storedPixels = 0;
    for (const spec of this._images.values()) {
      if (spec.orig) {
        storedPixels += spec.orig.width * spec.orig.height;
        if (spec.actual && spec.actual !== spec.orig) {
          storedPixels += spec.actual.width * spec.actual.height;
        }
      } else if (spec.pendingPixels) {
        storedPixels += spec.pendingPixels;
      }
      if (spec.fallback) {
        storedPixels += spec.fallback.width * spec.fallback.height;
      }
    }
    if (this._erasedFallback) {
      storedPixels += this._erasedFallback.bitmap.width * this._erasedFallback.bitmap.height;
    }
    return storedPixels;
  }

  private _delImg(id: number, closeOrig = true): HTMLCanvasElement | ImageBitmap | undefined {
    const spec = this._images.get(id);
    if (!spec) return undefined;
    this._images.delete(id);
    if (closeOrig) {
      if (spec.onRelease) {
        spec.onRelease();
        spec.onRelease = undefined;
      } else if (!spec.sharedBitmap && window.ImageBitmap && spec.orig instanceof ImageBitmap) {
        spec.orig.close();
      }
    }
    if (spec.fallback) {
      if (spec.fallbackOnRelease) {
        spec.fallbackOnRelease();
        spec.fallbackOnRelease = undefined;
      } else {
        spec.fallback.close();
      }
      spec.fallback = undefined;
    }
    this.onImageDeleted?.(id);
    this._renderer.refreshAll();
    return closeOrig ? undefined : spec.orig;
  }

  /**
   * Wipe canvas and images on alternate buffer.
   */
  public wipeAlternate(): void {
    this._clearErasedFallback('alternate');
    // remove all alternate tagged images
    const zero = [];
    for (const [id, spec] of this._images.entries()) {
      if (spec.bufferType === 'alternate') {
        spec.marker?.dispose();
        zero.push(id);
      }
    }
    for (const id of zero) {
      this._delImg(id);
    }
    // mark canvas to be wiped on next render
    this._needsFullClear = true;
    this._fullyCleared = false;
  }

  /**
   * Delete an image by its internal storage ID.
   * Used by protocols that support explicit deletion (e.g. Kitty a=d).
   */
  public deleteImage(id: number): void {
    const spec = this._images.get(id);
    if (spec) {
      spec.marker?.dispose();
      this._delImg(id);
    }
  }

  public stashKittyFallback(id: number): void {
    const spec = this._images.get(id);
    if (!spec) return;
    if (spec.bufferType === 'alternate') {
      this._stashErasedFallback(id, spec);
    } else {
      this.deleteImage(id);
    }
  }

  public detachImage(id: number): HTMLCanvasElement | ImageBitmap | undefined {
    const spec = this._images.get(id);
    if (!spec) return undefined;
    // Remove before disposing marker so endMarker.onDispose does not close the detached bitmap.
    const orig = this._delImg(id, false);
    spec.marker?.dispose();
    return orig;
  }

  public addUnplacedImage(img: HTMLCanvasElement | ImageBitmap, opts: IAddImageOpts): number {
    // never allow storage to exceed memory limit
    this._evictOldest(img.width * img.height);

    let cellSize = this._renderer.cellSize;
    if (cellSize.width === -1 || cellSize.height === -1) {
      cellSize = CELL_SIZE_DEFAULT;
    }

    const imageId = ++this._lastId;
    this._images.set(imageId, {
      orig: img,
      origCellSize: cellSize,
      actual: img,
      actualCellSize: { ...cellSize },
      marker: undefined,
      tileCount: 0,
      virtual: true,
      bufferType: this._terminal.buffer.active.type,
      layer: opts.layer,
      zIndex: opts.zIndex
    });
    this.onImageAdded?.();
    return imageId;
  }

  public getImageSpec(id: number): IImageSpec | undefined {
    return this._images.get(id);
  }

  /**
   * Method to add an image to the storage.
   * @param img - The image to add (canvas or bitmap).
   * @param opts - Options for addImage:
   *   - scrolling:  When true, cursor advances with the image.
   *                 When false, image is placed at ORIGIN and cursor does not move.
   *   - layer:      Which canvas layer to render on ('top' or 'bottom').
   *   - zIndex:     Z-index for image layering within the same layer.
   *   - cursorPos:  'vt340' for bottom-left, 'iip' for bottom.right.
   * @returns The internal image ID assigned to the stored image.
   */
  private _hasPlacedCells(id: number, spec: IImageSpec): boolean {
    if (spec.virtual) {
      return true;
    }
    if (spec.tileCount < 1) {
      return false;
    }
    if (spec.bufferType !== this._terminal.buffer.active.type) {
      return true;
    }
    const buffer = this._terminal._core.buffer;
    if (spec.bufferType === 'normal') {
      const marker = spec.marker;
      if (!marker || marker.isDisposed || marker.line < 0) {
        return false;
      }
      const fastPayload = buffer.lines.get(marker.line)?.getExtended(spec.placedCol ?? 0)?.payload;
      if (fastPayload instanceof ImageTileInfo && fastPayload.imageId === id) {
        return true;
      }
      const minLine = Math.max(0, marker.line - (spec.placedRows ?? 1) + 1);
      for (let y = marker.line; y >= minLine; --y) {
        const line = buffer.lines.get(y);
        if (!line) {
          continue;
        }
        for (let x = 0; x < line.length; ++x) {
          const payload = line.getExtended(x)?.payload;
          if (payload instanceof ImageTileInfo && payload.imageId === id) {
            return true;
          }
        }
      }
      return false;
    }

    if (spec.placedRow !== undefined && spec.placedCol !== undefined) {
      const fastPayload = buffer.lines.get(spec.placedRow)?.getExtended(spec.placedCol)?.payload;
      if (fastPayload instanceof ImageTileInfo && fastPayload.imageId === id) {
        return true;
      }
    }
    for (let y = 0; y < this._terminal.rows; ++y) {
      const line = buffer.lines.get(y);
      if (!line) {
        continue;
      }
      for (let x = 0; x < this._terminal.cols; ++x) {
        const payload = line.getExtended(x)?.payload;
        if (payload instanceof ImageTileInfo && payload.imageId === id) {
          return true;
        }
      }
    }
    return false;
  }

  public hasLiveImage(id: number): boolean {
    const spec = this._images.get(id);
    if (!spec) {
      return false;
    }
    if (!this._hasPlacedCells(id, spec)) {
      spec.marker?.dispose();
      this._delImg(id);
      return false;
    }
    return true;
  }

  public completePendingImage(
    id: number,
    img: HTMLCanvasElement | ImageBitmap,
    opts?: {
      cropX?: number;
      cropY?: number;
      cropW?: number;
      cropH?: number;
      sharedBitmap?: boolean;
      onRelease?: () => void;
    }
  ): boolean {
    const spec = this._images.get(id);
    if (!spec || spec.orig !== undefined) {
      return false;
    }
    if (!this._hasPlacedCells(id, spec)) {
      spec.marker?.dispose();
      this._delImg(id);
      return false;
    }
    const releasedPixels = (spec.pendingPixels ?? 0) + (spec.fallback ? spec.fallback.width * spec.fallback.height : 0);
    const additionalPixels = Math.max(0, img.width * img.height - releasedPixels);
    if (additionalPixels > 0) {
      this._evictOldest(additionalPixels);
    }
    if (this._images.get(id) !== spec) {
      return false;
    }
    if (spec.fallback) {
      if (spec.fallbackOnRelease) {
        spec.fallbackOnRelease();
        spec.fallbackOnRelease = undefined;
      } else {
        spec.fallback.close();
      }
      spec.fallback = undefined;
    }
    spec.pendingPixels = undefined;
    spec.orig = img;
    spec.actual = img;
    if (opts) {
      if (opts.cropX !== undefined) spec.cropX = opts.cropX;
      if (opts.cropY !== undefined) spec.cropY = opts.cropY;
      if (opts.cropW !== undefined) spec.cropW = opts.cropW;
      if (opts.cropH !== undefined) spec.cropH = opts.cropH;
      if (opts.sharedBitmap !== undefined) spec.sharedBitmap = opts.sharedBitmap;
      if (opts.onRelease !== undefined) spec.onRelease = opts.onRelease;
    }
    this.onImageAdded?.();
    if (spec.bufferType === 'alternate' && spec.placedRow !== undefined && spec.placedRows !== undefined) {
      const startRow = Math.max(0, spec.placedRow - Math.max(0, spec.placedRows - 1));
      this._renderer.refreshRows(startRow, spec.placedRow);
    } else {
      this._renderer.refreshAll();
    }
    return true;
  }

  public addImage(img: HTMLCanvasElement | ImageBitmap | undefined, opts: IAddImageOpts): number {
    const initialPixels = img ? img.width * img.height : (opts.pendingPixels ?? 0);
    if (initialPixels > this._pixelLimit) {
      if (opts.onRelease) opts.onRelease();
      else if (!opts.sharedBitmap && isImageBitmap(img)) img.close();
      return 0;
    }

    // calc rows x cols needed to display the image
    let cellSize = this._renderer.cellSize;
    if (cellSize.width === -1 || cellSize.height === -1) {
      cellSize = CELL_SIZE_DEFAULT;
    }
    const cols = opts.cols ?? (img ? Math.ceil(img.width / cellSize.width) : 0);
    const rows = opts.rows ?? (img ? Math.ceil(img.height / cellSize.height) : 0);

    const imageId = ++this._lastId;

    const buffer = this._terminal._core.buffer;
    const termCols = this._terminal.cols;
    const termRows = this._terminal.rows;
    const originX = buffer.x;
    const originY = buffer.y;
    let offset = originX;
    let tileCount = 0;

    if (!opts.scrolling && opts.origin !== 'cursor') {
      buffer.x = 0;
      buffer.y = 0;
      offset = 0;
    }

    let placedRows = 0;
    let lastPlacedRow = buffer.y;
    this._terminal._core._inputHandler._dirtyRowTracker.markDirty(buffer.y);
    for (let row = 0; row < rows; ++row) {
      if (buffer.y >= termRows) break;
      const line = buffer.lines.get(buffer.y + buffer.ybase);
      if (!line) break;
      let rowWritten = false;
      for (let col = 0; col < cols; ++col) {
        if (offset + col >= termCols) break;
        this._writeToCell(line, offset + col, imageId, row * cols + col);
        tileCount++;
        rowWritten = true;
      }
      if (rowWritten) {
        placedRows++;
        lastPlacedRow = buffer.y;
      }
      if (opts.scrolling) {
        if (row < rows - 1) this._terminal._core._inputHandler.lineFeed();
      } else if (row < rows - 1) {
        if (++buffer.y >= termRows) {
          buffer.y = termRows - 1;
          break;
        }
      }
      buffer.x = offset;
    }
    this._terminal._core._inputHandler._dirtyRowTracker.markDirty(buffer.y);

    // Register eviction marker at the bottom image row before non-scrolling cursor restore.
    const endMarker = this._terminal.registerMarker(0);
    endMarker?.onDispose(() => {
      const spec = this._images.get(imageId);
      if (!spec) {
        return;
      }
      const isClearing = Boolean((this._terminal._core.buffer as { _isClearing?: boolean })._isClearing);
      if (isClearing) {
        this._stashErasedFallback(imageId, spec);
      } else {
        this._delImg(imageId);
      }
    });

    // cursor positioning modes
    if (opts.scrolling) {
      if (opts.cursorPos === 'iip') {
        buffer.x = Math.min(offset + cols, termCols);
      } else {
        buffer.x = offset;
      }
    } else {
      buffer.x = originX;
      buffer.y = originY;
    }

    const activeBufferType = this._terminal.buffer.active.type;
    // create storage entry
    const imgSpec: IImageSpec = {
      orig: img,
      origCellSize: cellSize,
      actual: img,
      cropX: opts.cropX,
      cropY: opts.cropY,
      cropW: opts.cropW,
      cropH: opts.cropH,
      sharedBitmap: opts.sharedBitmap,
      onRelease: opts.onRelease,
      actualCellSize: { ...cellSize },  // clone needed, since later modified
      pendingPixels: img ? undefined : initialPixels,
      marker: endMarker || undefined,
      tileCount,
      cols: opts.cols,
      rows: opts.rows,
      scaleToGrid: opts.scaleToGrid,
      placedCol: offset,
      placedRow: lastPlacedRow,
      placedRows,
      bufferType: activeBufferType,
      layer: opts.layer,
      zIndex: opts.zIndex
    };

    const fallback = this._pruneUnreferencedImages(!img && tileCount > 0 ? imgSpec : undefined);
    const remaining = this._evictOldest(initialPixels, imageId - 1);
    if (fallback) {
      // A temporary preview must never displace the reservation for its replacement.
      if (fallback.bitmap.width * fallback.bitmap.height <= remaining) {
        imgSpec.fallback = fallback.bitmap;
        imgSpec.fallbackOnRelease = fallback.onRelease;
        imgSpec.fallbackCropX = fallback.cropX;
        imgSpec.fallbackCropY = fallback.cropY;
        imgSpec.fallbackCropW = fallback.cropW;
        imgSpec.fallbackCropH = fallback.cropH;
      } else {
        releaseFallback(fallback);
      }
    }

    // finally add the image
    this._images.set(imageId, imgSpec);
    if (img) {
      this.onImageAdded?.();
    }
    return imageId;
  }


  /**
   * Render method. Collects buffer information and triggers
   * canvas updates.
   */
  // TODO: Should we move this to the ImageRenderer?
  public render(range: { start: number, end: number }): void {
    // Determine which layers have images
    let hasTopImages = false;
    let hasBottomImages = false;
    let hasPhysicalImages = false;
    for (const spec of this._images.values()) {
      if (!spec.virtual) {
        hasPhysicalImages = true;
      }
      if (spec.layer === 'bottom') {
        hasBottomImages = true;
      } else {
        hasTopImages = true;
      }
    }

    // Lazily insert layers that are needed
    if (hasTopImages && !this._renderer.hasLayer('top')) {
      this._renderer.insertLayerToDom('top');
      if (!this._renderer.hasLayer('top')) return;
    }
    if (hasBottomImages && !this._renderer.hasLayer('bottom')) {
      this._renderer.insertLayerToDom('bottom');
    }

    // exit early if we dont have any images to test for
    if (!this._images.size) {
      if (!this._fullyCleared) {
        this._renderer.clearAll();
        this._fullyCleared = true;
        this._needsFullClear = false;
      }
      if (!this.retainLayers?.()) {
        if (this._renderer.hasLayer('top')) {
          this._renderer.removeLayerFromDom('top');
        }
        if (this._renderer.hasLayer('bottom')) {
          this._renderer.removeLayerFromDom('bottom');
        }
      }
      return;
    }

    // rescale only when images actually exist
    this._renderer.rescaleCanvas();

    // Remove layers no longer needed
    if (!hasTopImages && this._renderer.hasLayer('top')) {
      this._renderer.clearAll('top');
      if (!this.retainLayers?.()) {
        this._renderer.removeLayerFromDom('top');
      }
    }
    if (!hasBottomImages && this._renderer.hasLayer('bottom')) {
      this._renderer.clearAll('bottom');
      if (!this.retainLayers?.()) {
        this._renderer.removeLayerFromDom('bottom');
      }
    }

    // buffer switches force a full clear
    if (this._needsFullClear) {
      this._renderer.clearAll();
      this._fullyCleared = true;
      this._needsFullClear = false;
    } else {
      // Only a live tile can retain pixels, including while its replacement decodes.
      this._renderer.clearLines(range.start, range.end);
    }

    const { start, end } = range;
    const buffer = this._terminal._core.buffer;
    const cols = this._terminal._core.cols;

    // Collect draw calls so we can sort by z-index (lower z drawn first).
    const drawCalls: { imageId: number, imgSpec: IImageSpec, tileId: number, col: number, row: number, count: number, rowCount: number, imgCols: number, canMerge: boolean }[] = [];
    const placeholderCalls: { col: number, row: number, count: number }[] = [];
    const renderLines: { line: IBufferLine, row: number }[] = [];
    const { width: currentCellWidth, height: currentCellHeight } = this._renderer.cellSize;
    const scanTiles = hasPhysicalImages || this._opts.showPlaceholder;
    let prevRowCalls: typeof drawCalls = [];

    // walk all cells in viewport and collect tiles found
    for (let row = start; row <= end; ++row) {
      const line = buffer.lines.get(row + buffer.ydisp);
      if (!line) {
        if (this.onRenderLine) {
          for (const item of renderLines) {
            this.onRenderLine(item.line, item.row, cols);
          }
        }
        return;
      }
      if (this.onRenderLine) {
        renderLines.push({ line, row });
      }
      if (!scanTiles) {
        continue;
      }
      const currentRowCalls: typeof drawCalls = [];
      for (let col = 0; col < cols; ++col) {
        const e = line.getExtended(col)?.payload;
        if (e instanceof ImageTileInfo) {
          const imageId = e.imageId;
          if (imageId === undefined || imageId === -1) {
            continue;
          }
          const imgSpec = this._images.get(imageId);
          if (e.tileId !== -1) {
            const startTile = e.tileId;
            const startCol = col;
            let count = 1;
            /**
             * merge tiles to the right into a single draw call, if:
             * - not at end of line
             * - cell has same image id
             * - cell has consecutive tile id
             */
            while (++col < cols) {
              const nextE = line.getExtended(col)?.payload;
              if (!(nextE instanceof ImageTileInfo) || nextE.imageId !== imageId || nextE.tileId !== startTile + count) {
                break;
              }
              count++;
            }
            col--;
            const drawable = imgSpec ? (imgSpec.actual ?? imgSpec.fallback) : undefined;
            if (imgSpec && drawable) {
              // Coalesce vertically contiguous equal-width tile strips into a single draw call.
              const canMerge = imgSpec.cols !== undefined
                || (currentCellWidth !== -1
                  && currentCellHeight !== -1
                  && imgSpec.actualCellSize.width === currentCellWidth
                  && imgSpec.actualCellSize.height === currentCellHeight);
              const imgCols = imgSpec.cols ?? Math.ceil(drawable.width / imgSpec.actualCellSize.width);
              const prevCall = canMerge
                ? prevRowCalls.find(c =>
                    c.imageId === imageId
                    && c.col === startCol
                    && c.count === count
                    && c.canMerge
                    && startTile === c.tileId + c.rowCount * c.imgCols)
                : undefined;
              if (prevCall) {
                prevCall.rowCount++;
                currentRowCalls.push(prevCall);
              } else {
                const call = { imageId, imgSpec, tileId: startTile, col: startCol, row, count, rowCount: 1, imgCols, canMerge };
                drawCalls.push(call);
                currentRowCalls.push(call);
              }
            } else if (!imgSpec && this._opts.showPlaceholder) {
              placeholderCalls.push({ col: startCol, row, count });
            }
            this._fullyCleared = false;
          }
        }
      }
      prevRowCalls = currentRowCalls;
    }
    if (this.onRenderLine) {
      for (const item of renderLines) {
        this.onRenderLine(item.line, item.row, cols);
      }
    }

    // Sort by z-index so lower z draws first (higher z renders on top)
    drawCalls.sort((a, b) => a.imgSpec.zIndex - b.imgSpec.zIndex);

    // Draw placeholders first (lowest priority)
    for (const call of placeholderCalls) {
      this._renderer.drawPlaceholder(call.col, call.row, call.count);
    }

    // Draw images in z-index order
    for (const call of drawCalls) {
      this._renderer.draw(call.imgSpec, call.tileId, call.col, call.row, call.count, call.rowCount);
    }
  }

  public viewportResize(metrics: { cols: number, rows: number }): void {
    // exit early if we have nothing in storage
    if (!this._images.size) {
      this._viewportMetrics = metrics;
      return;
    }

    // handle only viewport width enlargements, exit all other cases
    // TODO: needs patch for tile counter
    if (this._viewportMetrics.cols >= metrics.cols) {
      this._viewportMetrics = metrics;
      return;
    }

    // walk scrollbuffer at old col width to find all possible expansion matches
    const buffer = this._terminal._core.buffer;
    const rows = buffer.lines.length;
    const oldCol = this._viewportMetrics.cols - 1;
    for (let row = 0; row < rows; ++row) {
      const line = buffer.lines.get(row)!;
      const e = line.getExtended(oldCol)?.payload;
      if (e instanceof ImageTileInfo) {
        const imageId = e.imageId;
        if (imageId === undefined || imageId === -1) {
          continue;
        }
        const imgSpec = this._images.get(imageId);
        if (!imgSpec || !imgSpec.actual) {
          continue;
        }
        // found an image tile at oldCol, check if it qualifies for right exapansion
        const tilesPerRow = imgSpec.cols ?? Math.ceil((imgSpec.actual?.width || 0) / imgSpec.actualCellSize.width);
        if ((e.tileId % tilesPerRow) + 1 >= tilesPerRow) {
          continue;
        }
        // expand only if right side is empty (nothing got wrapped from below)
        let hasData = false;
        for (let rightCol = oldCol + 1; rightCol > metrics.cols; ++rightCol) {
          if (line.hasContent(rightCol)) {
            hasData = true;
            break;
          }
        }
        if (hasData) {
          continue;
        }
        // do right expansion on terminal buffer
        const end = Math.min(metrics.cols, tilesPerRow - (e.tileId % tilesPerRow) + oldCol);
        let lastTile = e.tileId;
        for (let expandCol = oldCol + 1; expandCol < end; ++expandCol) {
          this._writeToCell(line, expandCol, imageId, ++lastTile);
          imgSpec.tileCount++;
        }
      }
    }
    // store new viewport metrics
    this._viewportMetrics = metrics;
  }

  /**
   * Retrieve original canvas at buffer position.
   */
  public getImageAtBufferCell(x: number, y: number): HTMLCanvasElement | undefined {
    const buffer = this._terminal._core.buffer;
    const line = buffer.lines.get(y);
    if (line) {
      const e = line.getExtended(x)?.payload;
      if (e instanceof ImageTileInfo && e.imageId && e.imageId !== -1) {
        const orig = this._images.get(e.imageId)?.orig;
        if (window.ImageBitmap && orig instanceof ImageBitmap) {
          const canvas = ImageRenderer.createCanvas(window.document, orig.width, orig.height);
          canvas.getContext('2d')?.drawImage(orig, 0, 0, orig.width, orig.height);
          return canvas;
        }
        return orig as HTMLCanvasElement;
      }
    }
  }

  /**
   * Extract active single tile at buffer position.
   */
  public extractTileAtBufferCell(x: number, y: number): HTMLCanvasElement | undefined {
    const buffer = this._terminal._core.buffer;
    const line = buffer.lines.get(y);
    if (line) {
      const e = line.getExtended(x)?.payload;
      if (e instanceof ImageTileInfo && e.imageId && e.imageId !== -1 && e.tileId !== -1) {
        const spec = this._images.get(e.imageId);
        if (spec && spec.actual) {
          return this._renderer.extractTile(spec, e.tileId);
        }
      }
    }
  }

  // TODO: Do we need some blob offloading tricks here to avoid early eviction?
  // also see https://stackoverflow.com/questions/28307789/is-there-any-limitation-on-javascript-max-blob-size
  // Return the space left after reserving room for the incoming image.
  private _evictOldest(room: number, maxId = this._lastId): number {
    let current = this._getStoredPixels();
    if (this._erasedFallback && current + room > this._pixelLimit) {
      current -= this._erasedFallback.bitmap.width * this._erasedFallback.bitmap.height;
      this._clearErasedFallback();
    }
    while (this._pixelLimit < current + room && this._images.size && this._lowestId < maxId) {
      const spec = this._images.get(++this._lowestId);
      if (spec) {
        if (spec.orig) {
          current -= spec.orig.width * spec.orig.height;
          if (spec.actual && spec.orig !== spec.actual) {
            current -= spec.actual.width * spec.actual.height;
          }
        } else if (spec.pendingPixels) {
          current -= spec.pendingPixels;
        }
        if (spec.fallback) {
          current -= spec.fallback.width * spec.fallback.height;
        }
        spec.marker?.dispose();
        this._delImg(this._lowestId);
      }
    }
    return this._pixelLimit - current - room;
  }

  private _writeToCell(line: IBufferLine, x: number, imageId: number, tileId: number): void {
    const workCell = this._workCell;
    line.loadCell(x, workCell);
    if (this._workCell.hasExtendedAttrs()) {
      const old = workCell.extended.payload;
      if (old instanceof ImageTileInfo) {
        // found an old ExtendedAttrsImage, since we know that
        // they are always isolated instances (single cell usage),
        // we can re-use it and just update their id entries
        const oldSpec = this._images.get(old.imageId);
        if (oldSpec) {
          // early eviction for in-viewport overwrites
          oldSpec.tileCount--;
        }
        old.imageId = imageId;
        old.tileId = tileId;
        return;
      }
    }
    // fall-through: always create new ExtendedAttrs entry
    const extattr = workCell.extended.clone();
    extattr.payload = new ImageTileInfo(imageId, tileId);
    workCell.extended = extattr;
    workCell.updateExtended();
    line.setCell(x, workCell);
  }

  private _pruneUnreferencedImages(transferTarget?: IImageSpec): IFallback | undefined {
    const activeBufferType = this._terminal.buffer.active.type;
    if (activeBufferType === 'alternate') {
      let hasAlternatePhysical = false;
      for (const spec of this._images.values()) {
        if (spec.bufferType === 'alternate') {
          if (!spec.virtual) {
            hasAlternatePhysical = true;
          }
          spec.tileCount = 0;
        }
      }
      if (hasAlternatePhysical) {
        const buffer = this._terminal._core.buffer;
        for (let y = 0; y < this._terminal.rows; ++y) {
          const line = buffer.lines.get(y);
          if (!line) {
            continue;
          }
          for (let x = 0; x < this._terminal.cols; ++x) {
            const payload = line.getExtended(x)?.payload;
            if (payload instanceof ImageTileInfo) {
              const spec = this._images.get(payload.imageId);
              if (spec) {
                spec.tileCount++;
              }
            }
          }
        }
      }
    }

    const deadIds: number[] = [];
    for (const [id, spec] of this._images.entries()) {
      if (spec.virtual) {
        continue;
      }
      if (
        spec.tileCount < 1
        || (activeBufferType === 'normal' && spec.bufferType === 'normal' && !this._hasPlacedCells(id, spec))
      ) {
        deadIds.push(id);
      }
    }

    let inherited: IFallback | undefined;
    for (let i = deadIds.length - 1; i >= 0; --i) {
      const id = deadIds[i];
      const spec = this._images.get(id);
      if (!spec) continue;
      if (transferTarget && !inherited) {
        const fallback = this._detachFallback(id, spec);
        if (fallback) {
          if (matchesPlacement(fallback, transferTarget)) inherited = fallback;
          else releaseFallback(fallback);
          continue;
        }
      }
      this.deleteImage(id);
    }
    if (transferTarget && !inherited) return this._takeErasedFallback(transferTarget);
    this._clearErasedFallback();
    return inherited;
  }
}
