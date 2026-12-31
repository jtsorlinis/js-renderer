import { Vector3, Matrix4, Vector4, roundPositive, saturate } from "../maths";
import { DepthTexture } from "../drawing";
import { type Material } from "../materials/Material";
import type { Mesh } from "../utils/mesh";
import { BaseShader } from "./BaseShader";
import {
  averageReflectance,
  baseReflectance,
  distributionGgx,
  schlickWeight,
  shadeChannel,
  singleBounceReflectance,
  visibilitySmith,
} from "./brdf";
import { type IblData, sampleCubeMap, sampleIrradiance } from "./shaderHelpers";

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
  iblData: IblData;
  worldLightSpaceMat: Matrix4;
  shadowMap: DepthTexture;
  receiveShadows: boolean;
}

// We lower the intensity of the direct light to keep the IBL mode consistent
// with the other modes, since the environment now also contributes to lighting.
const lightIntensity = 2;

export class IblShader extends BaseShader<Uniforms> {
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
    const { material, model, worldLightDir, iblData: ibl } = this.uniforms;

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

    // 2) The light reaching it: from the sun, unless that's behind the surface or something is in
    // the way, and from the environment all around. The rougher a surface is, the blurrier its
    // reflection, so the environment was blurred in advance for each roughness.
    // A normal map can tilt the surface away from the viewer, who then sees none of the sunlight.
    let sunlight = nDotV > 0 ? nDotL * lightIntensity : 0;
    if (sunlight > 0 && this.uniforms.receiveShadows) {
      const { shadowMap, worldLightSpaceMat } = this.uniforms;
      sunlight *= this.sampleShadow(shadowMap, worldLightSpaceMat, worldPos, nDotL);
    }
    const irradiance = sampleIrradiance(ibl.irradiance, normal);
    // Where the reflection comes from: viewDir mirrored about the normal
    const reflectionDir = normal.scale(2 * normal.dot(viewDir)).subtract(viewDir);
    const reflection = sampleCubeMap(
      ibl.specularPrefilterMap,
      ibl.specularPrefilterMapSize,
      reflectionDir,
      roundPositive(roughness * ibl.specularPrefilterRoughnessMaxIndex),
    );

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

    // How much of the reflection reaches the viewer was worked out in advance too, for each
    // roughness and viewing angle (the split sum approximation). The nearest entry in that table
    // will do.
    const row = roundPositive(roughness * ibl.specularBrdfLutMaxIndex);
    const column = roundPositive(nDotV * ibl.specularBrdfLutMaxIndex);
    const entry = (row * ibl.specularBrdfLutSize + column) * 2;
    const scale = ibl.specularBrdfLut[entry];
    const bias = ibl.specularBrdfLut[entry + 1];

    const schlickV = schlickWeight(nDotV);
    const singleX = singleBounceReflectance(f0.x, roughness, schlickV, scale, bias);
    const singleY = singleBounceReflectance(f0.y, roughness, schlickV, scale, bias);
    const singleZ = singleBounceReflectance(f0.z, roughness, schlickV, scale, bias);
    // Even a surface that absorbs nothing (f0 = 1) only reflects scale + bias in one bounce. The
    // rest is trapped, and hits more of its tiny mirrors (multiple scattering). Each bounce passes
    // on the same share s = trapped * averageReflectance, and together they add up to
    // 1 + s + s * s + ... = 1 / (1 - s).
    const trapped = 1 - scale - bias;
    const reflectedX = singleX / (1 - trapped * averageReflectance(f0.x));
    const reflectedY = singleY / (1 - trapped * averageReflectance(f0.y));
    const reflectedZ = singleZ / (1 - trapped * averageReflectance(f0.z));

    return new Vector3(
      ((1 - reflectedX) * diffuse.x * irradiance.x + reflectedX * reflection.x) * occlusion +
        direct.x,
      ((1 - reflectedY) * diffuse.y * irradiance.y + reflectedY * reflection.y) * occlusion +
        direct.y,
      ((1 - reflectedZ) * diffuse.z * irradiance.z + reflectedZ * reflection.z) * occlusion +
        direct.z,
    );
  };
}
