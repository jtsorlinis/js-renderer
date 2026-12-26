import { Vector3, Matrix4, Vector4, Vector2, intPow } from "../maths";
import { DepthTexture } from "../drawing";
import { Material } from "../materials/Material";
import type { Mesh } from "../utils/mesh";
import { BaseShader } from "./BaseShader";

export interface Uniforms {
  model: Mesh;
  mvp: Matrix4;
  modelMat: Matrix4;
  normalMat: Matrix4;
  worldLightDir: Vector3;
  worldCamPos: Vector3;
  orthographic: boolean;
  worldViewDir: Vector3;
  worldLightSpaceMat: Matrix4;
  material: Material;
  shadowMap: DepthTexture;
  receiveShadows: boolean;
}

const specularStrength = 0.25;
const shininess = 32;
const ambient = 0.1;

export class NormalMappedShader extends BaseShader<Uniforms> {
  // Per-vertex data passed from vertex -> fragment.
  vUV = this.varying(Vector2);
  vWorldPos = this.varying(Vector3);
  vWorldNormal = this.varying(Vector3);
  vWorldTangent = this.varying(Vector4);

  vertex = () => {
    // Read the source vertex attributes from the active mesh.
    const model = this.uniforms.model;
    const i = this.vertexId;
    const modelPos = Vector3.fromArray(model.vertices, i);
    const modelNormal = Vector3.fromArray(model.normals, i);
    const modelTangent = Vector4.fromArray(model.tangents, i);
    const worldPos = this.uniforms.modelMat.transformPoint(modelPos);
    const worldNormal = this.uniforms.normalMat.transformDirection(modelNormal).normalize();
    const worldTangent = this.uniforms.modelMat.transformDirection4(modelTangent).normalize3();

    // Emit varyings for interpolation across the triangle.
    this.v2f(this.vUV, Vector2.fromArray(model.uvs, i));
    this.v2f(this.vWorldNormal, worldNormal);
    this.v2f(this.vWorldTangent, worldTangent);
    this.v2f(this.vWorldPos, worldPos);

    // Final clip-space position for rasterization.
    return this.uniforms.mvp.transformPoint4(modelPos);
  };

  fragment = () => {
    // Read interpolated values at this pixel.
    const worldPos = this.interpolateVec3(this.vWorldPos);

    // Sample material inputs.
    const { baseColor, normalTexel } = this.sampleMaterial(this.uniforms.material, this.vUV);
    const normal = this.tangentToWorld(normalTexel, this.vWorldNormal, this.vWorldTangent);

    // Shadow mapping if enabled
    const worldLightDir = this.uniforms.worldLightDir;
    const nDotL = Math.max(normal.dot(worldLightDir), 0);
    let shadow = 1;
    if (this.uniforms.receiveShadows) {
      const { shadowMap, worldLightSpaceMat } = this.uniforms;
      shadow = this.sampleShadow(shadowMap, worldLightSpaceMat, worldPos, nDotL);
    }

    // Blinn-Phong shading
    const viewDir = this.uniforms.orthographic
      ? this.uniforms.worldViewDir
      : this.uniforms.worldCamPos.subtract(worldPos).normalize();
    const halfwayDir = viewDir.add(worldLightDir).normalize();
    let spec = intPow(Math.max(normal.dot(halfwayDir), 0), shininess);
    spec *= specularStrength;
    const finalColor = baseColor
      .scaleInPlace(nDotL * shadow + ambient)
      .addScalarInPlace(spec * shadow);

    // Final lit color.
    return finalColor;
  };
}
