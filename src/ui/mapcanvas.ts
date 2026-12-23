// Puts the session map on a canvas. Each room and each robot is drawn once for every way it can look and kept as a picture;
// a frame only lays these pictures out, so sixty rooms at work cost about as much as six. Nothing here knows React.
import { drawFree, drawGlow, drawRobot, drawRoom, drawWay, desksIn, FREE, GLOW_BOX, glowName, loadArt, OUTLINE, ROBOT_BOX, robotName, ROOM_BOX, roomName, type Beat, type Pen, type Robot, type RoomLook } from './roomart';
import { inShape } from './hex';

type XY = readonly [number, number];
interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/** What is on the map: rooms from the farthest to the nearest, so that these are drawn over the ones behind them. */
export interface Scene {
  rooms: { id: string; at: XY; look: RoomLook }[];
  free: { key: string; at: XY; on: boolean }[];
  ways: [from: XY, to: XY][];
}

export interface Camera {
  x: number;
  y: number;
  z: number;
}

/** Below this the walls are bare, and the map's .far and .near rules change the signs (SessionMap.tsx). */
export const FAR = 0.55;
/** Pictures that nobody looked at in the last frame go beyond this many dots, about 64 MB. */
const ROOM_FOR = 16e6;

interface Picture {
  bitmap: ImageBitmap;
  scale: number;
  /** The middle of what it shows, from its upper left corner. */
  x: number;
  y: number;
  frame: number;
}

export class MapCanvas {
  readonly cam: Camera = { x: 0, y: 0, z: 1 };
  private scene: Scene = { rooms: [], free: [], ways: [] };
  private said = '';
  private beat: Beat = { tick: false, tock: false, wink: false };
  private hot = '';
  private size: [number, number] = [0, 0];
  private readonly pen: CanvasRenderingContext2D;
  private readonly kept = new Map<string, Picture>();
  private dots = 0;
  private frame = 0;
  private asked = 0;
  private gone = false;
  /** The zoom the pictures are made for. While it changes the ones there are do, and are made anew where it ends. */
  private sharp = 0;
  private settling: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly el: HTMLCanvasElement) {
    this.pen = el.getContext('2d')!;
    // The graphics card was reset, as after sleep: what it held is gone.
    el.addEventListener('contextrestored', this.forget);
    // Until then the rooms are empty; without them the names and signs still say all there is to know.
    loadArt().then(this.forget, (e) => console.error('The map has no robots:', e));
  }

  dispose(): void {
    this.gone = true;
    cancelAnimationFrame(this.asked);
    clearTimeout(this.settling);
    this.el.removeEventListener('contextrestored', this.forget);
    this.clear();
  }

  private clear(): void {
    for (const p of this.kept.values()) p.bitmap.close();
    this.kept.clear();
    this.dots = 0;
  }
  private readonly forget = () => {
    this.clear();
    this.ask();
  };

  /** Draws with the next frame of the screen, however often it is asked for until then. */
  readonly ask = (): void => {
    if (!this.gone) this.asked ||= requestAnimationFrame(this.draw);
  };

  show(scene: Scene): void {
    const says = JSON.stringify(scene);
    if (says === this.said) return;
    this.said = says;
    this.scene = scene;
    this.ask();
  }
  move(cam: Camera): void {
    Object.assign(this.cam, cam);
    if (!this.sharp) this.sharp = cam.z;
    else if (this.sharp !== cam.z) {
      clearTimeout(this.settling);
      this.settling = setTimeout(this.settle, 140);
    }
    this.ask();
  }
  /** The zoom stays as it is now. */
  readonly settle = (): void => {
    clearTimeout(this.settling);
    if (this.sharp === this.cam.z) return;
    this.sharp = this.cam.z;
    this.ask();
  };
  /** The map lies on whole dots of the screen when it is still: its pictures stay sharp, and so do the signs over it. */
  offset(): XY {
    const d = devicePixelRatio;
    return this.sharp === this.cam.z ? [Math.round(this.cam.x * d) / d, Math.round(this.cam.y * d) / d] : [this.cam.x, this.cam.y];
  }
  resize(w: number, h: number): void {
    this.size = [w, h];
  }
  step(beat: Beat): void {
    this.beat = beat;
    if (this.size[0]) this.ask();
  }
  /** The robot under the mouse, by its session and its id. */
  light(who: string): void {
    if (who === this.hot) return;
    this.hot = who;
    this.ask();
  }

  /** The room or dotted place at a point of the element. */
  find(x: number, y: number): { room?: string; free?: string } {
    const p: XY = [(x - this.cam.x) / this.cam.z, (y - this.cam.y) / this.cam.z];
    const room = this.scene.rooms.findLast((r) => inShape([p[0] - r.at[0], p[1] - r.at[1]], OUTLINE));
    if (room) return { room: room.id };
    return { free: this.scene.free.find((f) => inShape([p[0] - f.at[0], p[1] - f.at[1]], FREE))?.key };
  }

  readonly draw = (): void => {
    cancelAnimationFrame(this.asked);
    this.asked = 0;
    const [w, h] = this.size;
    if (!w || !h) return;
    const d = devicePixelRatio;
    const [pw, ph] = [Math.round(w * d), Math.round(h * d)];
    // Setting it, also to what it is, empties the canvas.
    if (this.el.width !== pw) this.el.width = pw;
    if (this.el.height !== ph) this.el.height = ph;
    const g = this.pen;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, pw, ph);
    this.frame++;

    const z = this.cam.z * d;
    const [ox, oy] = this.offset().map((v) => v * d);
    const place = ([x, y]: XY): XY => [ox + x * z, oy + y * z];
    const seen = ([x, y]: XY) => x + ROOM_BOX.right * z > 0 && x + ROOM_BOX.left * z < pw && y + ROOM_BOX.bottom * z > 0 && y + ROOM_BOX.top * z < ph;
    const bare = this.cam.z < FAR;

    for (const f of this.scene.free) {
      const p = place(f.at);
      if (seen(p)) this.lay(`free|${f.on}`, ROOM_BOX, p, 1, (pen) => drawFree(pen, f.on));
    }
    for (const r of this.scene.rooms) {
      const p = place(r.at);
      if (!seen(p)) continue;
      this.lay(`room|${roomName(r.look, bare)}`, ROOM_BOX, p, 1, (pen) => drawRoom(pen, r.look, bare));
      for (const { seat, x, y, size, flip, odd } of desksIn(r.look)) {
        // Two that sit next to each other do not type in step.
        const robot: Robot = { seat, flip, wait: r.look.wait, asleep: r.look.asleep && seat.doing === 'rest', beat: { ...this.beat, tick: this.beat.tick !== odd }, hot: this.hot === `${r.id} ${seat.id}` };
        const q: XY = [p[0] + x * z, p[1] + y * z];
        this.lay(`glow|${size}|${glowName(robot)}`, GLOW_BOX, q, size, (pen) => drawGlow(pen, robot));
        this.lay(`robot|${size}|${robotName(robot)}`, ROBOT_BOX, q, size, (pen) => drawRobot(pen, robot));
      }
    }
    for (const [a, b] of this.scene.ways) {
      g.setTransform(z, 0, 0, z, ox, oy);
      g.save();
      drawWay(g, a, b);
      g.restore();
    }
    this.tidy();
  };

  /** Lays a picture out with its middle at a point of the canvas, and makes it first when it is not there in this size. */
  private lay(name: string, box: Box, [x, y]: XY, size: number, how: (pen: Pen) => void): void {
    const still = this.sharp === this.cam.z;
    const d = devicePixelRatio;
    const wanted = this.sharp * d * size;
    let p = this.kept.get(name);
    if (!p || (still && p.scale !== wanted)) {
      if (p) this.drop(name, p);
      p = this.make(box, wanted, how);
    } else this.kept.delete(name);
    p.frame = this.frame;
    // The last one used is at the end: tidy() begins at the other.
    this.kept.set(name, p);
    const k = (this.cam.z * d * size) / p.scale;
    this.pen.setTransform(1, 0, 0, 1, 0, 0);
    if (still) this.pen.drawImage(p.bitmap, Math.round(x) - p.x, Math.round(y) - p.y);
    else this.pen.drawImage(p.bitmap, x - p.x * k, y - p.y * k, p.bitmap.width * k, p.bitmap.height * k);
  }

  private make(box: Box, scale: number, how: (pen: Pen) => void): Picture {
    const [x, y] = [Math.ceil(-box.left * scale), Math.ceil(-box.top * scale)];
    const [w, h] = [Math.max(1, x + Math.ceil(box.right * scale)), Math.max(1, y + Math.ceil(box.bottom * scale))];
    const canvas = new OffscreenCanvas(w, h);
    const pen = canvas.getContext('2d')!;
    pen.setTransform(scale, 0, 0, scale, x, y);
    how(pen);
    this.dots += w * h;
    return { bitmap: canvas.transferToImageBitmap(), scale, x, y, frame: this.frame };
  }
  private drop(name: string, p: Picture): void {
    this.dots -= p.bitmap.width * p.bitmap.height;
    p.bitmap.close();
    this.kept.delete(name);
  }
  private tidy(): void {
    for (const [name, p] of this.kept) {
      if (this.dots <= ROOM_FOR || p.frame === this.frame) return;
      this.drop(name, p);
    }
  }
}
