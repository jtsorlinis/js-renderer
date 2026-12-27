import { Framebuffer } from "./Framebuffer";
import { DepthTexture } from "./Texture";
import { Vector4 } from "../maths";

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
  let x = Math.floor(start.x);
  let y = Math.floor(start.y);
  const endX = Math.floor(end.x);
  const endY = Math.floor(end.y);

  const dx = Math.abs(endX - x);
  const dy = Math.abs(endY - y);
  const sx = x < endX ? 1 : -1;
  const sy = y < endY ? 1 : -1;
  const steps = Math.max(dx, dy);
  const dz = (end.z - start.z) / (steps || 1);
  let err = dx - dy;

  for (let step = 0; step <= steps; step++) {
    if (x >= 0 && x < buffer.width && y >= 0 && y < buffer.height) {
      const index = x + y * buffer.width;
      const z = start.z + dz * step;
      if (!depthBuffer || z <= depthBuffer.data[index] + depthEpsilon) {
        buffer.setPixel8(index, 255, 255, 255);
      }
    }

    const e2 = 2 * err;
    if (e2 > -dy) {
      err -= dy;
      x += sx;
    }
    if (e2 < dx) {
      err += dx;
      y += sy;
    }
  }
};
