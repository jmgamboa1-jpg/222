import React from 'react';
import {
  CheckCircle2,
  AlertTriangle,
  X,
  Zap,
  ArrowRight,
} from 'lucide-react';

export interface PreFlightCheckItem {
  pass: boolean;
  title: string;
  detail: string;
}

export interface PreFlightCheckData {
  allPassed: boolean;
  blockReason: string;
  checks: {
    link: PreFlightCheckItem;
    estop: PreFlightCheckItem;
    armed: PreFlightCheckItem;
    contact: PreFlightCheckItem;
    battery: PreFlightCheckItem;
    memory: PreFlightCheckItem;
    deltaV: PreFlightCheckItem;
  };
}

interface PreFlightModalProps {
  isOpen: boolean;
  onClose: () => void;
  data: PreFlightCheckData | null;
  onAuthorizeStart: () => void;
  onGoToContact: () => void;
  isSunlightMode: boolean;
}

export const PreFlightModal: React.FC<PreFlightModalProps> = ({
  isOpen,
  onClose,
  data,
  onAuthorizeStart,
  onGoToContact,
  isSunlightMode,
}) => {
  if (!isOpen || !data) return null;

  const checksList: {
    id: string;
    info: PreFlightCheckItem;
    actionLabel?: string;
    onAction?: () => void;
  }[] = [
    { id: 'link', info: data.checks.link },
    { id: 'estop', info: data.checks.estop },
    { id: 'armed', info: data.checks.armed },
    {
      id: 'contact',
      info: data.checks.contact,
      actionLabel: 'Ver Contactos',
      onAction: onGoToContact,
    },
    { id: 'battery', info: data.checks.battery },
    { id: 'memory', info: data.checks.memory },
    { id: 'deltaV', info: data.checks.deltaV },
  ].filter((item) => Boolean(item.info));

  const passedCount = checksList.filter((c) => c.info.pass).length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/85 backdrop-blur-sm">
      <div
        className={`w-full max-w-lg rounded-2xl border p-5 shadow-2xl transition-colors font-mono flex flex-col gap-4 max-h-[92vh] overflow-y-auto ${
          isSunlightMode
            ? 'bg-white border-black text-black'
            : 'bg-[#0a111c] border-[#1f334f] text-white'
        }`}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b pb-3 border-slate-700/50">
          <div className="flex items-center gap-2.5">
            <div
              className={`p-2 rounded-xl border ${
                data.allPassed
                  ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/40'
                  : 'bg-amber-500/20 text-amber-400 border-amber-500/40 animate-pulse'
              }`}
            >
              {data.allPassed ? <Zap className="w-5 h-5" /> : <AlertTriangle className="w-5 h-5" />}
            </div>
            <div>
              <h3 className="text-sm sm:text-base font-black tracking-tight uppercase">
                Lista de Verificación Pre-Vuelo (7 Puntos)
              </h3>
              <p className="text-[10px] opacity-70">
                Consola ERT/IP · Interlock Físico, Lazo C1–C2 y Señal ΔV
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className={`p-1.5 rounded-lg cursor-pointer ${
              isSunlightMode
                ? 'hover:bg-slate-200 text-black'
                : 'hover:bg-slate-800 text-slate-400 hover:text-white'
            }`}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Status Banner */}
        <div
          className={`p-3 rounded-xl border text-xs flex items-center gap-3 ${
            data.allPassed
              ? isSunlightMode
                ? 'bg-emerald-100 border-emerald-700 text-emerald-950'
                : 'bg-emerald-950/40 border-emerald-500/50 text-emerald-200'
              : isSunlightMode
              ? 'bg-amber-100 border-amber-700 text-amber-950'
              : 'bg-amber-950/40 border-amber-500/50 text-amber-200'
          }`}
        >
          {data.allPassed ? (
            <>
              <CheckCircle2 className="w-5 h-5 text-emerald-500 shrink-0" />
              <div>
                <strong>PRE-VUELO CONFORME ({passedCount}/{checksList.length})</strong>
                <p className="text-[10.5px] opacity-90 mt-0.5">
                  Hardware armado físicamente y umbrales dinámicos verificados. Listo para autorizar inicio.
                </p>
              </div>
            </>
          ) : (
            <>
              <AlertTriangle className="w-5 h-5 text-amber-500 shrink-0" />
              <div>
                <strong>INYECCIÓN BLOQUEADA ({passedCount}/{checksList.length})</strong>
                <p className="text-[10.5px] opacity-90 mt-0.5">{data.blockReason}</p>
              </div>
            </>
          )}
        </div>

        {/* 7 Checklist Items */}
        <div className="space-y-2">
          {checksList.map(({ id, info, actionLabel, onAction }) => (
            <div
              key={id}
              className={`p-2.5 rounded-xl border flex items-center justify-between text-xs transition-colors ${
                info.pass
                  ? isSunlightMode
                    ? 'bg-slate-50 border-emerald-600 text-black'
                    : 'bg-[#070e17] border-emerald-900/60 text-slate-200'
                  : isSunlightMode
                  ? 'bg-amber-50 border-amber-600 text-black'
                  : 'bg-[#140e0b] border-amber-700/60 text-amber-200'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div
                  className={`w-6 h-6 rounded-lg flex items-center justify-center shrink-0 text-xs font-bold ${
                    info.pass ? 'bg-emerald-500 text-black' : 'bg-amber-500 text-black'
                  }`}
                >
                  {info.pass ? '✓' : '!'}
                </div>
                <div className="min-w-0">
                  <div className="font-bold flex items-center gap-1.5 truncate">
                    <span>{info.title}</span>
                  </div>
                  <div className="text-[10px] opacity-75 font-mono truncate">{info.detail}</div>
                </div>
              </div>

              {!info.pass && onAction && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onAction();
                  }}
                  className={`px-2.5 py-1 rounded text-[10px] font-bold border shrink-0 flex items-center gap-1 cursor-pointer ${
                    isSunlightMode
                      ? 'bg-amber-200 text-amber-950 border-amber-700 hover:bg-amber-300'
                      : 'bg-amber-500/20 text-amber-300 border-amber-400/50 hover:bg-amber-500/30'
                  }`}
                >
                  <span>{actionLabel}</span>
                  <ArrowRight className="w-2.5 h-2.5" />
                </button>
              )}
            </div>
          ))}
        </div>

        {/* Footer Actions */}
        <div className="flex items-center justify-between pt-2 border-t border-slate-700/50">
          <span className="text-[10px] opacity-60">
            420 V / 84 W Interlock Físico
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold border cursor-pointer ${
                isSunlightMode
                  ? 'border-black text-black hover:bg-slate-200'
                  : 'border-slate-600 hover:bg-slate-800 text-slate-200'
              }`}
            >
              Cerrar
            </button>
            <button
              type="button"
              disabled={!data.allPassed}
              onClick={() => {
                onClose();
                onAuthorizeStart();
              }}
              className={`px-4 py-1.5 rounded-xl text-xs font-black flex items-center gap-1.5 transition-all ${
                data.allPassed
                  ? 'bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-400 hover:to-teal-400 text-black shadow-lg shadow-emerald-950/60 cursor-pointer'
                  : 'bg-slate-800 text-slate-500 border border-slate-700 cursor-not-allowed opacity-60'
              }`}
            >
              <Zap className="w-3.5 h-3.5 fill-current" />
              <span>AUTORIZAR INICIO</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
