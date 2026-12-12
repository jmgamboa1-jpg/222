import React, { useState, useEffect } from 'react';
import {
  SequenceConfig,
  computeDynamicContactThresholds,
  getMainsDrateCode,
  snapToMainsGridMs,
} from '../utils/ert-math';
import { apiFetch } from '../utils/api-client';
import type { DriverCapabilities } from '../hw/driver';
import {
  Sliders,
  Play,
  Calculator,
  CheckCircle,
  Target,
  AlertTriangle,
  RotateCw,
  Compass,
  Cpu,
  ArrowRight,
  Info,
  TrendingUp,
  Lock,
  Save,
} from 'lucide-react';

interface LevelRow {
  aMultiplier: number;
  aMeters: number;
  n: number;
  pointsCount: number;
  zeEdwardsM: number;
  maxArraySpanM: number;
  distinctTxDipoles: number;
}

interface SurveySummaryData {
  totalPoints: number;
  distinctTxDipoles: number;
  estimatedMinutes: number;
  estimatedMinutesDC: number;
  estimatedMinutesTDIP: number;
  dcFormula: string;
  ipFormula: string;
  lineLengthM: number;
  maxArraySpanM: number;
  practicalDepthRange: string;
  practicalDepthMin: number;
  practicalDepthMax: number;
  approxDepthM: number;
  maxPseudoDepthM: number;
  estimatedSizeKb: number;
  freeMb?: number;
  remoteElectrodeRequired: boolean;
  remoteElectrodeMinDistM: number;
  levelsTable?: LevelRow[];
}

interface SurveyConfigViewProps {
  config: SequenceConfig & { jobName: string };
  onSaveConfig: (cfg: SequenceConfig & { jobName: string }) => Promise<void>;
  onStartSurveyAfterConfig: () => void;
  isConnected: boolean;
  isSunlightMode: boolean;
  contactSummary?: {
    optimalCount: number;
    acceptableCount: number;
    criticalCount: number;
    medianKohm?: number;
    acceptableKohm?: number;
    badLoops?: { c1: number; c2: number; loopKohm: number }[];
    badElectrodes?: { electrode: number; resistanceKohm: number }[];
    maxCurrentEstimMa: number;
  } | null;
  onGoToContactTest?: () => void;
  isRunning?: boolean;
  isArmed?: boolean;
  driverCapabilities?: DriverCapabilities | null;
  vbusV?: number;
}

interface HardwareCapabilities {
  electrodes: number[];
  arrays: string[];
  i_max_ma: number;
  i_local_confirm_ma: number;
  vbus_max_v: number;
  pole_dipole_n_max: number;
  ip_half_period_step_ms: number;
  ip_windows_default_ms: number[];
}

const DEFAULT_CAPABILITIES: HardwareCapabilities = {
  electrodes: [24, 48],
  arrays: ['dd', 'wenner', 'wenner_schlumberger', 'pole_dipole'],
  i_max_ma: 200,
  i_local_confirm_ma: 50,
  vbus_max_v: 420,
  pole_dipole_n_max: 10,
  ip_half_period_step_ms: 20,
  ip_windows_default_ms: [100, 200, 400, 400, 400, 400],
};

function normalizeUiArray(arr?: string): 'dd' | 'wenner' | 'wenner_schlumberger' | 'pole_dipole' {
  const norm = (arr || 'dd').trim().toLowerCase();
  if (norm === 'wenner' || norm === 'wenner-alpha') return 'wenner';
  if (norm === 'wenner_schlumberger' || norm === 'schlumberger' || norm.includes('schlumberger')) {
    return 'wenner_schlumberger';
  }
  if (norm === 'pole_dipole' || norm === 'pole-dipole' || norm === 'p-dd') {
    return 'pole_dipole';
  }
  return 'dd';
}

export const SurveyConfigView: React.FC<SurveyConfigViewProps> = ({
  config,
  onSaveConfig,
  onStartSurveyAfterConfig,
  isConnected,
  isSunlightMode,
  contactSummary,
  onGoToContactTest,
  isRunning,
  isArmed,
  driverCapabilities: propDriverCaps,
  vbusV,
}) => {
  const isLocked = Boolean(isRunning || isArmed);
  const [rhoEstOhmM, setRhoEstOhmM] = useState<number>(20);
  const [capabilities, setCapabilities] = useState<HardwareCapabilities>(DEFAULT_CAPABILITIES);
  const [fetchedDriverCaps, setFetchedDriverCaps] = useState<DriverCapabilities | null>(null);
  const driverCaps = propDriverCaps ?? fetchedDriverCaps;
  const initialMainsHz: 50 | 60 = config.mainsHz === 60 ? 60 : 50;
  const [form, setForm] = useState<SequenceConfig & { jobName: string }>({
    ...config,
    arrayType: normalizeUiArray(config.arrayType),
    electrodes: config.electrodes === 24 ? 24 : 48,
    maxCurrent: Math.max(1, Math.min(200, config.maxCurrent ?? 200)),
    nMin: Math.max(1, Math.min(10, config.nMin ?? 1)),
    nMax: Math.min(10, Math.max(config.nMin ?? 1, config.nMax ?? 8)),
    mainsHz: initialMainsHz,
    tHalfMs: snapToMainsGridMs(config.tHalfMs ?? (config.ipCycle ?? 2.0) * 1000, initialMainsHz),
    ipWindows: config.ipWindows ?? [...DEFAULT_CAPABILITIES.ip_windows_default_ms],
    minStacks: config.minStacks ?? 2,
    maxStacks: config.maxStacks ?? 6,
    stackErrorThreshold: config.stackErrorThreshold ?? 2.0,
    activeMultipliers: config.activeMultipliers ?? [1, 2, 3],
    x0OffsetM: config.x0OffsetM ?? 0,
    transmitterPowerW: 84,
    maxVoltageVp: 420,
    remoteElectrodeB: config.remoteElectrodeB ?? {
      distanceM: 1200,
      azimuthDeg: 90,
      resistanceOhm: 320,
      isGrounded: true,
    },
  });

  const [previewSummary, setPreviewSummary] = useState<SurveySummaryData | null>(null);
  const [activeTabSubView, setActiveTabSubView] = useState<'preview' | 'table' | 'doi'>('preview');

  // Hardware synchronization states
  const [isApplyingHw, setIsApplyingHw] = useState(false);
  const [isSavingConfig, setIsSavingConfig] = useState(false);
  const [hwStatusMsg, setHwStatusMsg] = useState<string | null>(null);
  const [readbackData, setReadbackData] = useState<any | null>(null);
  const [isReadingBack, setIsReadingBack] = useState(false);

  useEffect(() => {
    fetch('/api/config')
      .then((r) => r.json())
      .then((data) => {
        if (data?.status === 'ok') {
          if (data.capabilities) {
            setCapabilities({ ...DEFAULT_CAPABILITIES, ...data.capabilities });
          }
          if (data.driverCapabilities) {
            setFetchedDriverCaps(data.driverCapabilities);
          }
        }
      })
      .catch(() => {});
  }, []);

  const calculateSequence = async (targetCfg: typeof form) => {
    try {
      const res = await apiFetch('/api/survey/sequence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(targetCfg),
      });
      const data = await res.json();
      if (data.status === 'ok') {
        setPreviewSummary(data.summary);
      }
    } catch (e) {
      console.error(e);
    }
  };

  useEffect(() => {
    const nMin = Math.max(1, Math.min(capabilities.pole_dipole_n_max, config.nMin ?? 1));
    const nMax = Math.min(capabilities.pole_dipole_n_max, Math.max(nMin, config.nMax ?? 8));
    const mainsHz: 50 | 60 = config.mainsHz === 60 ? 60 : 50;
    const tHalfMs = snapToMainsGridMs(config.tHalfMs ?? (config.ipCycle ?? 2.0) * 1000, mainsHz);
    const normalized: SequenceConfig & { jobName: string } = {
      ...config,
      arrayType: normalizeUiArray(config.arrayType),
      electrodes: capabilities.electrodes.includes(config.electrodes) ? config.electrodes : 48,
      maxCurrent: Math.max(1, Math.min(capabilities.i_max_ma, config.maxCurrent ?? capabilities.i_max_ma)),
      nMin,
      nMax,
      mainsHz,
      tHalfMs,
      ipCycle: Number((tHalfMs / 1000).toFixed(2)),
      ipWindows: config.ipWindows ?? [...capabilities.ip_windows_default_ms],
      minStacks: config.minStacks ?? 2,
      maxStacks: config.maxStacks ?? 6,
      stackErrorThreshold: config.stackErrorThreshold ?? 2.0,
      activeMultipliers: config.activeMultipliers ?? [1, 2, 3],
      x0OffsetM: config.x0OffsetM ?? 0,
      transmitterPowerW: 84,
      maxVoltageVp: capabilities.vbus_max_v,
      remoteElectrodeB: config.remoteElectrodeB ?? {
        distanceM: 1200,
        azimuthDeg: 90,
        resistanceOhm: 320,
        isGrounded: true,
      },
    };
    setForm(normalized);
    calculateSequence(normalized);
  }, [config, capabilities]);

  const handleChange = (field: string, value: any) => {
    const updated = { ...form, [field]: value };
    const nextMainsHz: 50 | 60 = (field === 'mainsHz' ? Number(value) : updated.mainsHz) === 60 ? 60 : 50;
    updated.mainsHz = nextMainsHz;
    if (field === 'arrayType') {
      updated.arrayType = normalizeUiArray(String(value));
    }
    if (field === 'maxCurrent') {
      updated.maxCurrent = Math.max(1, Math.min(capabilities.i_max_ma, Number(value) || capabilities.i_max_ma));
    }
    if (field === 'nMin') {
      const nextMin = Math.max(1, Math.min(capabilities.pole_dipole_n_max, Number(value) || 1));
      updated.nMin = nextMin;
      updated.nMax = Math.max(nextMin, Math.min(capabilities.pole_dipole_n_max, updated.nMax || 8));
    }
    if (field === 'nMax') {
      const minVal = Math.max(1, updated.nMin || 1);
      updated.nMax = Math.max(minVal, Math.min(capabilities.pole_dipole_n_max, Number(value) || 8));
    }
    if (field === 'mainsHz') {
      const snapped = snapToMainsGridMs(updated.tHalfMs ?? (updated.ipCycle || 2.0) * 1000, nextMainsHz);
      updated.tHalfMs = snapped;
      updated.ipCycle = Number((snapped / 1000).toFixed(2));
    }
    if (field === 'tHalfMs') {
      const snapped = snapToMainsGridMs(Number(value), nextMainsHz);
      updated.tHalfMs = snapped;
      updated.ipCycle = Number((snapped / 1000).toFixed(2));
    }
    if (field === 'ipCycle') {
      const snapped = snapToMainsGridMs(Number(value) * 1000, nextMainsHz);
      updated.tHalfMs = snapped;
      updated.ipCycle = Number((snapped / 1000).toFixed(2));
    }
    if (field === 'electrodes') {
      const num = Number(value);
      updated.electrodes = capabilities.electrodes.includes(num) ? num : 48;
    }
    updated.transmitterPowerW = 84;
    updated.maxVoltageVp = capabilities.vbus_max_v;
    setForm(updated);
    calculateSequence(updated);
  };

  const toggleMultiplier = (mult: number) => {
    const current = form.activeMultipliers || [1, 2, 3];
    let next: number[];
    if (current.includes(mult)) {
      if (current.length === 1) return; // Keep at least one active
      next = current.filter((m) => m !== mult);
    } else {
      next = [...current, mult].sort();
    }
    handleChange('activeMultipliers', next);
  };

  // Single unified mining preset applicator (within 84 W / 420 V / 1–200 mA spec)
  const applyMiningPreset = (preset: 'epithermal_veins' | 'massive_sulfides' | 'dc_fast') => {
    let presetCfg: Partial<typeof form> = {};
    if (preset === 'epithermal_veins') {
      presetCfg = {
        miningPreset: 'epithermal_veins',
        arrayType: 'dd',
        spacing: 5,
        nMin: 1,
        nMax: 8,
        activeMultipliers: [1, 2, 3],
        minStacks: 2,
        maxStacks: 6,
        stackErrorThreshold: 2.0,
        maxCurrent: 200,
        measureTime: 1.2,
        isIP: true,
        ipCycle: 2.0,
        tHalfMs: 2000,
        transmitterPowerW: 84,
        maxVoltageVp: 420,
      };
    } else if (preset === 'massive_sulfides') {
      presetCfg = {
        miningPreset: 'massive_sulfides',
        arrayType: 'wenner_schlumberger',
        spacing: 5,
        nMin: 1,
        nMax: 8,
        activeMultipliers: [1, 2, 3],
        minStacks: 2,
        maxStacks: 6,
        stackErrorThreshold: 2.0,
        maxCurrent: 200,
        measureTime: 1.2,
        isIP: true,
        ipCycle: 2.0,
        tHalfMs: 2000,
        transmitterPowerW: 84,
        maxVoltageVp: 420,
      };
    } else if (preset === 'dc_fast') {
      presetCfg = {
        miningPreset: 'dc_fast',
        arrayType: 'dd',
        spacing: 5,
        nMin: 1,
        nMax: 8,
        activeMultipliers: [1, 2, 3],
        minStacks: 2,
        maxStacks: 4,
        stackErrorThreshold: 2.0,
        maxCurrent: 200,
        measureTime: 1.2,
        isIP: false,
        ipCycle: 2.0,
        tHalfMs: 2000,
        transmitterPowerW: 84,
        maxVoltageVp: 420,
      };
    }

    const updated = { ...form, ...presetCfg };
    setForm(updated);
    calculateSequence(updated);
  };

  const handleSaveTendidoOnly = async () => {
    setIsSavingConfig(true);
    setHwStatusMsg(null);
    try {
      await onSaveConfig(form);
      setHwStatusMsg('✓ Tendido guardado en el gateway (se enviará en START_SEQUENCE).');
      setTimeout(() => setHwStatusMsg(null), 4000);
    } catch (e) {
      console.error(e);
      setHwStatusMsg('Error guardando parámetros del tendido.');
    } finally {
      setIsSavingConfig(false);
    }
  };

  // Send hardware acquisition settings to ERT/IP controller registers (when supported by driver)
  const handleApplyHardware = async () => {
    setIsApplyingHw(true);
    setHwStatusMsg(null);
    try {
      await onSaveConfig(form);
      const res = await apiFetch('/api/instrument/apply-hardware-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (data.status === 'ok') {
        setHwStatusMsg('✓ Registros de hardware programados (Stacks, Tiempos, Umbrales).');
        setTimeout(() => setHwStatusMsg(null), 4000);
      } else if (data.error) {
        setHwStatusMsg(`Aviso: ${data.error}`);
      }
    } catch (e) {
      console.error(e);
      setHwStatusMsg('Error al programar registros del equipo.');
    } finally {
      setIsApplyingHw(false);
    }
  };

  // Readback memory handshake confirmation from ERT/IP controller
  const handleReadback = async () => {
    setIsReadingBack(true);
    try {
      const res = await apiFetch('/api/instrument/readback');
      const data = await res.json();
      if (data.status === 'ok') {
        setReadbackData(data);
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsReadingBack(false);
    }
  };

  const dynThresholds = computeDynamicContactThresholds(vbusV && vbusV > 0 ? vbusV : 420, form.maxCurrent ?? 200);
  const acceptableLoopKohm = contactSummary?.acceptableKohm ?? dynThresholds.acceptableKohm;

  // Determine dynamic QC gate status (0.8 · R_max on C1–C2 loop)
  const isQcReady = Boolean(
    contactSummary &&
    (Array.isArray(contactSummary.badLoops) ? contactSummary.badLoops.length === 0 : true) &&
    (Array.isArray(contactSummary.badElectrodes) ? contactSummary.badElectrodes.length === 0 : true) &&
    (typeof contactSummary.criticalCount === 'number' ? contactSummary.criticalCount === 0 : true)
  );
  const isPoleArray = ['pole_dipole', 'pole-dipole', 'p-dd'].includes((form.arrayType || '').toLowerCase());
  const lineLengthM = (form.electrodes - 1) * (form.spacing || 5);
  const minRemoteDistM = 5 * lineLengthM;
  const isRemoteValid = !isPoleArray || (form.remoteElectrodeB?.distanceM || 0) >= minRemoteDistM;

  // Physical injection shots (1CH RX: 1 shot per quadripole)
  const physicalShots = previewSummary?.distinctTxDipoles ?? 0;

  // §3.2 Signal Viability in Tendido: ΔV_est = ρ · I / K_max
  const aMultMax = Math.max(...(form.activeMultipliers && form.activeMultipliers.length > 0 ? form.activeMultipliers : [1]));
  const aMaxMeters = aMultMax * (form.spacing || 5);
  const nMaxVal = Math.max(1, form.nMax || 8);
  const normArr = normalizeUiArray(form.arrayType);
  const kMaxMeters =
    normArr === 'dd'
      ? Math.PI * aMaxMeters * nMaxVal * (nMaxVal + 1) * (nMaxVal + 2)
      : normArr === 'wenner'
      ? 2 * Math.PI * aMaxMeters
      : normArr === 'pole_dipole'
      ? 2 * Math.PI * aMaxMeters * nMaxVal * (nMaxVal + 1)
      : Math.PI * aMaxMeters * nMaxVal * (nMaxVal + 1);
  const currentAmps = Math.max(1, form.maxCurrent || 200) / 1000;
  const deltaVEstMv = kMaxMeters > 0 ? ((Math.max(0.1, rhoEstOhmM) * currentAmps) / kMaxMeters) * 1000 : 0;
  const isSignalLow = deltaVEstMv < 0.1;

  return (
    <div className="space-y-4">
      {isLocked && (
        <div
          className={`rounded-xl border-2 px-4 py-3 flex items-center gap-3 text-sm font-mono font-bold ${
            isSunlightMode
              ? 'bg-amber-200 border-black text-black'
              : 'bg-amber-950/70 border-amber-400 text-amber-200'
          }`}
          role="status"
        >
          <Lock className="w-5 h-5 shrink-0" />
          <span>
            Tendido bloqueado mientras el transmisor está armado físicamente o adquiriendo. Desarme TX o detenga la secuencia para editar parámetros.
          </span>
        </div>
      )}
      {/* 1. Header with Unified Acquisition Status & QC Safety Guard */}
      <div
        className={`rounded-xl border p-4 shadow-xl transition-colors ${
          isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0b1320] border-[#1e2e46] text-white'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-700/40 pb-3 mb-3">
          <div className="flex items-center gap-2">
            <Sliders className="w-5 h-5 text-blue-400" />
            <div>
              <h2 className="text-sm font-bold uppercase tracking-tight">
                Tendido Geofísico & Parámetros de Adquisición
              </h2>
              <span className="text-[10px] font-mono opacity-70">
                Consola ERT/IP · RX Monocanal (1×V + 1×I) · Tx ≤ 84 W / 420 V / 1–200 mA
              </span>
            </div>
          </div>

          {/* Unified Start Control & QC Status */}
          <div className="flex items-center gap-2.5">
            {isQcReady ? (
              <span className="hidden sm:flex items-center gap-1.5 text-[11px] font-mono font-bold text-emerald-400 bg-emerald-500/10 px-3 py-1.5 rounded-lg border border-emerald-500/30">
                <CheckCircle className="w-3.5 h-3.5 text-emerald-400" />
                QC Aprobado (Lazo ≤ {acceptableLoopKohm} kΩ)
              </span>
            ) : (
              <button
                type="button"
                onClick={onGoToContactTest}
                className="flex items-center gap-1.5 text-[11px] font-mono font-bold text-amber-300 bg-amber-500/15 hover:bg-amber-500/25 px-3 py-1.5 rounded-lg border border-amber-500/40 cursor-pointer"
                title="Ir a QC de Picas para verificar la resistencia del lazo C1–C2 antes de inyectar corriente"
              >
                <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                <span>QC Pendiente o Crítico</span>
                <ArrowRight className="w-3 h-3 ml-0.5" />
              </button>
            )}

            <button
              type="button"
              onClick={async () => {
                await onSaveConfig(form);
                onStartSurveyAfterConfig();
              }}
              disabled={!isConnected || !isQcReady || isRunning}
              className={`flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-bold min-h-[48px] transition-all border shadow ${
                !isConnected || !isQcReady || isRunning
                  ? 'bg-slate-300 text-slate-700 border-slate-500 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700 cursor-not-allowed opacity-75'
                  : isSunlightMode
                  ? 'bg-emerald-700 hover:bg-emerald-800 text-white border-black cursor-pointer'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-400 cursor-pointer shadow-emerald-950/40'
              }`}
              title={
                !isQcReady
                  ? `Bloqueo de seguridad: Requiere QC de lazo C1–C2 ≤ ${acceptableLoopKohm} kΩ antes de iniciar`
                  : isRunning
                  ? 'Levantamiento en ejecución activa'
                  : 'Guardar configuración y verificar Pre-Vuelo para iniciar'
              }
            >
              {!isQcReady ? (
                <>
                  <Lock className="w-4 h-4" />
                  <span>Inyección Bloqueada (QC)</span>
                </>
              ) : isRunning ? (
                <>
                  <RotateCw className="w-4 h-4 animate-spin" />
                  <span>En Adquisición...</span>
                </>
              ) : (
                <>
                  <Play className="w-4 h-4 fill-current" />
                  <span>Iniciar Adquisición</span>
                </>
              )}
            </button>
          </div>
        </div>

        {/* 2. Single Unified Geological Target Presets Ribbon */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <span className={`text-sm font-bold uppercase tracking-wider flex items-center gap-1.5 ${isSunlightMode ? 'text-blue-900' : 'text-cyan-400'}`}>
              <Target className="w-4 h-4" />
              Plantillas Geomineras (Tx ≤ 84 W / 420 V)
            </span>
            <span className="text-xs font-mono opacity-80">
              Selecciona una estrategia optimizada para el blanco mineral
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 font-mono text-sm">
            <button
              type="button"
              disabled={isLocked}
              onClick={() => applyMiningPreset('epithermal_veins')}
              className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                form.miningPreset === 'epithermal_veins'
                  ? isSunlightMode
                    ? 'bg-amber-100 text-black border-black font-bold ring-2 ring-black'
                    : 'bg-amber-500/20 border-amber-400 text-amber-200 ring-1 ring-amber-400 shadow-lg shadow-amber-950/40'
                  : isSunlightMode
                  ? 'bg-slate-50 border-slate-300 hover:bg-slate-100'
                  : 'bg-[#070e17] border-[#16273f] hover:border-slate-500'
              }`}
            >
              <div className="font-bold flex items-center justify-between text-[11px] mb-1">
                <span>Vetas Au-Ag (Epitermal)</span>
                <span className="text-[9px] px-1 rounded bg-amber-500/20 text-amber-300">Dipolo-Dipolo</span>
              </div>
              <p className="text-[9.5px] opacity-75 leading-tight">
                Alta resolución lateral. Silicificación &gt;2500 Ω·m y halos de sulfuros en TDIP (ciclo 2.0s).
              </p>
            </button>

            <button
              type="button"
              disabled={isLocked}
              onClick={() => applyMiningPreset('massive_sulfides')}
              className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                form.miningPreset === 'massive_sulfides'
                  ? isSunlightMode
                    ? 'bg-blue-100 text-black border-black font-bold ring-2 ring-black'
                    : 'bg-blue-500/20 border-blue-400 text-blue-200 ring-1 ring-blue-400 shadow-lg shadow-blue-950/40'
                  : isSunlightMode
                  ? 'bg-slate-50 border-slate-300 hover:bg-slate-100'
                  : 'bg-[#070e17] border-[#16273f] hover:border-slate-500'
              }`}
            >
              <div className="font-bold flex items-center justify-between text-xs mb-1">
                <span>Sulfuros Masivos (VMS)</span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-blue-500/20">Schlumberger</span>
              </div>
              <p className="text-xs opacity-85 leading-tight">
                Wenner-Schlumberger. Contraste conductor (&lt;15 Ω·m) y anomalías IP de skarn polimetálico.
              </p>
            </button>

            <button
              type="button"
              disabled={isLocked}
              onClick={() => applyMiningPreset('dc_fast')}
              className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                form.miningPreset === 'dc_fast'
                  ? isSunlightMode
                    ? 'bg-emerald-100 text-black border-black font-bold ring-2 ring-black'
                    : 'bg-emerald-500/20 border-emerald-400 text-emerald-200 ring-1 ring-emerald-400 shadow-lg shadow-emerald-950/40'
                  : isSunlightMode
                  ? 'bg-slate-50 border-slate-300 hover:bg-slate-100'
                  : 'bg-[#070e17] border-[#16273f] hover:border-slate-500'
              }`}
            >
              <div className="font-bold flex items-center justify-between text-xs mb-1">
                <span>DC Rápida / Estratigrafía</span>
                <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/20">DC Pura</span>
              </div>
              <p className="text-xs opacity-85 leading-tight">
                Resistividad DC pura (sin TDIP). Optimiza tiempo en terreno mapeando contactos y basamento.
              </p>
            </button>
          </div>
        </div>
      </div>

      {/* 3. Main Parameters Form */}
      <div
        className={`rounded-xl border p-5 shadow-xl transition-colors ${
          isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0b1320] border-[#1e2e46] text-white'
        }`}
      >
        <div className="flex items-center justify-between mb-4 border-b border-slate-700/40 pb-2">
          <h3 className={`text-sm font-bold uppercase tracking-wider ${isSunlightMode ? 'text-black' : 'text-slate-200'}`}>
            Parámetros Geométricos & Físicos del Tendido
          </h3>
          <span className={`text-xs font-mono font-bold ${isSunlightMode ? 'text-blue-900' : 'text-cyan-400'}`}>
            Salida JSONL §2.5 · N = 24 (96 relés) o 48 (192 relés)
          </span>
        </div>

        <fieldset disabled={isLocked} className={isLocked ? 'opacity-70' : ''}>
        {/* Grid of Settings */}
        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 text-sm font-mono">
          {/* Line / Job Name */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider mb-1 opacity-80">
              Nombre de Línea / Malla
            </label>
            <input
              type="text"
              value={form.jobName}
              onChange={(e) => handleChange('jobName', e.target.value.toUpperCase())}
              className={`w-full rounded-lg px-3 py-2 text-sm border font-bold focus:outline-none ${
                isSunlightMode
                  ? 'bg-slate-100 border-black text-black focus:border-blue-700'
                  : 'bg-[#070e17] border-[#1b2e49] text-white focus:border-blue-500'
              }`}
              required
            />
          </div>

          {/* Geophysical Array Type */}
          <div className="col-span-1 sm:col-span-2">
            <label className="block text-xs font-bold uppercase tracking-wider mb-1 opacity-80">
              Arreglo Geofísico (RX Monocanal 1×V + 1×I)
            </label>
            <select
              value={normalizeUiArray(form.arrayType)}
              onChange={(e) => handleChange('arrayType', e.target.value)}
              className={`w-full rounded-lg px-3 py-2 text-xs border font-bold focus:outline-none ${
                isSunlightMode
                  ? 'bg-slate-100 border-black text-black'
                  : 'bg-[#070e17] border-[#1b2e49] text-white'
              }`}
            >
              <option value="dd">Dipolo-Dipolo (dd · Vetas & Fallas)</option>
              <option value="pole_dipole">Polo-Dipolo (pole_dipole · n ≤ 10)</option>
              <option value="wenner_schlumberger">Wenner-Schlumberger (wenner_schlumberger)</option>
              <option value="wenner">Wenner Alpha (wenner · Capas Horizontales)</option>
            </select>
          </div>

          {/* Electrodes count: capabilities from GET /api/config */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider mb-1 opacity-80">
              Cantidad de Electrodos (N)
            </label>
            <select
              value={form.electrodes}
              onChange={(e) => handleChange('electrodes', Number(e.target.value))}
              className={`w-full rounded-lg px-3 py-2 text-sm border font-bold focus:outline-none ${
                isSunlightMode
                  ? 'bg-slate-100 border-black text-black'
                  : 'bg-[#070e17] border-[#1b2e49] text-white'
              }`}
            >
              {capabilities.electrodes.map((elCount) => (
                <option key={elCount} value={elCount}>
                  {elCount} Electrodos ({elCount * 4} relés)
                </option>
              ))}
            </select>
          </div>

          {/* Unit Spacing "a" */}
          <div>
            <label className="block text-xs font-bold tracking-wider mb-1 opacity-80">
              <span className="uppercase">Espaciamiento Unitario "a"</span> <span className="normal-case font-normal">(m)</span>
            </label>
            <input
              type="number"
              step="0.5"
              min="0.5"
              max="25"
              value={form.spacing}
              onChange={(e) => handleChange('spacing', Number(e.target.value))}
              className={`w-full rounded-lg px-3 py-2 text-sm border font-bold focus:outline-none ${
                isSunlightMode
                  ? 'bg-slate-100 border-black text-black'
                  : 'bg-[#070e17] border-[#1b2e49] text-white'
              }`}
              required
            />
          </div>

          {/* Active Multiples of "a" */}
          <div className="col-span-1 sm:col-span-2">
            <label className="block text-xs font-bold uppercase tracking-wider mb-1 opacity-80">
              Múltiplos de Dipolo "a" Activos en Secuencia
            </label>
            <div className="flex items-center gap-3 pt-1">
              {[1, 2, 3].map((mult) => {
                const isActive = (form.activeMultipliers || [1, 2, 3]).includes(mult);
                const aM = mult * (form.spacing || 5);
                return (
                  <button
                    key={mult}
                    type="button"
                    onClick={() => toggleMultiplier(mult)}
                    className={`flex-1 py-1.5 px-2.5 rounded-lg border text-xs font-bold flex items-center justify-between cursor-pointer transition-colors ${
                      isActive
                        ? isSunlightMode
                          ? 'bg-blue-100 border-black text-blue-900'
                          : 'bg-blue-600/25 border-blue-400 text-blue-200'
                        : isSunlightMode
                        ? 'bg-slate-100 border-slate-300 text-slate-400'
                        : 'bg-[#070e17] border-[#16273f] text-slate-500'
                    }`}
                  >
                    <span>{mult}a ({aM}&nbsp;m)</span>
                    <span
                      className={`w-2 h-2 rounded-full ${
                        isActive ? 'bg-cyan-400 animate-pulse' : 'bg-slate-600'
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          </div>

          {/* Min / Max n-Factor (n_min, n_max; pole_dipole <= 10) */}
          <div>
            <label className="block text-xs font-bold tracking-wider mb-1 opacity-80">
              <span className="uppercase">Nivel n</span> <span className="normal-case font-normal">(n_min / n_max ≤ 10)</span>
            </label>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min="1"
                max="10"
                value={form.nMin || 1}
                onChange={(e) => handleChange('nMin', Number(e.target.value))}
                title="n_min"
                className={`w-full rounded-lg px-2.5 py-2 text-sm border font-bold focus:outline-none ${
                  isSunlightMode
                    ? 'bg-slate-100 border-black text-black'
                    : 'bg-[#070e17] border-[#1b2e49] text-white'
                }`}
              />
              <input
                type="number"
                min={form.nMin || 1}
                max={capabilities.pole_dipole_n_max}
                value={form.nMax || 8}
                onChange={(e) => handleChange('nMax', Number(e.target.value))}
                title="n_max"
                className={`w-full rounded-lg px-2.5 py-2 text-sm border font-bold focus:outline-none ${
                  isSunlightMode
                    ? 'bg-slate-100 border-black text-black'
                    : 'bg-[#070e17] border-[#1b2e49] text-white'
                }`}
              />
            </div>
          </div>

          {/* Hardware Spec Badge (Read-only fixed spec) */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider mb-1 opacity-80">
              Etapa Tx / RX
            </label>
            <div
              className={`w-full rounded-lg px-3 py-2 text-xs border font-bold ${
                isSunlightMode
                  ? 'bg-slate-100 border-black text-black'
                  : 'bg-[#070e17] border-[#1b2e49] text-cyan-300'
              }`}
            >
              Tx ≤ 84 W (420 V × 0.2 A) · RX 1CH (1×V + 1×I)
            </div>
            {(form.x0OffsetM || 0) > 0 && (
              <span className="text-[10px] text-emerald-400 font-bold block mt-1">
                Roll-Along cliente: x₀ = +{form.x0OffsetM} m (.z2d / .dat)
              </span>
            )}
          </div>

          {/* Current Injection (1-200 mA spec; >50 mA requires local confirmation) */}
          <div>
            <label className="block text-xs font-bold tracking-wider mb-1 opacity-80">
              <span className="uppercase">Corriente de Inyección Máx</span> <span className="normal-case font-normal">(1–{capabilities.i_max_ma} mA)</span>
            </label>
            <select
              value={Math.min(capabilities.i_max_ma, Math.max(1, form.maxCurrent || capabilities.i_max_ma))}
              onChange={(e) => handleChange('maxCurrent', Number(e.target.value))}
              className={`w-full rounded-lg px-3 py-2 text-xs border font-bold focus:outline-none ${
                isSunlightMode
                  ? 'bg-slate-100 border-black text-black'
                  : 'bg-[#070e17] border-[#1b2e49] text-white'
              }`}
            >
              <option value={10}>10 mA (Lazo ≤ 42.0 kΩ @ 420V)</option>
              <option value={25}>25 mA (Lazo ≤ 16.8 kΩ @ 420V)</option>
              <option value={50}>50 mA (Lazo ≤ 8.4 kΩ @ 420V · Sin conf. local)</option>
              <option value={100}>100 mA (Lazo ≤ 4.2 kΩ @ 420V)</option>
              <option value={150}>150 mA (Lazo ≤ 2.8 kΩ @ 420V)</option>
              <option value={200}>200 mA (Máx. 84 W · Lazo ≤ 2.1 kΩ @ 420V)</option>
            </select>
            {(form.maxCurrent ?? 200) > capabilities.i_local_confirm_ma && (
              <span className="text-[10px] text-amber-400 font-bold block mt-1">
                &gt; {capabilities.i_local_confirm_ma} mA ⇒ Confirmación local obligatoria en equipo
              </span>
            )}
          </div>

          {/* Measurement Time / TDIP t_half_ms + mainsHz */}
          <div>
            <label className="block text-xs font-bold tracking-wider mb-1 opacity-80">
              <span className="uppercase">{form.isIP ? 'Semiperiodo TDIP t_half' : 'Tiempo Medición DC'}</span>{' '}
              <span className="normal-case font-normal">
                {form.isIP ? `(múltiplo ${form.mainsHz === 60 ? '16.67' : '20'} ms)` : '(s)'}
              </span>
            </label>
            {form.isIP ? (
              <>
                <select
                  value={snapToMainsGridMs(form.tHalfMs ?? (form.ipCycle || 2.0) * 1000, form.mainsHz === 60 ? 60 : 50)}
                  onChange={(e) => handleChange('tHalfMs', Number(e.target.value))}
                  className={`w-full rounded-lg px-3 py-2 text-xs border font-bold focus:outline-none ${
                    isSunlightMode
                      ? 'bg-slate-100 border-black text-black'
                      : 'bg-[#070e17] border-[#1b2e49] text-white'
                  }`}
                >
                  <option value={snapToMainsGridMs(500, form.mainsHz === 60 ? 60 : 50)}>
                    {snapToMainsGridMs(500, form.mainsHz === 60 ? 60 : 50)} ms (0.5 s · Rápido)
                  </option>
                  <option value={snapToMainsGridMs(1000, form.mainsHz === 60 ? 60 : 50)}>
                    {snapToMainsGridMs(1000, form.mainsHz === 60 ? 60 : 50)} ms (1.0 s · Ciclo corto)
                  </option>
                  <option value={snapToMainsGridMs(2000, form.mainsHz === 60 ? 60 : 50)}>
                    {snapToMainsGridMs(2000, form.mainsHz === 60 ? 60 : 50)} ms (2.0 s · Estándar {form.mainsHz || 50} Hz)
                  </option>
                  <option value={snapToMainsGridMs(4000, form.mainsHz === 60 ? 60 : 50)}>
                    {snapToMainsGridMs(4000, form.mainsHz === 60 ? 60 : 50)} ms (4.0 s · Cole-Cole mineral)
                  </option>
                  <option value={snapToMainsGridMs(8000, form.mainsHz === 60 ? 60 : 50)}>
                    {snapToMainsGridMs(8000, form.mainsHz === 60 ? 60 : 50)} ms (8.0 s · Máximo rechazo telúrico)
                  </option>
                </select>
                <span className="text-[9.5px] opacity-70 block mt-1">
                  ip_windows: [{(form.ipWindows || capabilities.ip_windows_default_ms).join(', ')}] ms
                </span>
              </>
            ) : (
              <select
                value={form.measureTime || 1.2}
                onChange={(e) => handleChange('measureTime', Number(e.target.value))}
                className={`w-full rounded-lg px-3 py-2 text-xs border font-bold focus:outline-none ${
                  isSunlightMode
                    ? 'bg-slate-100 border-black text-black'
                    : 'bg-[#070e17] border-[#1b2e49] text-white'
                }`}
              >
                <option value={0.8}>0.8 s (Rápido)</option>
                <option value={1.2}>1.2 s (Estándar - Rechazo {form.mainsHz || 50} Hz)</option>
                <option value={2.0}>2.0 s (Alta relación señal/ruido)</option>
                <option value={3.6}>3.6 s (Filtro {form.mainsHz || 50} Hz industrial pesado)</option>
              </select>
            )}
          </div>

          {/* Mains Rejection Frequency (50 Hz DRATE 0x63 vs 60 Hz DRATE 0x72) */}
          <div>
            <label className="block text-xs font-bold tracking-wider mb-1 opacity-80">
              <span className="uppercase">Frecuencia de Red ADC</span>{' '}
              <span className="normal-case font-normal">(DRATE {getMainsDrateCode(form.mainsHz === 60 ? 60 : 50)})</span>
            </label>
            <select
              value={form.mainsHz === 60 ? 60 : 50}
              onChange={(e) => handleChange('mainsHz', Number(e.target.value) === 60 ? 60 : 50)}
              className={`w-full rounded-lg px-3 py-2 text-xs border font-bold focus:outline-none ${
                isSunlightMode
                  ? 'bg-slate-100 border-black text-black'
                  : 'bg-[#070e17] border-[#1b2e49] text-white'
              }`}
            >
              <option value={50}>50 Hz (DRATE 0x63 · paso 20 ms)</option>
              <option value={60}>60 Hz (DRATE 0x72 · paso 16.67 ms)</option>
            </select>
          </div>

          {/* Min & Max Stacks */}
          <div>
            <label className="block text-xs font-bold uppercase tracking-wider mb-1 opacity-80">
              Stacks (Mínimo / Máximo)
            </label>
            <div className="grid grid-cols-2 gap-2">
              <div>
                <select
                  value={form.minStacks ?? 2}
                  onChange={(e) => handleChange('minStacks', Number(e.target.value))}
                  className={`w-full rounded-lg px-2 py-2 text-xs border font-bold focus:outline-none ${
                    isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#070e17] border-[#1b2e49] text-white'
                  }`}
                >
                  <option value={1}>Mín: 1</option>
                  <option value={2}>Mín: 2 (Est.)</option>
                  <option value={3}>Mín: 3</option>
                  <option value={4}>Mín: 4</option>
                </select>
              </div>
              <div>
                <select
                  value={form.maxStacks ?? 6}
                  onChange={(e) => handleChange('maxStacks', Number(e.target.value))}
                  className={`w-full rounded-lg px-2 py-2 text-xs border font-bold focus:outline-none ${
                    isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#070e17] border-[#1b2e49] text-white'
                  }`}
                >
                  <option value={4}>Máx: 4</option>
                  <option value={6}>Máx: 6 (Rec.)</option>
                  <option value={8}>Máx: 8</option>
                  <option value={12}>Máx: 12</option>
                </select>
              </div>
            </div>
          </div>

          {/* Stack Error Threshold */}
          <div>
            <label className="block text-xs font-bold tracking-wider mb-1 opacity-80">
              <span className="uppercase">Umbral err_thr Stack</span> <span className="normal-case font-normal">(Repetibilidad %)</span>
            </label>
            <select
              value={form.stackErrorThreshold ?? 2.0}
              onChange={(e) => handleChange('stackErrorThreshold', Number(e.target.value))}
              className={`w-full rounded-lg px-3 py-2 text-xs border font-bold focus:outline-none ${
                isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#070e17] border-[#1b2e49] text-white'
              }`}
            >
              <option value={1.0}>1.0% (Exigente - Alta Precisión)</option>
              <option value={1.5}>1.5% (Minería Estándar)</option>
              <option value={2.0}>2.0% (Recomendado de Campo)</option>
              <option value={3.0}>3.0% (Terreno Ruidoso)</option>
            </select>
          </div>

          {/* IP Checkbox with Placer Guidance */}
          <div
            className={`sm:col-span-2 lg:col-span-4 flex items-start gap-3 p-3 rounded-lg border ${
              isSunlightMode ? 'bg-slate-50 border-slate-300' : 'bg-[#070e17] border-[#1b2e49]'
            }`}
          >
            <input
              type="checkbox"
              id="isIPCheck"
              checked={Boolean(form.isIP)}
              onChange={(e) => handleChange('isIP', e.target.checked)}
              className="w-5 h-5 mt-0.5 rounded text-purple-600 focus:ring-purple-500 cursor-pointer shrink-0"
            />
              <label htmlFor="isIPCheck" className="text-sm cursor-pointer select-none">
                <span className={`font-bold block ${isSunlightMode ? 'text-purple-900' : 'text-purple-300'}`}>
                  Activar Polarización Inducida en Dominio de Tiempo (TDIP)
                </span>
                <span className="opacity-85 block text-xs leading-tight mt-0.5">
                  Fundamental en sulfuros diseminados y vetas; omitir TDIP reduce el levantamiento cuando solo se requiere resistividad aparente DC.
                </span>
              </label>
            </div>
          </div>
        </fieldset>

        {/* §3.2 Viabilidad de señal en Tendido: ΔV_est = ρ · I / K_max */}
        <div
          className={`mt-4 p-4 rounded-xl border-2 font-mono ${
            isSignalLow
              ? isSunlightMode
                ? 'bg-rose-100 border-rose-800 text-rose-950'
                : 'bg-rose-950/40 border-rose-500 text-rose-200'
              : isSunlightMode
              ? 'bg-emerald-50 border-black text-black'
              : 'bg-[#08121f] border-[#1a3150] text-slate-100'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
            <div className="flex items-center gap-2">
              <Calculator className="w-5 h-5 shrink-0" />
              <span className="text-sm font-black uppercase tracking-tight">
                Viabilidad de Señal en Nivel Máximo (ΔV_est = ρ · I / K_max)
              </span>
            </div>
            <div className="flex items-center gap-2 text-sm">
              <label htmlFor="rhoEstInput" className="font-bold">
                ρ terreno (Ω·m):
              </label>
              <input
                id="rhoEstInput"
                type="number"
                min="0.5"
                max="20000"
                step="1"
                value={rhoEstOhmM}
                onChange={(e) => setRhoEstOhmM(Math.max(0.5, Number(e.target.value) || 20))}
                className={`w-24 min-h-[40px] px-2.5 py-1 rounded-lg border text-sm font-bold ${
                  isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#050b14] border-slate-600 text-white'
                }`}
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
            <div className={`p-2.5 rounded-lg border ${isSunlightMode ? 'bg-white border-black' : 'bg-black/30 border-slate-700'}`}>
              <span className="text-xs opacity-80 block">Factor Geométrico K_max ({aMaxMeters}&nbsp;m, n={nMaxVal})</span>
              <strong className="text-lg font-black">{kMaxMeters.toFixed(1)} m</strong>
            </div>
            <div className={`p-2.5 rounded-lg border ${isSunlightMode ? 'bg-white border-black' : 'bg-black/30 border-slate-700'}`}>
              <span className="text-xs opacity-80 block">Potencial Estimado ΔV_est @ {form.maxCurrent || 200} mA</span>
              <strong className={`text-lg font-black ${isSignalLow ? 'text-rose-700 dark:text-rose-300' : ''}`}>
                {deltaVEstMv.toFixed(3)} mV
              </strong>
            </div>
            <div className={`p-2.5 rounded-lg border flex items-center ${isSunlightMode ? 'bg-white border-black' : 'bg-black/30 border-slate-700'}`}>
              {isSignalLow ? (
                <span className="text-xs font-black text-rose-800 dark:text-rose-300">
                  &lt; 0.1 mV (bajo rango) — suba corriente (I ↑) o reduzca nivel (n ↓)
                </span>
              ) : (
                <span className="text-xs font-bold text-emerald-800 dark:text-emerald-300">
                  Señal viable ≥ 0.1 mV en el nivel n = {nMaxVal}
                </span>
              )}
            </div>
          </div>
        </div>

        {/* Physics Warning for Noise Rejection */}
        {form.isIP && (form.ipCycle || 2) < 1.2 && (
          <div className="mt-3 space-y-1.5 text-[11px] font-mono">
            <div className="p-2.5 rounded-lg border bg-amber-500/10 border-amber-400/40 text-amber-300 flex items-center gap-2">
              <Info className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                <strong>Rechazo de Red 50/60 Hz:</strong> Ciclo IP &lt; 1.2 s reduce la atenuación de interferencia de línea eléctrica (50/60 Hz). Se recomienda ≥ 2.0 s para polarización inducida minera.
              </span>
            </div>
          </div>
        )}

        {/* 4. Remote Electrode (B) Configuration for Pole-Dipole Array */}
        {isPoleArray && (
          <div
            className={`mt-4 p-4 rounded-xl border ${
              isSunlightMode ? 'bg-purple-50 border-black' : 'bg-[#120e24] border-purple-500/30'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3 border-b border-purple-500/30 pb-2">
              <div className="flex items-center gap-2">
                <Compass className="w-4 h-4 text-purple-400" />
                <h4 className="text-xs font-bold uppercase tracking-tight text-purple-400">
                  Electrodo Remoto de Corriente "B" (Infinito)
                </h4>
              </div>
              <span className="text-[10px] font-mono opacity-80">
                Condición de Infinito: Distancia recomendada ≥ 5× Longitud de Línea (≥ {minRemoteDistM}&nbsp;m)
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs font-mono">
              <div>
                <label className="block text-[11px] font-bold uppercase mb-1 opacity-80">
                  Distancia al Electrodo Remoto B (m)
                </label>
                <input
                  type="number"
                  min="500"
                  max="10000"
                  step="50"
                  value={form.remoteElectrodeB?.distanceM || 1800}
                  onChange={(e) =>
                    handleChange('remoteElectrodeB', {
                      ...form.remoteElectrodeB,
                      distanceM: Number(e.target.value),
                    })
                  }
                  className={`w-full rounded px-2.5 py-1.5 text-xs border font-bold ${
                    isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#080d16] border-[#1d2f4a] text-white'
                  }`}
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold uppercase mb-1 opacity-80">
                  Rumbo / Azimut del Cable Remoto (°)
                </label>
                <input
                  type="number"
                  min="0"
                  max="360"
                  value={form.remoteElectrodeB?.azimuthDeg || 90}
                  onChange={(e) =>
                    handleChange('remoteElectrodeB', {
                      ...form.remoteElectrodeB,
                      azimuthDeg: Number(e.target.value),
                    })
                  }
                  className={`w-full rounded px-2.5 py-1.5 text-xs border font-bold ${
                    isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#080d16] border-[#1d2f4a] text-white'
                  }`}
                />
                <span className="text-[9.5px] opacity-70 block mt-0.5">
                  Orientar perpendicular (90° ± 15°) al perfil para anular acoplamiento inductivo EM.
                </span>
              </div>

              <div>
                <label className="block text-[11px] font-bold uppercase mb-1 opacity-80">
                  Resistencia Puesta a Tierra B (Ω)
                </label>
                <input
                  type="number"
                  min="10"
                  max="5000"
                  value={form.remoteElectrodeB?.resistanceOhm || 320}
                  onChange={(e) =>
                    handleChange('remoteElectrodeB', {
                      ...form.remoteElectrodeB,
                      resistanceOhm: Number(e.target.value),
                    })
                  }
                  className={`w-full rounded px-2.5 py-1.5 text-xs border font-bold ${
                    isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#080d16] border-[#1d2f4a] text-white'
                  }`}
                />
                <span className="text-[9.5px] opacity-70 block mt-0.5">
                  Exigible &lt; 500 Ω (batería de estacas en paralelo con bentonita/agua salada).
                </span>
              </div>
            </div>

            {!isRemoteValid && (
              <div className="mt-2.5 text-[11px] text-rose-400 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Advertencia: Distancia de {form.remoteElectrodeB?.distanceM} m es inferior al umbral de infinito ({minRemoteDistM} m). Provocará &gt;5% de distorsión geométrica en el factor K.
                </span>
              </div>
            )}
          </div>
        )}

        {/* 5. Hardware Application & Read-Back Actions (gated by driver.capabilities) */}
        {(driverCaps?.applyHardwareSettings || driverCaps?.readback) ? (
          <div
            className={`mt-5 p-4 rounded-xl border ${
              isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#08101a] border-[#16273e]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 mb-3 border-b border-slate-700/30 pb-2.5">
              <div className="flex items-center gap-2">
                <Cpu className="w-4 h-4 text-emerald-400" />
                <h3 className="text-xs font-bold uppercase tracking-tight">
                  Sincronización de Parámetros de Hardware (JSONL §2.5)
                </h3>
              </div>
              <span className="text-[10px] font-mono opacity-70">
                Tx ≤ 84 W (420 V × 0.2 A) · Matriz de {form.electrodes === 24 ? '96' : '192'} relés · RX 1CH V+I
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {driverCaps?.applyHardwareSettings && (
                <div
                  className={`p-3 rounded-lg border flex flex-col justify-between ${
                    isSunlightMode ? 'bg-white border-slate-300' : 'bg-[#0b1422] border-[#1b2b41]'
                  }`}
                >
                  <div>
                    <span className="text-[10px] font-bold uppercase tracking-wider text-emerald-400 block mb-1">
                      Paso 1 · Registros de Hardware (Simulador)
                    </span>
                    <p className="text-[11px] opacity-80 leading-snug mb-3">
                      Configura stacks mín/máx, umbral err_thr, tiempos de integración, rechazo {form.mainsHz || 50} Hz y límite Tx (1–200 mA).
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleApplyHardware}
                    disabled={isApplyingHw || isLocked}
                    className={`w-full min-h-[48px] py-2.5 px-3 rounded-xl text-sm font-bold border transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                      isSunlightMode
                        ? 'bg-emerald-100 hover:bg-emerald-200 border-black text-emerald-950'
                        : 'bg-emerald-600/20 hover:bg-emerald-600/35 border-emerald-500/50 text-emerald-300'
                    }`}
                  >
                    <Sliders className={`w-4 h-4 ${isApplyingHw ? 'animate-spin' : ''}`} />
                    <span>{isApplyingHw ? 'Aplicando...' : 'Aplicar Parámetros de Hardware'}</span>
                  </button>
                </div>
              )}

              {driverCaps?.readback && (
                <div
                  className={`p-3 rounded-lg border flex flex-col justify-between ${
                    isSunlightMode ? 'bg-white border-slate-300' : 'bg-[#0b1422] border-[#1b2b41]'
                  }`}
                >
                  <div>
                    <span className="text-[10px] font-bold uppercase tracking-wider text-amber-400 block mb-1">
                      Paso 2 · Verificación Read-Back (Simulador)
                    </span>
                    <p className="text-[11px] opacity-80 leading-snug mb-3">
                      Consulta de vuelta los registros locales para confirmar sincronización antes del disparo.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleReadback}
                    disabled={isReadingBack}
                    className={`w-full min-h-[48px] py-2 px-3 rounded-lg text-xs font-bold border transition-colors flex items-center justify-center gap-1.5 cursor-pointer ${
                      isSunlightMode
                        ? 'bg-amber-100 hover:bg-amber-200 border-black text-amber-950'
                        : 'bg-amber-600/20 hover:bg-amber-600/35 border-amber-500/50 text-amber-300'
                    }`}
                  >
                    <RotateCw className={`w-3.5 h-3.5 ${isReadingBack ? 'animate-spin' : ''}`} />
                    <span>{isReadingBack ? 'Verificando...' : 'Verificar Memoria (Read-Back)'}</span>
                  </button>
                </div>
              )}
            </div>

            {hwStatusMsg && (
              <div className="mt-3 flex flex-col gap-1 text-xs font-mono font-bold">
                <span className="text-emerald-400">{hwStatusMsg}</span>
              </div>
            )}

            {readbackData && (
              <div className="mt-3 p-3 rounded-lg border bg-emerald-500/10 border-emerald-500/40 text-emerald-300 text-xs font-mono">
                <div className="flex items-center justify-between mb-1">
                  <span className="font-bold flex items-center gap-1.5">
                    <CheckCircle className="w-4 h-4 text-emerald-400" />
                    Handshake Confirmado con Consola ERT/IP (Firmware v{readbackData.firmware})
                  </span>
                  <span className="opacity-70 text-[10px]">{readbackData.timestamp}</span>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px] opacity-90 mt-2">
                  <div>Electrodos: <strong>N = {readbackData.activeElectrodesTotal}</strong></div>
                  <div>Arreglo: <strong>{String(readbackData.arrayType || '').toUpperCase()}</strong></div>
                  <div>Stacks: <strong>{readbackData.registers.minStacks}-{readbackData.registers.maxStacks} (err_thr &lt; {readbackData.registers.stackErrorThreshold}%)</strong></div>
                  <div>Modo: <strong>{readbackData.registers.isIP ? `TDIP (${readbackData.registers.ipCycle}s)` : `DC (${readbackData.registers.measureTime}s)`}</strong></div>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div
            className={`mt-5 p-4 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${
              isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#08101a] border-[#16273e]'
            }`}
          >
            <div className="text-xs font-mono">
              <strong className="uppercase block">Secuencia enviada directamente en START_SEQUENCE (spec rev 1.2)</strong>
              <span className="opacity-80">
                DRATE {getMainsDrateCode(form.mainsHz === 60 ? 60 : 50)} ({form.mainsHz || 50} Hz) · a_mult=[{(form.activeMultipliers || [1, 2, 3]).join(', ')}] · stacks {form.minStacks ?? 2}–{form.maxStacks ?? 6} (err_thr &lt; {form.stackErrorThreshold ?? 2.0}%)
              </span>
              {hwStatusMsg && <span className="block text-emerald-600 dark:text-emerald-400 font-bold mt-1">{hwStatusMsg}</span>}
            </div>
            <button
              type="button"
              onClick={handleSaveTendidoOnly}
              disabled={isSavingConfig || isLocked}
              className={`min-h-[48px] px-4 py-2 rounded-xl text-sm font-bold border flex items-center gap-2 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                isSunlightMode
                  ? 'bg-emerald-700 hover:bg-emerald-800 text-white border-black'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-400'
              }`}
            >
              <Save className="w-4 h-4" />
              <span>{isSavingConfig ? 'Guardando...' : 'Guardar Tendido'}</span>
            </button>
          </div>
        )}

        {/* 6. Live Physical Pre-calculation Strip */}
        {previewSummary && (
          <div
            className={`mt-5 p-4 rounded-xl border ${
              isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#08101a] border-[#16273e]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3 text-xs font-bold uppercase tracking-wider">
              <div className="flex items-center gap-2">
                <Calculator className="w-4 h-4 text-emerald-500" />
                <span>Pre-cálculo de Secuencia & Duración Física en Campo</span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setActiveTabSubView('preview')}
                  className={`px-2.5 py-1 rounded text-[10px] font-bold border transition-colors ${
                    activeTabSubView === 'preview'
                      ? 'bg-blue-600 text-white border-blue-500'
                      : 'bg-transparent border-slate-700 opacity-70 hover:opacity-100'
                  }`}
                >
                  Cobertura (X-Z)
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTabSubView('table')}
                  className={`px-2.5 py-1 rounded text-[10px] font-bold border transition-colors ${
                    activeTabSubView === 'table'
                      ? 'bg-blue-600 text-white border-blue-500'
                      : 'bg-transparent border-slate-700 opacity-70 hover:opacity-100'
                  }`}
                >
                  Tabla Edwards (a, n)
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTabSubView('doi')}
                  className={`px-2.5 py-1 rounded text-[10px] font-bold border transition-colors ${
                    activeTabSubView === 'doi'
                      ? 'bg-blue-600 text-white border-blue-500'
                      : 'bg-transparent border-slate-700 opacity-70 hover:opacity-100'
                  }`}
                >
                  Análisis DOI
                </button>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-7 gap-2.5 font-mono text-xs">
              <div
                className={`p-2.5 rounded border ${
                  isSunlightMode ? 'bg-white border-black' : 'bg-[#0d1829] border-[#1a2d48]'
                }`}
              >
                <span className="text-[10px] font-bold uppercase opacity-70 block">Puntos Totales</span>
                <span className="text-base font-bold text-cyan-600 dark:text-cyan-300">
                  {previewSummary.totalPoints}
                </span>
                <span className="text-[9px] opacity-70 block">Cuadripolos</span>
              </div>

              <div
                className={`p-2.5 rounded border ${
                  isSunlightMode ? 'bg-white border-black' : 'bg-[#0d1829] border-[#1a2d48]'
                }`}
                title="Número de disparos físicos con RX monocanal (1×V + 1×I)"
              >
                <span className="text-[10px] font-bold uppercase opacity-70 block">Disparos Físicos (1CH)</span>
                <span className="text-base font-bold text-amber-400">{physicalShots}</span>
                <span className="text-[9px] opacity-70 block">Secuencia JSONL</span>
              </div>

              <div
                className={`p-2.5 rounded border ${
                  isSunlightMode ? 'bg-white border-black' : 'bg-[#0d1829] border-[#1a2d48]'
                }`}
              >
                <span className="text-[10px] font-bold uppercase opacity-70 block">Longitud Línea</span>
                <span className="text-base font-bold">{previewSummary.lineLengthM}&nbsp;m</span>
                <span className="text-[9px] opacity-70 block">0 a {previewSummary.lineLengthM} m</span>
              </div>

              <div
                className={`p-2.5 rounded border ${
                  isSunlightMode ? 'bg-white border-black' : 'bg-[#0d1829] border-[#1a2d48]'
                }`}
              >
                <span className="text-[10px] font-bold uppercase opacity-70 block">Prof. Edwards (1977)</span>
                <span className="text-base font-bold text-emerald-600 dark:text-emerald-400">
                  ~{previewSummary.maxPseudoDepthM}&nbsp;m
                </span>
                <span className="text-[9px] opacity-70 block">Mediana teórica ze</span>
              </div>

              <div
                className={`p-2.5 rounded border ${
                  isSunlightMode ? 'bg-white border-black' : 'bg-[#0d1829] border-[#1a2d48]'
                }`}
              >
                <span className="text-[10px] font-bold uppercase opacity-70 block">Regla Práctica (15-25%)</span>
                <span className="text-xs font-bold text-cyan-400">
                  {previewSummary.practicalDepthRange}
                </span>
                <span className="text-[9px] opacity-70 block">L_arr={previewSummary.maxArraySpanM}&nbsp;m</span>
              </div>

              <div
                className={`p-2.5 rounded border ${
                  isSunlightMode ? 'bg-white border-black' : 'bg-[#0d1829] border-[#1a2d48]'
                }`}
              >
                <span className="text-[10px] font-bold uppercase opacity-70 block">Tiempo Estimado</span>
                <span className="text-base font-bold text-purple-400">
                  {previewSummary.estimatedMinutes}&nbsp;min
                </span>
                <span className="text-[9px] opacity-70 block">
                  {form.isIP ? 'Modo TDIP (4 pulsos)' : 'Modo DC Resistividad'}
                </span>
              </div>

              <div
                className={`p-2.5 rounded border ${
                  isSunlightMode ? 'bg-white border-black' : 'bg-[#0d1829] border-[#1a2d48]'
                }`}
              >
                <span className="text-[10px] font-bold uppercase opacity-70 block">Tamaño JSONL</span>
                <span className="text-base font-bold text-amber-500">~{previewSummary.estimatedSizeKb} KB</span>
                <span className="text-[9px] opacity-70 block">
                  {previewSummary.freeMb !== undefined ? `${previewSummary.freeMb.toFixed(0)} MB libres` : 'microSD §2.5'}
                </span>
              </div>
            </div>

            {/* Explanatory timing breakdown badge */}
            <div className="mt-3 p-2.5 rounded-lg border bg-[#060b13] border-[#132237] text-[11px] font-mono text-slate-300 flex flex-wrap items-center justify-between gap-2">
              <div>
                <span className="text-cyan-400 font-bold">Fórmula de Adquisición Real: </span>
                <span>{form.isIP ? previewSummary.ipFormula : previewSummary.dcFormula}</span>
              </div>
              <div className="text-[10px] opacity-70">
                {form.isIP
                  ? `(TDIP cuadriplica duración: 4 × ${form.ipCycle || 2}s ciclo cuadrado + conmutación)`
                  : `(DC resistividad estándar: ${form.measureTime || 1.2}s + 0.8s conmutación)`}
              </div>
            </div>

            {/* 7. Sub-views: Coverage Plot, Edwards Table, DOI Analysis, CMD Viewer */}
            {activeTabSubView === 'preview' && (
              <div className="mt-4 p-3 rounded-lg border bg-[#050a12] border-[#142337]">
                <div className="flex items-center justify-between mb-2 text-[11px]">
                  <span className="font-bold uppercase tracking-wider text-cyan-400">
                    Pseudosección Teórica de Cobertura ({previewSummary.totalPoints} Puntos Proyectados)
                  </span>
                  <span className="opacity-70 text-[10px]">
                    Eje X: 0 a {previewSummary.lineLengthM} m · Eje Z: 0 a -{previewSummary.maxPseudoDepthM} m
                  </span>
                </div>

                <div className="relative h-44 w-full bg-[#03060b] rounded border border-[#16273e] overflow-hidden flex items-end px-4 pb-4">
                  {/* Visual pseudosection points projection */}
                  <svg className="w-full h-full" viewBox={`0 0 ${previewSummary.lineLengthM} ${previewSummary.maxPseudoDepthM + 4}`}>
                    {/* Depth reference lines */}
                    {[5, 10, 20, 30].map((d) => {
                      if (d > previewSummary.maxPseudoDepthM + 2) return null;
                      return (
                        <g key={d}>
                          <line
                            x1="0"
                            y1={d}
                            x2={previewSummary.lineLengthM}
                            y2={d}
                            stroke="#1e324d"
                            strokeDasharray="4 4"
                            strokeWidth="0.5"
                          />
                          <text x="4" y={d - 1} fill="#547196" fontSize="3" fontFamily="monospace">
                            -{d} m
                          </text>
                        </g>
                      );
                    })}

                    {/* DOI Mask boundary line */}
                    <line
                      x1="0"
                      y1={previewSummary.maxPseudoDepthM}
                      x2={previewSummary.lineLengthM}
                      y2={previewSummary.maxPseudoDepthM}
                      stroke="#e11d48"
                      strokeDasharray="3 3"
                      strokeWidth="0.75"
                    />
                    <text
                      x={Math.max(10, previewSummary.lineLengthM - 2)}
                      y={previewSummary.maxPseudoDepthM - 1}
                      textAnchor="end"
                      fill="#f43f5e"
                      fontSize="3"
                      fontFamily="monospace"
                    >
                      Límite Edwards ze ~{previewSummary.maxPseudoDepthM}m
                    </text>

                    {/* Schematic points representation */}
                    {(previewSummary.levelsTable || []).map((row, rIdx) => {
                      const y = Math.min(row.zeEdwardsM, previewSummary.maxPseudoDepthM + 2);
                      const pointsInRow = Math.min(row.pointsCount, 30);
                      const stepX = (previewSummary.lineLengthM - row.maxArraySpanM) / Math.max(1, pointsInRow - 1);
                      const startX = row.maxArraySpanM / 2;

                      return (
                        <g key={`${row.aMultiplier}-${row.n}-${rIdx}`}>
                          {Array.from({ length: pointsInRow }).map((_, pIdx) => {
                            const x = startX + pIdx * stepX;
                            return (
                              <circle
                                key={pIdx}
                                cx={x}
                                cy={y}
                                r="0.75"
                                fill={
                                  row.aMultiplier === 1
                                    ? '#38bdf8'
                                    : row.aMultiplier === 2
                                    ? '#a855f7'
                                    : '#f59e0b'
                                }
                                opacity="0.85"
                              />
                            );
                          })}
                        </g>
                      );
                    })}
                  </svg>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-slate-400 mt-2 font-mono">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-[#38bdf8]" /> 1a ({form.spacing} m) Somero
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-[#a855f7]" /> 2a ({form.spacing * 2} m) Intermedio
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2 h-2 rounded-full bg-[#f59e0b]" /> 3a ({form.spacing * 3} m) Profundo
                    </span>
                  </div>
                  <span>Sensibilidad óptima concentrada hasta ~{previewSummary.maxPseudoDepthM} m</span>
                </div>
              </div>
            )}

            {activeTabSubView === 'table' && previewSummary.levelsTable && (
              <div className="mt-4 p-3 rounded-lg border bg-[#050a12] border-[#142337] overflow-x-auto max-h-72 overflow-y-auto">
                <div className="flex items-center justify-between mb-2 text-[11px] font-mono">
                  <span className="font-bold text-cyan-400">
                    Desglose de Secuencia Edwards (a, n, puntos, profundidad ze)
                  </span>
                  <span className="text-slate-400">Total: {previewSummary.totalPoints} cuadripolos</span>
                </div>
                <table className="w-full text-left font-mono text-[11px]">
                  <thead>
                    <tr className="border-b border-slate-700/60 text-slate-400 pb-1">
                      <th className="py-1 px-2">Múltiplo "a"</th>
                      <th className="py-1 px-2">a (m)</th>
                      <th className="py-1 px-2">Nivel (n)</th>
                      <th className="py-1 px-2">Cuadripolos</th>
                      <th className="py-1 px-2">Prof. Edwards ze (m)</th>
                      <th className="py-1 px-2">Apertura L (m)</th>
                      <th className="py-1 px-2 text-right">Dipolos Tx C1-C2</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800">
                    {previewSummary.levelsTable.map((lvl) => (
                      <tr key={`${lvl.aMultiplier}-${lvl.n}`} className="hover:bg-slate-800/40">
                        <td className="py-1.5 px-2 font-bold text-cyan-400">{lvl.aMultiplier}a</td>
                        <td className="py-1.5 px-2">{lvl.aMeters} m</td>
                        <td className="py-1.5 px-2">n = {lvl.n}</td>
                        <td className="py-1.5 px-2 font-bold">{lvl.pointsCount}</td>
                        <td className="py-1.5 px-2 text-emerald-400 font-bold">{lvl.zeEdwardsM} m</td>
                        <td className="py-1.5 px-2">{lvl.maxArraySpanM} m</td>
                        <td className="py-1.5 px-2 text-right text-amber-400 font-bold">
                          {lvl.distinctTxDipoles}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {activeTabSubView === 'doi' && (
              <div className="mt-4 p-4 rounded-lg border bg-[#050a12] border-[#142337] font-mono text-xs space-y-3">
                <div className="flex items-center gap-2 text-cyan-400 font-bold">
                  <TrendingUp className="w-4 h-4" />
                  <span>Análisis de Profundidad de Investigación (DOI & Edwards 1977)</span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px] text-slate-300">
                  <div className="p-3 rounded border border-slate-800 bg-[#070e18]">
                    <span className="font-bold text-emerald-400 block mb-1">
                      1. Profundidad Mediana Edwards (1977)
                    </span>
                    <p className="opacity-80 leading-relaxed">
                      Para el arreglo <strong>{form.arrayType.toUpperCase()}</strong> con nMax={form.nMax || 8} y múltiplos [{(form.activeMultipliers || [1,2,3]).join(', ')}], la profundidad mediana teórica alcanza <strong>ze ≈ {previewSummary.maxPseudoDepthM} m</strong>. El 50% de la densidad de corriente y señal potencial se concentra por encima de esta cota.
                    </p>
                  </div>
                  <div className="p-3 rounded border border-slate-800 bg-[#070e18]">
                    <span className="font-bold text-amber-400 block mb-1">
                      2. Criterio Empírico de Apertura (15% - 25% L_arr)
                    </span>
                    <p className="opacity-80 leading-relaxed">
                      Con una apertura máxima de matriz de {previewSummary.maxArraySpanM} m sobre una línea total de {previewSummary.lineLengthM} m, la penetración práctica recomendada oscila entre <strong>{previewSummary.practicalDepthRange}</strong>.
                    </p>
                  </div>
                </div>
                <div className="p-2.5 rounded bg-blue-950/30 border border-blue-500/30 text-[11px] text-blue-200">
                  <strong>Alcance de Exploración:</strong> La profundidad objetivo para estructuras tabulares, vetas o contactos estratigráficos ({previewSummary.practicalDepthRange}) queda cubierta con el tendido actual ({previewSummary.lineLengthM} m).
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
