import React, { useState } from 'react';
import { CassetteState, TapeDefect } from '../../cassette/Cassette';
import { HEAD_CALIBRATION } from '../../dsp/heads/HeadStage';
import { DBX_TYPE_II_CONFIG } from '../../dsp/noise-reduction/DbxTypeII';
import { TAPE_PROFILES } from '../../dsp/tape/TapeProfiles';
import { TASCAM_244_CONFIG } from '../../machines/tascam244/Tascam244Config';

type TapeDefectType = TapeDefect['type'];

interface TechnicalAuditDialogProps {
  open: boolean;
  cassette: CassetteState;
  currentPositionMeters: number;
  onClose: () => void;
  onSimulateStorageAging: (years: number, tempC: number, humidityPct: number) => { printThroughEvents: number };
  onAddPhysicalDefect: (params: {
    type: TapeDefectType;
    severity: number;
    lengthMeters: number;
    affectedTracks: Array<1 | 2 | 3 | 4>;
  }) => void;
  onRemovePhysicalDefect: (defectId: string) => void;
}

const DEFECT_LABELS: Record<TapeDefectType, string> = {
  'dropout-brief': 'Dropout breve',
  'hf-partial-loss': 'Pérdida parcial de agudos',
  'severe-loss': 'Pérdida severa',
  crease: 'Pliegue físico',
  'edge-damage': 'Daño de borde (P1/P4)',
  'contact-issue': 'Problema de contacto cabezal',
  'localized-wear': 'Desgaste localizado',
};

export const TechnicalAuditDialog: React.FC<TechnicalAuditDialogProps> = ({
  open,
  cassette,
  currentPositionMeters,
  onClose,
  onSimulateStorageAging,
  onAddPhysicalDefect,
  onRemovePhysicalDefect,
}) => {
  const [tab, setTab] = useState<'cassette' | 'params'>('cassette');
  const [years, setYears] = useState(12);
  const [tempC, setTempC] = useState(28);
  const [humidity, setHumidity] = useState(68);
  const [defectType, setDefectType] = useState<TapeDefectType>('dropout-brief');
  const [defectSeverity, setDefectSeverity] = useState(0.6);
  const [defectLengthM, setDefectLengthM] = useState(0.08);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  if (!open) return null;

  const auditRows = [
    { name: 'Formato de pistas', val: '4 pistas mono unidireccional', cert: 'VERIFIED', src: TASCAM_244_CONFIG.transport.nominalSpeedIps.source },
    { name: 'Velocidad nominal', val: '3¾ ips (9.525 cm/s)', cert: TASCAM_244_CONFIG.transport.nominalSpeedIps.certainty, src: TASCAM_244_CONFIG.transport.nominalSpeedIps.source },
    { name: 'Pitch Control', val: '±15 %', cert: TASCAM_244_CONFIG.transport.pitchRangeFraction.certainty, src: TASCAM_244_CONFIG.transport.pitchRangeFraction.source },
    { name: 'Wow & Flutter objetivo', val: '0.04% RMS / 0.06% peak DIN', cert: TASCAM_244_CONFIG.transport.wowFlutterPeakDinPercent.certainty, src: TASCAM_244_CONFIG.transport.wowFlutterPeakDinPercent.source },
    { name: 'Cabezales', val: '2 cabezales (Borrado Ferrita + R/P Permalloy)', cert: TASCAM_244_CONFIG.heads.recPlayMaterial.certainty, src: TASCAM_244_CONFIG.heads.recPlayMaterial.source },
    { name: 'Overload LED / Techo', val: '+22 dB LED · 5.6 V rail', cert: TASCAM_244_CONFIG.preamp.overloadLedAboveNominalDb.certainty, src: TASCAM_244_CONFIG.preamp.overloadLedAboveNominalDb.source },
    { name: 'Ecualización de cinta', val: 'Type II CrO₂ (70 μs)', cert: 'VERIFIED', src: 'Spec 4.3 / 11' },
    { name: 'Diafonía entre pistas', val: '> 70 dB @ 1 kHz', cert: HEAD_CALIBRATION.adjacentCrosstalkLinear.certainty, src: HEAD_CALIBRATION.adjacentCrosstalkLinear.source },
    { name: 'Curva DBX Type II 244', val: 'Compresión 2:1 / 1:2 + detector RMS + filtros', cert: DBX_TYPE_II_CONFIG.compressionRatio.certainty, src: DBX_TYPE_II_CONFIG.measured244Curve.source },
    { name: 'TDK SA / Maxell UDXL-II', val: `MOL/SOL calibración (${TAPE_PROFILES['tdk-sa'].thdDriveCoeff.certainty})`, cert: TAPE_PROFILES['tdk-sa'].thdDriveCoeff.certainty, src: TAPE_PROFILES['tdk-sa'].thdDriveCoeff.source },
    {
      name: 'Reverb / FX internos en chasis 244',
      val: 'Ausente en hardware original (rack universal en patchbay externo)',
      cert: 'NOT_APPLICABLE',
      src: 'Spec 5.1 / 23',
    },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="audit-title"
      className="fixed inset-0 z-50 bg-black/75 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-3xl rounded-[4px] bg-[#191c22] border border-white/15 p-5 shadow-2xl max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between pb-3 border-b border-white/10">
          <h2 id="audit-title" className="text-base font-display font-bold text-stone-100">
            Estado del Cassette, Envejecimiento y Parámetros Técnicos
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="text-xs font-mono text-stone-400 hover:text-white cursor-pointer"
          >
            Cerrar
          </button>
        </div>

        <div className="mt-3 flex items-center gap-1 bg-[#121418] p-1 rounded-[3px] border border-white/10 w-fit">
          <button
            type="button"
            onClick={() => setTab('cassette')}
            className={`px-3 py-1.5 text-xs font-medium rounded-[2px] cursor-pointer ${
              tab === 'cassette' ? 'bg-amber-500 text-[#14161a] font-bold' : 'text-stone-300'
            }`}
          >
            Física del Cassette y Defectos
          </button>
          <button
            type="button"
            onClick={() => setTab('params')}
            className={`px-3 py-1.5 text-xs font-medium rounded-[2px] cursor-pointer ${
              tab === 'params' ? 'bg-amber-500 text-[#14161a] font-bold' : 'text-stone-300'
            }`}
          >
            Incertidumbre Técnica (Spec 23)
          </button>
        </div>

        {tab === 'cassette' ? (
          <div className="mt-4 flex flex-col gap-4">
            {/* Magnetic & Mechanical Condition */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs font-mono tabular-nums">
              <div className="p-2.5 rounded-[3px] bg-[#13151a] border border-white/10">
                <div className="text-[10px] text-stone-400">COERCITIVIDAD</div>
                <div className="text-sm font-bold text-stone-100">
                  {(cassette.magneticState.coercivityRetention * 100).toFixed(1)}%
                </div>
              </div>
              <div className="p-2.5 rounded-[3px] bg-[#13151a] border border-white/10">
                <div className="text-[10px] text-stone-400">INTEGRIDAD BINDER</div>
                <div className="text-sm font-bold text-stone-100">
                  {(cassette.chemicalState.binderIntegrity * 100).toFixed(1)}%
                </div>
              </div>
              <div className="p-2.5 rounded-[3px] bg-[#13151a] border border-white/10">
                <div className="text-[10px] text-stone-400">COEF. FRICCIÓN</div>
                <div className="text-sm font-bold text-stone-100">
                  {cassette.mechanicalState.frictionCoefficient.toFixed(2)}×
                </div>
              </div>
              <div className="p-2.5 rounded-[3px] bg-[#13151a] border border-white/10">
                <div className="text-[10px] text-stone-400">GENERACIONES</div>
                <div className="text-sm font-bold text-stone-100">{cassette.generations.length}</div>
              </div>
            </div>

            {/* Storage Aging Simulator */}
            <div className="p-3 rounded-[3px] bg-[#13151a] border border-white/10">
              <div className="text-xs font-display font-bold text-stone-200 mb-2">
                Simulación de Envejecimiento por Almacenamiento (Print-Through y Degradación Química)
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-end">
                <label className="text-[11px] font-mono text-stone-400">
                  Años guardada
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={years}
                    onChange={(e) => setYears(Number(e.target.value))}
                    className="mt-1 w-full px-2 py-1 text-xs bg-[#0d0f13] text-stone-100 border border-white/15 rounded-[2px]"
                  />
                </label>
                <label className="text-[11px] font-mono text-stone-400">
                  Temp (°C)
                  <input
                    type="number"
                    min={5}
                    max={50}
                    value={tempC}
                    onChange={(e) => setTempC(Number(e.target.value))}
                    className="mt-1 w-full px-2 py-1 text-xs bg-[#0d0f13] text-stone-100 border border-white/15 rounded-[2px]"
                  />
                </label>
                <label className="text-[11px] font-mono text-stone-400">
                  Humedad (%RH)
                  <input
                    type="number"
                    min={15}
                    max={95}
                    value={humidity}
                    onChange={(e) => setHumidity(Number(e.target.value))}
                    className="mt-1 w-full px-2 py-1 text-xs bg-[#0d0f13] text-stone-100 border border-white/15 rounded-[2px]"
                  />
                </label>
                <button
                  type="button"
                  onClick={() => {
                    const res = onSimulateStorageAging(years, tempC, humidity);
                    setStatusMsg(
                      `Almacenamiento simulado (+${years} años): ${res.printThroughEvents} transferencias de print-through aplicadas.`
                    );
                  }}
                  className="px-3 py-1.5 text-xs font-bold bg-amber-500 text-[#14161a] rounded-[2px] hover:bg-amber-400 cursor-pointer"
                >
                  Simular Paso del Tiempo
                </button>
              </div>
            </div>

            {/* Physical Defect Injector & List (position-anchored) */}
            <div className="p-3 rounded-[3px] bg-[#13151a] border border-white/10">
              <div className="flex items-center justify-between mb-2">
                <span className="text-xs font-display font-bold text-stone-200">
                  Defectos Físicos Anclados a Posición ({cassette.defects.length})
                </span>
                <span className="text-[11px] font-mono text-stone-400 tabular-nums">
                  Posición actual: {currentPositionMeters.toFixed(2)} m
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-end mb-3">
                <label className="sm:col-span-2 text-[11px] font-mono text-stone-400">
                  Tipo de defecto
                  <select
                    value={defectType}
                    onChange={(e) => setDefectType(e.target.value as TapeDefectType)}
                    className="mt-1 w-full px-2 py-1 text-xs bg-[#0d0f13] text-stone-100 border border-white/15 rounded-[2px]"
                  >
                    {Object.entries(DEFECT_LABELS).map(([k, lbl]) => (
                      <option key={k} value={k}>
                        {lbl}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="text-[11px] font-mono text-stone-400">
                  Severidad ({Math.round(defectSeverity * 100)}%)
                  <input
                    type="range"
                    min={0.1}
                    max={1}
                    step={0.1}
                    value={defectSeverity}
                    onChange={(e) => setDefectSeverity(Number(e.target.value))}
                    className="mt-2 w-full"
                  />
                </label>
                <button
                  type="button"
                  onClick={() => {
                    onAddPhysicalDefect({
                      type: defectType,
                      severity: defectSeverity,
                      lengthMeters: defectLengthM,
                      affectedTracks: defectType === 'edge-damage' ? [1, 4] : [1, 2, 3, 4],
                    });
                    setDefectLengthM(0.08);
                    setStatusMsg(`Defecto "${DEFECT_LABELS[defectType]}" fijado en ${currentPositionMeters.toFixed(2)} m.`);
                  }}
                  className="px-3 py-1.5 text-xs font-bold bg-[#2b323e] text-stone-100 rounded-[2px] hover:bg-[#384151] cursor-pointer"
                >
                  Fijar en posición
                </button>
              </div>

              {cassette.defects.length > 0 && (
                <div className="flex flex-col gap-1.5 max-h-36 overflow-y-auto">
                  {cassette.defects.map((d) => (
                    <div
                      key={d.id}
                      className="flex items-center justify-between text-[11px] font-mono bg-[#0e1014] px-2.5 py-1.5 rounded-[2px] border border-white/10"
                    >
                      <span className="text-stone-200">
                        {DEFECT_LABELS[d.type]} · {d.position.toFixed(2)}–{(d.position + d.length).toFixed(2)} m · Pistas [{d.affectedTracks.join(',')}]
                      </span>
                      <button
                        type="button"
                        onClick={() => onRemovePhysicalDefect(d.id)}
                        className="text-red-400 hover:text-red-300 cursor-pointer"
                      >
                        Quitar
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Cassette History */}
            <div className="p-3 rounded-[3px] bg-[#13151a] border border-white/10">
              <div className="text-xs font-display font-bold text-stone-200 mb-2">
                Historial Físico del Cassette ({cassette.history.entries.length})
              </div>
              <div className="flex flex-col gap-1 max-h-36 overflow-y-auto text-[11px] font-mono text-stone-400">
                {cassette.history.entries.slice(-12).reverse().map((h) => (
                  <div key={h.id} className="py-1 border-b border-white/5 last:border-b-0">
                    <span className="text-amber-300">[{h.kind.toUpperCase()}]</span> {h.description}
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-white/15 text-stone-400 font-mono">
                  <th className="py-2 pr-3">Parámetro</th>
                  <th className="py-2 pr-3">Valor en Motor</th>
                  <th className="py-2 pr-3">Estado (Spec 23)</th>
                  <th className="py-2">Referencia</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {auditRows.map((r) => (
                  <tr key={r.name}>
                    <td className="py-2 pr-3 font-medium text-stone-200">{r.name}</td>
                    <td className="py-2 pr-3 font-mono tabular-nums text-stone-300">{r.val}</td>
                    <td className="py-2 pr-3 font-mono font-bold">
                      <span
                        className={
                          r.cert === 'VERIFIED'
                            ? 'text-emerald-400'
                            : r.cert === 'APPROXIMATION'
                            ? 'text-amber-400'
                            : r.cert === 'PENDING'
                            ? 'text-orange-400'
                            : 'text-stone-500'
                        }
                      >
                        {r.cert}
                      </span>
                    </td>
                    <td className="py-2 text-stone-400">{r.src}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {statusMsg && (
          <p className="mt-3 text-xs font-mono text-emerald-300 bg-emerald-950/40 px-3 py-2 rounded-[3px] border border-emerald-500/30">
            {statusMsg}
          </p>
        )}
      </div>
    </div>
  );
};
