import { TASCAM_244_CASSETTE_FORMAT } from './CassetteFormat';

export interface ReelGeometry {
  supplyRadiusMeters: number;
  takeUpRadiusMeters: number;
  supplyAngularVelocityRadPerSec: number;
  takeUpAngularVelocityRadPerSec: number;
}

export function metersToNominalSeconds(positionMeters: number): number {
  return positionMeters / TASCAM_244_CASSETTE_FORMAT.nominalSpeedMetersPerSec;
}

export function nominalSecondsToMeters(seconds: number): number {
  return seconds * TASCAM_244_CASSETTE_FORMAT.nominalSpeedMetersPerSec;
}

export function metersToSampleIndex(positionMeters: number, sampleRate: number): number {
  return Math.floor(metersToNominalSeconds(positionMeters) * sampleRate);
}

export function sampleIndexToMeters(sampleIndex: number, sampleRate: number): number {
  return nominalSecondsToMeters(sampleIndex / sampleRate);
}

export function computeReelGeometry(
  positionMeters: number,
  totalLengthMeters: number,
  linearVelocityMetersPerSec: number
): ReelGeometry {
  const clampedPos = Math.max(0, Math.min(totalLengthMeters, positionMeters));
  const remainingSupply = totalLengthMeters - clampedPos;
  const { hubRadiusMeters, tapeThicknessMeters } = TASCAM_244_CASSETTE_FORMAT;
  const rHubSq = hubRadiusMeters * hubRadiusMeters;

  const supplyRadiusMeters = Math.sqrt(rHubSq + (remainingSupply * tapeThicknessMeters) / Math.PI);
  const takeUpRadiusMeters = Math.sqrt(rHubSq + (clampedPos * tapeThicknessMeters) / Math.PI);

  return {
    supplyRadiusMeters,
    takeUpRadiusMeters,
    supplyAngularVelocityRadPerSec: linearVelocityMetersPerSec / supplyRadiusMeters,
    takeUpAngularVelocityRadPerSec: linearVelocityMetersPerSec / takeUpRadiusMeters,
  };
}
