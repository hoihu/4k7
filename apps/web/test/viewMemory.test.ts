import { describe, expect, it } from 'vitest';
import { ViewMemory, ViewTracker, type Box, type CameraPose } from '../src/lib/viewMemory.ts';

const box = (x: number, y: number, w: number, h: number): Box => ({ x, y, w, h });

describe('ViewMemory', () => {
  it('stores and returns defensive copies of view boxes and 3D poses', () => {
    const mem = new ViewMemory();
    const vb = box(10, 20, 30, 40);
    mem.setBox('0:board:b_1', vb);
    vb.x = 999;
    const got = mem.getBox('0:board:b_1');
    expect(got).toEqual(box(10, 20, 30, 40));
    got!.w = 1;
    expect(mem.getBox('0:board:b_1')).toEqual(box(10, 20, 30, 40));

    const pose: CameraPose = { target: [1, 2, 3], position: [4, 5, 6] };
    mem.setPose('0:3d:b_1:50x40', pose);
    pose.target[0] = 99;
    const gotPose = mem.getPose('0:3d:b_1:50x40');
    expect(gotPose).toEqual({ target: [1, 2, 3], position: [4, 5, 6] });
    gotPose!.position[2] = 0;
    expect(mem.getPose('0:3d:b_1:50x40')).toEqual({ target: [1, 2, 3], position: [4, 5, 6] });
  });

  it('clears one entry or everything', () => {
    const mem = new ViewMemory();
    mem.setBox('a', box(0, 0, 10, 10));
    mem.setBox('b', box(5, 5, 20, 20));
    mem.setPose('p1', { target: [0, 0, 0], position: [0, 10, 10] });
    mem.setPose('p2', { target: [1, 0, 0], position: [1, 10, 10] });

    mem.clearBox('a');
    expect(mem.getBox('a')).toBeNull();
    expect(mem.getBox('b')).toEqual(box(5, 5, 20, 20));

    mem.clearPose('p1');
    expect(mem.getPose('p1')).toBeNull();
    expect(mem.getPose('p2')).not.toBeNull();

    mem.clearPose();
    expect(mem.getPose('p2')).toBeNull();
    expect(mem.getBox('b')).toEqual(box(5, 5, 20, 20));

    mem.clear();
    expect(mem.getBox('b')).toBeNull();
  });
});

describe('ViewTracker', () => {
  it('restores the last position when switching between Schematic and Layout (unmount and remount)', () => {
    const mem = new ViewMemory();
    const schFit = () => box(0, 0, 11690, 8270);
    const boardFit = () => box(-6, -6, 72, 52);

    // First visit to Schematic: fits the sheet
    const sch1 = new ViewTracker();
    expect(sch1.sync('0:sch:s_1', '0,0,11690,8270', schFit, false, mem)).toEqual({ kind: 'fit', vb: schFit() });

    // User zooms in on Schematic
    const schZoomed = box(2500, 1800, 3000, 2100);
    sch1.remember(schZoomed, mem);

    // Switch to Layout: SchematicCanvas unmounts, BoardCanvas mounts and fits first time
    const lay1 = new ViewTracker();
    expect(lay1.sync('0:board:b_1', '60x40', boardFit, false, mem)).toEqual({ kind: 'fit', vb: boardFit() });

    // User zooms in on Layout
    const layZoomed = box(12, 8, 18, 12);
    lay1.remember(layZoomed, mem);

    // Switch back to Schematic: new SchematicCanvas restores zoomed box instead of fitting
    const sch2 = new ViewTracker();
    expect(sch2.sync('0:sch:s_1', '0,0,11690,8270', schFit, false, mem)).toEqual({ kind: 'restore', vb: schZoomed });

    // Switch back to Layout: new BoardCanvas restores zoomed box instead of fitting
    const lay2 = new ViewTracker();
    expect(lay2.sync('0:board:b_1', '60x40', boardFit, false, mem)).toEqual({ kind: 'restore', vb: layZoomed });

    // Even if the board resizes after returning, the restored user view stays put
    expect(lay2.sync('0:board:b_1', '65x45', () => box(-7, -7, 79, 59), true, mem)).toEqual({ kind: 'keep' });
  });

  it('keeps following bounds growth until the user moves, and resumes after clicking Fit', () => {
    const mem = new ViewMemory();
    const tracker = new ViewTracker();

    const fit1 = box(0, 0, 2000, 1400);
    const fit2 = box(0, 0, 4000, 2800);
    const fit3 = box(0, 0, 6000, 4200);

    expect(tracker.sync('0:sch:s_1', 'b1', () => fit1, false, mem)).toEqual({ kind: 'fit', vb: fit1 });
    expect(tracker.sync('0:sch:s_1', 'b1', () => fit1, false, mem)).toEqual({ kind: 'keep' });
    // Design grows before user moves -> refits
    expect(tracker.sync('0:sch:s_1', 'b2', () => fit2, false, mem)).toEqual({ kind: 'fit', vb: fit2 });

    // User pans/zooms -> design growth stops refitting
    const zoomed = box(500, 400, 1200, 800);
    tracker.remember(zoomed, mem);
    expect(tracker.sync('0:sch:s_1', 'b3', () => fit3, true, mem)).toEqual({ kind: 'keep' });

    // User clicks Fit -> forgets saved box and follows growth again
    tracker.refit('b3', mem);
    expect(mem.getBox('0:sch:s_1')).toBeNull();
    expect(tracker.sync('0:sch:s_1', 'b3', () => fit3, false, mem)).toEqual({ kind: 'keep' });
    const fit4 = box(0, 0, 8000, 5600);
    expect(tracker.sync('0:sch:s_1', 'b4', () => fit4, false, mem)).toEqual({ kind: 'fit', vb: fit4 });

    // Switching away and back after Fit still fits instead of restoring the old zoom
    const reopened = new ViewTracker();
    expect(reopened.sync('0:sch:s_1', 'b4', () => fit4, false, mem)).toEqual({ kind: 'fit', vb: fit4 });
  });

  it('remembers separate positions per sheet and per board, including loading null states', () => {
    const mem = new ViewMemory();
    const tracker = new ViewTracker();
    const fitB1 = box(-5, -5, 70, 50);
    const fitB2 = box(-4, -4, 38, 28);

    // Start on board b_1 before BoardView arrives (board = null -> fitKey = '')
    expect(tracker.sync('0:board:b_1', '', () => fitB1, false, mem)).toEqual({ kind: 'reset' });
    // b_1 arrives -> fits
    expect(tracker.sync('0:board:b_1', '60x40', () => fitB1, false, mem)).toEqual({ kind: 'fit', vb: fitB1 });
    // Zoom into b_1
    const zoomB1 = box(10, 10, 20, 15);
    tracker.remember(zoomB1, mem);

    // Switch to board b_2 (board temporarily null while computing)
    expect(tracker.sync('0:board:b_2', '', () => fitB2, true, mem)).toEqual({ kind: 'reset' });
    // b_2 arrives -> fits b_2
    expect(tracker.sync('0:board:b_2', '30x20', () => fitB2, false, mem)).toEqual({ kind: 'fit', vb: fitB2 });
    const zoomB2 = box(2, 3, 8, 6);
    tracker.remember(zoomB2, mem);

    // Switch back to b_1 (even while board is null) -> immediately restores b_1's zoomed view
    expect(tracker.sync('0:board:b_1', '', () => fitB1, true, mem)).toEqual({ kind: 'restore', vb: zoomB1 });
    // b_1 arrives -> stays at restored zoom
    expect(tracker.sync('0:board:b_1', '60x40', () => fitB1, true, mem)).toEqual({ kind: 'keep' });

    // Switch back to b_2 -> restores b_2's zoomed view
    expect(tracker.sync('0:board:b_2', '30x20', () => fitB2, true, mem)).toEqual({ kind: 'restore', vb: zoomB2 });
  });

  it('refits on project switch when memory is cleared and epoch increments', () => {
    const mem = new ViewMemory();
    const tracker = new ViewTracker();
    const fitA = box(0, 0, 5000, 3500);
    const fitB = box(0, 0, 2000, 1400);

    expect(tracker.sync('0:sch:s_1', 'a', () => fitA, false, mem)).toEqual({ kind: 'fit', vb: fitA });
    tracker.remember(box(4000, 2500, 800, 600), mem);

    // Another project opens while canvas stays mounted (epoch 0 -> 1, memory cleared)
    mem.clear();
    expect(tracker.sync('1:sch:s_1', 'b', () => fitB, true, mem)).toEqual({ kind: 'fit', vb: fitB });
  });

  it('stays independent when no ViewMemory is given (offscreen / compact preview)', () => {
    const tracker = new ViewTracker();
    const partA = box(0, 0, 2000, 1400);
    const partB = box(0, 0, 3000, 2000);

    expect(tracker.sync('part:R', 'r', () => partA, false)).toEqual({ kind: 'fit', vb: partA });
    tracker.remember(box(100, 100, 500, 500));
    expect(tracker.sync('part:U1', 'u1', () => partB, true)).toEqual({ kind: 'fit', vb: partB });
    expect(tracker.sync('part:R', 'r', () => partA, false)).toEqual({ kind: 'fit', vb: partA });
  });
});
