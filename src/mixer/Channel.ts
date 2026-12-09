import { ParametricEq244 } from '../dsp/equalizers/ParametricEq244';
import { BiquadFilter } from '../dsp/filters/BiquadFilter';
import { NOMINAL_0VU_INTERNAL, TascamPreamp } from '../dsp/preamps/TascamPreamp';
import { UniversalRoutingEngine } from '../routing/UniversalRoutingEngine';
import { ChannelMixerState } from '../session/Session';

export type AccessInsertType = 'bypass' | 'hpf-80hz' | 'soft-limiter' | 'warm-tilt';

export interface ChannelProcessOutput {
  preStageSample: number; // Post-Preamp + Access Send/Return
  preFaderPreInsert: number; // Post-Preamp before channel insert points
  postFaderPreInsert: number; // Post-Fader scaled clean preamp signal before channel inserts
  postEqFaderSample: number; // Post-EQ + Input Fader + post-fader inserts
  postEqSample: number; // Post-EQ pre-fader tap (post inserts)
  busL: number;
  busR: number;
  directToTrack: number;
  auxL: number;
  auxR: number;
}

/**
 * Complete TASCAM 244 Channel Strip DSP (Spec 5.1, 8.1–8.5) + Universal Insertion Hooks:
 *   Input (MIC/LINE | OFF | TAPE)
 *     -> [Insert: pre-preamp]
 *     -> Preamp + Trim (50dB, +22dB Overload LED, 5.6V rail)
 *     -> [Insert: post-preamp / Access Send/Return]
 *     -> [Insert: pre-eq] -> Parametric EQ -> [Insert: post-eq]
 *     -> [Insert: pre-fader] -> Input Fader -> [Insert: post-fader]
 *     -> PAN -> BUS L / BUS R | [Insert: pre-record-bus] -> Direct Track
 */
export class MixerChannel {
  public readonly preamp: TascamPreamp;
  public readonly eq: ParametricEq244;
  private readonly insertHpf: BiquadFilter;
  private readonly insertTilt: BiquadFilter;

  private insertType: AccessInsertType = 'bypass';
  private state: ChannelMixerState;

  private smoothedFader = 0.7;
  private smoothedPan = 0;
  private smoothedAuxGain = 0;
  private smoothedAuxPan = 0;

  constructor(sampleRate: number, initialState: ChannelMixerState) {
    this.preamp = new TascamPreamp(sampleRate);
    this.eq = new ParametricEq244(sampleRate);
    this.insertHpf = new BiquadFilter(sampleRate);
    this.insertTilt = new BiquadFilter(sampleRate);

    this.insertHpf.setParameters('highpass', 80, 0.707, 0, true);
    this.insertTilt.setParameters('highshelf', 2500, 0.707, -2.5, true);

    this.state = { ...initialState };
    this.applyState(initialState, true);
  }

  public setAccessInsert(type: AccessInsertType): void {
    this.insertType = type;
  }

  public getAccessInsert(): AccessInsertType {
    return this.insertType;
  }

  public applyState(next: ChannelMixerState, immediate = false): void {
    this.state = { ...next };
    this.preamp.setTrimDb(next.trimDb, immediate);
    this.eq.update(
      next.eqLowMidFreqHz,
      next.eqLowMidGainDb,
      next.eqMidHighFreqHz,
      next.eqMidHighGainDb,
      immediate
    );
    if (immediate) {
      this.smoothedFader = next.fader;
      this.smoothedPan = next.pan;
      this.smoothedAuxGain = next.auxGain;
      this.smoothedAuxPan = next.auxPan;
    }
  }

  public getState(): ChannelMixerState {
    return this.state;
  }

  public reset(): void {
    this.preamp.reset();
    this.eq.reset();
    this.insertHpf.resetState();
    this.insertTilt.resetState();
  }

  private processLegacyAccessInsert(x: number): number {
    switch (this.insertType) {
      case 'bypass':
        return x;
      case 'hpf-80hz':
        return this.insertHpf.processSample(x);
      case 'warm-tilt':
        return this.insertTilt.processSample(x);
      case 'soft-limiter': {
        const thresh = NOMINAL_0VU_INTERNAL * 2.2;
        if (Math.abs(x) <= thresh) return x;
        return Math.sign(x) * (thresh + thresh * 0.5 * Math.tanh((Math.abs(x) - thresh) / thresh));
      }
    }
  }

  public processSample(
    rawInput: number,
    routingEngine?: UniversalRoutingEngine,
    channelNumber?: number
  ): ChannelProcessOutput {
    if (this.state.inputSelect === 'off') {
      return {
        preStageSample: 0,
        preFaderPreInsert: 0,
        postFaderPreInsert: 0,
        postEqFaderSample: 0,
        postEqSample: 0,
        busL: 0,
        busR: 0,
        directToTrack: 0,
        auxL: 0,
        auxR: 0,
      };
    }

    const chNum = channelNumber ?? this.state.id;
    const prePreampSig = routingEngine
      ? routingEngine.processMonoInsertionPoint(`ch-${chNum}:pre-preamp`, rawInput)
      : rawInput;

    // In TAPE mode, tape output enters post-Trim at nominal 0 VU; Trim operates exclusively on MIC/LINE
    const preamped = this.preamp.processSample(prePreampSig, this.state.inputSelect === 'mic-line');

    const postAccess = routingEngine
      ? routingEngine.processMonoInsertionPoint(`ch-${chNum}:post-preamp`, preamped)
      : this.processLegacyAccessInsert(preamped);

    const preEqSig = routingEngine
      ? routingEngine.processMonoInsertionPoint(`ch-${chNum}:pre-eq`, postAccess)
      : postAccess;

    const eqOut = this.eq.processSample(preEqSig);

    const postEqSig = routingEngine
      ? routingEngine.processMonoInsertionPoint(`ch-${chNum}:post-eq`, eqOut)
      : eqOut;

    const preFaderSig = routingEngine
      ? routingEngine.processMonoInsertionPoint(`ch-${chNum}:pre-fader`, postEqSig)
      : postEqSig;

    this.smoothedFader += (this.state.fader - this.smoothedFader) * 0.015;
    this.smoothedPan += (this.state.pan - this.smoothedPan) * 0.015;
    this.smoothedAuxGain += (this.state.auxGain - this.smoothedAuxGain) * 0.015;
    this.smoothedAuxPan += (this.state.auxPan - this.smoothedAuxPan) * 0.015;

    const faderGain = this.smoothedFader <= 0.005 ? 0 : Math.pow(this.smoothedFader / 0.7, 1.8);
    const faderRawOut = preFaderSig * faderGain;
    const postFaderPreInsert = preamped * faderGain;

    const postFader = routingEngine
      ? routingEngine.processMonoInsertionPoint(`ch-${chNum}:post-fader`, faderRawOut)
      : faderRawOut;

    // Equal-power stereo pan into BUS L / BUS R
    const panAngle = ((this.smoothedPan + 1) * Math.PI) / 4;
    const busL = postFader * Math.cos(panAngle);
    const busR = postFader * Math.sin(panAngle);

    // Stereo AUX Send (PRE takes before EQ & Fader; POST takes after EQ & Fader per Spec 8.5)
    let auxL = 0;
    let auxR = 0;
    if (this.state.auxMode !== 'off' && this.smoothedAuxGain > 0.001) {
      const auxSrc = this.state.auxMode === 'pre' ? postAccess : postFader;
      const auxAmp = auxSrc * this.smoothedAuxGain;
      const auxAngle = ((this.smoothedAuxPan + 1) * Math.PI) / 4;
      auxL = auxAmp * Math.cos(auxAngle);
      auxR = auxAmp * Math.sin(auxAngle);
    }

    const directToTrack = routingEngine
      ? routingEngine.processMonoInsertionPoint(`ch-${chNum}:pre-record-bus`, postFader)
      : postFader;

    return {
      preStageSample: postAccess,
      preFaderPreInsert: preamped,
      postFaderPreInsert,
      postEqFaderSample: postFader,
      postEqSample: preFaderSig,
      busL,
      busR,
      directToTrack,
      auxL,
      auxR,
    };
  }
}
