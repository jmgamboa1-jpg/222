import React, { useState, useEffect } from 'react';
import {
  Download,
  RefreshCw,
  Eye,
  Trash2,
  Edit2,
  HardDrive,
  CheckCircle,
  Package,
  Layers,
  Info,
  Copy,
  Check,
  ShieldCheck,
} from 'lucide-react';

export interface FileMetadata {
  serialNumber: string;
  firmware: string;
  maxCurrentMa: number;
  maxVoltageVp: number;
  transmitterPowerW?: number;
  minStacks: number;
  maxStacks: number;
  stackErrorThresholdPct: number;
  isIP: boolean;
  ipCycleSec: number;
  operator: string;
  hashSha256: string;
  syncStatus: 'synced' | 'in_buffer';
}

export interface StoredFile {
  name: string;
  baseName: string;
  type: 'survey';
  formatsAvailable: string[];
  pointsCount: number;
  createdAt: string; // ISO 8601 with timezone
  sizeBytes: number;
  metadata?: FileMetadata;
}

interface StorageStatus {
  totalMb: number;
  usedMb: number;
  freeMb: number;
  freePct: number;
  filesCount: number;
  sdStatus: string;
  backupBatteryV: number;
}

interface FilesViewProps {
  isSunlightMode: boolean;
  x0OffsetM?: number;
}

export const FilesView: React.FC<FilesViewProps> = ({ isSunlightMode, x0OffsetM = 0 }) => {
  const [files, setFiles] = useState<StoredFile[]>([]);
  const [storage, setStorage] = useState<StorageStatus | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  // Preview state
  const [previewContent, setPreviewContent] = useState<string | null>(null);
  const [previewFilename, setPreviewFilename] = useState<string | null>(null);
  const [previewFormat, setPreviewFormat] = useState<string>('jsonl');
  const [activePreviewFile, setActivePreviewFile] = useState<StoredFile | null>(null);
  const [isCopied, setIsCopied] = useState(false);

  // Metadata detail modal state
  const [inspectingFile, setInspectingFile] = useState<StoredFile | null>(null);
  const [isHashCopied, setIsHashCopied] = useState(false);

  // Rename & Delete modal states
  const [renamingFile, setRenamingFile] = useState<StoredFile | null>(null);
  const [newNameInput, setNewNameInput] = useState<string>('');
  const [deletingFile, setDeletingFile] = useState<StoredFile | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  const loadData = async () => {
    setIsLoading(true);
    try {
      const [filesRes, storageRes] = await Promise.all([
        fetch('/api/files'),
        fetch('/api/instrument/storage'),
      ]);
      const filesData = await filesRes.json();
      const storageData = await storageRes.json();

      if (filesData.status === 'ok') {
        setFiles(filesData.files || []);
      }
      if (storageData.status === 'ok') {
        setStorage(storageData);
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const handleDownload = (filename: string, format: string) => {
    const x0Param = (format === 'z2d' || format === 'dat') && x0OffsetM ? `&x0=${encodeURIComponent(x0OffsetM)}` : '';
    const url = `/api/files/${encodeURIComponent(filename)}/export?format=${format}${x0Param}`;
    const link = document.createElement('a');
    link.href = url;
    link.download = `${filename.replace(/\.[^.]+$/, '')}.${format}`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handleDownloadZip = (filename: string) => {
    const url = `/api/files/${encodeURIComponent(filename)}/zip`;
    const link = document.createElement('a');
    link.href = url;
    link.download = `${filename.replace(/\.[^.]+$/, '')}_PACKAGE.zip`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  };

  const handlePreview = async (file: StoredFile, format: string) => {
    try {
      setActivePreviewFile(file);
      setPreviewFormat(format);
      const targetName = `${file.baseName || file.name.replace(/\.[^.]+$/, '')}.${format}`;
      setPreviewFilename(targetName);
      const res = await fetch(`/api/files/${encodeURIComponent(file.name)}/export?format=${format}`);
      const text = await res.text();
      setPreviewContent(text);
    } catch (e) {
      console.error(e);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deletingFile) return;
    setIsDeleting(true);
    const filename = deletingFile.name;
    try {
      const res = await fetch(`/api/files/${encodeURIComponent(filename)}`, { method: 'DELETE' });
      const data = await res.json();
      if (data.status === 'ok') {
        setDeletingFile(null);
        await loadData();
        if (inspectingFile?.name === filename) setInspectingFile(null);
        if (activePreviewFile?.name === filename) setPreviewContent(null);
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleSaveRename = async () => {
    if (!renamingFile || !newNameInput.trim()) return;
    try {
      const res = await fetch(`/api/files/${encodeURIComponent(renamingFile.name)}/rename`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ newName: newNameInput.trim() }),
      });
      const data = await res.json();
      if (data.status === 'ok') {
        setRenamingFile(null);
        await loadData();
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleCopyPreview = () => {
    if (!previewContent) return;
    navigator.clipboard.writeText(previewContent);
    setIsCopied(true);
    setTimeout(() => setIsCopied(false), 2000);
  };

  const handleCopyHash = (hash: string) => {
    navigator.clipboard.writeText(hash);
    setIsHashCopied(true);
    setTimeout(() => setIsHashCopied(false), 2000);
  };

  const filteredFiles = files;

  return (
    <div className="space-y-4">
      {/* 1. Hardware Storage Telemetry Ribbon */}
      <div
        className={`rounded-xl border p-4 shadow-xl transition-colors ${
          isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0b1320] border-[#1e2e46] text-white'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-700/40 pb-3 mb-3">
          <div className="flex items-center gap-2">
            <HardDrive className="w-5 h-5 text-amber-400" />
            <div>
              <h2 className="text-sm font-bold uppercase tracking-tight">
                Almacenamiento Interno & Archivos JSONL (§2.5)
              </h2>
              <span className="text-[10px] font-mono opacity-70">
                Memoria Flash No Volátil · Exportación JSONL / .z2d / .dat / .csv
              </span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadData}
              disabled={isLoading}
              className={`min-h-[48px] flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-bold transition-colors border cursor-pointer ${
                isSunlightMode
                  ? 'bg-slate-100 border-black hover:bg-slate-200 text-black'
                  : 'bg-[#142338] border-[#203657] hover:bg-[#1f3757] text-white'
              }`}
            >
              <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
              <span>Actualizar</span>
            </button>
          </div>
        </div>

        {/* microSD Storage Gauge */}
        {storage && (
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs font-mono">
            <div
              className={`p-2.5 rounded-lg border ${
                isSunlightMode ? 'bg-slate-50 border-slate-300' : 'bg-[#060b13] border-[#132237]'
              }`}
            >
              <span className="text-[10px] uppercase opacity-70 block">microSD Libre</span>
              <div className="flex items-baseline gap-1.5 mt-0.5">
                <span className="text-base font-bold text-emerald-400">{storage.freeMb.toFixed(1)} MB</span>
                <span className="text-[10px] opacity-75">({storage.freePct}%)</span>
              </div>
              <div className="w-full bg-slate-800 h-1.5 rounded-full mt-1.5 overflow-hidden">
                <div
                  className="bg-emerald-500 h-full transition-all duration-300"
                  style={{ width: `${storage.freePct}%` }}
                />
              </div>
            </div>

            <div
              className={`p-2.5 rounded-lg border ${
                isSunlightMode ? 'bg-slate-50 border-slate-300' : 'bg-[#060b13] border-[#132237]'
              }`}
            >
              <span className="text-[10px] uppercase opacity-70 block">Espacio Usado</span>
              <div className="flex items-baseline gap-1.5 mt-0.5">
                <span className="text-base font-bold text-cyan-400">{storage.usedMb.toFixed(2)} MB</span>
                <span className="text-[10px] opacity-75">de {storage.totalMb} MB</span>
              </div>
              <span className="text-[9.5px] opacity-60 block mt-1">En {storage.filesCount} perfiles JSONL</span>
            </div>

            <div
              className={`p-2.5 rounded-lg border ${
                isSunlightMode ? 'bg-slate-50 border-slate-300' : 'bg-[#060b13] border-[#132237]'
              }`}
            >
              <span className="text-[10px] uppercase opacity-70 block">Batería de Respaldo RAM</span>
              <div className="flex items-center gap-1.5 mt-0.5">
                <span className="text-base font-bold text-emerald-400">{storage.backupBatteryV} V</span>
                <span className="text-[9px] px-1 rounded bg-emerald-500/20 text-emerald-300">ÓPTIMA</span>
              </div>
              <span className="text-[9.5px] opacity-60 block mt-1">Preserva calibración y RTC</span>
            </div>

            <div
              className={`p-2.5 rounded-lg border ${
                isSunlightMode ? 'bg-slate-50 border-slate-300' : 'bg-[#060b13] border-[#132237]'
              }`}
            >
              <span className="text-[10px] uppercase opacity-70 block">Estado del Hardware</span>
              <div className="flex items-center gap-1.5 mt-0.5">
                <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />
                <span className={`text-[11px] font-bold truncate ${isSunlightMode ? 'text-black' : 'text-slate-200'}`}>{storage.sdStatus}</span>
              </div>
              <span className="text-[9.5px] opacity-60 block mt-1 truncate">v1.0 (RX 1CH V+I)</span>
            </div>
          </div>
        )}
      </div>

      {/* 2. File Explorer & Action Center */}
      <div
        className={`rounded-xl border p-4 sm:p-5 shadow-xl transition-colors ${
          isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0b1320] border-[#1e2e46] text-white'
        }`}
      >
        {/* Header Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-700/40 pb-3 mb-4">
          <div className="flex items-center gap-2 text-xs font-mono font-bold text-emerald-300">
            <Layers className="w-4 h-4 text-emerald-400" />
            <span>Perfiles Medidos JSONL ({files.length})</span>
          </div>

          <span className="text-[10px] font-mono opacity-65">
            Nomenclatura: PROYECTO_LINEA_ARREGLO_aXX_AAAAMMDD_HHMM.jsonl
          </span>
        </div>

        {/* Files Table */}
        {filteredFiles.length === 0 ? (
          <div className="text-center py-12 text-xs font-mono opacity-70">
            No se encontraron perfiles medidos.
          </div>
        ) : (
          <div className="space-y-3">
            {filteredFiles.map((file) => {
              return (
                <div
                  key={file.name}
                  className={`p-3.5 rounded-xl border transition-all ${
                    isSunlightMode
                      ? 'bg-slate-50 border-slate-300 hover:border-black'
                      : 'bg-[#070e17] border-[#152338] hover:border-[#213a5e]'
                  }`}
                >
                  <div className="flex flex-wrap items-start justify-between gap-3 mb-2.5">
                    {/* Filename & Type Indicator */}
                    <div className="flex items-center gap-2 min-w-0">
                      <div className="p-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/40 text-emerald-400 shrink-0">
                        <Layers className="w-4 h-4" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className={`font-mono font-bold text-xs sm:text-sm truncate ${isSunlightMode ? 'text-black' : 'text-slate-100'}`}>
                            {file.name}
                          </span>
                          <span className={`px-1.5 py-0.2 rounded text-[9px] font-mono font-bold uppercase border ${isSunlightMode ? 'bg-emerald-100 border-black text-emerald-950' : 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'}`}>
                            JSONL §2.5
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[10.5px] font-mono opacity-75 mt-0.5">
                          <span>Fin Adquisición: <strong className={isSunlightMode ? 'text-black' : 'text-slate-300'}>{file.createdAt}</strong></span>
                          <span>•</span>
                          <span>{file.pointsCount} cuadripolos</span>
                          <span>•</span>
                          <span>{(file.sizeBytes / 1024).toFixed(1)} KB</span>
                          {file.metadata?.hashSha256 && (
                            <>
                              <span>•</span>
                              <span className="text-cyan-400/80 truncate max-w-[140px]" title={file.metadata.hashSha256}>
                                SHA-256: {file.metadata.hashSha256.slice(0, 10)}...
                              </span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Metadata, Rename, and Delete separated >=48px targets */}
                    <div className="flex flex-wrap items-center gap-3 shrink-0">
                      {file.metadata && (
                        <button
                          type="button"
                          onClick={() => setInspectingFile(file)}
                          className={`min-h-[48px] px-3 py-2 rounded-xl text-sm font-mono font-bold border flex items-center gap-1.5 cursor-pointer ${
                            isSunlightMode
                              ? 'bg-slate-100 border-black text-black hover:bg-slate-200'
                              : 'bg-[#142338] hover:bg-[#1f3757] text-cyan-300 border-cyan-500/30'
                          }`}
                          title="Inspeccionar Metadatos, Calibración y Hash Criptográfico"
                        >
                          <Info className="w-4 h-4" />
                          <span>Metadatos</span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setRenamingFile(file);
                          setNewNameInput(file.name);
                        }}
                        className={`min-h-[48px] px-3 py-2 rounded-xl text-sm font-mono font-bold border flex items-center gap-1.5 transition-colors cursor-pointer ${
                          isSunlightMode
                            ? 'bg-white border-black text-black hover:bg-slate-100'
                            : 'bg-[#101c2f] border-slate-600 text-slate-100 hover:bg-slate-800'
                        }`}
                        title="Renombrar archivo"
                      >
                        <Edit2 className="w-4 h-4" />
                        <span>Renombrar</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setDeletingFile(file)}
                        className={`min-h-[48px] px-3 py-2 rounded-xl text-sm font-mono font-bold border flex items-center gap-1.5 transition-colors cursor-pointer ${
                          isSunlightMode
                            ? 'bg-rose-100 border-rose-900 text-rose-950 hover:bg-rose-200'
                            : 'bg-rose-950/50 border-rose-500/50 text-rose-200 hover:bg-rose-900/60'
                        }`}
                        title="Eliminar archivo"
                      >
                        <Trash2 className="w-4 h-4" />
                        <span>Eliminar</span>
                      </button>
                    </div>
                  </div>

                  {/* Actions: JSONL, .z2d, .dat, .csv and ZIP package */}
                  <div className="pt-3 border-t border-slate-500/30 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handlePreview(file, 'jsonl')}
                        className={`min-h-[48px] px-3 py-2 rounded-xl text-sm font-mono font-bold border flex items-center gap-1.5 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-white border-black text-black hover:bg-slate-100'
                            : 'bg-[#111c2e] hover:bg-[#1a2c48] border-slate-700 text-slate-200'
                        }`}
                        title="Vista previa del archivo"
                      >
                        <Eye className="w-4 h-4" />
                        <span>Ver</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleDownload(file.name, 'jsonl')}
                        className={`min-h-[48px] px-3 py-2 rounded-xl text-sm font-mono font-bold border flex items-center gap-1.5 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-emerald-100 border-black text-emerald-950 hover:bg-emerald-200'
                            : 'bg-emerald-500/15 hover:bg-emerald-500/25 border-emerald-500/40 text-emerald-300'
                        }`}
                        title="Descargar en formato nativo JSONL (spec §2.5)"
                      >
                        <Download className="w-4 h-4" />
                        <span>.jsonl</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleDownload(file.name, 'z2d')}
                        className={`min-h-[48px] px-3 py-2 rounded-xl text-sm font-mono font-bold border flex items-center gap-1.5 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-blue-100 border-black text-blue-950 hover:bg-blue-200'
                            : 'bg-blue-500/15 hover:bg-blue-500/25 border-blue-500/40 text-blue-300'
                        }`}
                        title="Descargar formato ZondRes2D / EarthImager 2D (.z2d)"
                      >
                        <Download className="w-4 h-4" />
                        <span>.z2d</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleDownload(file.name, 'dat')}
                        className={`min-h-[48px] px-3 py-2 rounded-xl text-sm font-mono font-bold border flex items-center gap-1.5 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-purple-100 border-black text-purple-950 hover:bg-purple-200'
                            : 'bg-purple-500/15 hover:bg-purple-500/25 border-purple-500/40 text-purple-300'
                        }`}
                        title="Descargar formato Res2DInv (.dat) con bloque de topografía de M.H. Loke"
                      >
                        <Download className="w-4 h-4" />
                        <span>.dat</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => handleDownload(file.name, 'csv')}
                        className={`min-h-[48px] px-3 py-2 rounded-xl text-sm font-mono font-bold border flex items-center gap-1.5 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-amber-100 border-black text-amber-950 hover:bg-amber-200'
                            : 'bg-amber-500/15 hover:bg-amber-500/25 border-amber-500/40 text-amber-300'
                        }`}
                        title="Descargar tabla completa en CSV"
                      >
                        <Download className="w-4 h-4" />
                        <span>.csv</span>
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleDownloadZip(file.name)}
                      className={`min-h-[48px] px-4 py-2 rounded-xl text-sm font-mono font-bold flex items-center gap-2 border transition-all cursor-pointer shadow-sm ${
                        isSunlightMode
                          ? 'bg-amber-500 hover:bg-amber-600 text-black border-black'
                          : 'bg-gradient-to-r from-amber-600 to-yellow-600 hover:from-amber-500 hover:to-yellow-500 text-white border-amber-400/60'
                      }`}
                      title="Descargar paquete ZIP completo (.jsonl, .z2d, .dat, .csv y reporte de auditoría)"
                    >
                      <Package className="w-4 h-4" />
                      <span>Paquete (.ZIP)</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 3. Metadata & Cryptographic QA/QC Inspector Modal */}
      {inspectingFile && inspectingFile.metadata && (
        <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-3 sm:p-4 backdrop-blur-xs">
          <div
            className={`w-full max-w-2xl max-h-[90dvh] flex flex-col rounded-2xl border shadow-2xl overflow-hidden ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0a121e] border-[#1e3350] text-white'
            }`}
          >
            <div className="px-5 py-3.5 border-b border-slate-700/50 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-5 h-5 text-emerald-400" />
                <h3 className="text-sm font-bold uppercase tracking-tight">
                  Certificado de Calibración & Metadatos QA/QC
                </h3>
              </div>
              <button
                onClick={() => setInspectingFile(null)}
                className="text-xs px-2.5 py-1 rounded border border-slate-700 hover:bg-slate-800 cursor-pointer"
              >
                ✕ Cerrar
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 font-mono text-xs">
              {/* File Identity */}
              <div className={`p-3 rounded-lg border space-y-1 ${isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#060b13] border-[#132237]'}`}>
                <span className="text-[10px] uppercase font-bold opacity-70 block">Archivo Registrado</span>
                <span className={`font-bold text-sm block ${isSunlightMode ? 'text-blue-900' : 'text-cyan-300'}`}>{inspectingFile.name}</span>
                <span className="text-[11px] opacity-75 block">Fin de Adquisición: {inspectingFile.createdAt}</span>
              </div>

              {/* Hardware & Calibration */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className={`p-3 rounded-lg border ${isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#060b13] border-[#132237]'}`}>
                  <span className="text-[10px] uppercase font-bold opacity-70 block mb-1">Equipo & Firmware</span>
                  <div className="space-y-1 text-[11px]">
                    <div>Modelo: <strong>Consola ERT/IP (RX 1CH V+I)</strong></div>
                    <div>N° Serie: <strong>{inspectingFile.metadata.serialNumber}</strong></div>
                    <div>Firmware: <strong>{inspectingFile.metadata.firmware}</strong></div>
                  </div>
                </div>

                <div className={`p-3 rounded-lg border ${isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#060b13] border-[#132237]'}`}>
                  <span className="text-[10px] uppercase font-bold opacity-70 block mb-1">Ajustes de Adquisición</span>
                  <div className="space-y-1 text-[11px]">
                    <div>Inyección: <strong>{inspectingFile.metadata.maxCurrentMa} mA @ {inspectingFile.metadata.maxVoltageVp} V</strong></div>
                    <div>Stacks: <strong>{inspectingFile.metadata.minStacks}-{inspectingFile.metadata.maxStacks} (RMS &lt; {inspectingFile.metadata.stackErrorThresholdPct}%)</strong></div>
                    <div>Modo: <strong>{inspectingFile.metadata.isIP ? `TDIP (${inspectingFile.metadata.ipCycleSec}s ciclo)` : 'DC Pura'}</strong></div>
                  </div>
                </div>
              </div>

              {/* Operator */}
              <div className={`p-3 rounded-lg border ${isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#060b13] border-[#132237]'}`}>
                <span className="text-[10px] uppercase font-bold opacity-70 block mb-1">Operador / Responsable Técnico</span>
                <span className={`font-bold ${isSunlightMode ? 'text-black' : 'text-slate-200'}`}>{inspectingFile.metadata.operator}</span>
              </div>

              {/* Cryptographic SHA-256 Hash */}
              <div className={`p-3 rounded-lg border space-y-1.5 ${isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#060b13] border-[#132237]'}`}>
                <div className="flex items-center justify-between">
                  <span className={`text-[10px] uppercase font-bold ${isSunlightMode ? 'text-amber-900' : 'text-amber-400'}`}>Hash Criptográfico de Integridad (SHA-256)</span>
                  <button
                    onClick={() => handleCopyHash(inspectingFile.metadata!.hashSha256)}
                    className={`flex items-center gap-1 text-[10px] font-bold cursor-pointer ${isSunlightMode ? 'text-blue-800 hover:text-black' : 'text-cyan-400 hover:text-cyan-300'}`}
                  >
                    {isHashCopied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
                    <span>{isHashCopied ? '¡Copiado!' : 'Copiar Hash'}</span>
                  </button>
                </div>
                <div className={`p-2 rounded border font-mono text-[10.5px] break-all select-all ${isSunlightMode ? 'bg-white border-black text-black' : 'bg-black/50 border-slate-800 text-amber-300'}`}>
                  {inspectingFile.metadata.hashSha256}
                </div>
                <span className="text-[9.5px] opacity-70 block">
                  Garantiza inmutabilidad y no-repudio de los datos medidos en auditorías técnicas y bancos.
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 4. Rename File Modal */}
      {renamingFile && (
        <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4 backdrop-blur-xs">
          <div
            className={`w-full max-w-md rounded-2xl border p-5 shadow-2xl ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0a121e] border-[#1e3350] text-white'
            }`}
          >
            <h3 className="text-base font-bold uppercase tracking-tight mb-2">
              Renombrar Perfil Geofísico
            </h3>
            <p className="text-sm font-mono opacity-85 mb-3 leading-snug">
              Nomenclatura estándar: PROYECTO_LINEA_ARREGLO_aXX_AAAAMMDD_HHMM
            </p>
            <input
              type="text"
              value={newNameInput}
              onChange={(e) => setNewNameInput(e.target.value)}
              className={`w-full min-h-[48px] px-3 py-2 rounded-xl border font-mono text-sm font-bold focus:outline-none mb-4 ${
                isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#060b13] border-slate-700 text-white focus:border-blue-500'
              }`}
            />
            <div className="flex items-center justify-end gap-3 text-sm font-mono">
              <button
                type="button"
                onClick={() => setRenamingFile(null)}
                className={`min-h-[48px] px-4 py-2 rounded-xl border font-bold cursor-pointer ${
                  isSunlightMode ? 'border-black text-black hover:bg-slate-100' : 'border-slate-700 hover:bg-slate-800'
                }`}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleSaveRename}
                className="min-h-[48px] px-5 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold border border-black cursor-pointer"
              >
                Guardar Nombre
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 4b. Explicit 2-Step Delete Confirmation Modal (§3.1) */}
      {deletingFile && (
        <div className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4 backdrop-blur-xs">
          <div
            className={`w-full max-w-md rounded-2xl border p-5 shadow-2xl ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#140e16] border-rose-500/60 text-white'
            }`}
          >
            <div className="flex items-center gap-2 mb-3">
              <Trash2 className="w-5 h-5 text-rose-500 shrink-0" />
              <h3 className="text-base font-black uppercase tracking-tight">
                Confirmar Eliminación
              </h3>
            </div>
            <p className="text-sm font-mono leading-relaxed mb-4">
              ¿Eliminar definitivamente <strong>{deletingFile.name}</strong> ({deletingFile.pointsCount} cuadripolos ·{' '}
              {(deletingFile.sizeBytes / 1024).toFixed(1)} KB)? Esta acción no se puede deshacer.
            </p>
            <div className="flex items-center justify-end gap-3 text-sm font-mono">
              <button
                type="button"
                disabled={isDeleting}
                onClick={() => setDeletingFile(null)}
                className={`min-h-[48px] px-4 py-2 rounded-xl border font-bold cursor-pointer ${
                  isSunlightMode ? 'border-black text-black hover:bg-slate-100' : 'border-slate-600 hover:bg-slate-800'
                }`}
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={isDeleting}
                onClick={handleConfirmDelete}
                className="min-h-[48px] px-5 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-black border border-black cursor-pointer disabled:opacity-60"
              >
                {isDeleting ? 'Eliminando...' : 'Eliminar Archivo'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 5. Raw Cabinet Preview Modal */}
      {previewContent && activePreviewFile && (
        <div className="fixed inset-0 bg-black/85 z-50 flex items-center justify-center p-3 sm:p-4 backdrop-blur-xs">
          <div
            className={`w-full max-w-4xl max-h-[90dvh] flex flex-col rounded-2xl border shadow-2xl overflow-hidden ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#08101a] border-[#1b2f4a] text-white'
            }`}
          >
            {/* Modal Header */}
            <div className="px-4 py-3 border-b border-slate-700/50 flex flex-wrap items-center justify-between gap-2 shrink-0">
              <div className="flex items-center gap-2">
                <Eye className="w-4 h-4 text-cyan-400" />
                <span className="text-xs font-bold font-mono">
                  Vista Previa de Gabinete: <strong className="text-cyan-300">{previewFilename}</strong>
                </span>
              </div>

              {/* Format Switcher within Preview */}
              <div className="flex items-center gap-1 bg-[#050911] p-1 rounded-lg border border-slate-800 text-[10px] font-mono">
                {['jsonl', 'z2d', 'dat', 'csv'].map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => handlePreview(activePreviewFile, fmt)}
                    className={`px-2 py-0.5 rounded uppercase font-bold cursor-pointer transition-colors ${
                      previewFormat === fmt
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    .{fmt}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopyPreview}
                  className="px-2.5 py-1 rounded text-xs font-mono font-bold bg-[#142338] hover:bg-[#1f3757] text-slate-200 border border-slate-700 flex items-center gap-1 cursor-pointer"
                >
                  {isCopied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{isCopied ? 'Copiado' : 'Copiar'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleDownload(activePreviewFile.name, previewFormat)}
                  className="px-2.5 py-1 rounded text-xs font-mono font-bold bg-emerald-600 hover:bg-emerald-500 text-white flex items-center gap-1 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Descargar</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewContent(null)}
                  className="text-xs px-2.5 py-1 rounded border border-slate-700 hover:bg-slate-800 cursor-pointer"
                >
                  ✕ Cerrar
                </button>
              </div>
            </div>

            {/* Code Body */}
            <pre
              className={`p-4 text-xs font-mono overflow-auto flex-1 ${
                isSunlightMode ? 'bg-slate-50 text-black' : 'bg-[#03060a] text-slate-300'
              }`}
            >
              {previewContent}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
};
