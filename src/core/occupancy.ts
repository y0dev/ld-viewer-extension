/**
 * How full a MEMORY region really is once the build's code and data are
 * counted, and how much more stack/heap would still fit.
 *
 * A section occupies a region at its run-time address (VMA) and, when it's
 * loaded from elsewhere (`> dtim AT> l2lim`), its load image occupies the
 * LMA region too -- NOBITS sections (.bss, .stack, .heap) have no load
 * image. Growing a stack or heap shifts everything after it up, so the space
 * available is the contiguous tail between the highest occupied address and
 * the region's end, not just "size minus sum of sizes" (alignment padding
 * and gaps are already spent).
 *
 * The ELF reflects the last build, which may predate unsaved stack/heap edits
 * in the draft; the headroom is adjusted by the difference so editing a size
 * updates the answer immediately.
 */
import { LinkerScript } from "./model";
import { ElfSection } from "./elf";
import { summarizeRegionStackHeap } from "./stackHeap";

const STACK_SECTION = /^\.?stack$/i;
const HEAP_SECTION = /^\.?heap$/i;

export interface RegionOccupant {
  name: string;
  start: number;
  size: number;
  /** True when this entry is a section's load image (LMA) rather than its run-time placement. */
  loadImage: boolean;
}

export interface RegionOccupancy {
  regionName: string;
  regionStart: number;
  regionSize: number;
  occupants: RegionOccupant[];
  /** Bytes of everything in the region other than the .stack/.heap sections (code, rodata, data, bss, load images, ...). */
  codeDataBytes: number;
  /** .stack/.heap sizes as built into the ELF. */
  builtStackBytes: number;
  builtHeapBytes: number;
  /** Stack/heap sizes in the current (possibly unsaved) script, for this region. */
  scriptStackBytes: number;
  scriptHeapBytes: number;
  /** Highest address used by the build, exclusive. regionStart when the region is empty. */
  builtEnd: number;
  /** Free bytes after the last occupant, with the script's stack/heap sizes applied. Negative when the region would overflow. */
  headroom: number;
  /** True when the script's stack/heap sizes differ from the build's, so headroom is an estimate until the next build. */
  draftDiffersFromBuild: boolean;
}

/** Undefined when the region doesn't exist or its ORIGIN/LENGTH aren't plain numbers. */
export function computeRegionOccupancy(script: LinkerScript, regionName: string, sections: ElfSection[]): RegionOccupancy | undefined {
  const region = script.memory?.regions.find((r) => r.name === regionName);
  const regionStart = region?.origin.value;
  const regionSize = region?.length.value;
  if (regionStart === undefined || regionSize === undefined) return undefined;
  const regionEnd = regionStart + regionSize;
  const inRegion = (addr: number) => addr >= regionStart && addr < regionEnd;

  const occupants: RegionOccupant[] = [];
  for (const s of sections) {
    if (inRegion(s.vma)) occupants.push({ name: s.name, start: s.vma, size: s.size, loadImage: false });
    if (!s.noBits && s.lma !== s.vma && inRegion(s.lma)) occupants.push({ name: s.name, start: s.lma, size: s.size, loadImage: true });
  }
  occupants.sort((a, b) => a.start - b.start);

  let codeDataBytes = 0;
  let builtStackBytes = 0;
  let builtHeapBytes = 0;
  let builtEnd = regionStart;
  for (const o of occupants) {
    if (!o.loadImage && STACK_SECTION.test(o.name)) builtStackBytes += o.size;
    else if (!o.loadImage && HEAP_SECTION.test(o.name)) builtHeapBytes += o.size;
    else codeDataBytes += o.size;
    builtEnd = Math.max(builtEnd, o.start + o.size);
  }

  const usage = summarizeRegionStackHeap(script, regionName);
  // Only fields the script actually placed here can differ from the build; if
  // the ELF has no .stack/.heap in this region, there's nothing to adjust.
  const scriptStackBytes = builtStackBytes > 0 || usage.stack.length > 0 ? usage.stackBytes : 0;
  const scriptHeapBytes = builtHeapBytes > 0 || usage.heap.length > 0 ? usage.heapBytes : 0;
  const draftDelta = (scriptStackBytes - builtStackBytes) + (scriptHeapBytes - builtHeapBytes);

  return {
    regionName,
    regionStart,
    regionSize,
    occupants,
    codeDataBytes,
    builtStackBytes,
    builtHeapBytes,
    scriptStackBytes,
    scriptHeapBytes,
    builtEnd,
    headroom: regionEnd - builtEnd - draftDelta,
    draftDiffersFromBuild: draftDelta !== 0,
  };
}
