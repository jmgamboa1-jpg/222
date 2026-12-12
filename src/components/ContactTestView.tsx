import React, { useState } from 'react';
import {
  Activity,
  ShieldCheck,
  AlertTriangle,
  Gauge,
  Zap,
  RefreshCw,
  Waves,
  CheckCircle2,
  X,
} from 'lucide-react';
import { computeDynamicContactThresholds } from '../utils/ert-math';
import { apiFetch } from '../utils/api-client';
import type { DriverCapabilities } from '../hw/driver';

export interface ContactTestSummary {
  totalElectrodes: number;
  medianKohm: number;
  maxKohm: number;
  medianLoopKohm?: number;
  worstLoopKohm?: number;
  effectiveVbusV?: number;
  iSetMa?: number;
  rMaxKohm?: number;
  okKohm?: number;
  acceptableKohm?: number;
  loopLimitKohm?: number;
  perElecOkKohm?: number;
  perElecAcceptableKohm?: number;
  optimalCount: number;
  acceptableCount: number;
  criticalCount: number;
  maxCurrentEstimMa?: number;
  badElectrodes: { electrode: number; resistanceKohm: number }[];
  badLoops?: { c1: number; c2: number; loopKohm: number }[];
  values: number[];
  retestedElectrodes?: number[];
}

interface ContactTestViewProps {
  isConnected: boolean;
  contactSummary: ContactTestSummary | null;
  onRunContactTest: () => Promise<void>;
  onUpdateContactSummary?: (summary: ContactTestSummary) => void;
  onGoToSurvey?: () => void;
  isLoadingContact: boolean;
  isSunlightMode: boolean;
  driverCapabilities?: Partial<DriverCapabilities>;
  iSetMa?: number;
  vbusV?: number;
}

export const ContactTestView: React.FC<ContactTestViewProps> = ({
  isConnected,
  contactSummary,
  onRunContactTest,
  onUpdateContactSummary,
  onGoToSurvey,
  isLoadingContact,
  isSunlightMode,
  driverCapabilities,
  iSetMa = 200,
  vbusV = 420,
}) => {
  const [selectedElectrodes, setSelectedElectrodes] = useState<number[]>([]);
  const [isRetesting, setIsRetesting] = useState(false);
  const [isSkipping, setIsSkipping] = useState(false);

  // Diagnostic states (shown only when driver supports them)
  const [ipTestResult, setIpTestResult] = useState<any | null>(null);
  const [spTestResult, setSpTestResult] = useState<any | null>(null);
  const [diagnosticLoading, setDiagnosticLoading] = useState<string | null>(null);

  // View toggle: 'bars' | 'heatmap'
  const [displayStyle, setDisplayStyle] = useState<'bars' | 'heatmap'>('bars');

  const dynFallback = computeDynamicContactThresholds(vbusV > 0 ? vbusV : 420, iSetMa);
  const activeVbus = contactSummary?.effectiveVbusV ?? dynFallback.effectiveVbusV;
  const activeISet = contactSummary?.iSetMa ?? dynFallback.iSetMa;
  const rMaxKohm = contactSummary?.rMaxKohm ?? dynFallback.rMaxKohm;
  const loopOkKohm = contactSummary?.okKohm ?? dynFallback.okKohm;
  const loopAcceptableKohm = contactSummary?.acceptableKohm ?? dynFallback.acceptableKohm;
  const perElecOkKohm = contactSummary?.perElecOkKohm ?? Number((loopOkKohm / 2).toFixed(2));
  const perElecAcceptableKohm = contactSummary?.perElecAcceptableKohm ?? Number((loopAcceptableKohm / 2).toFixed(2));

  const allowFixCritical = driverCapabilities?.fixCritical ?? true;
  const allowIpTest = driverCapabilities?.ipTest ?? true;
  const allowSpTest = driverCapabilities?.spTest ?? true;

  const toggleSelectElectrode = (elNum: number) => {
    setSelectedElectrodes((prev) =>
      prev.includes(elNum) ? prev.filter((e) => e !== elNum) : [...prev, elNum]
    );
  };

  const selectCriticalElectrodes = () => {
    if (!contactSummary) return;
    const critical = contactSummary.values
      .map((val, idx) => ({ el: idx + 1, val }))
      .filter((item) => item.val > perElecAcceptableKohm)
      .map((item) => item.el);
    setSelectedElectrodes(critical);
  };

  const selectAllElectrodes = () => {
    if (!contactSummary) return;
    const all = Array.from({ length: contactSummary.totalElectrodes }, (_, i) => i + 1);
    setSelectedElectrodes(all);
  };

  const clearSelection = () => {
    setSelectedElectrodes([]);
  };

  const handleRetestSelected = async () => {
    if (selectedElectrodes.length === 0) return;
    setIsRetesting(true);
    try {
      const res = await apiFetch('/api/instrument/contact-test/retest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ electrodes: selectedElectrodes }),
      });
      const data = await res.json();
      if (data.status === 'ok') {
        setSelectedElectrodes([]);
        if (data.summary) {
          onUpdateContactSummary?.(data.summary);
        }
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsRetesting(false);
    }
  };

  const handleFixAllCritical = async () => {
    setIsRetesting(true);
    try {
      const res = await apiFetch('/api/instrument/contact-test/fix-critical', {
        method: 'POST',
      });
      const data = await res.json();
      if (data.status === 'ok' && data.summary) {
        setSelectedElectrodes([]);
        onUpdateContactSummary?.(data.summary);
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsRetesting(false);
    }
  };

  const handleSkipElectrode = async (elNum: number) => {
    setIsSkipping(true);
    try {
      const res = await apiFetch('/api/instrument/skip-electrode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ electrode: elNum }),
      });
      const data = await res.json();
      if (data.status === 'ok') {
        setSelectedElectrodes((prev) => prev.filter((e) => e !== elNum));
        if (contactSummary) {
          const updatedBad = contactSummary.badElectrodes.filter((e) => e.electrode !== elNum);
          const updatedBadLoops = (contactSummary.badLoops || []).filter(
            (l) => l.c1 !== elNum && l.c2 !== elNum
          );
          const updatedSummary: ContactTestSummary = {
            ...contactSummary,
            badElectrodes: updatedBad,
            badLoops: updatedBadLoops,
            criticalCount: updatedBad.length,
          };
          onUpdateContactSummary?.(updatedSummary);
        }
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsSkipping(false);
    }
  };

  const runIPTest = async () => {
    try {
      setDiagnosticLoading('ip');
      const res = await apiFetch('/api/instrument/ip-test', { method: 'POST' });
      const data = await res.json();
      setIpTestResult(data);
    } catch (e) {
      console.error(e);
    } finally {
      setDiagnosticLoading(null);
    }
  };

  const runSPTest = async () => {
    try {
      setDiagnosticLoading('sp');
      const res = await apiFetch('/api/instrument/sp-test', { method: 'POST' });
      const data = await res.json();
      setSpTestResult(data);
    } catch (e) {
      console.error(e);
    } finally {
      setDiagnosticLoading(null);
    }
  };

  // Max injectable current through a symmetric pair (2 * rElec) at active V_bus and 84 W ceiling
  const calculateEstimatedCurrentMa = (rKohm: number): number => {
    const loopOhm = Math.max(20, 2 * rKohm * 1000);
    const currentFromV = (activeVbus / loopOhm) * 1000;
    const currentFromP = Math.sqrt(84 / loopOhm) * 1000;
    return Math.max(1, Math.min(200, Math.round(Math.min(currentFromV, currentFromP))));
  };

  const getBarColor = (val: number) => {
    if (val <= perElecOkKohm) return isSunlightMode ? 'bg-emerald-600' : 'bg-emerald-500';
    if (val <= perElecAcceptableKohm) return isSunlightMode ? 'bg-yellow-500' : 'bg-amber-400';
    return isSunlightMode ? 'bg-rose-600' : 'bg-rose-500 animate-pulse';
  };

  const getHeatmapBg = (val: number) => {
    if (val <= perElecOkKohm) {
      return isSunlightMode ? 'bg-emerald-100 text-emerald-950 border-emerald-400' : 'bg-emerald-950/60 text-emerald-300 border-emerald-800/60';
    }
    if (val <= perElecAcceptableKohm) {
      return isSunlightMode ? 'bg-amber-100 text-amber-950 border-amber-400' : 'bg-amber-950/60 text-amber-300 border-amber-700/60';
    }
    return isSunlightMode ? 'bg-rose-200 text-rose-950 border-rose-500 ring-1 ring-rose-500' : 'bg-rose-950/80 text-rose-300 border-rose-500 ring-1 ring-rose-500';
  };

  const chartScaleMax = Math.max(12, Math.ceil(perElecAcceptableKohm * 1.4));
  const badLoopsCount = contactSummary?.badLoops?.length ?? 0;

  return (
    <div className="space-y-4 font-mono text-sm">
      {/* 1. Header & Contact Test Execution */}
      <div
        className={`rounded-xl border p-4 sm:p-5 shadow-xl transition-colors ${
          isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0b1320] border-[#1e2e46] text-white'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="max-w-2xl">
            <div className="flex items-center gap-2">
              <Activity className={`w-5 h-5 shrink-0 ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`} />
              <h2 className={`text-sm sm:text-base font-bold uppercase tracking-tight ${isSunlightMode ? 'text-emerald-900' : 'text-emerald-400'}`}>
                Prueba Dinámica de Lazo C1–C2 y Contacto (ERT/IP)
              </h2>
            </div>
            <p
              className={`text-sm mt-1.5 leading-relaxed ${
                isSunlightMode ? 'text-slate-900' : 'text-[#8ca3c3]'
              }`}
            >
              Límite físico calculado sobre el lazo completo <strong>C1 + C2</strong> para{' '}
              <strong>I_set = {activeISet} mA @ V_bus = {activeVbus} V</strong> (R_max = {rMaxKohm} kΩ):{' '}
              <strong>OK ≤ {loopOkKohm} kΩ</strong> (0.5·R_max) y <strong>Aceptable ≤ {loopAcceptableKohm} kΩ</strong> (0.8·R_max · ~{perElecAcceptableKohm} kΩ/pica).
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onRunContactTest}
              disabled={!isConnected || isLoadingContact}
              className={`min-h-[48px] flex items-center gap-2 px-5 py-2.5 rounded-xl text-sm font-bold transition-all shadow-lg cursor-pointer ${
                !isConnected
                  ? 'bg-slate-800 text-slate-400 cursor-not-allowed border border-slate-700'
                  : isLoadingContact
                  ? 'bg-amber-600 text-white animate-pulse'
                  : isSunlightMode
                  ? 'bg-black hover:bg-slate-800 text-white shadow-xl'
                  : 'bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-950/50'
              }`}
            >
              <Gauge className="w-4 h-4" />
              <span>
                {isLoadingContact
                  ? 'Midiendo electrodos en terreno...'
                  : !isConnected
                  ? 'Equipo Desconectado'
                  : 'Ejecutar ELECTRODE_TEST'}
              </span>
            </button>
          </div>
        </div>

        {/* Contact Test Dynamic Statistics Cards */}
        {contactSummary && (
          <div
            className={`mt-4 pt-4 border-t grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2.5 ${
              isSunlightMode ? 'border-black' : 'border-[#18283e]'
            }`}
          >
            <div
              className={`p-2.5 rounded-lg border ${
                isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#0e1929] border-[#1a2d48]'
              }`}
            >
              <span className="text-[10px] font-bold block opacity-70">Mediana Lazo C1–C2</span>
              <span className={`text-lg sm:text-xl font-bold font-mono ${isSunlightMode ? 'text-sky-900' : 'text-cyan-400'}`}>
                {contactSummary.medianLoopKohm ?? (contactSummary.medianKohm * 2).toFixed(2)}&nbsp;kΩ
              </span>
              <span className="text-[9px] opacity-65 block mt-0.5">
                Pica med: {contactSummary.medianKohm} kΩ
              </span>
            </div>

            <div
              className={`p-2.5 rounded-lg border ${
                isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#0e1929] border-[#1a2d48]'
              }`}
            >
              <span className="text-[10px] font-bold block opacity-70">Peor Lazo Adyacente</span>
              <span
                className={`text-lg sm:text-xl font-bold font-mono ${
                  (contactSummary.worstLoopKohm ?? contactSummary.maxKohm * 2) > loopAcceptableKohm
                    ? 'text-rose-500'
                    : isSunlightMode
                    ? 'text-amber-800'
                    : 'text-amber-400'
                }`}
              >
                {contactSummary.worstLoopKohm ?? (contactSummary.maxKohm * 2).toFixed(2)}&nbsp;kΩ
              </span>
              <span className="text-[9px] opacity-65 block mt-0.5">
                I max est: ~{contactSummary.maxCurrentEstimMa ?? calculateEstimatedCurrentMa(contactSummary.maxKohm)} mA
              </span>
            </div>

            <div
              className={`p-2.5 rounded-lg border ${
                isSunlightMode ? 'bg-emerald-50 border-emerald-800' : 'bg-[#0e1929] border-emerald-900/50'
              }`}
            >
              <span className={`text-[10px] font-bold block ${isSunlightMode ? 'text-emerald-900' : 'text-emerald-400'}`}>
                OK ≤ {perElecOkKohm} kΩ/pica
              </span>
              <span className={`text-lg sm:text-xl font-bold font-mono ${isSunlightMode ? 'text-emerald-950' : 'text-emerald-300'}`}>
                {contactSummary.optimalCount}
                <span className="text-xs font-normal opacity-80 ml-1">
                  ({Math.round((contactSummary.optimalCount / contactSummary.totalElectrodes) * 100)}%)
                </span>
              </span>
              <span className="text-[9px] opacity-75 block mt-0.5">
                Lazo ≤ {loopOkKohm} kΩ (0.5·R_max)
              </span>
            </div>

            <div
              className={`p-2.5 rounded-lg border ${
                isSunlightMode ? 'bg-yellow-50 border-yellow-800' : 'bg-[#0e1929] border-amber-900/50'
              }`}
            >
              <span className={`text-[10px] font-bold block ${isSunlightMode ? 'text-amber-900' : 'text-amber-300'}`}>
                Aceptable ≤ {perElecAcceptableKohm} kΩ
              </span>
              <span className={`text-lg sm:text-xl font-bold font-mono ${isSunlightMode ? 'text-amber-950' : 'text-amber-300'}`}>
                {contactSummary.acceptableCount}
              </span>
              <span className="text-[9px] opacity-70 block mt-0.5">
                Lazo ≤ {loopAcceptableKohm} kΩ (0.8·R_max)
              </span>
            </div>

            <div
              className={`p-2.5 rounded-lg border ${
                isSunlightMode ? 'bg-red-50 border-red-800' : 'bg-[#0e1929] border-rose-900/50'
              }`}
            >
              <span className={`text-[10px] font-bold block ${isSunlightMode ? 'text-rose-900' : 'text-rose-400'}`}>
                Crítico &gt; {perElecAcceptableKohm} kΩ
              </span>
              <span className={`text-lg sm:text-xl font-bold font-mono ${isSunlightMode ? 'text-rose-950' : 'text-rose-300'}`}>
                {contactSummary.criticalCount}
              </span>
              <span className="text-[9px] opacity-75 block mt-0.5">
                {badLoopsCount} lazos C1–C2 saturarían Tx
              </span>
            </div>
          </div>
        )}

        {/* Technical Notice on Compliance Voltage and Dynamic R_max */}
        <div className={`mt-3 p-2.5 rounded-lg border text-[10.5px] leading-relaxed ${isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-black/40 border-slate-800 text-slate-300'}`}>
          <strong className={isSunlightMode ? 'text-sky-900' : 'text-cyan-300'}>Criterio Dinámico R_max = V_bus / I_set:</strong>{' '}
          A {activeVbus} V y {activeISet} mA, la resistencia máxima total del lazo C1–C2 antes de saturar es{' '}
          <strong>{rMaxKohm} kΩ</strong>. Para conservar ≥ 20% de margen de regulación y evitar{' '}
          <code>E_SAT_CURRENT</code>, el lazo C1+C2 debe mantenerse ≤ <strong>{loopAcceptableKohm} kΩ</strong> (0.8·R_max).
        </div>
      </div>

      {/* 2. Visual Per-Electrode Bar Chart & Heatmap Grid with Dynamic Threshold Lines */}
      {contactSummary && contactSummary.values.length > 0 && (
        <div
          className={`rounded-xl border p-4 sm:p-5 shadow-xl transition-colors ${
            isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0b1320] border-[#1e2e46] text-white'
          }`}
        >
          {/* Controls & Actions Strip */}
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3 pb-2 border-b border-slate-700/50">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold uppercase tracking-wider">
                Perfil de Electrodos (1 a {contactSummary.totalElectrodes})
              </span>
              <div className="flex rounded border border-slate-700 p-0.5 text-[9px]">
                <button
                  onClick={() => setDisplayStyle('bars')}
                  className={`px-2 py-0.5 rounded font-bold cursor-pointer transition-all ${
                    displayStyle === 'bars' ? 'bg-cyan-600 text-white' : 'opacity-70 hover:opacity-100'
                  }`}
                >
                  Barras
                </button>
                <button
                  onClick={() => setDisplayStyle('heatmap')}
                  className={`px-2 py-0.5 rounded font-bold cursor-pointer transition-all ${
                    displayStyle === 'heatmap' ? 'bg-cyan-600 text-white' : 'opacity-70 hover:opacity-100'
                  }`}
                >
                  Matriz
                </button>
              </div>
            </div>

            {/* Selection & Re-test Actions */}
            <div className="flex flex-wrap items-center gap-2 text-[10px]">
              {allowFixCritical && contactSummary.badElectrodes.length > 0 && (
                <button
                  onClick={handleFixAllCritical}
                  disabled={isRetesting}
                  className="px-2.5 py-1 rounded border border-emerald-400 bg-emerald-600/30 hover:bg-emerald-600/50 text-emerald-200 font-bold cursor-pointer flex items-center gap-1 shadow-sm"
                  title="Simula humectación/salmuera de las picas críticas en SimDriver"
                >
                  <Zap className="w-3 h-3 text-emerald-400" />
                  <span>💧 Corregir Críticos Sim ({contactSummary.badElectrodes.length})</span>
                </button>
              )}
              <button
                onClick={selectCriticalElectrodes}
                className="px-2 py-1 rounded border border-rose-500/50 bg-rose-500/10 text-rose-400 hover:bg-rose-500/20 font-bold cursor-pointer"
              >
                Marcar Críticos (&gt; {perElecAcceptableKohm} kΩ)
              </button>
              <button
                onClick={selectAllElectrodes}
                className="px-2 py-1 rounded border border-slate-700 hover:border-slate-500 opacity-80 hover:opacity-100 cursor-pointer"
              >
                Todos
              </button>
              {selectedElectrodes.length > 0 && (
                <>
                  <button
                    onClick={clearSelection}
                    className="px-2 py-1 rounded border border-slate-700 hover:border-slate-500 opacity-70 hover:opacity-100 cursor-pointer"
                  >
                    Limpiar ({selectedElectrodes.length})
                  </button>
                  {allowFixCritical && (
                    <button
                      onClick={handleRetestSelected}
                      disabled={isRetesting}
                      className="px-3 py-1 rounded font-bold bg-amber-500 text-black hover:bg-amber-400 border border-amber-300 shadow-md cursor-pointer flex items-center gap-1 animate-pulse"
                    >
                      <RefreshCw className={`w-3 h-3 ${isRetesting ? 'animate-spin' : ''}`} />
                      <span>Re-medir Sim ({selectedElectrodes.length})</span>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Bar Chart Visualization with Dynamic Threshold Guidelines */}
          {displayStyle === 'bars' && (
            <div className="relative">
              <div
                className={`h-52 sm:h-56 rounded-lg p-2 sm:p-3 pt-6 flex items-end gap-[2px] sm:gap-1 overflow-hidden border relative ${
                  isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#070d16] border-[#152338]'
                }`}
              >
                {/* Dynamic Acceptable Limit Line */}
                <div
                  style={{ bottom: `${Math.min(95, (perElecAcceptableKohm / chartScaleMax) * 100)}%` }}
                  className="absolute left-0 right-0 border-b border-rose-500/80 pointer-events-none z-10 flex items-center justify-between px-2"
                >
                  <span className="text-[8px] font-bold text-rose-400 bg-black/75 px-1 rounded">
                    0.8·R_max/2 = {perElecAcceptableKohm} kΩ (Lazo {loopAcceptableKohm} kΩ)
                  </span>
                  <span className="text-[8px] font-bold text-rose-400 bg-black/75 px-1 rounded">
                    {perElecAcceptableKohm} kΩ
                  </span>
                </div>

                {/* Dynamic Optimal Limit Line */}
                <div
                  style={{ bottom: `${Math.min(90, (perElecOkKohm / chartScaleMax) * 100)}%` }}
                  className="absolute left-0 right-0 border-b border-emerald-500/80 pointer-events-none z-10 flex items-center justify-between px-2"
                >
                  <span className="text-[8px] font-bold text-emerald-400 bg-black/75 px-1 rounded">
                    0.5·R_max/2 = {perElecOkKohm} kΩ (Óptimo @ {activeISet} mA)
                  </span>
                  <span className="text-[8px] font-bold text-emerald-400 bg-black/75 px-1 rounded">
                    {perElecOkKohm} kΩ
                  </span>
                </div>

                {/* Bars */}
                {contactSummary.values.map((val, idx) => {
                  const elNum = idx + 1;
                  const isSelected = selectedElectrodes.includes(elNum);
                  const heightPct = Math.min(96, Math.max(8, (val / chartScaleMax) * 100));
                  const estCurrent = calculateEstimatedCurrentMa(val);

                  return (
                    <div
                      key={elNum}
                      onClick={() => toggleSelectElectrode(elNum)}
                      className={`flex-1 min-w-[3px] max-w-[22px] flex flex-col items-center group relative h-full justify-end cursor-pointer transition-all ${
                        isSelected ? 'ring-2 ring-cyan-400 rounded-t' : ''
                      }`}
                    >
                      <div
                        className={`absolute -top-12 opacity-0 group-hover:opacity-100 transition-opacity text-[9px] px-2 py-1 rounded pointer-events-none whitespace-nowrap z-30 font-mono font-bold shadow-xl border ${
                          isSunlightMode
                            ? 'bg-black text-white border-black'
                            : 'bg-[#0f1728] border-cyan-500/40 text-white'
                        }`}
                      >
                        <div>Electrodo #{elNum}: {val}&nbsp;kΩ</div>
                        <div className="text-[8px] text-cyan-300 font-normal">
                          I max par simétrico: ~{estCurrent}&nbsp;mA
                        </div>
                      </div>

                      <div
                        style={{ height: `${heightPct}%` }}
                        className={`w-full rounded-t transition-all border ${
                          isSelected ? 'border-cyan-300' : 'border-black/30'
                        } ${getBarColor(val)}`}
                      />

                      {(elNum === 1 || elNum === contactSummary.totalElectrodes || elNum % 5 === 0) && (
                        <span
                          className={`text-[8.5px] font-mono mt-1 font-bold ${
                            isSunlightMode ? 'text-black' : 'text-[#7189a8]'
                          }`}
                        >
                          {elNum}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Legend & Instructions */}
              <div className="mt-2 flex flex-wrap items-center justify-between text-[9px] opacity-80">
                <span>Haz clic en cualquier electrodo para seleccionarlo (omisión de pica dañada o re-medición).</span>
                <div className="flex items-center gap-3">
                  <span className="flex items-center gap-1 text-emerald-500 font-bold">
                    <span className="w-2 h-2 rounded bg-emerald-500 inline-block" />
                    ≤ {perElecOkKohm} kΩ (OK)
                  </span>
                  <span className="flex items-center gap-1 text-amber-500 font-bold">
                    <span className="w-2 h-2 rounded bg-amber-400 inline-block" />
                    ≤ {perElecAcceptableKohm} kΩ (Aceptable)
                  </span>
                  <span className="flex items-center gap-1 text-rose-500 font-bold">
                    <span className="w-2 h-2 rounded bg-rose-500 inline-block" />
                    &gt; {perElecAcceptableKohm} kΩ (Crítico)
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* Heatmap Grid Visualization */}
          {displayStyle === 'heatmap' && (
            <div className="space-y-2">
              <div
                className={`grid grid-cols-4 sm:grid-cols-7 md:grid-cols-14 gap-1.5 p-2 rounded-lg font-mono text-xs border max-h-64 overflow-y-auto ${
                  isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#070d16] border-[#152338]'
                }`}
              >
                {contactSummary.values.map((val, idx) => {
                  const elNum = idx + 1;
                  const isSelected = selectedElectrodes.includes(elNum);
                  return (
                    <div
                      key={elNum}
                      onClick={() => toggleSelectElectrode(elNum)}
                      className={`p-1.5 rounded text-center border cursor-pointer transition-all ${getHeatmapBg(
                        val
                      )} ${isSelected ? 'ring-2 ring-cyan-400 font-black' : ''}`}
                    >
                      <div className="flex items-center justify-between text-[8px] opacity-70 mb-0.5">
                        <span>#{elNum}</span>
                        {isSelected && <span className="text-cyan-400 font-bold">✓</span>}
                      </div>
                      <div className="font-bold text-[10px]">{val}&nbsp;k</div>
                      <div className="text-[7.5px] opacity-75">~{calculateEstimatedCurrentMa(val)}&nbsp;mA</div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Warning for Critical Electrodes / Loops */}
          {contactSummary && (contactSummary.badElectrodes.length > 0 || badLoopsCount > 0) ? (
            <div
              className={`mt-3 p-3 rounded-xl border flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs ${
                isSunlightMode
                  ? 'bg-amber-100 border-black text-black'
                  : 'bg-amber-950/40 border-amber-600/50 text-amber-200'
              }`}
            >
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                <div className="text-[11px] leading-relaxed">
                  <strong>
                    Instrucción de Terreno ({contactSummary.badElectrodes.length} picas &gt; {perElecAcceptableKohm} kΩ ·{' '}
                    {badLoopsCount} lazos C1–C2 &gt; {loopAcceptableKohm} kΩ):
                  </strong>{' '}
                  Para operar a {activeISet} mA sin saturar {activeVbus} V (<code>E_SAT_CURRENT</code>), humecte con salmuera o recalque:{' '}
                  <span className="font-bold underline">
                    {contactSummary.badElectrodes.map((e) => `#${e.electrode} (${e.resistanceKohm} kΩ)`).join(', ')}
                  </span>.
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0 self-end sm:self-center">
                {selectedElectrodes.length === 1 && (
                  <button
                    onClick={() => handleSkipElectrode(selectedElectrodes[0])}
                    disabled={isSkipping}
                    className="px-3 py-2 rounded-lg font-bold text-xs bg-rose-950/70 hover:bg-rose-900 text-rose-200 border border-rose-500/50 cursor-pointer flex items-center gap-1"
                    title="Excluye esta pica rota o inaccesible y regenera la secuencia"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>{isSkipping ? 'Omitiendo...' : `Omitir Pica #${selectedElectrodes[0]}`}</span>
                  </button>
                )}
                {allowFixCritical && (
                  <button
                    onClick={handleFixAllCritical}
                    disabled={isRetesting}
                    className="px-3.5 py-2 rounded-lg font-bold text-xs bg-gradient-to-r from-amber-500 to-yellow-500 hover:from-amber-400 hover:to-yellow-400 text-black border border-amber-300 shadow-md cursor-pointer flex items-center gap-1.5"
                  >
                    <Zap className="w-3.5 h-3.5 fill-current" />
                    <span>{isRetesting ? 'Humectando...' : '💧 Humectar Sim y Desbloquear'}</span>
                  </button>
                )}
              </div>
            </div>
          ) : (
            contactSummary && contactSummary.values.length > 0 && (
              <div
                className={`mt-3 p-3.5 rounded-xl border flex flex-wrap items-center justify-between gap-3 shadow-lg ${
                  isSunlightMode
                    ? 'bg-emerald-100 border-black text-black'
                    : 'bg-emerald-950/40 border-emerald-500/60 text-emerald-200'
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <CheckCircle2 className="w-5 h-5 text-emerald-500 shrink-0" />
                  <div>
                    <div className="font-bold text-xs sm:text-sm flex items-center gap-1.5">
                      <span>✓ CONTROL DE LAZO C1–C2 APROBADO</span>
                      <span className="px-1.5 py-0.2 rounded text-[10px] bg-emerald-500/20 border border-emerald-400/40 font-mono">
                        ≤ {loopAcceptableKohm} kΩ
                      </span>
                    </div>
                    <div className="text-[10.5px] opacity-90 font-mono mt-0.5">
                      Peor lazo: {contactSummary.worstLoopKohm ?? (contactSummary.maxKohm * 2).toFixed(2)} kΩ ≤ 0.8·R_max ({loopAcceptableKohm} kΩ para {activeISet} mA @ {activeVbus} V).
                    </div>
                  </div>
                </div>
                {onGoToSurvey && (
                  <button
                    onClick={onGoToSurvey}
                    className="px-4 py-2 rounded-lg font-bold text-xs bg-emerald-600 hover:bg-emerald-500 text-white border border-emerald-400 shadow-md flex items-center gap-1.5 cursor-pointer"
                  >
                    <Zap className="w-3.5 h-3.5 fill-current text-amber-300" />
                    <span>Ir a Adquisición</span>
                  </button>
                )}
              </div>
            )
          )}
        </div>
      )}

      {/* 2.5 Contact Improvement Guide & Field Recipes */}
      <div
        className={`rounded-xl border p-4 sm:p-5 shadow-xl transition-colors ${
          isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0b1320] border-[#1e2e46] text-white'
        }`}
      >
        <div className="flex items-center justify-between mb-3 border-b border-slate-700/50 pb-2">
          <div className="flex items-center gap-2">
            <span className="text-amber-500 font-bold text-sm">💡</span>
            <h3 className={`text-xs sm:text-sm font-bold uppercase tracking-wider ${isSunlightMode ? 'text-amber-900' : 'text-amber-300'}`}>
              Asistente de Terreno: Métodos de Reducción de Resistencia de Contacto
            </h3>
          </div>
          <span className="text-[10px] font-mono opacity-75">
            Objetivo: Lazo C1–C2 ≤ {loopOkKohm} kΩ ({perElecOkKohm} kΩ/pica @ {activeISet} mA)
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-[11px] font-mono">
          <div className={`p-3 rounded-xl border space-y-1 ${isSunlightMode ? 'border-black bg-slate-50 text-black' : 'border-slate-800 bg-[#070e17]'}`}>
            <div className={`font-bold flex items-center gap-1.5 ${isSunlightMode ? 'text-blue-900' : 'text-cyan-300'}`}>
              <span>💧 1. Salmuera (NaCl 5%)</span>
            </div>
            <p className="opacity-80 text-[10px] leading-relaxed">
              1 kg de sal común por 20 L de agua. Humectar generosamente el bulbo de la pica. Disminuye la resistencia de contacto entre 60% y 85% en suelos secos y pedregosos.
            </p>
          </div>

          <div className={`p-3 rounded-xl border space-y-1 ${isSunlightMode ? 'border-black bg-slate-50 text-black' : 'border-slate-800 bg-[#070e17]'}`}>
            <div className={`font-bold flex items-center gap-1.5 ${isSunlightMode ? 'text-emerald-900' : 'text-emerald-300'}`}>
              <span>🌱 2. Bentonita Sódica</span>
            </div>
            <p className="opacity-80 text-[10px] leading-relaxed">
              Lodo de bentonita conductora para fracturas, gravas o roca dura. Sella el contacto y retiene humedad hasta 48 horas continuas.
            </p>
          </div>

          <div className={`p-3 rounded-xl border space-y-1 ${isSunlightMode ? 'border-black bg-slate-50 text-black' : 'border-slate-800 bg-[#070e17]'}`}>
            <div className={`font-bold flex items-center gap-1.5 ${isSunlightMode ? 'text-purple-900' : 'text-purple-300'}`}>
              <span>❄️ 3. Cloruro de Calcio (CaCl2)</span>
            </div>
            <p className="opacity-80 text-[10px] leading-relaxed">
              Higroscópico y anticongelante. Ideal para alta cordillera (&gt;3,800 msnm) o permafrost, absorbiendo humedad del aire y evitando congelamiento del lazo.
            </p>
          </div>

          <div className={`p-3 rounded-xl border space-y-1 ${isSunlightMode ? 'border-black bg-slate-50 text-black' : 'border-slate-800 bg-[#070e17]'}`}>
            <div className={`font-bold flex items-center gap-1.5 ${isSunlightMode ? 'text-amber-900' : 'text-amber-300'}`}>
              <span>🛡️ 4. Poza con Lámina Aluminio</span>
            </div>
            <p className="opacity-80 text-[10px] leading-relaxed">
              En afloramientos de roca viva donde la pica no penetra, colocar una lámina de aluminio o malla de cobre cubierta con arena mojada y piedra de peso.
            </p>
          </div>
        </div>
      </div>

      {/* 3. Diagnostics: Shown only when active driver supports ipTest / spTest (SimDriver) */}
      {(allowIpTest || allowSpTest) && (
        <div
          className={`rounded-xl border p-4 sm:p-5 shadow-xl transition-colors ${
            isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0b1320] border-[#1e2e46] text-white'
          }`}
        >
          <div className="flex items-center gap-2 mb-3">
            <ShieldCheck className="w-5 h-5 text-cyan-400 shrink-0" />
            <h3 className={`text-xs sm:text-sm font-bold uppercase tracking-wider ${isSunlightMode ? 'text-sky-900' : 'text-cyan-400'}`}>
              Diagnóstico Simulado de Ventanas IP y Deriva SP (RX 1CH V+I)
            </h3>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {allowIpTest && (
              <div
                className={`p-3.5 rounded-lg border flex flex-col justify-between ${
                  isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#0d1829] border-[#182942]'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <span className={`font-bold text-xs flex items-center gap-1.5 ${isSunlightMode ? 'text-purple-900' : 'text-purple-400'}`}>
                      <Zap className="w-4 h-4" />
                      Ventanas de Decaimiento IP
                    </span>
                    {ipTestResult && (
                      <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-purple-700 text-white font-bold">
                        6 VENTANAS OK
                      </span>
                    )}
                  </div>
                  <p className="text-[10.5px] opacity-80 mb-2 leading-relaxed">
                    Integral de decaimiento en las 6 ventanas de tiempo normalizadas para análisis Cole-Cole externo sobre canal RX V (#1).
                  </p>

                  {ipTestResult && ipTestResult.windows ? (
                    <div className="space-y-1 mb-3 text-[9px] bg-black/30 p-2 rounded border border-slate-800">
                      <div className="flex justify-between text-[8px] text-slate-400 border-b border-slate-700 pb-0.5">
                        <span>Ventana</span>
                        <span>Intervalo</span>
                        <span>Cargabilidad</span>
                      </div>
                      {ipTestResult.windows.map((w: any) => (
                        <div key={w.window} className="flex justify-between items-center py-0.5 font-mono">
                          <span className="font-bold text-purple-300">{w.window}</span>
                          <span className="text-slate-400">{w.tStartMs}–{w.tEndMs}&nbsp;ms</span>
                          <strong className="text-amber-400">{w.chargeabilityMvV}&nbsp;mV/V</strong>
                        </div>
                      ))}
                      <div className="pt-1 border-t border-slate-700 text-[8px] text-emerald-400">
                        {ipTestResult.stackCycles}
                      </div>
                    </div>
                  ) : (
                    <div className={`p-2 rounded border text-[9.5px] space-y-0.5 mb-3 ${isSunlightMode ? 'bg-white border-black text-black' : 'bg-black/30 border-slate-800 text-slate-400'}`}>
                      <div>• M1: 100–200 ms (ancho 100 ms)</div>
                      <div>• M2: 200–400 ms (ancho 200 ms)</div>
                      <div>• M3: 400–800 ms (ancho 400 ms)</div>
                      <div>• M4: 800–1200 ms (ancho 400 ms)</div>
                      <div>• M5: 1200–1600 ms (ancho 400 ms)</div>
                      <div>• M6: 1600–2000 ms (ancho 400 ms)</div>
                    </div>
                  )}
                </div>

                <button
                  onClick={runIPTest}
                  disabled={diagnosticLoading === 'ip'}
                  className={`w-full py-2 px-3 text-xs font-bold rounded-lg transition-colors border cursor-pointer ${
                    isSunlightMode
                      ? 'bg-black text-white border-black hover:bg-slate-800'
                      : 'bg-[#1e1c36] text-purple-300 border-purple-500/40 hover:bg-[#2d2a52]'
                  }`}
                >
                  {diagnosticLoading === 'ip' ? 'Calibrando...' : 'Calibrar Ventanas IP (Sim)'}
                </button>
              </div>
            )}

            {allowSpTest && (
              <div
                className={`p-3.5 rounded-lg border flex flex-col justify-between ${
                  isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#0d1829] border-[#182942]'
                }`}
              >
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <span className={`font-bold text-xs flex items-center gap-1.5 ${isSunlightMode ? 'text-amber-900' : 'text-amber-400'}`}>
                      <Waves className="w-4 h-4" />
                      Auto-Potencial Natural (SP)
                    </span>
                    {spTestResult && (
                      <span className="text-[9px] font-mono px-1.5 py-0.5 rounded bg-amber-600 text-white font-bold">
                        MEDIDO
                      </span>
                    )}
                  </div>

                  <div className={`p-2 rounded border text-[10px] leading-snug mb-2.5 ${isSunlightMode ? 'bg-amber-100 border-amber-700 text-amber-950' : 'bg-amber-950/30 border-amber-600/40 text-amber-200'}`}>
                    <strong className="block mb-0.5">⚠️ AVISO GEOFÍSICO SP:</strong>
                    Las picas de acero inoxidable generan polarización galvánica espuria y alta deriva temporal al contacto con el suelo. Para medición confiable de SP se requiere emplear electrodos no polarizables de cobre/sulfato de cobre (Cu/CuSO₄) o plomo/cloruro de plomo (Pb/PbCl₂).
                  </div>

                  {spTestResult && (
                    <div className="space-y-1 mb-3 text-[9px] bg-black/30 p-2 rounded border border-slate-800 text-slate-200">
                      <div className="flex justify-between">
                        <span>Deriva de electrodo:</span>
                        <strong className="text-amber-300">{spTestResult.driftRateMvPerMin}</strong>
                      </div>
                      <div className="flex justify-between">
                        <span>Ruido base telúrico:</span>
                        <strong className="text-cyan-300">{spTestResult.backgroundNoiseMv}&nbsp;mV</strong>
                      </div>
                      <div className="pt-1 border-t border-slate-700/60 flex justify-between text-[9px]">
                        <span className="text-slate-400">Canal RX V (#1):</span>
                        <strong className="text-emerald-300">
                          {spTestResult.channels?.[0]?.potentialMv ?? 0}&nbsp;mV
                        </strong>
                      </div>
                    </div>
                  )}
                </div>

                <button
                  onClick={runSPTest}
                  disabled={diagnosticLoading === 'sp'}
                  className={`w-full py-2 px-3 text-xs font-bold rounded-lg transition-colors border cursor-pointer ${
                    isSunlightMode
                      ? 'bg-black text-white border-black hover:bg-slate-800'
                      : 'bg-[#262116] text-amber-300 border-amber-500/40 hover:bg-[#3d3420]'
                  }`}
                >
                  {diagnosticLoading === 'sp' ? 'Midiendo Deriva...' : 'Monitorear Deriva SP (Sim)'}
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
