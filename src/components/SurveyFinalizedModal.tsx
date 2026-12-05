import React, { useState } from 'react';
import {
  CheckCircle2,
  Download,
  FileSpreadsheet,
  FileText,
  ShieldCheck,
  X,
  Layers,
  ArrowRight,
  AlertTriangle,
} from 'lucide-react';
import { SequenceConfig, QuadripolePoint } from '../utils/ert-math';

interface SurveyFinalizedModalProps {
  isOpen: boolean;
  onClose: () => void;
  config: SequenceConfig & { jobName: string };
  points: QuadripolePoint[];
  currentIndex: number;
  savedFilename?: string | null;
  isSimulator?: boolean;
  isSunlightMode: boolean;
  onOpenQCReport: () => void;
  onGoToFiles: () => void;
}

export const SurveyFinalizedModal: React.FC<SurveyFinalizedModalProps> = ({
  isOpen,
  onClose,
  config,
  points,
  currentIndex,
  savedFilename,
  isSimulator,
  isSunlightMode,
  onOpenQCReport,
  onGoToFiles,
}) => {
  const [confirmSimZ2D, setConfirmSimZ2D] = useState(false);

  if (!isOpen) return null;

  const recordedPoints = points.length > 0 ? points.length : currentIndex;
  const errors = points.map((p) => p.err || 0);
  const avgErr = errors.length ? (errors.reduce((a, b) => a + b, 0) / errors.length).toFixed(2) : '0.00';
  const totalLength = (config.electrodes - 1) * config.spacing;
  const targetFile = savedFilename || `${config.jobName}.jsonl`;
  const baseName = targetFile.replace(/\.[^.]+$/, '');
  const isSimDataset = Boolean(isSimulator) || targetFile.startsWith('SIM-');

  const triggerDownload = (format: 'jsonl' | 'dat' | 'z2d' | 'csv') => {
    const filename = `${baseName}.${format}`;
    const x0Param = (format === 'z2d' || format === 'dat') && config.x0OffsetM ? `&x0=${encodeURIComponent(config.x0OffsetM)}` : '';
    const url = `/api/files/${encodeURIComponent(targetFile)}/export?format=${format}${x0Param}`;
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  };

  const handleDownload = (format: 'jsonl' | 'dat' | 'z2d' | 'csv') => {
    if (format === 'z2d' && isSimDataset && !confirmSimZ2D) {
      setConfirmSimZ2D(true);
      return;
    }
    setConfirmSimZ2D(false);
    triggerDownload(format);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/80 backdrop-blur-sm">
      <div
        className={`w-full max-w-lg rounded-2xl border p-5 shadow-2xl transition-colors font-sans flex flex-col gap-4 max-h-[92vh] overflow-y-auto ${
          isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0b1322] border-[#223654] text-white'
        }`}
      >
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b">
          <div className="flex items-center gap-2.5">
            <div
              className={`w-9 h-9 rounded-xl border flex items-center justify-center ${
                isSunlightMode
                  ? 'bg-emerald-100 text-emerald-800 border-emerald-700'
                  : 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
              }`}
            >
              <CheckCircle2 className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold uppercase tracking-tight">Levantamiento Finalizado</h2>
              <p className="text-xs opacity-75">Archivo registrado y verificado en disco</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className={`p-1.5 rounded-lg border transition-colors cursor-pointer ${
              isSunlightMode ? 'border-black hover:bg-slate-100' : 'border-[#1b2b41] hover:bg-slate-800'
            }`}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Saved File Banner */}
        <div
          className={`p-3 rounded-xl border flex items-center justify-between gap-2 font-mono text-xs ${
            isSunlightMode ? 'bg-slate-100 border-black' : 'bg-[#0f1b2d] border-[#1f314d]'
          }`}
        >
          <div className="flex items-center gap-2 min-w-0">
            <FileText className={`w-4 h-4 shrink-0 ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`} />
            <div className="min-w-0">
              <div className={`font-bold truncate ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`}>
                {targetFile}
              </div>
              <div className="text-[10px] opacity-70">Stream Nativo JSONL (Spec §2.5)</div>
            </div>
          </div>
          <span
            className={`px-2 py-0.5 rounded text-[10px] font-bold border shrink-0 ${
              isSunlightMode
                ? 'bg-emerald-100 text-emerald-900 border-emerald-700'
                : 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
            }`}
          >
            GUARDADO
          </span>
        </div>

        {/* Survey Summary Grid */}
        <div className="grid grid-cols-2 gap-2 text-xs font-mono">
          <div
            className={`p-2.5 rounded-xl border ${
              isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#0f1a2a] border-[#1e2f47]'
            }`}
          >
            <span className="text-[10px] opacity-70 block uppercase">Puntos Medidos</span>
            <span className={`text-sm font-bold ${isSunlightMode ? 'text-sky-800' : 'text-cyan-400'}`}>
              {recordedPoints} cuadripolos
            </span>
          </div>

          <div
            className={`p-2.5 rounded-xl border ${
              isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#0f1a2a] border-[#1e2f47]'
            }`}
          >
            <span className="text-[10px] opacity-70 block uppercase">Repetibilidad Media</span>
            <span className={`text-sm font-bold ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`}>
              {avgErr}%
            </span>
          </div>

          <div
            className={`p-2.5 rounded-xl border ${
              isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#0f1a2a] border-[#1e2f47]'
            }`}
          >
            <span className="text-[10px] opacity-70 block uppercase">Geometría Arreglo</span>
            <span className="text-xs font-bold">{config.arrayType.toUpperCase()} ({config.electrodes} picas, {config.spacing}m)</span>
          </div>

          <div
            className={`p-2.5 rounded-xl border ${
              isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#0f1a2a] border-[#1e2f47]'
            }`}
          >
            <span className="text-[10px] opacity-70 block uppercase">Longitud de Línea</span>
            <span className={`text-xs font-bold ${isSunlightMode ? 'text-amber-800' : 'text-amber-400'}`}>
              {totalLength} metros
            </span>
          </div>
        </div>

        {confirmSimZ2D && (
          <div
            className={`p-3 rounded-xl border text-xs flex flex-col gap-2 ${
              isSunlightMode ? 'bg-amber-100 border-amber-700 text-amber-950' : 'bg-amber-950/60 border-amber-600 text-amber-200'
            }`}
          >
            <div className="flex items-start gap-2 font-bold">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>Advertencia: Este archivo contiene datos sintéticos de SimDriver ({targetFile}). ¿Confirmas exportar formato .z2d?</span>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmSimZ2D(false)}
                className="px-2.5 py-1 rounded border text-[11px] font-bold cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => handleDownload('z2d')}
                className="px-2.5 py-1 rounded bg-amber-600 text-white text-[11px] font-bold cursor-pointer"
              >
                Confirmar .Z2D Simulado
              </button>
            </div>
          </div>
        )}

        {/* Direct Download Options */}
        <div className="flex flex-col gap-1.5">
          <span className="text-[11px] font-bold font-mono opacity-80 uppercase">Descarga Inmediata de Datos</span>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <button
              onClick={() => handleDownload('jsonl')}
              className={`p-2 rounded-xl border flex flex-col items-center justify-center gap-1 text-xs font-mono font-bold transition-all cursor-pointer ${
                isSunlightMode
                  ? 'bg-slate-100 hover:bg-slate-200 border-black text-black'
                  : 'bg-[#152338] hover:bg-[#1d314f] border-[#223654] text-cyan-300'
              }`}
            >
              <Download className={`w-3.5 h-3.5 ${isSunlightMode ? 'text-sky-800' : 'text-cyan-400'}`} />
              <span>.JSONL</span>
              <span className="text-[9px] opacity-60 font-sans">Nativo Spec</span>
            </button>

            <button
              onClick={() => handleDownload('dat')}
              className={`p-2 rounded-xl border flex flex-col items-center justify-center gap-1 text-xs font-mono font-bold transition-all cursor-pointer ${
                isSunlightMode
                  ? 'bg-slate-100 hover:bg-slate-200 border-black text-black'
                  : 'bg-[#152338] hover:bg-[#1d314f] border-[#223654] text-sky-300'
              }`}
            >
              <Layers className={`w-3.5 h-3.5 ${isSunlightMode ? 'text-blue-800' : 'text-sky-400'}`} />
              <span>.DAT</span>
              <span className="text-[9px] opacity-60 font-sans">Res2DInv</span>
            </button>

            <button
              onClick={() => handleDownload('z2d')}
              className={`p-2 rounded-xl border flex flex-col items-center justify-center gap-1 text-xs font-mono font-bold transition-all cursor-pointer ${
                isSunlightMode
                  ? 'bg-slate-100 hover:bg-slate-200 border-black text-black'
                  : 'bg-[#152338] hover:bg-[#1d314f] border-[#223654] text-purple-300'
              }`}
            >
              <Layers className={`w-3.5 h-3.5 ${isSunlightMode ? 'text-purple-800' : 'text-purple-400'}`} />
              <span>.Z2D</span>
              <span className="text-[9px] opacity-60 font-sans">ZondRes2D</span>
            </button>

            <button
              onClick={() => handleDownload('csv')}
              className={`p-2 rounded-xl border flex flex-col items-center justify-center gap-1 text-xs font-mono font-bold transition-all cursor-pointer ${
                isSunlightMode
                  ? 'bg-slate-100 hover:bg-slate-200 border-black text-black'
                  : 'bg-[#152338] hover:bg-[#1d314f] border-[#223654] text-emerald-300'
              }`}
            >
              <FileSpreadsheet className={`w-3.5 h-3.5 ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`} />
              <span>.CSV</span>
              <span className="text-[9px] opacity-60 font-sans">Tabla</span>
            </button>
          </div>
        </div>

        {/* Navigation & Field Report actions */}
        <div className="flex flex-col sm:flex-row items-center gap-2 pt-2 border-t mt-1">
          <button
            onClick={() => {
              onClose();
              onOpenQCReport();
            }}
            className={`w-full sm:flex-1 py-2 px-3 rounded-xl text-xs font-bold border flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
              isSunlightMode
                ? 'bg-emerald-50 border-black text-emerald-950 hover:bg-emerald-100'
                : 'bg-emerald-950/60 border-emerald-600/50 text-emerald-300 hover:bg-emerald-900/60'
            }`}
          >
            <ShieldCheck className={`w-4 h-4 ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`} />
            <span>Ver Reporte de Campo</span>
          </button>

          <button
            onClick={() => {
              onClose();
              onGoToFiles();
            }}
            className={`w-full sm:flex-1 py-2 px-3 rounded-xl text-xs font-bold border flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
              isSunlightMode
                ? 'bg-slate-100 border-black text-black hover:bg-slate-200'
                : 'bg-[#16253c] border-[#263c5e] text-slate-200 hover:bg-[#1d314f]'
            }`}
          >
            <span>Gestor Archivos</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </div>
  );
};
