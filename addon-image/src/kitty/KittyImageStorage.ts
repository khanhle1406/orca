/**
 * Copyright (c) 2026 The xterm.js authors. All rights reserved.
 * @license MIT
 */

import type { IBufferLine } from 'common/buffer/Types';
import { IDisposable } from '@xterm/xterm';
import { CellData } from 'common/buffer/CellData';
import { FgFlags } from 'common/buffer/Constants';
import { ImageRenderer } from '../ImageRenderer';
import { ImageStorage } from '../ImageStorage';
import { Attributes, ITerminalExt, ImageLayer, IAddImageOpts } from '../Types';
import { decodePlaceholderLocation, IDecodedBitmapHolder, IKittyImageData, IPlaceholderLocation, IVirtualPlacement, PLACEHOLDER_CHAR } from './KittyGraphicsTypes';

interface IPlaceholderCell {
  imageId: number;
  placementId: number;
  location: IPlaceholderLocation;
}

export interface IKittyPlacementKey {
  origWidth: number;
  origHeight: number;
  cropX: number;
  cropY: number;
  cropW: number;
  cropH: number;
  width: number;
  height: number;
}

export interface IKittyBitmapLease {
  bitmap: ImageBitmap;
  onRelease: () => void;
}

export class KittyImageStorage implements IDisposable {
  private static readonly _maxStoredImages = 256;
  private static readonly _maxDecodedCacheBytes = 64 * 1024 * 1024;

  private _nextImageId = 1;
  private readonly _images: Map<number, IKittyImageData> = new Map();
  private readonly _kittyIdToStorageId: Map<number, number> = new Map();
  private readonly _storageIdToKittyId: Map<number, number> = new Map();
  private readonly _virtualPlacements: Map<number, Map<number, IVirtualPlacement>> = new Map();
  private readonly _virtualStorageIds = new Map<number, { kittyId: number, placementId: number }>();

  public onStorageImageDeleted: ((storageId: number) => void) | undefined;
  public onWipeAlternate: (() => void) | undefined;

  private readonly _previousOnImageDeleted: ((storageId: number) => void) | undefined;
  private readonly _wrappedOnImageDeleted: (storageId: number) => void;
  private readonly _handleStorageImageDeleted = (storageId: number): void => {
    this.onStorageImageDeleted?.(storageId);
    const virtual = this._virtualStorageIds.get(storageId);
    if (virtual) {
      this._virtualStorageIds.delete(storageId);
      const placements = this._virtualPlacements.get(virtual.kittyId);
      placements?.delete(virtual.placementId);
      if (!placements?.size) this._virtualPlacements.delete(virtual.kittyId);
    }
    const kittyId = this._storageIdToKittyId.get(storageId);
    if (kittyId !== undefined) {
      this._kittyIdToStorageId.delete(kittyId);
      this._storageIdToKittyId.delete(storageId);
    }
  };
  private _addImageOpts: IAddImageOpts = { scrolling: true, layer: 'top', zIndex: 0, cursorPos: 'iip' };

  constructor(
    private readonly _storage: ImageStorage,
    private readonly _renderer: ImageRenderer,
    private readonly _terminal?: ITerminalExt
  ) {
    this._previousOnImageDeleted = this._storage.onImageDeleted;
    this._wrappedOnImageDeleted = (storageId: number) => {
      this._previousOnImageDeleted?.(storageId);
      this._handleStorageImageDeleted(storageId);
    };
    this._storage.onImageDeleted = this._wrappedOnImageDeleted;
    this._storage.onRenderLine = this._renderPlaceholderLine;
  }

  public hidePlaceholderGlyphs(terminal: ITerminalExt): void {
    if (this._virtualPlacements.size === 0) {
      return;
    }
    const buffer = terminal._core.buffer;
    let cell: CellData | undefined;
    const start = terminal.buffer.active.viewportY;
    for (let row = start; row < start + terminal.rows; ++row) {
      const line = buffer.lines.get(row);
      if (!line) continue;
      for (let col = 0; col < terminal.cols; ++col) {
        if (line.getFg(col) & FgFlags.INVISIBLE) continue;
        if (line.getCodePoint(col) !== PLACEHOLDER_CHAR
          && (!line.isCombined(col) || line.getString(col).codePointAt(0) !== PLACEHOLDER_CHAR)) continue;
        cell ??= new CellData();
        line.loadCell(col, cell);
        cell.fg |= FgFlags.INVISIBLE;
        line.setCell(col, cell);
      }
    }
  }

  public get hasRetainedImages(): boolean {
    for (const image of this._images.values()) {
      if (image.decodedBitmap) {
        return true;
      }
    }
    return false;
  }

  private _releaseDecodedHolder(holder: IDecodedBitmapHolder): void {
    holder.refs = Math.max(0, holder.refs - 1);
    if (holder.refs === 0) {
      if (holder.externalRelease) {
        const rel = holder.externalRelease;
        holder.externalRelease = undefined;
        rel();
      } else {
        holder.bitmap.close();
      }
    }
  }

  private _releaseImageDecodedCache(image: IKittyImageData): void {
    const holder = image.decodedHolder;
    image.decodedHolder = undefined;
    image.decodedBitmap = undefined;
    image.decodedByteSize = undefined;
    image.decodedRefs = 0;
    image.decodedBufferType = undefined;
    image.decodedRelease = undefined;
    if (holder) {
      this._releaseDecodedHolder(holder);
    }
  }

  public setDecodedBitmap(
    kittyId: number,
    bitmap: ImageBitmap,
    bufferType?: 'alternate' | 'normal',
    externalRelease?: () => void
  ): void {
    const image = this._images.get(kittyId);
    if (!image) {
      if (externalRelease) externalRelease();
      else bitmap.close();
      return;
    }
    if (image.decodedHolder?.bitmap === bitmap) {
      if (externalRelease) externalRelease();
      return;
    }
    this._releaseImageDecodedCache(image);
    const resolvedType = bufferType ?? this._terminal?.buffer.active.type ?? 'alternate';
    const byteSize = bitmap.width * bitmap.height * 4;
    const holder: IDecodedBitmapHolder = {
      bitmap,
      refs: 1,
      byteSize,
      bufferType: resolvedType,
      externalRelease
    };
    image.decodedHolder = holder;
    image.decodedBitmap = bitmap;
    image.decodedRefs = 1;
    image.decodedByteSize = byteSize;
    image.decodedBufferType = resolvedType;
    image.decodedRelease = externalRelease;
    this._enforceDecodedBitmapBudget(kittyId);
  }

  public retainDecodedBitmap(kittyId: number): IKittyBitmapLease | undefined {
    const image = this._images.get(kittyId);
    const holder = image?.decodedHolder;
    if (!image || !holder) {
      return undefined;
    }
    this._images.delete(kittyId);
    this._images.set(kittyId, image);
    holder.refs += 1;
    image.decodedRefs = holder.refs;
    let released = false;
    return {
      bitmap: holder.bitmap,
      onRelease: () => {
        if (released) return;
        released = true;
        this._releaseDecodedHolder(holder);
      }
    };
  }

  private _enforceDecodedBitmapBudget(keepKittyId?: number): void {
    const budgetBytes = Math.min(KittyImageStorage._maxDecodedCacheBytes, this._storage.getLimit() * 1000000);
    let totalBytes = 0;
    for (const img of this._images.values()) {
      if (img.decodedBitmap) {
        totalBytes += img.decodedByteSize ?? (img.decodedBitmap.width * img.decodedBitmap.height * 4);
      }
    }
    if (totalBytes <= budgetBytes) return;
    for (const [id, img] of this._images) {
      if (totalBytes <= budgetBytes) break;
      if (id === keepKittyId || !img.decodedBitmap) continue;
      if (this._kittyIdToStorageId.has(id)) continue;
      totalBytes -= img.decodedByteSize ?? (img.decodedBitmap.width * img.decodedBitmap.height * 4);
      this._releaseImageDecodedCache(img);
    }
  }

  public wipeAlternate(): void {
    let removed = false;
    for (const image of this._images.values()) {
      if (image.decodedBitmap && image.decodedBufferType === 'alternate') {
        this._releaseImageDecodedCache(image);
        removed = true;
      }
    }
    this.onWipeAlternate?.();
    if (removed && !this.hasRetainedImages) {
      this._renderer.refreshAll();
    }
  }

  public reset(): void {
    this._nextImageId = 1;
    for (const image of this._images.values()) {
      this._releaseImageDecodedCache(image);
    }
    this._images.clear();
    this._kittyIdToStorageId.clear();
    this._storageIdToKittyId.clear();
    this._virtualPlacements.clear();
    this._virtualStorageIds.clear();
  }

  public dispose(): void {
    if (this._storage.onImageDeleted === this._wrappedOnImageDeleted) {
      this._storage.onImageDeleted = this._previousOnImageDeleted;
    }
    this._storage.onRenderLine = undefined;
    this.reset();
  }

  public allocateImageId(id?: number): number {
    const imageId = id ?? this._nextImageId++;
    if (id !== undefined && id >= this._nextImageId) {
      this._nextImageId = id + 1;
    }
    return imageId;
  }

  public storeImage(
    id: number | undefined,
    imageData: Omit<IKittyImageData, 'id'>,
    retainVirtual = false,
    pendingStorageId?: number
  ): number {
    const byteLimit = this._storage.getLimit() * 1000000;
    const imageId = this.allocateImageId(id);

    const oldImage = this._images.get(imageId);
    if (oldImage) {
      this._releaseImageDecodedCache(oldImage);
    }

    if (!retainVirtual) this.discardVirtualPlacements(imageId);

    const oldStorageId = this._kittyIdToStorageId.get(imageId);
    if (oldStorageId !== undefined && oldStorageId !== pendingStorageId) {
      this._storage.stashKittyFallback(oldStorageId);
      this._kittyIdToStorageId.delete(imageId);
      this._storageIdToKittyId.delete(oldStorageId);
    }

    if (!this._images.has(imageId) && this._images.size >= KittyImageStorage._maxStoredImages) {
      this._evictUndisplayedImages();
    }

    this._images.delete(imageId);
    let retainedBytes = 0;
    for (const image of this._images.values()) retainedBytes += image.data.size;
    for (const evictPlaced of [false, true]) {
      for (const [oldestId, image] of this._images) {
        if (retainedBytes + imageData.data.size <= byteLimit) break;
        if ((this._kittyIdToStorageId.has(oldestId) || this._virtualPlacements.has(oldestId)) !== evictPlaced) continue;
        retainedBytes -= image.data.size;
        this.deleteById(oldestId);
      }
    }

    this._images.set(imageId, {
      ...imageData,
      id: imageId
    });
    if (pendingStorageId !== undefined) {
      this._kittyIdToStorageId.set(imageId, pendingStorageId);
      this._storageIdToKittyId.set(pendingStorageId, imageId);
    }
    return imageId;
  }

  public addImage(
    kittyId: number,
    image: HTMLCanvasElement | ImageBitmap,
    scrolling: boolean,
    layer: ImageLayer,
    zIndex: number,
    cols?: number,
    rows?: number,
    cropOpts?: {
      cropX?: number;
      cropY?: number;
      cropW?: number;
      cropH?: number;
      scaleToGrid?: boolean;
      sharedBitmap?: boolean;
      onRelease?: () => void;
    }
  ): number {
    return this._placeStorageImage(kittyId, image, scrolling, layer, zIndex, cols, rows, cropOpts);
  }

  public addPendingImage(
    kittyId: number,
    scrolling: boolean,
    layer: ImageLayer,
    zIndex: number,
    cols: number,
    rows: number,
    pendingPixels: number,
    cropOpts?: {
      cropX?: number;
      cropY?: number;
      cropW?: number;
      cropH?: number;
      scaleToGrid?: boolean;
    },
    bindKittyId = true
  ): number {
    return this._placeStorageImage(kittyId, undefined, scrolling, layer, zIndex, cols, rows, cropOpts, pendingPixels, bindKittyId);
  }

  public completePendingImage(
    storageId: number,
    bitmap: ImageBitmap,
    opts?: {
      cropX?: number;
      cropY?: number;
      cropW?: number;
      cropH?: number;
      sharedBitmap?: boolean;
      onRelease?: () => void;
    }
  ): boolean {
    return this._storage.completePendingImage(storageId, bitmap, opts);
  }

  public hasStorageImage(storageId: number): boolean {
    return this._storage.hasLiveImage(storageId);
  }

  public discardPendingPlacement(kittyId: number, storageId: number): void {
    if (this._kittyIdToStorageId.get(kittyId) === storageId) {
      this._kittyIdToStorageId.delete(kittyId);
    }
    this._storageIdToKittyId.delete(storageId);
    this._storage.deleteImage(storageId);
  }

  private _placeStorageImage(
    kittyId: number,
    image: HTMLCanvasElement | ImageBitmap | undefined,
    scrolling: boolean,
    layer: ImageLayer,
    zIndex: number,
    cols?: number,
    rows?: number,
    cropOpts?: {
      cropX?: number;
      cropY?: number;
      cropW?: number;
      cropH?: number;
      scaleToGrid?: boolean;
      sharedBitmap?: boolean;
      onRelease?: () => void;
    },
    pendingPixels?: number,
    bindKittyId = true
  ): number {
    this._addImageOpts.scrolling = scrolling;
    this._addImageOpts.origin = scrolling ? undefined : 'cursor';
    this._addImageOpts.cols = cols;
    this._addImageOpts.rows = rows;
    this._addImageOpts.scaleToGrid = cropOpts?.scaleToGrid;
    this._addImageOpts.pendingPixels = pendingPixels;
    this._addImageOpts.cropX = cropOpts?.cropX;
    this._addImageOpts.cropY = cropOpts?.cropY;
    this._addImageOpts.cropW = cropOpts?.cropW;
    this._addImageOpts.cropH = cropOpts?.cropH;
    this._addImageOpts.sharedBitmap = cropOpts?.sharedBitmap;
    this._addImageOpts.onRelease = cropOpts?.onRelease;
    this._addImageOpts.layer = layer;
    this._addImageOpts.zIndex = zIndex;
    const storageId = this._storage.addImage(image, this._addImageOpts);
    this._addImageOpts.scaleToGrid = undefined;
    this._addImageOpts.pendingPixels = undefined;
    this._addImageOpts.cropX = undefined;
    this._addImageOpts.cropY = undefined;
    this._addImageOpts.cropW = undefined;
    this._addImageOpts.cropH = undefined;
    this._addImageOpts.sharedBitmap = undefined;
    this._addImageOpts.onRelease = undefined;
    if (bindKittyId && storageId !== 0) {
      const oldStorageId = this._kittyIdToStorageId.get(kittyId);
      if (oldStorageId !== undefined) this._storageIdToKittyId.delete(oldStorageId);
      this._kittyIdToStorageId.set(kittyId, storageId);
      this._storageIdToKittyId.set(storageId, kittyId);
    }
    return storageId;
  }

  public getImage(kittyId: number): IKittyImageData | undefined {
    return this._images.get(kittyId);
  }

  public addVirtualPlacement(kittyId: number, placementId: number, image: HTMLCanvasElement | ImageBitmap, cols: number, rows: number): void {
    const previous = this._virtualPlacements.get(kittyId)?.get(placementId);
    if (image.width * image.height * 4 > this._storage.getLimit() * 1000000) throw new Error('virtual image exceeds storage limit');
    if (!previous && this._virtualStorageIds.size >= KittyImageStorage._maxStoredImages) throw new Error('virtual placement limit exceeded');
    if (previous) this._storage.deleteImage(previous.storageId);
    const storageId = this._storage.addUnplacedImage(image, { scrolling: false, layer: 'top', zIndex: 0, cursorPos: 'iip' });
    let placements = this._virtualPlacements.get(kittyId);
    if (!placements) {
      placements = new Map();
      this._virtualPlacements.set(kittyId, placements);
    }
    placements.set(placementId, { placementId, storageId, cols, rows });
    this._virtualStorageIds.set(storageId, { kittyId, placementId });
    if (this._terminal) {
      this.hidePlaceholderGlyphs(this._terminal);
    }
    this._renderer.refreshAll();
  }

  private _virtualPlacementFor(kittyId: number, placementId: number): IVirtualPlacement | undefined {
    const placements = this._virtualPlacements.get(kittyId);
    return placementId === 0 ? placements?.values().next().value : placements?.get(placementId);
  }

  public discardVirtualPlacements(kittyId: number, keepPlacementId?: number): void {
    this._deleteVirtualPlacements(kittyId, undefined, keepPlacementId);
  }

  private _deleteVirtualPlacements(kittyId: number, placementId?: number, keepPlacementId?: number): void {
    const placements = this._virtualPlacements.get(kittyId);
    if (!placements) return;
    for (const placement of [...placements.values()]) {
      if ((placementId === undefined || placementId === placement.placementId) && placement.placementId !== keepPlacementId) {
        this._storage.deleteImage(placement.storageId);
      }
    }
  }

  public deletePlacementsById(kittyId: number, placementId?: number): void {
    this._deleteVirtualPlacements(kittyId, placementId);
    if (placementId !== undefined) return;
    const storageId = this._kittyIdToStorageId.get(kittyId);
    if (storageId !== undefined) {
      this._kittyIdToStorageId.delete(kittyId);
      this._storageIdToKittyId.delete(storageId);
      this._storage.stashKittyFallback(storageId);
    }
  }

  public deleteById(kittyId: number, placementId?: number): void {
    this.deletePlacementsById(kittyId, placementId);
    if (
      placementId === undefined
      || (!this._virtualPlacements.has(kittyId) && !this._kittyIdToStorageId.has(kittyId))
    ) {
      const img = this._images.get(kittyId);
      if (img) {
        this._releaseImageDecodedCache(img);
      }
      this._images.delete(kittyId);
    }
  }

  public deletePhysicalPlacements(): void {
    for (const [kittyId, storageId] of [...this._kittyIdToStorageId]) {
      this._kittyIdToStorageId.delete(kittyId);
      this._storageIdToKittyId.delete(storageId);
      this._storage.stashKittyFallback(storageId);
    }
  }

  public deleteAll(preserveVirtual = false): void {
    if (preserveVirtual) this.deletePhysicalPlacements();
    for (const kittyId of [...this._images.keys()]) {
      if (!preserveVirtual || !this._virtualPlacements.has(kittyId)) this.deleteById(kittyId);
    }
  }

  public get images(): ReadonlyMap<number, IKittyImageData> {
    return this._images;
  }

  public get kittyIdToStorageId(): ReadonlyMap<number, number> {
    return this._kittyIdToStorageId;
  }

  public get lastImageId(): number {
    return this._nextImageId - 1;
  }

  private _evictUndisplayedImages(): void {
    for (const [kittyId, img] of this._images) {
      if (this._images.size <= KittyImageStorage._maxStoredImages / 2) {
        break;
      }
      if (!this._kittyIdToStorageId.has(kittyId) && !this._virtualPlacements.has(kittyId)) {
        this._releaseImageDecodedCache(img);
        this._images.delete(kittyId);
        this._virtualPlacements.delete(kittyId);
      }
    }
  }

  // Omitted diacritics inherit only from a consecutive matching placeholder.
  private readonly _renderPlaceholderLine = (line: IBufferLine, row: number, cols: number): void => {
    if (this._virtualPlacements.size === 0) {
      return;
    }
    let runLength = 0;
    let previous: IPlaceholderCell | undefined;
    for (let col = 0; col <= cols; ++col) {
      const cell = col < cols ? this._placeholderCell(line, col) : undefined;
      if (runLength > 0 && cell !== undefined && previous !== undefined
        && cell.imageId === previous.imageId
        && cell.placementId === previous.placementId
        && (cell.location.row === 0 || cell.location.row === previous.location.row)
        && (cell.location.column === 0 || cell.location.column === previous.location.column + 1)
        && (cell.location.highByte === 0 || cell.location.highByte === previous.location.highByte)) {
        runLength++;
        cell.location.row = Math.max(previous.location.row, 1);
        cell.location.column = previous.location.column + 1;
        cell.location.highByte = Math.max(previous.location.highByte, 1);
      } else {
        if (runLength > 0 && previous !== undefined) {
          this._drawPlaceholderRun(previous, col - runLength, runLength, row);
        }
        runLength = 0;
        if (cell !== undefined) {
          runLength = 1;
          if (!cell.location.row) cell.location.row = 1;
          if (!cell.location.column) cell.location.column = 1;
          if (!cell.location.highByte) cell.location.highByte = 1;
        }
      }
      previous = cell ?? previous;
    }
  };

  private _placeholderCell(line: IBufferLine, col: number): IPlaceholderCell | undefined {
    if (!line.isCombined(col) && line.getCodePoint(col) !== PLACEHOLDER_CHAR) {
      return undefined;
    }
    const chars = line.getString(col);
    if (chars.codePointAt(0) !== PLACEHOLDER_CHAR) {
      return undefined;
    }

    const fg = line.getFg(col);
    const fgMode = fg & Attributes.CM_MASK;
    const imageId = fgMode === Attributes.CM_RGB
      ? fg & Attributes.RGB_MASK
      : fgMode === 0 ? 0 : fg & Attributes.PCOLOR_MASK;
    if (fgMode === 0) {
      return undefined;
    }

    // Placement IDs use underline color without an underline style.
    let placementId = 0;
    const underlineColor = line.getExtended(col)?.underlineColor ?? 0;
    if (underlineColor > 0) {
      const underlineMode = underlineColor & Attributes.CM_MASK;
      placementId = underlineMode === Attributes.CM_RGB
        ? underlineColor & Attributes.RGB_MASK
        : underlineMode === 0 ? 0 : underlineColor & Attributes.PCOLOR_MASK;
    }

    const location = decodePlaceholderLocation(chars);
    if (location.row < 0 || location.column < 0 || location.highByte < 0 || location.highByte > 256) return undefined;
    return { imageId, placementId, location };
  }

  private _drawPlaceholderRun(cell: IPlaceholderCell, startCol: number, count: number, row: number): void {
    const imageId = (cell.imageId | ((cell.location.highByte - 1) << 24)) >>> 0;
    const placement = this._virtualPlacementFor(imageId, cell.placementId);
    const spec = placement && this._storage.getImageSpec(placement.storageId);
    // `column` is 1-based and holds the last cell of the run.
    const gridRow = cell.location.row - 1;
    const gridCol = cell.location.column - count;
    if (!placement || !spec || gridRow < 0 || gridRow >= placement.rows || gridCol < 0) {
      return;
    }
    // Cells past the placement's box show nothing.
    const tiles = Math.min(count, placement.cols - gridCol);
    if (tiles <= 0) {
      return;
    }
    this._renderer.drawCellImage(spec, placement.cols, placement.rows, gridRow, gridCol, tiles, startCol, row);
  }
}
