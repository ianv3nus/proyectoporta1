import { SparseTapeMedium, TapeDefect } from '../../cassette/Cassette';
import { metersToSampleIndex } from '../../cassette/TapePosition';
import { MonitoringEngine } from '../../engine/MonitoringEngine';
import { TransportEngine } from '../../engine/TransportEngine';
import { MonitoringMode, RecordingMode } from '../../machines/Machine';
import { TASCAM_244_CAPABILITIES, TASCAM_244_CONFIG } from '../../machines/tascam244/Tascam244Config';
import { resolveRecordingRouting } from '../../machines/tascam244/Tascam244Routing';
import { AuxSystem } from '../../mixer/Aux';
import { StereoBusPair } from '../../mixer/Bus';
import { AccessInsertType, MixerChannel } from '../../mixer/Channel';
import { MasterSection } from '../../mixer/Master';
import { TapeCueMixer } from '../../mixer/TapeCue';
import { UniversalRoutingEngine } from '../../routing/UniversalRoutingEngine';
import { UniversalRoutingGraphConfig } from '../../routing/UniversalRoutingTypes';
import { ChannelMixerState } from '../../session/Session';
import { StereoSamplePair, UniversalProcessorType } from '../effects/UniversalProcessorCatalog';
import { applyTrackCrosstalk, PermalloyHeadStage } from '../heads/HeadStage';
import { evaluateTapeDefectsAtPosition } from '../noise/TapeDefectProcessor';
import { DbxTypeIIDecoder, DbxTypeIIEncoder } from '../noise-reduction/DbxTypeII';
import { NOMINAL_0VU_INTERNAL } from '../preamps/TascamPreamp';
import { MagneticTapeStage } from './MagneticTapeStage';
import { TapeFormulationId } from './TapeProfiles';

export interface DspBlockContext {
  inputs: readonly [Float32Array, Float32Array, Float32Array, Float32Array];
  outputs: [Float32Array, Float32Array]; // Monitor output L/R (or Line Out when monitor matches)
  lineOut?: [Float32Array, Float32Array]; // Optional dedicated stereo Line Out L/R
  trackOutputs?: [Float32Array, Float32Array, Float32Array, Float32Array]; // Optional 4-ch TAPE OUT
  auxOutputs?: [Float32Array, Float32Array]; // Optional stereo AUX SEND OUT
  blockSize: number;
}

export interface KernelTelemetrySnapshot {
  trackLevels: [number, number, number, number];
  masterInputLevelL: number;
  masterInputLevelR: number;
  masterLevelL: number;
  masterLevelR: number;
  channelOverloadLeds: [boolean, boolean, boolean, boolean];
  busOverloadL: boolean;
  busOverloadR: boolean;
}

const MAX_SCRATCH_SAMPLES = 4096;

function makeDefaultChannelState(id: 1 | 2 | 3 | 4): ChannelMixerState {
  return {
    id,
    inputSelect: 'tape',
    trimDb: 0,
    eqLowMidFreqHz: 250,
    eqLowMidGainDb: 0,
    eqMidHighFreqHz: 3000,
    eqMidHighGainDb: 0,
    auxMode: 'off',
    auxGain: 0,
    auxPan: 0,
    fader: 0.7,
    pan: 0,
    busLAssign: 'off',
    busRAssign: 'off',
    tapeCueGain: 0.7,
    tapeCuePan: 0,
  };
}

/**
 * Pure TypeScript DOM-free DSP kernel shared across AudioWorklet (realtime),
 * OfflineRenderer, and headless Vitest acceptance tests.
 * Zero heap allocations inside processBlock(); handles arbitrary blockSize <= 4096.
 */
export class Tascam244DspKernel {
  public readonly sampleRate: number;
  private readonly tape: SparseTapeMedium;
  private readonly transport: TransportEngine;

  public readonly channels: [MixerChannel, MixerChannel, MixerChannel, MixerChannel];
  public readonly buses: StereoBusPair;
  public readonly aux: AuxSystem;
  public readonly tapeCue: TapeCueMixer;
  public readonly master: MasterSection;
  public readonly monitoring: MonitoringEngine;
  public readonly routingEngine: UniversalRoutingEngine;

  private readonly dbxEncoders: [DbxTypeIIEncoder, DbxTypeIIEncoder, DbxTypeIIEncoder, DbxTypeIIEncoder];
  private readonly dbxDecoders: [DbxTypeIIDecoder, DbxTypeIIDecoder, DbxTypeIIDecoder, DbxTypeIIDecoder];
  private readonly tapeStages: [MagneticTapeStage, MagneticTapeStage, MagneticTapeStage, MagneticTapeStage];
  private readonly headStages: [PermalloyHeadStage, PermalloyHeadStage, PermalloyHeadStage, PermalloyHeadStage];

  private readonly channelStates: [ChannelMixerState, ChannelMixerState, ChannelMixerState, ChannelMixerState];
  private recordingMode: RecordingMode = 'sync';
  private availablePhysicalInputs = 4;
  private dbxEnabled = true;
  private formulationId: TapeFormulationId = 'tdk-sa';
  private machineBias = 0.5;
  private coercivityRetention = 1.0;
  private defects: readonly TapeDefect[] = [];

  // Pre-allocated scratch arrays (zero GC pressure in audio thread)
  private readonly rawTapeBuf: [number, number, number, number] = [0, 0, 0, 0];
  private readonly crosstalkBuf: [number, number, number, number] = [0, 0, 0, 0];
  private readonly reproTrackBuf: [number, number, number, number] = [0, 0, 0, 0];
  private readonly toRecordBuf: [number, number, number, number] = [0, 0, 0, 0];
  private readonly isArmedLookup: [boolean, boolean, boolean, boolean] = [false, false, false, false];
  private readonly armedSourceType: ['none' | 'bus-l' | 'bus-r' | 'direct', 'none' | 'bus-l' | 'bus-r' | 'direct', 'none' | 'bus-l' | 'bus-r' | 'direct', 'none' | 'bus-l' | 'bus-r' | 'direct'] = ['none', 'none', 'none', 'none'];
  private readonly trackLevelRms: [number, number, number, number] = [0, 0, 0, 0];
  private readonly masterInsertScratch: StereoSamplePair = { left: 0, right: 0 };
  private readonly mainPdcScratch: StereoSamplePair = { left: 0, right: 0 };
  private readonly lastRecordSampleIdx: [number, number, number, number] = [-1, -1, -1, -1];
  private readonly lastRecordSampleVal: [number, number, number, number] = [0, 0, 0, 0];
  private masterLevelL = 0;
  private masterLevelR = 0;

  constructor(sampleRate: number, tape: SparseTapeMedium, transport: TransportEngine) {
    this.sampleRate = sampleRate;
    this.tape = tape;
    this.transport = transport;
    this.routingEngine = new UniversalRoutingEngine(sampleRate, TASCAM_244_CAPABILITIES);

    this.channelStates = [
      makeDefaultChannelState(1),
      makeDefaultChannelState(2),
      makeDefaultChannelState(3),
      makeDefaultChannelState(4),
    ];

    this.channels = [
      new MixerChannel(sampleRate, this.channelStates[0]),
      new MixerChannel(sampleRate, this.channelStates[1]),
      new MixerChannel(sampleRate, this.channelStates[2]),
      new MixerChannel(sampleRate, this.channelStates[3]),
    ];

    this.buses = new StereoBusPair();
    this.aux = new AuxSystem();
    this.tapeCue = new TapeCueMixer();
    this.master = new MasterSection();
    this.monitoring = new MonitoringEngine();

    this.dbxEncoders = [
      new DbxTypeIIEncoder(sampleRate),
      new DbxTypeIIEncoder(sampleRate),
      new DbxTypeIIEncoder(sampleRate),
      new DbxTypeIIEncoder(sampleRate),
    ];
    this.dbxDecoders = [
      new DbxTypeIIDecoder(sampleRate),
      new DbxTypeIIDecoder(sampleRate),
      new DbxTypeIIDecoder(sampleRate),
      new DbxTypeIIDecoder(sampleRate),
    ];
    this.tapeStages = [
      new MagneticTapeStage(sampleRate),
      new MagneticTapeStage(sampleRate),
      new MagneticTapeStage(sampleRate),
      new MagneticTapeStage(sampleRate),
    ];
    this.headStages = [
      new PermalloyHeadStage(sampleRate),
      new PermalloyHeadStage(sampleRate),
      new PermalloyHeadStage(sampleRate),
      new PermalloyHeadStage(sampleRate),
    ];

    this.refreshArmedLookup();
  }

  public setUniversalRoutingConfig(config: UniversalRoutingGraphConfig, immediate = false): void {
    this.routingEngine.applyConfig(config, immediate);
  }

  public getUniversalRoutingConfig(): UniversalRoutingGraphConfig {
    return this.routingEngine.getConfig();
  }

  public setChannelState(index: number, next: ChannelMixerState, immediate = false): void {
    if (index < 0 || index > 3) return;
    this.channelStates[index] = { ...next };
    this.channels[index].applyState(next, immediate);
    this.tapeCue.setTrackCue(index, next.tapeCueGain, next.tapeCuePan, immediate);
    this.refreshArmedLookup();
  }

  public setChannelAccessInsert(index: number, insert: AccessInsertType | UniversalProcessorType): void {
    if (index < 0 || index > 3) return;
    if (insert === 'bypass' || insert === 'hpf-80hz' || insert === 'soft-limiter' || insert === 'warm-tilt') {
      this.channels[index].setAccessInsert(insert as AccessInsertType);
    }
    this.routingEngine.setChannelAccessInsertProcessor(index + 1, insert);
  }

  public setRecordingMode(mode: RecordingMode): void {
    this.recordingMode = mode;
    this.refreshArmedLookup();
  }

  public setAvailablePhysicalInputs(count: number): void {
    this.availablePhysicalInputs = Math.max(0, Math.floor(count));
    this.refreshArmedLookup();
  }

  public setDbxEnabled(enabled: boolean): void {
    this.dbxEnabled = enabled;
  }

  public setMonitoringMode(mode: MonitoringMode): void {
    this.monitoring.setMode(mode);
  }

  public setMasterFader(value: number, immediate = false): void {
    this.master.setMasterFader(value, immediate);
  }

  public setAuxReturnGain(value: number, immediate = false): void {
    this.aux.setAuxReturnGain(value, immediate);
  }

  public setPhonesLevel(value: number, immediate = false): void {
    this.monitoring.setPhonesLevel(value, immediate);
  }

  public setCassetteProfile(
    formulationId: TapeFormulationId,
    machineBias = 0.5,
    coercivityRetention = 1.0,
    defects: readonly TapeDefect[] = []
  ): void {
    this.formulationId = formulationId;
    this.machineBias = machineBias;
    this.coercivityRetention = coercivityRetention;
    this.defects = defects;
    for (let i = 0; i < 4; i++) {
      this.tapeStages[i].configure(formulationId, machineBias, coercivityRetention);
    }
  }

  public resetAllDspStates(): void {
    for (let i = 0; i < 4; i++) {
      this.channels[i].reset();
      this.dbxEncoders[i].reset();
      this.dbxDecoders[i].reset();
      this.tapeStages[i].reset();
      this.headStages[i].reset();
      this.lastRecordSampleIdx[i] = -1;
      this.lastRecordSampleVal[i] = 0;
    }
    this.routingEngine.resetAllStates();
  }

  private refreshArmedLookup(): void {
    this.isArmedLookup.fill(false);
    this.armedSourceType.fill('none');
    const resolved = resolveRecordingRouting(
      this.recordingMode,
      this.channelStates,
      this.availablePhysicalInputs
    );
    if (!resolved.valid) return;
    for (let i = 0; i < resolved.assignments.length; i++) {
      const a = resolved.assignments[i];
      this.isArmedLookup[a.trackIndex] = true;
      this.armedSourceType[a.trackIndex] = a.sourceType;
    }
  }

  public getTelemetrySnapshot(): KernelTelemetrySnapshot {
    const busOl = this.buses.isOverloaded();
    const mTel = this.routingEngine.getMasterTelemetryLevels();
    return {
      trackLevels: [
        this.trackLevelRms[0] / NOMINAL_0VU_INTERNAL,
        this.trackLevelRms[1] / NOMINAL_0VU_INTERNAL,
        this.trackLevelRms[2] / NOMINAL_0VU_INTERNAL,
        this.trackLevelRms[3] / NOMINAL_0VU_INTERNAL,
      ],
      masterInputLevelL: mTel.inputL / NOMINAL_0VU_INTERNAL,
      masterInputLevelR: mTel.inputR / NOMINAL_0VU_INTERNAL,
      masterLevelL: this.masterLevelL / NOMINAL_0VU_INTERNAL,
      masterLevelR: this.masterLevelR / NOMINAL_0VU_INTERNAL,
      channelOverloadLeds: [
        this.channels[0].preamp.isOverloadLedLit(),
        this.channels[1].preamp.isOverloadLedLit(),
        this.channels[2].preamp.isOverloadLedLit(),
        this.channels[3].preamp.isOverloadLedLit(),
      ],
      busOverloadL: busOl.left,
      busOverloadR: busOl.right,
    };
  }

  public processBlock(ctx: DspBlockContext): void {
    const count = Math.min(MAX_SCRATCH_SAMPLES, ctx.blockSize);
    const outL = ctx.outputs[0];
    const outR = ctx.outputs[1];

    const nominalSpeed = TASCAM_244_CONFIG.transport.nominalSpeedCmPerSec.value / 100;
    const eraseLeadMeters = TASCAM_244_CONFIG.heads.eraseToRecGapMeters.value;
    const dtPerSample = 1 / this.sampleRate;

    // External output scale converts internal 0.1 = 0 VU reference up to comfortable Web Audio output
    const internalToAudioScale = 2.5;

    for (let i = 0; i < count; i++) {
      this.routingEngine.beginSampleFrame();

      const stepRes = this.transport.step(dtPerSample);
      const snap = stepRes.snapshot;
      const isMovingAudio =
        snap.state === 'PLAY' ||
        snap.state === 'RECORD' ||
        snap.state === 'STARTING' ||
        snap.state === 'SETTLING' ||
        snap.state === 'DECELERATING' ||
        snap.state === 'BRAKING';
      const isRecording = snap.state === 'RECORD';

      const exactSamplePos = (snap.positionMeters / nominalSpeed) * this.sampleRate;
      const idx0 = Math.floor(exactSamplePos);
      const frac = exactSamplePos - idx0;
      const eraseSampleIdx = metersToSampleIndex(snap.positionMeters + eraseLeadMeters, this.sampleRate);

      // 1. Playback from Magnetic Tape -> Defects -> Crosstalk -> Head -> Tape Stage -> DBX Decoder (Spec 5.2 & 10.4)
      for (let ch = 0; ch < 4; ch++) {
        const trackRecActive =
          isRecording && (this.isArmedLookup[ch] || this.routingEngine.isTrackFedByRecordBus(ch + 1));
        // In 2-head deck, armed recording track cannot reproduce off-tape simultaneously
        if (isMovingAudio && snap.headEngagement > 0.04 && !trackRecActive) {
          const s0 = this.tape.readSample(ch, idx0);
          const s1 = this.tape.readSample(ch, idx0 + 1);
          const interp = s0 + (s1 - s0) * frac;
          const def = evaluateTapeDefectsAtPosition(this.defects, snap.positionMeters, (ch + 1) as 1 | 2 | 3 | 4);
          this.rawTapeBuf[ch] = interp * def.amplitudeGain + def.transientThump;
          this.headStages[ch].updateDynamicHeadGeometry(
            snap.headEngagement,
            snap.linearVelocityMetersPerSec,
            def.spacingLossSeverity,
            false,
            def.azimuthLossDb
          );
        } else {
          this.rawTapeBuf[ch] = 0;
        }
      }

      applyTrackCrosstalk(
        this.rawTapeBuf[0],
        this.rawTapeBuf[1],
        this.rawTapeBuf[2],
        this.rawTapeBuf[3],
        this.crosstalkBuf
      );

      for (let ch = 0; ch < 4; ch++) {
        const trackRecActive =
          isRecording && (this.isArmedLookup[ch] || this.routingEngine.isTrackFedByRecordBus(ch + 1));
        if (isMovingAudio && snap.headEngagement > 0.04 && !trackRecActive) {
          const headOut = this.headStages[ch].processPlaybackSample(this.crosstalkBuf[ch]);
          const tapeAmpOut = this.tapeStages[ch].processPlaybackSample(headOut, true);
          const decoded = this.dbxEnabled ? this.dbxDecoders[ch].processSample(tapeAmpOut) : tapeAmpOut;
          const tapeInserted = this.routingEngine.processMonoInsertionPoint(
            `tape-${ch + 1}:tape-playback`,
            decoded
          );
          this.reproTrackBuf[ch] = tapeInserted;
          this.routingEngine.emitSourceSignalSample(`tape-${ch + 1}`, tapeInserted, tapeInserted, 'mono');
        } else {
          this.reproTrackBuf[ch] = 0;
        }

        if (ctx.trackOutputs) {
          ctx.trackOutputs[ch][i] = this.reproTrackBuf[ch] * internalToAudioScale;
        }
      }

      // 2. Mixer Channels (inputSelect picks mic-line vs reproduced tape track vs off) + Universal Inserts/Sends
      let busLSum = 0;
      let busRSum = 0;
      let auxLSum = 0;
      let auxRSum = 0;
      let directCh0 = 0;
      let directCh1 = 0;
      let directCh2 = 0;
      let directCh3 = 0;

      for (let ch = 0; ch < 4; ch++) {
        const mode = this.channelStates[ch].inputSelect;
        const rawIn =
          mode === 'mic-line'
            ? (ctx.inputs[ch][i] ?? 0) * NOMINAL_0VU_INTERNAL
            : mode === 'tape'
            ? this.reproTrackBuf[ch]
            : 0;

        if (mode === 'mic-line') {
          this.routingEngine.emitSourceSignalSample(`in-${ch + 1}`, rawIn, rawIn, 'mono');
        }

        const chOut = this.channels[ch].processSample(rawIn, this.routingEngine, ch + 1);
        busLSum += chOut.busL;
        busRSum += chOut.busR;
        auxLSum += chOut.auxL;
        auxRSum += chOut.auxR;

        if (mode !== 'off') {
          this.routingEngine.emitSourceSignalSample(
            `ch-${ch + 1}`,
            chOut.postEqFaderSample,
            chOut.postEqFaderSample,
            'mono',
            chOut.postEqSample,
            chOut.preFaderPreInsert,
            chOut.postFaderPreInsert
          );
        }

        if (ch === 0) directCh0 = chOut.directToTrack;
        else if (ch === 1) directCh1 = chOut.directToTrack;
        else if (ch === 2) directCh2 = chOut.directToTrack;
        else directCh3 = chOut.directToTrack;
      }

      // 3. Machine Bus L/R + Machine AUX Send -> Universal Routing Graph (Aux/Subgroup/FX Buses + Returns)
      const limitedBuses = this.buses.sumAndLimit(busLSum, busRSum);
      const busLInserted = this.routingEngine.processMonoInsertionPoint(
        'machine-bus-l:pre-record-bus',
        limitedBuses.left
      );
      const busRInserted = this.routingEngine.processMonoInsertionPoint(
        'machine-bus-r:pre-record-bus',
        limitedBuses.right
      );

      this.routingEngine.emitSourceSignalSample('machine-bus-l', busLInserted, busLInserted, 'mono');
      this.routingEngine.emitSourceSignalSample('machine-bus-r', busRInserted, busRInserted, 'mono');
      this.routingEngine.emitSourceSignalSample('machine-aux-send', auxLSum, auxRSum, 'stereo');

      // Machine aux-bus insert point affects AUX SEND stream when patched
      this.routingEngine.processInsertionPointSample(
        'machine-aux-bus:aux-bus',
        auxLSum,
        auxRSum,
        this.masterInsertScratch
      );
      const auxBusPostL = this.masterInsertScratch.left;
      const auxBusPostR = this.masterInsertScratch.right;

      const univBusOut = this.routingEngine.processUniversalBusesAndReturnsSample();

      // Phase-align direct main bus pair with parallel compensated Subgroup & FX Return branches
      this.routingEngine.compensateMainBusPair(busLInserted, busRInserted, this.mainPdcScratch);

      // Sum Subgroups + FX Returns into Main Stereo Path pre-Master Fader & Master Insert
      const preMasterL =
        this.mainPdcScratch.left + univBusOut.subgroupMasterL + univBusOut.auxReturnL;
      const preMasterR =
        this.mainPdcScratch.right + univBusOut.subgroupMasterR + univBusOut.auxReturnR;
      const masterOut = this.master.processSample(preMasterL, preMasterR);

      // Master Insert Chain (EQ, Limiter, Compressor, Reverb, Saturator, etc.) with Input & Output telemetry
      this.routingEngine.processMasterChainSample(
        masterOut.masterL,
        masterOut.masterR,
        this.masterInsertScratch
      );

      const auxRes = this.aux.processSample(auxBusPostL, auxBusPostR);

      const remixL = this.masterInsertScratch.left + auxRes.auxReturnL;
      const remixR = this.masterInsertScratch.right + auxRes.auxReturnR;

      const lineGainCfg = this.routingEngine.getOutputGain('output-line');
      const lineScale = lineGainCfg.enabled ? lineGainCfg.gain : 0;

      if (ctx.lineOut) {
        ctx.lineOut[0][i] = remixL * lineScale * internalToAudioScale;
        ctx.lineOut[1][i] = remixR * lineScale * internalToAudioScale;
      }
      if (ctx.auxOutputs) {
        ctx.auxOutputs[0][i] = auxRes.auxOutL * internalToAudioScale;
        ctx.auxOutputs[1][i] = auxRes.auxOutR * internalToAudioScale;
      }

      // 4. Independent TAPE CUE + Monitor Selection (REMIX / CUE / AUX)
      const cueOut = this.tapeCue.processTracks(
        this.reproTrackBuf[0],
        this.reproTrackBuf[1],
        this.reproTrackBuf[2],
        this.reproTrackBuf[3]
      );

      const mon = this.monitoring.selectMonitorOutput({
        remixL: remixL * lineScale,
        remixR: remixR * lineScale,
        cueL: cueOut.cueL,
        cueR: cueOut.cueR,
        auxL: auxRes.auxOutL + auxRes.auxReturnL + univBusOut.auxReturnL,
        auxR: auxRes.auxOutR + auxRes.auxReturnR + univBusOut.auxReturnR,
      });

      outL[i] = mon.outL * internalToAudioScale;
      outR[i] = mon.outR * internalToAudioScale;

      // 5. Magnetic Recording (Ferrite Erase + DBX Encoder -> Record Amp/Tape Stage -> Permalloy Write)
      if (isRecording) {
        const directArr0 = directCh0;
        const directArr1 = directCh1;
        const directArr2 = directCh2;
        const directArr3 = directCh3;

        for (let ch = 0; ch < 4; ch++) {
          const trackRecFeed = this.routingEngine.getTrackRecordBusContribution(ch + 1);
          const hasExplicitBusRec = this.routingEngine.isTrackFedByRecordBus(ch + 1);
          if (!this.isArmedLookup[ch] && !hasExplicitBusRec) {
            this.toRecordBuf[ch] = 0;
            continue;
          }

          this.tape.eraseRange(ch, eraseSampleIdx, eraseSampleIdx + 2);

          let recFeed = trackRecFeed;
          const srcType = this.armedSourceType[ch];
          if (srcType === 'bus-l') recFeed += busLInserted * masterOut.masterGain;
          else if (srcType === 'bus-r') recFeed += busRInserted * masterOut.masterGain;
          else if (srcType === 'direct') {
            recFeed +=
              ch === 0 ? directArr0 : ch === 1 ? directArr1 : ch === 2 ? directArr2 : directArr3;
          }

          this.toRecordBuf[ch] = recFeed;
          const encoded = this.dbxEnabled ? this.dbxEncoders[ch].processSample(recFeed) : recFeed;
          const magnetized = this.tapeStages[ch].processRecordSample(encoded);
          const prevIdx = this.lastRecordSampleIdx[ch];
          if (prevIdx >= 0 && idx0 > prevIdx + 1 && idx0 - prevIdx <= 8) {
            const span = idx0 - prevIdx;
            const prevVal = this.lastRecordSampleVal[ch];
            for (let k = 1; k < span; k++) {
              const t = k / span;
              this.tape.writeSample(ch, prevIdx + k, prevVal + (magnetized - prevVal) * t);
            }
          }
          this.tape.writeSample(ch, idx0, magnetized);
          this.lastRecordSampleIdx[ch] = idx0;
          this.lastRecordSampleVal[ch] = magnetized;
        }
      } else {
        this.lastRecordSampleIdx[0] = -1;
        this.lastRecordSampleIdx[1] = -1;
        this.lastRecordSampleIdx[2] = -1;
        this.lastRecordSampleIdx[3] = -1;
      }

      // 6. Real-time Ballistic Meter Tracking
      for (let ch = 0; ch < 4; ch++) {
        const metered = isRecording && this.isArmedLookup[ch] ? this.toRecordBuf[ch] : this.reproTrackBuf[ch];
        const absM = Math.abs(metered);
        const c = absM > this.trackLevelRms[ch] ? 0.04 : 0.0015;
        this.trackLevelRms[ch] += (absM - this.trackLevelRms[ch]) * c;
      }

      const absL = Math.abs(remixL);
      const absR = Math.abs(remixR);
      this.masterLevelL += (absL - this.masterLevelL) * (absL > this.masterLevelL ? 0.04 : 0.0015);
      this.masterLevelR += (absR - this.masterLevelR) * (absR > this.masterLevelR ? 0.04 : 0.0015);
    }
  }
}
