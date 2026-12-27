import { DepthTexture, Texture } from "../drawing";
import type { Material } from "../materials/Material";
import { bilinear, clamp, Matrix4, Vector2, Vector3, Vector4, type Viewport } from "../maths";

const minShadowBias = 0.001;
const maxShadowBias = 0.005;

type VectorClass = typeof Vector2 | typeof Vector3 | typeof Vector4;

// What the vertex shader wrote for every vertex
export type Varying<C extends VectorClass = VectorClass> = {
  type: C;
  size: number;
  data: Float64Array;
};

// The arrays behind the varyings. Shaders draw one at a time, so they all write to the same ones.
const varyingData: Float64Array[] = [];

export abstract class BaseShader<TUniforms = unknown> {
  declare uniforms: TUniforms;

  abstract vertex: () => Vector4;
  abstract fragment: (() => Vector3 | undefined) | undefined;

  vertexId = 0;
  // The triangle being drawn and its three vertices
  triangleId = 0;
  v0 = 0;
  v1 = 0;
  v2 = 0;
  // The pixel's barycentric coordinates: how much of each vertex to blend in. Set by triangle().
  bc = { u: 0, v: 0, w: 0 };
  // The triangle's area in pixels
  pixelArea = 1;
  // What mipmapLevel() worked out last, and the texture it was for
  private lastMipmapLevel = 0;
  private lastTexture: Texture | undefined = undefined;

  private varyings: Varying[] = [];

  // Runs once before the pixel loop. Flat shaders also work out the face colour here.
  startTriangle(pixelArea: number) {
    this.pixelArea = pixelArea;
    this.lastTexture = undefined;
  }

  varying = <C extends VectorClass>(type: C): Varying<C> => {
    const varying = { type, size: type.size, data: new Float64Array(0) };
    this.varyings.push(varying);
    return varying;
  };

  // What vertex() returned for every vertex, converted to screen space
  position = this.varying(Vector4);

  v2f = <C extends VectorClass>(varying: Varying<C>, value: InstanceType<C>) => {
    const data = varying.data;
    const size = varying.size;
    const offset = this.vertexId * size;
    data[offset] = value.x;
    data[offset + 1] = value.y;
    if (size > 2) data[offset + 2] = (value as Vector3).z;
    if (size > 3) data[offset + 3] = (value as Vector4).w;
  };

  // Makes room for every vertex's varyings
  resize = (vertexCount: number) => {
    this.varyings.forEach((varying, i) => {
      if (!varyingData[i] || varyingData[i].length < vertexCount * 4) {
        varyingData[i] = new Float64Array(vertexCount * 4);
      }
      varying.data = varyingData[i];
    });
  };

  shadeVertex = (vertexId: number, viewport: Viewport, snapVertices = false) => {
    this.vertexId = vertexId;
    const position = this.vertex().perspectiveDivide().viewportTransform(viewport);
    // The PS1 could only place vertices on whole pixels, which makes its models wobble as they move
    if (snapVertices) position.snapToPixel();
    this.v2f(this.position, position);
  };

  // Vertex stage: runs the vertex shader once for every vertex, and converts the position it
  // returns to screen space
  shadeVertices = (vertexCount: number, viewport: Viewport, snapVertices = false) => {
    this.resize(vertexCount);
    for (let vertexId = 0; vertexId < vertexCount; vertexId++) {
      this.shadeVertex(vertexId, viewport, snapVertices);
    }
  };

  // Points the shader at a triangle
  assembleTriangle = (triangleId: number, indices: Uint32Array) => {
    this.triangleId = triangleId;
    this.v0 = indices[triangleId * 3];
    this.v1 = indices[triangleId * 3 + 1];
    this.v2 = indices[triangleId * 3 + 2];
  };

  vertexPosition = (vertexId: number) => Vector4.fromArray(this.position.data, vertexId);

  // UVs don't change in our vertex shaders. Interpolate straight from the mesh's UV buffer
  // instead of copying it into a varying every frame.
  interpolateUV = (uvs: Float64Array) => {
    const { u, v, w } = this.bc;
    const a = this.v0 * 2;
    const b = this.v1 * 2;
    const c = this.v2 * 2;
    return new Vector2(
      uvs[a] * u + uvs[b] * v + uvs[c] * w,
      uvs[a + 1] * u + uvs[b + 1] * v + uvs[c + 1] * w,
    );
  };

  interpolateVec3 = (varying: Varying<typeof Vector3>) => {
    const { u, v, w } = this.bc;
    const d = varying.data;
    const a = this.v0 * 3;
    const b = this.v1 * 3;
    const c = this.v2 * 3;
    return new Vector3(
      d[a] * u + d[b] * v + d[c] * w,
      d[a + 1] * u + d[b + 1] * v + d[c + 1] * w,
      d[a + 2] * u + d[b + 2] * v + d[c + 2] * w,
    );
  };

  interpolateVec4 = (varying: Varying<typeof Vector4>) => {
    const { u, v, w } = this.bc;
    const d = varying.data;
    const a = this.v0 * 4;
    const b = this.v1 * 4;
    const c = this.v2 * 4;
    return new Vector4(
      d[a] * u + d[b] * v + d[c] * w,
      d[a + 1] * u + d[b + 1] * v + d[c + 1] * w,
      d[a + 2] * u + d[b + 2] * v + d[c + 2] * w,
      d[a + 3] * u + d[b + 3] * v + d[c + 3] * w,
    );
  };

  // The mipmap level with about one texel per pixel. Each level has a quarter of the texels of the
  // one before, so it's log4 (half of log2) of how many texels of the full texture land on a pixel.
  // It's the same for the whole triangle, so it's only worked out again for another texture. (No
  // shader reads the same texture with different UVs.)
  private mipmapLevel = (texture: Texture, uvs: Float64Array) => {
    if (texture !== this.lastTexture) {
      const a = this.v0 * 2;
      const b = this.v1 * 2;
      const c = this.v2 * 2;
      const uvArea =
        Math.abs(
          (uvs[b] - uvs[a]) * (uvs[c + 1] - uvs[a + 1]) -
          (uvs[b + 1] - uvs[a + 1]) * (uvs[c] - uvs[a]),
        ) * 0.5;
      const texelsPerPixel = (uvArea * texture.width * texture.height) / this.pixelArea;
      const level = texelsPerPixel > 1 ? Math.round(Math.log2(texelsPerPixel) / 2) : 0;
      this.lastMipmapLevel = Math.min(level, texture.mipmaps.length - 1);
      this.lastTexture = texture;
    }
    return this.lastMipmapLevel;
  };

  // Reads the texel nearest to this pixel, without any filtering
  sampleNearest = ({ data, width, height }: Texture, uvs: Float64Array) => {
    const uv = this.interpolateUV(uvs);
    const x = clamp(~~(uv.x * width), 0, width - 1);
    const y = clamp(~~((1 - uv.y) * height), 0, height - 1);
    const texel = (y * width + x) * 3;
    return new Vector3(data[texel], data[texel + 1], data[texel + 2]);
  };

  // Reads one texture at this pixel, blending the four texels around it. It works out the mipmap
  // level itself unless it's given one.
  sampleFiltered = (
    texture: Texture,
    uvs: Float64Array,
    level = this.mipmapLevel(texture, uvs),
  ) => {
    const uv = this.interpolateUV(uvs);
    const { topLeft, topRight, bottomLeft, bottomRight, x, y } = texture.findTexels(uv, level);
    const { data } = texture.mipmaps[level];
    return new Vector3(
      bilinear(data, topLeft, topRight, bottomLeft, bottomRight, x, y),
      bilinear(data, topLeft + 1, topRight + 1, bottomLeft + 1, bottomRight + 1, x, y),
      bilinear(data, topLeft + 2, topRight + 2, bottomLeft + 2, bottomRight + 2, x, y),
    );
  };

  // Reuse these vectors. The fragment shader finishes reading them before the next sample.
  private sample = { baseColor: Vector3.Zero, normalTexel: Vector3.Zero, orm: Vector3.Zero };

  // The textures have the same size, so the same four texels do for each.
  sampleMaterial = (
    { colorTexture, normalTexture, ormTexture }: Material,
    uvs: Float64Array,
    includeOrm = true,
  ) => {
    const level = this.mipmapLevel(colorTexture, uvs);
    const uv = this.interpolateUV(uvs);
    const { topLeft, topRight, bottomLeft, bottomRight, x, y } = colorTexture.findTexels(uv, level);
    const color = colorTexture.mipmaps[level].data;
    const normal = normalTexture.mipmaps[level].data;
    this.sample.baseColor.set(
      bilinear(color, topLeft, topRight, bottomLeft, bottomRight, x, y),
      bilinear(color, topLeft + 1, topRight + 1, bottomLeft + 1, bottomRight + 1, x, y),
      bilinear(color, topLeft + 2, topRight + 2, bottomLeft + 2, bottomRight + 2, x, y),
    );
    this.sample.normalTexel.set(
      bilinear(normal, topLeft, topRight, bottomLeft, bottomRight, x, y),
      bilinear(normal, topLeft + 1, topRight + 1, bottomLeft + 1, bottomRight + 1, x, y),
      bilinear(normal, topLeft + 2, topRight + 2, bottomLeft + 2, bottomRight + 2, x, y),
    );
    // Only PBR and IBL use occlusion, roughness and metallic.
    if (!includeOrm) return this.sample;
    const orm = ormTexture.mipmaps[level].data;
    this.sample.orm.set(
      bilinear(orm, topLeft, topRight, bottomLeft, bottomRight, x, y),
      bilinear(orm, topLeft + 1, topRight + 1, bottomLeft + 1, bottomRight + 1, x, y),
      bilinear(orm, topLeft + 2, topRight + 2, bottomLeft + 2, bottomRight + 2, x, y),
    );
    return this.sample;
  };

  // Turns a normal map texel from tangent space, where +Z points straight out of the surface, to
  // world space. Only the result is normalised: the interpolated vectors are a little short between
  // vertices, but that hardly changes its direction. (Tools that bake normal maps by the MikkTSpace
  // convention expect it done this way.)
  tangentToWorld = (
    texel: Vector3,
    normals: Varying<typeof Vector3>,
    tangents: Varying<typeof Vector4>,
  ) => {
    const n = this.interpolateVec3(normals);
    const t = this.interpolateVec4(tangents);
    // The bitangent is n x t, flipped unless the texture is mirrored
    const b = n.cross(t).scale(t.w < 0 ? -1 : 1);
    return new Vector3(
      t.x * texel.x + b.x * texel.y + n.x * texel.z,
      t.y * texel.x + b.y * texel.y + n.y * texel.z,
      t.z * texel.x + b.z * texel.y + n.z * texel.z,
    ).normalize();
  };

  // How much of the light reaches worldPos, from 0 (in shadow) to 1. Testing 3x3 texels and
  // averaging the results softens the shadow's edge (percentage-closer filtering).
  sampleShadow = (
    { data, width, height }: DepthTexture,
    worldLightSpaceMat: Matrix4,
    worldPos: Vector3,
    nDotL: number,
  ) => {
    // The light's projection is orthographic, so there's no perspective to divide by
    const lightSpacePos = worldLightSpaceMat.transformPoint(worldPos);
    // The more a surface is turned away from the light, the more bias it needs to not shadow itself
    const bias = minShadowBias + (maxShadowBias - minShadowBias) * (1 - nDotL);
    const compareDepth = lightSpacePos.z - bias;
    // Where that is in the shadow map, converted as in viewportTransform(). It's kept one texel in
    // from the edge, so that all 3x3 are there.
    const centerX = clamp(~~((lightSpacePos.x * 0.5 + 0.5) * width), 1, width - 2);
    const centerY = clamp(~~((0.5 - lightSpacePos.y * 0.5) * height), 1, height - 2);

    let litSamples = 0;
    for (let y = centerY - 1; y <= centerY + 1; y++) {
      const i = y * width + centerX;
      litSamples += Number(compareDepth <= data[i - 1]);
      litSamples += Number(compareDepth <= data[i]);
      litSamples += Number(compareDepth <= data[i + 1]);
    }
    return litSamples / 9;
  };
}
