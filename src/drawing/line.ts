import { Framebuffer } from "./Framebuffer";
import { DepthTexture } from "./Texture";
import { Vector3, Vector4 } from "../maths";

const GREEN = new Vector3(0, 1, 0);
const depthEpsilon = 0.001;

// Bresenham's line algorithm, between two points in screen space
export const line = (
  start: Vector4,
  end: Vector4,
  buffer: Framebuffer,
  depthBuffer?: DepthTexture,
) => {
  // Skip lines that aren't fully between the near and far planes
  if (start.z < 0 || end.z < 0) return;
  if (start.z > 1 || end.z > 1) return;

  // Clip lines that are fully outside the viewport
  if (start.x < 0 && end.x < 0) return;
  if (start.x > buffer.width && end.x > buffer.width) return;
  if (start.y < 0 && end.y < 0) return;
  if (start.y > buffer.height && end.y > buffer.height) return;

  // Round down to whole pixels
  let s = start.floor();
  let e = end.floor();

  const dx = Math.abs(e.x - s.x);
  const dy = Math.abs(e.y - s.y);
  const sx = s.x < e.x ? 1 : -1;
  const sy = s.y < e.y ? 1 : -1;
  const steps = Math.max(dx, dy);
  const dz = (end.z - start.z) / (steps || 1);
  let err = dx - dy;

  for (let step = 0; step <= steps; step++) {
    if (s.x >= 0 && s.x < buffer.width && s.y >= 0 && s.y < buffer.height) {
      const index = s.x + s.y * buffer.width;
      const z = start.z + dz * step;
      if (!depthBuffer || z <= depthBuffer.data[index] + depthEpsilon) {
        buffer.setPixel(s.x, s.y, GREEN);
      }
    }

    const e2 = 2 * err;
    if (e2 > -dy) {
      err -= dy;
      s.x += sx;
    }
    if (e2 < dx) {
      err += dx;
      s.y += sy;
    }
  }
};
