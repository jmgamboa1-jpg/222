import React from 'react';
import { SequenceConfig, QuadripolePoint } from '../utils/ert-math';
import { FieldNote } from './FieldNotesModal';
import { Printer, X, ShieldCheck } from 'lucide-react';

interface ReportModalProps {
  isOpen: boolean;
  onClose: () => void;
  config: SequenceConfig & { jobName: string };
  points: QuadripolePoint[];
  contactSummary: any;
  instrument: any;
  fieldNotes?: FieldNote[];
  isSunlightMode: boolean;
}

export const ReportModal: React.FC<ReportModalProps> = ({
  isOpen,
  onClose,
  config,
  points,
  contactSummary,
  instrument,
  fieldNotes = [],
  isSunlightMode,
}) => {
  if (!isOpen) return null;

  const totalLength = (config.electrodes - 1) * config.spacing;
  const measuredPoints = points.filter((p) => (p.rho || 0) > 0);
  const rhos = measuredPoints.map((p) => p.rho);
  const minRho = rhos.length ? Math.min(...rhos).toFixed(1) : '—';
  const maxRho = rhos.length ? Math.max(...rhos).toFixed(1) : '—';
  const avgRho = rhos.length ? (rhos.reduce((a, b) => a + b, 0) / rhos.length).toFixed(1) : '—';

  const threshold = config.stackErrorThreshold ?? config.errorThreshold ?? 2.0;
  const errors = measuredPoints.map((p) => p.err || 0);
  const avgErr = errors.length ? (errors.reduce((a, b) => a + b, 0) / errors.length).toFixed(2) : '—';
  const pointsUnderThreshold = errors.filter((e) => e <= threshold).length;
  const qcCompliancePct = measuredPoints.length
    ? Math.round((pointsUnderThreshold / measuredPoints.length) * 100)
    : null;

  const handlePrint = () => {
    window.print();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/80 backdrop-blur-sm overflow-y-auto">
      <div
        className={`w-full max-w-3xl rounded-2xl border p-5 sm:p-7 shadow-2xl transition-colors font-sans max-h-[92vh] flex flex-col ${
          isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0d1422] border-[#223654] text-white'
        }`}
      >
        {/* Header bar */}
        <div className="flex items-center justify-between pb-3 border-b mb-4 shrink-0">
          <div className="flex items-center gap-2.5">
            <div
              className={`p-2 rounded-lg border ${
                isSunlightMode
                  ? 'bg-emerald-100 text-emerald-800 border-emerald-700'
                  : 'bg-emerald-600/20 text-emerald-400 border-emerald-500/30'
              }`}
            >
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm sm:text-base font-bold uppercase tracking-tight">
                Certificado de Campaña y Control de Calidad (QC)
              </h2>
              <p className="text-xs opacity-75">
                Informe Técnico de Adquisición ERT / TDIP
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={handlePrint}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold border transition-colors cursor-pointer ${
                isSunlightMode ? 'bg-black text-white border-black hover:bg-slate-800' : 'bg-blue-600 hover:bg-blue-500 border-blue-500 text-white'
              }`}
            >
              <Printer className="w-3.5 h-3.5" />
              Imprimir / PDF
            </button>
            <button
              onClick={onClose}
              className={`p-1.5 rounded-lg cursor-pointer ${
                isSunlightMode ? 'hover:bg-slate-200 text-black' : 'hover:bg-slate-800 text-slate-300'
              }`}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Printable Report Body */}
        <div className="flex-1 overflow-y-auto pr-1 text-xs space-y-4 font-mono">
          {/* Institutional Header Banner */}
          <div
            className={`p-4 rounded-xl border flex flex-wrap items-center justify-between gap-3 ${
              isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#080e19] border-[#182a44]'
            }`}
          >
            <div>
              <span className="text-[10px] uppercase font-bold tracking-wider opacity-70 block">
                INFORME TÉCNICO DE ADQUISICIÓN DE TERRENO
              </span>
              <span className="text-base font-bold">LÍNEA: {config.jobName}</span>
              <div className="text-[11px] opacity-80 mt-0.5">
                Instrumento: Consola ERT/IP (Tx ≤ 84 W / 420 V · RX 1CH V+I) · FW {instrument.firmware}
              </div>
            </div>
            <div className="text-right">
              <span className="text-[10px] opacity-70 block">CUMPLIMIENTO QC (&le; {threshold}%)</span>
              <span
                className={`text-xl font-bold ${
                  qcCompliancePct === null
                    ? isSunlightMode
                      ? 'text-slate-700'
                      : 'text-slate-400'
                    : qcCompliancePct >= 90
                    ? isSunlightMode
                      ? 'text-emerald-800'
                      : 'text-emerald-400'
                    : isSunlightMode
                    ? 'text-amber-800'
                    : 'text-amber-400'
                }`}
              >
                {qcCompliancePct !== null ? `${qcCompliancePct}% APROBADO` : 'SIN MEDICIONES'}
              </span>
            </div>
          </div>

          {/* Technical Specifications Matrix */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className={`p-2.5 rounded-lg border ${isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#0f1b2d] border-[#1a2d48]'}`}>
              <span className="text-[10px] opacity-70 uppercase block">Arreglo</span>
              <span className={`font-bold text-sm ${isSunlightMode ? 'text-sky-800' : 'text-cyan-400'}`}>
                {config.arrayType.toUpperCase()}
              </span>
            </div>
            <div className={`p-2.5 rounded-lg border ${isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#0f1b2d] border-[#1a2d48]'}`}>
              <span className="text-[10px] opacity-70 uppercase block">Electrodos</span>
              <span className="font-bold text-sm">{config.electrodes} Picas</span>
            </div>
            <div className={`p-2.5 rounded-lg border ${isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#0f1b2d] border-[#1a2d48]'}`}>
              <span className="text-[10px] opacity-70 uppercase block">Espaciado "a"</span>
              <span className="font-bold text-sm">{config.spacing} metros</span>
            </div>
            <div className={`p-2.5 rounded-lg border ${isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#0f1b2d] border-[#1a2d48]'}`}>
              <span className="text-[10px] opacity-70 uppercase block">Longitud Perfil</span>
              <span className={`font-bold text-sm ${isSunlightMode ? 'text-amber-800' : 'text-amber-400'}`}>
                {totalLength} metros
              </span>
            </div>
          </div>

          {/* Statistics Strip */}
          <div
            className={`p-4 rounded-xl border ${
              isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#080e19] border-[#182a44]'
            }`}
          >
            <span className="font-bold uppercase tracking-wider block text-xs mb-3">
              Métricas Estadísticas del Levantamiento (QC &amp; Física)
            </span>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
              <div>
                <span className="opacity-70 block text-[10px]">PUNTOS ADQUIRIDOS</span>
                <span className="text-base font-bold">
                  {measuredPoints.length} / {points.length}
                </span>
              </div>
              <div>
                <span className="opacity-70 block text-[10px]">ERROR PROMEDIO (REPEAT)</span>
                <span className={`text-base font-bold ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`}>
                  {avgErr}{avgErr !== '—' ? '%' : ''}
                </span>
              </div>
              <div>
                <span className="opacity-70 block text-[10px]">RANGO RESISTIVIDAD</span>
                <span className="text-base font-bold">
                  {minRho} - {maxRho} Ω·m
                </span>
              </div>
              <div>
                <span className="opacity-70 block text-[10px]">RESISTIVIDAD MEDIA</span>
                <span className={`text-base font-bold ${isSunlightMode ? 'text-amber-800' : 'text-amber-400'}`}>
                  {avgRho}{avgRho !== '—' ? ' Ω·m' : ''}
                </span>
              </div>
            </div>
          </div>

          {/* Contact Resistance Summary */}
          {contactSummary && (
            <div
              className={`p-4 rounded-xl border ${
                isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#080e19] border-[#182a44]'
              }`}
            >
              <span className="font-bold uppercase tracking-wider block text-xs mb-2">
                Auditoría de Acoplamiento Suelo-Pica (Contact Test)
              </span>
              <p className="text-xs opacity-85 leading-relaxed mb-3">
                Mediana de red registrada: <strong>{contactSummary.medianKohm} kΩ</strong>. El {Math.round(((contactSummary.under1_8k ?? contactSummary.under2k) / contactSummary.totalElectrodes) * 100)}% de los electrodos presentaron contacto óptimo (&lt; 1.8 kΩ, hasta 200 mA en 420 V), con {contactSummary.between1_8and5k ?? contactSummary.between2and5k} electrodos en rango aceptable (1.8 - 5.0 kΩ) y {contactSummary.over5k ?? (contactSummary.between5and10k + contactSummary.over10k)} en nivel crítico (&gt; 5.0 kΩ).
              </p>
              {contactSummary.badElectrodes?.length > 0 && (
                <div className={`text-[11px] font-bold ${isSunlightMode ? 'text-amber-800' : 'text-amber-400'}`}>
                  Electrodos con acondicionamiento de salmuera requerido: {contactSummary.badElectrodes.map((e: any) => `#${e.electrode}`).join(', ')}.
                </div>
              )}
            </div>
          )}

          {/* Field Notes Summary */}
          {fieldNotes.length > 0 && (
            <div
              className={`p-4 rounded-xl border ${
                isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#080e19] border-[#182a44]'
              }`}
            >
              <span className="font-bold uppercase tracking-wider block text-xs mb-2">
                Notas de Libreta de Campo ({fieldNotes.length})
              </span>
              <ul className="space-y-1.5 text-[11px]">
                {fieldNotes.map((note) => (
                  <li key={note.id} className="leading-snug">
                    <strong className={isSunlightMode ? 'text-amber-800' : 'text-amber-400'}>
                      [{note.timestamp}] {note.stationOrElectrode} ({note.category}):
                    </strong>{' '}
                    {note.text}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Formal Geophysical Sign-Off Block */}
          <div className="pt-4 border-t grid grid-cols-2 gap-6 mt-4">
            <div className="border-t border-dashed border-slate-500 pt-2 text-center text-[10px] opacity-75">
              Firma: Geofísico de Adquisición de Terreno<br />
              Operador de Campo ERT/IP
            </div>
            <div className="border-t border-dashed border-slate-500 pt-2 text-center text-[10px] opacity-75">
              Aprobación QA/QC Gabinete<br />
              Supervisor de Proyecto de Exploración
            </div>
          </div>
        </div>

        <div className="pt-3 border-t mt-3 flex justify-end shrink-0">
          <button
            onClick={onClose}
            className={`px-4 py-2 rounded-lg text-xs font-bold border transition-colors cursor-pointer ${
              isSunlightMode ? 'border-black hover:bg-slate-200' : 'border-slate-700 hover:bg-slate-800'
            }`}
          >
            Cerrar Certificado
          </button>
        </div>
      </div>
    </div>
  );
};
