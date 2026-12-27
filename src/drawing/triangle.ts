import { DepthTexture, Framebuffer } from ".";
import { Vector2, Vector4 } from "../maths";
import { BaseShader } from "../shaders/BaseShader";

// Calculates twice the signed area of a triangle from 3 points.
// Counter-clockwise winding is positive in screen space, where Y points down.
export const edgeFunction = (a: Vector4, b: Vector4, c: Vector2 | Vector4) => {
  return (c.x - a.x) * (b.y - a.y) - (c.y - a.y) * (b.x - a.x);
};

// Snapped vertices put many pixels right on the edge two triangles share. Tiny errors in u, v and w
// can place those just outside both, which would leave holes, so this lets them count as inside.
const edgeEpsilon = -1e-6;

// Draws the triangle that shader.assembleTriangle() picked out. Its vertices are already in screen
// space (pixels).
export const triangle = (
  shader: BaseShader,
  buffer: Framebuffer,
  depthBuffer: DepthTexture,
  perspectiveCorrect: boolean = true,
  pixelFn = buffer.setPixel,
) => {
  const positions = shader.position.data;
  const p0 = Vector4.fromArray(positions, shader.v0);
  const p1 = Vector4.fromArray(positions, shader.v1);
  const p2 = Vector4.fromArray(positions, shader.v2);

  // Counter-clockwise triangles are front-facing. Skip the others.
  const area = edgeFunction(p0, p1, p2);
  if (area <= 0) return;

  // Skip triangles that aren't fully between the near and far planes [0,1]
  if (p0.z < 0 || p1.z < 0 || p2.z < 0) return;
  if (p0.z > 1 || p1.z > 1 || p2.z > 1) return;

  // Calculate bounding box
  const { width, height } = buffer;
  const minX = Math.ceil(Math.max(0, Math.min(p0.x, p1.x, p2.x)));
  const minY = Math.ceil(Math.max(0, Math.min(p0.y, p1.y, p2.y)));
  const maxX = ~~Math.min(width - 1, Math.max(p0.x, p1.x, p2.x));
  const maxY = ~~Math.min(height - 1, Math.max(p0.y, p1.y, p2.y));

  // Skip triangles that fall between pixels
  if (minX > maxX || minY > maxY) return;

  // Calculate barycentric coordinates for first pixel
  const invArea = 1 / area;
  const firstPixel = new Vector2(minX, minY);
  let uRow = edgeFunction(p1, p2, firstPixel) * invArea;
  let vRow = edgeFunction(p2, p0, firstPixel) * invArea;
  let wRow = edgeFunction(p0, p1, firstPixel) * invArea;

  // Calculate barycentric coordinate steps
  const uStepX = (p2.y - p1.y) * invArea;
  const uStepY = (p1.x - p2.x) * invArea;
  const vStepX = (p0.y - p2.y) * invArea;
  const vStepY = (p2.x - p0.x) * invArea;
  const wStepX = (p1.y - p0.y) * invArea;
  const wStepY = (p0.x - p1.x) * invArea;

  const { fragment, bc } = shader;
  shader.startTriangle(area * 0.5);

  // A local so the pixel loop avoids re-reading this field across fragment() calls
  const depthData = depthBuffer.data;

  // Loop over pixels in bounding box
  for (let y = minY; y <= maxY; y++) {
    // Reset barycentric coordinates for this row
    let u = uRow;
    let v = vRow;
    let w = wRow;
    let index = minX + y * width;
    let insideRow = false;

    for (let x = minX; x <= maxX; x++) {
      // Check if pixel is inside triangle
      if (u >= edgeEpsilon && v >= edgeEpsilon && w >= edgeEpsilon) {
        insideRow = true;
        // Check pixel's depth against z buffer, if pixel is closer, draw it
        const z = p0.z * u + p1.z * v + p2.z * w;
        if (z < depthData[index]) {
          // Update z buffer with new depth
          depthData[index] = z;

          // Skip if no fragment shader is defined (e.g. depth pass)
          if (fragment) {
            bc.u = u;
            bc.v = v;
            bc.w = w;
            // Get perspective-correct barycentric coordinates. The PS1 couldn't do this, so its
            // textures warp.
            if (perspectiveCorrect) {
              const invW = 1 / (p0.w * u + p1.w * v + p2.w * w);
              bc.u = u * invW * p0.w;
              bc.v = v * invW * p1.w;
              bc.w = w * invW * p2.w;
            }

            const frag = fragment();

            // Skip if fragment shader discarded the pixel by returning undefined
            if (frag) {
              pixelFn(x, y, frag);
            }
          }
        }
      } else if (insideRow) {
        break;
      }
      // Step to next pixel
      u += uStepX;
      v += vStepX;
      w += wStepX;
      index++;
    }
    // Step to next row
    uRow += uStepY;
    vRow += vStepY;
    wRow += wStepY;
  }
};
