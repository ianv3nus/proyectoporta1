import { ImmutableSourceAssetMetadata, PROJECT_SAMPLE_RATE } from '../audio/AudioStandard';
import { MachineId, MonitoringMode, RecordingMode } from '../machines/Machine';
import { TASCAM_244_CAPABILITIES } from '../machines/tascam244/Tascam244Config';
import { createDefaultUniversalRoutingConfig } from '../routing/UniversalRoutingEngine';
import { UniversalRoutingGraphConfig } from '../routing/UniversalRoutingTypes';
import { createInitialTrackStates, TrackState } from './Track';

export type TransportStateName =
  | 'STOP'
  | 'PLAY'
  | 'RECORD'
  | 'RECORD_READY'
  | 'RECORD_PAUSE'
  | 'PAUSE'
  | 'FAST_FORWARD'
  | 'REWIND'
  | 'ZERO_RETURN'
  | 'STARTING'
  | 'DECELERATING'
  | 'BRAKING'
  | 'SETTLING';

export interface TransportSnapshot {
  state: TransportStateName;
  positionMeters: number;
  linearVelocityMetersPerSec: number;
  headEngagement: number; // 0..1 from DC control motor
  pitchFraction: number; // -0.15..+0.15
  zeroReferenceMeters: number;
}

export interface ChannelMixerState {
  id: 1 | 2 | 3 | 4;
  inputSelect: 'mic-line' | 'off' | 'tape';
  trimDb: number; // 0..50 dB range
  eqLowMidFreqHz: number; // 62..1500
  eqLowMidGainDb: number; // -15..+15
  eqMidHighFreqHz: number; // 1000..8000
  eqMidHighGainDb: number; // -15..+15
  auxMode: 'pre' | 'off' | 'post';
  auxGain: number; // 0..1
  auxPan: number; // -1..+1
  fader: number; // 0..1
  pan: number; // -1..+1
  busLAssign: 'off' | 1 | 3;
  busRAssign: 'off' | 2 | 4;
  tapeCueGain: number; // 0..1
  tapeCuePan: number; // -1..+1
}

export interface MixerState {
  channels: [ChannelMixerState, ChannelMixerState, ChannelMixerState, ChannelMixerState];
  masterFader: number;
  dbxGlobalEnabled: boolean;
}

export interface SessionOperation {
  id: string;
  timestampIso: string;
  type: 'record' | 'punch-in' | 'bounce' | 'four-ch-rec' | 'insert-cassette' | 'export-mixdown';
  detail: string;
}

export interface Tascam244Session {
  id: string;
  machineId: MachineId;
  cassetteId: string;
  sampleRate: number;
  tracks: [TrackState, TrackState, TrackState, TrackState];
  mixer: MixerState;
  transport: TransportSnapshot;
  recordingMode: RecordingMode;
  monitoringMode: MonitoringMode;
  universalRouting?: UniversalRoutingGraphConfig;
  sourceAssets?: Record<string, ImmutableSourceAssetMetadata>;
  history: SessionOperation[];
  productionMetadata: {
    title: string;
    notes: string;
    createdAtIso: string;
    updatedAtIso: string;
  };
}

export function createInitialTascam244Session(params: {
  id: string;
  cassetteId: string;
  sampleRate?: number;
  title?: string;
}): Tascam244Session {
  const makeChannel = (id: 1 | 2 | 3 | 4): ChannelMixerState => ({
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
  });

  const now = new Date().toISOString();

  return {
    id: params.id,
    machineId: 'tascam-244',
    cassetteId: params.cassetteId,
    sampleRate: params.sampleRate ?? PROJECT_SAMPLE_RATE,
    tracks: createInitialTrackStates(),
    mixer: {
      channels: [makeChannel(1), makeChannel(2), makeChannel(3), makeChannel(4)],
      masterFader: 0.72,
      dbxGlobalEnabled: true,
    },
    transport: {
      state: 'STOP',
      positionMeters: 0,
      linearVelocityMetersPerSec: 0,
      headEngagement: 0,
      pitchFraction: 0,
      zeroReferenceMeters: 0,
    },
    recordingMode: 'sync',
    monitoringMode: 'remix',
    universalRouting: createDefaultUniversalRoutingConfig(TASCAM_244_CAPABILITIES),
    sourceAssets: {},
    history: [],
    productionMetadata: {
      title: params.title ?? 'Sesión TASCAM 244',
      notes: '',
      createdAtIso: now,
      updatedAtIso: now,
    },
  };
}
