/**
 * Remembers where the user panned and zoomed each canvas (schematic sheets, 2D boards, panels and
 * the 3D board camera), so switching between Schematic and Layout (or another view, sheet or board)
 * keeps the last position instead of zooming back out to fit. Cleared when another project opens.
 */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CameraPose {
  target: [number, number, number];
  position: [number, number, number];
}

export type SyncResult =
  | { kind: 'keep' }
  | { kind: 'reset' }
  | { kind: 'restore'; vb: Box }
  | { kind: 'fit'; vb: Box };

export class ViewMemory {
  #boxes = new Map<string, Box>();
  #poses = new Map<string, CameraPose>();

  /** Saved view box for `key`, or null when the user has not moved this view (or refitted it). */
  getBox(key: string): Box | null {
    const b = this.#boxes.get(key);
    return b ? { x: b.x, y: b.y, w: b.w, h: b.h } : null;
  }

  /** Remember the view box `box` for `key`. */
  setBox(key: string, box: Box): void {
    this.#boxes.set(key, { x: box.x, y: box.y, w: box.w, h: box.h });
  }

  /** Forget the saved view box for `key` (e.g. when the user clicks Fit). */
  clearBox(key: string): void {
    this.#boxes.delete(key);
  }

  /** Saved 3D camera pose for `key`, or null if none. */
  getPose(key: string): CameraPose | null {
    const p = this.#poses.get(key);
    return p ? { target: [...p.target], position: [...p.position] } : null;
  }

  /** Remember the 3D camera pose for `key`. */
  setPose(key: string, pose: CameraPose): void {
    this.#poses.set(key, { target: [...pose.target], position: [...pose.position] });
  }

  /** Forget one saved 3D camera pose, or all of them (e.g. when entering 3D from 2D so it flies in). */
  clearPose(key?: string): void {
    if (key === undefined) this.#poses.clear();
    else this.#poses.delete(key);
  }

  /** Forget every remembered view (another project opened). */
  clear(): void {
    this.#boxes.clear();
    this.#poses.clear();
  }
}

/**
 * Tracks one SVG canvas's subject (sheet, board or panel) and bounds key. When the subject changes
 * (including remounting after switching views), restores any saved view box from `memory`; otherwise
 * fits the bounds and keeps following changes to them until the user pans or zooms.
 */
export class ViewTracker {
  #subject = '';
  #fitted = '';

  sync(subject: string, fitKey: string, fitBox: () => Box, userMoved: boolean, memory?: ViewMemory): SyncResult {
    if (subject !== this.#subject) {
      this.#subject = subject;
      this.#fitted = '';
      if (subject && memory) {
        const saved = memory.getBox(subject);
        if (saved) return { kind: 'restore', vb: saved };
      }
      if (!fitKey) return { kind: 'reset' };
      this.#fitted = fitKey;
      return { kind: 'fit', vb: fitBox() };
    }
    if (fitKey && fitKey !== this.#fitted && !userMoved) {
      this.#fitted = fitKey;
      return { kind: 'fit', vb: fitBox() };
    }
    return { kind: 'keep' };
  }

  /** Remember a user-driven view box for the current subject. */
  remember(vb: Box, memory?: ViewMemory): void {
    if (this.#subject) memory?.setBox(this.#subject, vb);
  }

  /** User explicitly refitted: forget the saved box and record `fitKey` as fitted. */
  refit(fitKey: string, memory?: ViewMemory): void {
    if (this.#subject) memory?.clearBox(this.#subject);
    this.#fitted = fitKey;
  }
}
