import { Vector3, Matrix4, Vector4, saturate } from "../maths";
import { DepthTexture } from "../drawing";
import { type Material } from "../materials/Material";
import type { Mesh } from "../utils/mesh";
import { BaseShader } from "./BaseShader";
import {
  baseReflectance,
  distributionGgx,
  schlickWeight,
  shadeChannel,
  visibilitySmith,
} from "./brdf";

export interface Uniforms {
  model: Mesh;
  mvp: Matrix4;
  modelMat: Matrix4;
  normalMat: Matrix4;
  worldLightDir: Vector3;
  worldCamPos: Vector3;
  orthographic: boolean;
  worldViewDir: Vector3;
  material: Material;
  worldLightSpaceMat: Matrix4;
  shadowMap: DepthTexture;
  receiveShadows: boolean;
}

const lightIntensity = 3.14;

const ambientIntensity = 0.1;

// Direct-light PBR stage shown before the renderer adds image-based lighting.
export class PbrShader extends BaseShader<Uniforms> {
  vWorldPos = this.varying(Vector3);
  vWorldNormal = this.varying(Vector3);
  vWorldTangent = this.varying(Vector4);

  vertex = () => {
    const model = this.uniforms.model;
    const i = this.vertexId;
    const modelPos = Vector3.fromArray(model.vertices, i);
    const modelNormal = Vector3.fromArray(model.normals, i);
    const modelTangent = Vector4.fromArray(model.tangents, i);
    const worldPos = this.uniforms.modelMat.transformPoint(modelPos);
    const worldNormal = this.uniforms.normalMat.transformDirection(modelNormal).normalize();
    const worldTangent = this.uniforms.modelMat.transformDirection4(modelTangent).normalize3();

    this.v2f(this.vWorldPos, worldPos);
    this.v2f(this.vWorldNormal, worldNormal);
    this.v2f(this.vWorldTangent, worldTangent);

    return this.uniforms.mvp.transformPoint4(modelPos);
  };

  fragment = () => {
    const { material, model, worldLightDir } = this.uniforms;

    // 1) What the surface is like here
    const { baseColor, normalTexel, orm } = this.sampleMaterial(material, model.uvs);
    const normal = this.tangentToWorld(normalTexel, this.vWorldNormal, this.vWorldTangent);
    const occlusion = 1 + (orm.x - 1) * material.occlusionStrength;
    const roughness = Math.max(0.045, saturate(orm.y * material.roughnessFactor));
    const metallic = saturate(orm.z * material.metallicFactor);
    // Metals have no diffuse colour, and tint what they reflect instead
    const diffuse = baseColor.scale(1 - metallic);
    const f0 = new Vector3(
      baseReflectance(baseColor.x, metallic),
      baseReflectance(baseColor.y, metallic),
      baseReflectance(baseColor.z, metallic),
    );

    const worldPos = this.interpolateVec3(this.vWorldPos);
    const viewDir = this.uniforms.orthographic
      ? this.uniforms.worldViewDir
      : this.uniforms.worldCamPos.subtract(worldPos).normalize();
    const nDotL = saturate(normal.dot(worldLightDir));
    const nDotV = saturate(normal.dot(viewDir));

    // 2) The light reaching it from the sun, unless that's behind the surface or something is in
    // the way.
    // A normal map can tilt the surface away from the viewer, who then sees none of the sunlight.
    let sunlight = nDotV > 0 ? nDotL * lightIntensity : 0;
    if (sunlight > 0 && this.uniforms.receiveShadows) {
      const { shadowMap, worldLightSpaceMat } = this.uniforms;
      sunlight *= this.sampleShadow(shadowMap, worldLightSpaceMat, worldPos, nDotL);
    }

    // 3) How much of that light it sends towards the viewer. This comes to 0 without sunlight, but
    // don't skip it: if the first pixels drawn are mostly unlit, V8 never inlines these calls, and
    // every frame after that can take 1.5x as long.
    const halfway = viewDir.add(worldLightDir);
    // Normalise the halfway vector by scaling its two dot products.
    const invLength = 1 / halfway.length();
    const nDotH = saturate(normal.dot(halfway) * invLength);
    const schlick = schlickWeight(saturate(viewDir.dot(halfway) * invLength));
    const specular = distributionGgx(nDotH, roughness) * visibilitySmith(nDotV, nDotL, roughness);
    const direct = new Vector3(
      shadeChannel(f0.x, schlick, diffuse.x, specular) * sunlight,
      shadeChannel(f0.y, schlick, diffuse.y, specular) * sunlight,
      shadeChannel(f0.z, schlick, diffuse.z, specular) * sunlight,
    );

    // Keep the direct-light PBR step readable with a tiny material-aware fill
    const ambient = ambientIntensity * occlusion;
    return new Vector3(
      (diffuse.x + f0.x) * ambient + direct.x,
      (diffuse.y + f0.y) * ambient + direct.y,
      (diffuse.z + f0.z) * ambient + direct.z,
    );
  };
}
