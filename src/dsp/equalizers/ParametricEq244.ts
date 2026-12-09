import { TASCAM_244_CONFIG } from '../../machines/tascam244/Tascam244Config';
import { BiquadFilter } from '../filters/BiquadFilter';

/**
 * TASCAM 244 Two-Band Peak/Dip Parametric EQ (Spec 8.4):
 * - Low/Mid: 62 Hz – 1.5 kHz, ±15 dB
 * - Mid/High: 1 kHz – 8 kHz, ±15 dB
 * Continuous parameter smoothing prevents clicks/zipper noise when sweeping.
 */
export class ParametricEq244 {
  private readonly lowMid: BiquadFilter;
  private readonly midHigh: BiquadFilter;

  constructor(sampleRate: number) {
    this.lowMid = new BiquadFilter(sampleRate);
    this.midHigh = new BiquadFilter(sampleRate);
    this.update(250, 0, 3000, 0, true);
  }

  public update(
    lowMidFreqHz: number,
    lowMidGainDb: number,
    midHighFreqHz: number,
    midHighGainDb: number,
    immediate = false
  ): void {
    const cfg = TASCAM_244_CONFIG.equalizer;
    const fLow = Math.max(cfg.lowMidMinHz.value, Math.min(cfg.lowMidMaxHz.value, lowMidFreqHz));
    const gLow = Math.max(-cfg.gainRangeDb.value, Math.min(cfg.gainRangeDb.value, lowMidGainDb));
    const fHigh = Math.max(cfg.midHighMinHz.value, Math.min(cfg.midHighMaxHz.value, midHighFreqHz));
    const gHigh = Math.max(-cfg.gainRangeDb.value, Math.min(cfg.gainRangeDb.value, midHighGainDb));
    const q = cfg.defaultQ.value;

    this.lowMid.setParameters('peaking', fLow, q, gLow, immediate);
    this.midHigh.setParameters('peaking', fHigh, q, gHigh, immediate);
  }

  public reset(): void {
    this.lowMid.resetState();
    this.midHigh.resetState();
  }

  public processSample(x: number): number {
    return this.midHigh.processSample(this.lowMid.processSample(x));
  }
}
