import { useState, useEffect, useRef } from 'react';
import {
  Wifi,
  WifiOff,
  BatteryMedium,
  Play,
  Square,
  StepForward,
  RotateCcw,
  Sliders,
  Activity,
  FolderArchive,
  Layers,
  Sun,
  Moon,
  Volume2,
  VolumeX,
  BookOpen,
  RefreshCw,
  X,
  ShieldCheck,
  CheckCircle2,
  Zap,
  Shield,
  AlertTriangle,
  AlertOctagon,
  CloudLightning,
  Wrench,
  Download,
  Globe,
} from 'lucide-react';
import { Pseudosection } from './components/Pseudosection';
import { ContactTestView } from './components/ContactTestView';
import { SurveyConfigView } from './components/SurveyConfigView';
import { FilesView } from './components/FilesView';
import { RollAlongModal } from './components/RollAlongModal';
import { FieldNotesModal, FieldNote } from './components/FieldNotesModal';
import { ReportModal } from './components/ReportModal';
import { SurveyFinalizedModal } from './components/SurveyFinalizedModal';
import { PreFlightModal, PreFlightCheckData } from './components/PreFlightModal';
import { QuadripolePoint, SequenceConfig } from './utils/ert-math';
import { beeper } from './utils/audio-beeper';

const SESSION_STORAGE_KEY = 'ert_active_session_v1';

interface InstrumentStatus {
  connected: boolean;
  connecting: boolean;
  simulator?: boolean;
  driver?: string;
  state: 'IDLE' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'OFFLINE_BUFFERING';
  progress: number;
  batteryPct: number;
  rssiDbm: number;
  ssid: string;
  ip: string;
  firmware: string;
  transmitterPowerW: number;
  maxVoltageVp: number;
  channels: number;
  temperatureC: number;
  vbatMv?: number;
  vbusV?: number;
  tap?: number;
  armed?: boolean;
  estop?: boolean;
  sdOk?: boolean;
  spMv?: number;
  host?: string;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<'survey' | 'contact' | 'config' | 'files'>('survey');
  const [isSunlightMode, setIsSunlightMode] = useState(true);

  // Safety interlocks (Transmitter 420 V arming, Stop confirmation, New measurement confirmation)
  const [isTxArmed, setIsTxArmed] = useState(false);
  const [showArmTxModal, setShowArmTxModal] = useState(false);
  const [showConfirmStopModal, setShowConfirmStopModal] = useState(false);
  const [showNewMeasurementConfirmModal, setShowNewMeasurementConfirmModal] = useState(false);
  const [showRemeasureModal, setShowRemeasureModal] = useState(false);
  const [remeasureThreshold, setRemeasureThreshold] = useState(2.0);
  const [showUtilitiesPopover, setShowUtilitiesPopover] = useState(false);
  const [showManualIpModal, setShowManualIpModal] = useState(false);
  const [manualIpInput, setManualIpInput] = useState('192.168.4.1');
  const [vbatMinV, setVbatMinV] = useState(11.5);
  const [spDriftMvMin, setSpDriftMvMin] = useState(0);
  const [avgShotMsDisplay, setAvgShotMsDisplay] = useState(1500);
  const [activeSid, setActiveSid] = useState(0);
  const [lastSeqNum, setLastSeqNum] = useState(0);

  // Advanced Hardware Control & Pre-Flight Gate States
  const [isPreFlightOpen, setIsPreFlightOpen] = useState(false);
  const [preFlightData, setPreFlightData] = useState<PreFlightCheckData | null>(null);
  const [isStormAlertActive, setIsStormAlertActive] = useState(false);
  const [holdArmProgress, setHoldArmProgress] = useState(0);
  const [isHoldingArm, setIsHoldingArm] = useState(false);
  const holdArmIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const [countdownSeconds, setCountdownSeconds] = useState<number | null>(null);
  const countdownIntervalRef = useRef<NodeJS.Timeout | null>(null);

  // Modals
  const [isRollAlongOpen, setIsRollAlongOpen] = useState(false);
  const [isFieldNotesOpen, setIsFieldNotesOpen] = useState(false);
  const [isReportOpen, setIsReportOpen] = useState(false);
  const [isFinalizedModalOpen, setIsFinalizedModalOpen] = useState(false);
  const [lastSavedFilename, setLastSavedFilename] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'warning' | 'info' } | null>(null);
  const prevSpSampleRef = useRef<{ spMv: number; ts: number } | null>(null);
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  const didAttemptRestoreRef = useRef(false);

  const showToast = (message: string, type: 'success' | 'warning' | 'info' = 'info') => {
    setToast({ message, type });
    setTimeout(() => {
      setToast((cur) => (cur?.message === message ? null : cur));
    }, 4500);
  };

  const [fieldNotes, setFieldNotes] = useState<FieldNote[]>([]);

  const [soundMuted, setSoundMuted] = useState(false);

  useEffect(() => {
    beeper.enabled = !soundMuted;
  }, [soundMuted]);

  useEffect(() => {
    if (isSunlightMode) {
      document.body.classList.add('sunlight-mode');
    } else {
      document.body.classList.remove('sunlight-mode');
    }
  }, [isSunlightMode]);

  // Telemetry state
  const [instrument, setInstrument] = useState<InstrumentStatus>({
    connected: true,
    connecting: false,
    simulator: true,
    driver: 'SimDriver',
    state: 'IDLE',
    progress: 0,
    batteryPct: 88,
    rssiDbm: -58,
    ssid: 'ERT-Controller',
    ip: '192.168.1.1',
    firmware: '1.0',
    transmitterPowerW: 84,
    maxVoltageVp: 420,
    channels: 1,
    temperatureC: 28.4,
  });

  // Survey session state
  const [isRunning, setIsRunning] = useState(false);
  const [points, setPoints] = useState<QuadripolePoint[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [totalPoints, setTotalPoints] = useState(0);
  const [lastBatch, setLastBatch] = useState<QuadripolePoint[]>([]);
  const [activeElectrodes, setActiveElectrodes] = useState<{ tx: number[]; rx: number[] }>({
    tx: [],
    rx: [],
  });

  // Survey configuration
  const [config, setConfig] = useState<SequenceConfig & { jobName: string }>({
    jobName: 'MINA-VETA01',
    arrayType: 'dd',
    electrodes: 48,
    spacing: 5,
    nMin: 1,
    nMax: 8,
    maxCurrent: 200,
    measureTime: 1.2,
    isIP: true,
    ipCycle: 2,
    tHalfMs: 2000,
    ipWindows: [100, 200, 400, 400, 400, 400],
    minStacks: 2,
    maxStacks: 6,
    stackErrorThreshold: 2.0,
    stackCycles: 4,
    errorThreshold: 2.0,
    miningPreset: 'epithermal_veins',
    transmitterPowerW: 84,
    maxVoltageVp: 420,
    activeMultipliers: [1, 2, 3],
    x0OffsetM: 0,
    remoteElectrodeB: {
      distanceM: 1800,
      azimuthDeg: 90,
      resistanceOhm: 320,
      isGrounded: true,
    },
  });

  // Contact test results
  const [contactSummary, setContactSummary] = useState<any | null>(null);
  const [isLoadingContact, setIsLoadingContact] = useState(false);

  // Pseudosection display options
  const [viewMode, setViewMode] = useState<'rho' | 'ip'>('rho');
  const [selectedPoint, setSelectedPoint] = useState<QuadripolePoint | null>(null);

  // Watchdog state: warns if no reading arrives within max(3 * avgShotMs, 30s) without aborting
  const [watchdogStaleSec, setWatchdogStaleSec] = useState<number | null>(null);
  const lastReadingAtRef = useRef<number>(Date.now());
  const avgShotMsRef = useRef<number>(1200);
  const watchdogWarnedRef = useRef<boolean>(false);

  const eventSourceRef = useRef<EventSource | null>(null);

  const persistSessionMeta = (sid: number, lastSeq: number, jobName: string) => {
    try {
      if (sid > 0) {
        localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ sid, lastSeq, jobName, ts: Date.now() }));
      }
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  };

  const fetchState = async () => {
    try {
      const [instRes, surveyRes] = await Promise.all([
        fetch('/api/instrument/status'),
        fetch('/api/survey/state'),
      ]);
      const instData = await instRes.json();
      const surveyData = await surveyRes.json();

      if (instData.status === 'ok') {
        setInstrument(instData.instrument);
        if (instData.contactSummary) {
          setContactSummary((cur: any) => cur ?? instData.contactSummary);
        }
      }
      if (surveyData.status === 'ok') {
        setIsRunning(surveyData.isRunning);
        setCurrentIndex(surveyData.currentIndex);
        setTotalPoints(surveyData.totalPoints);
        setPoints(surveyData.points || []);
        setConfig(surveyData.config);
        setActiveElectrodes(surveyData.activeElectrodes || { tx: [], rx: [] });
        setLastBatch(surveyData.lastBatch || []);
        const sidNum = Number(surveyData.sid || 0);
        const seqNum = Number(surveyData.lastSeq ?? surveyData.currentIndex ?? 0);
        setActiveSid(sidNum);
        setLastSeqNum(seqNum);
        if (sidNum > 0) {
          persistSessionMeta(sidNum, seqNum, surveyData.config?.jobName || 'LINEA');
        }

        if (!didAttemptRestoreRef.current) {
          didAttemptRestoreRef.current = true;
          try {
            const rawSaved = localStorage.getItem(SESSION_STORAGE_KEY);
            if (rawSaved) {
              const saved = JSON.parse(rawSaved) as { sid?: number; lastSeq?: number };
              if (saved.sid && saved.sid > 0 && sidNum === saved.sid && (surveyData.isRunning || instData.instrument?.state === 'OFFLINE_BUFFERING')) {
                const resyncRes = await fetch('/api/survey/resync', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ sid: saved.sid, lastSeq: saved.lastSeq ?? seqNum }),
                });
                const resyncData = await resyncRes.json();
                if (resyncData.status === 'ok') {
                  showToast(`Sesión restaurada (SID ${saved.sid} · seq ${resyncData.lastSeq ?? seqNum}).`, 'info');
                }
              }
            }
          } catch {
            // Ignore malformed localStorage entry
          }
        }
      }
    } catch (e) {
      console.error(e);
    }
  };

  useEffect(() => {
    fetchState();

    const es = new EventSource('/api/survey/events');
    eventSourceRef.current = es;

    es.addEventListener('connected', () => {
      // Re-sincroniza el estado completo desde el gateway (fuente de verdad en disco) tras suspensión/reconexión SSE
      fetchState();
    });

    es.addEventListener('shot_update', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        const now = Date.now();
        const delta = now - lastReadingAtRef.current;
        if (!data.replay && delta > 150 && delta < 30000) {
          avgShotMsRef.current = Math.round(avgShotMsRef.current * 0.7 + delta * 0.3);
          setAvgShotMsDisplay(avgShotMsRef.current);
        }
        lastReadingAtRef.current = now;
        watchdogWarnedRef.current = false;
        setWatchdogStaleSec(null);

        setCurrentIndex(data.currentIndex);
        setTotalPoints(data.totalPoints);
        setActiveElectrodes(data.activeElectrodes || { tx: [], rx: [] });
        setLastBatch(data.batch || []);
        const sidNum = Number(data.sid || 0);
        const seqNum = Number(data.lastSeq ?? data.seq ?? data.currentIndex ?? 0);
        if (sidNum > 0) {
          setActiveSid(sidNum);
          setLastSeqNum(seqNum);
          persistSessionMeta(sidNum, seqNum, config.jobName);
        }
        if (data.batch) {
          if (!data.replay) {
            beeper.playShotBeep();
          }
          setPoints((prev) => {
            const next = [...prev];
            data.batch.forEach((pt: QuadripolePoint, idx: number) => {
              const targetIdx =
                typeof pt.id === 'number' && pt.id > 0
                  ? pt.id - 1
                  : data.currentIndex - data.batch.length + idx;
              if (targetIdx >= 0) {
                next[targetIdx] = pt;
              }
            });
            return next;
          });
        }
        if (typeof data.batteryPct === 'number') {
          setInstrument((prev) => ({
            ...prev,
            batteryPct: data.batteryPct,
            progress: data.progress ?? prev.progress,
            state: data.state ?? prev.state,
            rssiDbm: data.rssiDbm ?? prev.rssiDbm,
          }));
        }
      } catch (err) {
        console.error(err);
      }
    });

    es.addEventListener('survey_started', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        if (typeof data.sid === 'number' && data.sid > 0) {
          setActiveSid(data.sid);
          setLastSeqNum(Number(data.lastSeq ?? 0));
          persistSessionMeta(data.sid, Number(data.lastSeq ?? 0), config.jobName);
        }
      } catch {
        // ignore
      }
      lastReadingAtRef.current = Date.now();
      watchdogWarnedRef.current = false;
      setWatchdogStaleSec(null);
      setIsRunning(true);
      fetchState();
    });

    es.addEventListener('survey_paused', () => {
      setWatchdogStaleSec(null);
      setIsRunning(false);
    });
    es.addEventListener('survey_stopped', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        if (data.filename) setLastSavedFilename(data.filename);
      } catch {
        // ignore non-JSON payload
      }
      setIsRunning(false);
      fetchState();
    });
    es.addEventListener('survey_completed', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        if (data.filename) setLastSavedFilename(data.filename);
      } catch {
        // ignore non-JSON payload
      }
      setIsRunning(false);
      setIsTxArmed(false);
      beeper.playCompletionChirp();
      fetchState();
      setIsFinalizedModalOpen(true);
    });

    es.addEventListener('remeasure_completed', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        fetchState();
        beeper.playShotBeep();
        if (data.remeasuredCount > 0) {
          showToast(`✓ Remedición completada: ${data.remeasuredCount} puntos actualizados. Error reducido a ${data.newAvgErr}%.`, 'success');
        }
      } catch (err) {
        console.error(err);
      }
    });

    es.addEventListener('instrument_state', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        setInstrument((prev) => ({ ...prev, ...data }));
        if (typeof data.spMv === 'number') {
          const nowTs = Date.now();
          if (prevSpSampleRef.current) {
            const dtMin = Math.max(0.05, (nowTs - prevSpSampleRef.current.ts) / 60000);
            const drift = (data.spMv - prevSpSampleRef.current.spMv) / dtMin;
            setSpDriftMvMin(Number(drift.toFixed(2)));
          }
          prevSpSampleRef.current = { spMv: data.spMv, ts: nowTs };
        }
        if (data.estop === true || data.armed === false) {
          setIsTxArmed(false);
        }
      } catch (err) {
        console.error(err);
      }
    });

    es.addEventListener('driver_error', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        const code = data.code as string | undefined;
        switch (code) {
          case 'E_NOT_ARMED':
            beeper.playWarningBuzz();
            setIsTxArmed(false);
            setIsRunning(false);
            setShowArmTxModal(true);
            showToast('E_NOT_ARMED: Equipo sin armado físico. Ejecute armado de TX.', 'warning');
            break;
          case 'E_SAT_CURRENT':
            beeper.playSaturationTone();
            showToast('E_SAT_CURRENT: Saturación de corriente tras 3 retaps; fila marcada con Weight = 0.', 'warning');
            break;
          case 'E_ADC_CLIP':
            beeper.playSaturationTone();
            showToast('E_ADC_CLIP: Saturación > 4.75 V (95 % FSR). Reduzca I máx o ganancia.', 'warning');
            break;
          case 'E_ADC_DRDY':
            beeper.playWarningBuzz();
            setIsRunning(false);
            setIsTxArmed(false);
            showToast('E_ADC_DRDY: Timeout de conversión tras 1 reintento; secuencia abortada.', 'warning');
            break;
          case 'E_LINK':
            // No abortar secuencia; pasar a OFFLINE_BUFFERING y emitir tono específico de pérdida de enlace
            beeper.playLinkLostTone();
            setInstrument((prev) => ({ ...prev, state: 'OFFLINE_BUFFERING', connected: false }));
            showToast('E_LINK: 3 pongs perdidos (15 s) — OFFLINE_BUFFERING activo sin abortar.', 'warning');
            break;
          case 'E_SEQ_GONE':
            beeper.playWarningBuzz();
            showToast('E_SEQ_GONE: Secuencia expirada en controlador; datos irrecuperables.', 'warning');
            break;
          case 'E_SD':
            beeper.playWarningBuzz();
            setIsRunning(false);
            setIsTxArmed(false);
            setInstrument((prev) => ({ ...prev, sdOk: false, state: 'IDLE', armed: false }));
            showToast('E_SD: Falla de microSD detectada; secuencia detenida por seguridad.', 'warning');
            break;
          default:
            beeper.playWarningBuzz();
            if (data.message) {
              showToast(`Protocolo (${data.driver || 'Gateway'}): ${data.message}`, 'warning');
            }
            break;
        }
      } catch {
        // ignore
      }
    });

    es.addEventListener('contact_test_results', (e: MessageEvent) => {
      try {
        const summary = JSON.parse(e.data);
        setContactSummary(summary);
        if (summary.over10k > 0) beeper.playWarningBuzz();
      } catch (err) {
        console.error(err);
      }
    });

    const interval = setInterval(() => {
      fetch('/api/instrument/status')
        .then((r) => r.json())
        .then((d) => {
          if (d.status === 'ok') setInstrument(d.instrument);
        })
        .catch(() => {});
    }, 5000);

    return () => {
      clearInterval(interval);
      es.close();
    };
  }, []);

  // Watchdog de UI: sin reading en max(3 × t_lectura media, 30 s) ⇒ aviso, sin abortar
  useEffect(() => {
    if (!isRunning) {
      setWatchdogStaleSec(null);
      watchdogWarnedRef.current = false;
      return;
    }

    lastReadingAtRef.current = Date.now();
    const watchdogTimer = setInterval(() => {
      const elapsedMs = Date.now() - lastReadingAtRef.current;
      const thresholdMs = Math.max(30000, 3 * avgShotMsRef.current);
      if (elapsedMs >= thresholdMs) {
        const secs = Math.round(elapsedMs / 1000);
        setWatchdogStaleSec(secs);
        if (!watchdogWarnedRef.current) {
          watchdogWarnedRef.current = true;
          beeper.playWarningBuzz();
          showToast(
            `Watchdog: sin lectura nueva desde hace ${secs} s (umbral ${Math.round(thresholdMs / 1000)} s). Secuencia en espera sin abortar.`,
            'warning'
          );
        }
      }
    }, 1000);

    return () => clearInterval(watchdogTimer);
  }, [isRunning]);

  // Wake Lock API (§3.4): mantiene pantalla activa mientras se está MIDIENDO
  useEffect(() => {
    let active = true;
    const acquireWakeLock = async () => {
      try {
        const nav = navigator as Navigator & {
          wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
        };
        if (isRunning && nav.wakeLock && active) {
          wakeLockRef.current = await nav.wakeLock.request('screen');
        }
      } catch {
        // Ignore on unsupported environments
      }
    };
    const releaseWakeLock = async () => {
      try {
        if (wakeLockRef.current) {
          await wakeLockRef.current.release();
          wakeLockRef.current = null;
        }
      } catch {
        // Ignore
      }
    };

    if (isRunning) {
      acquireWakeLock();
    } else {
      releaseWakeLock();
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && isRunning) {
        acquireWakeLock();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      active = false;
      document.removeEventListener('visibilitychange', handleVisibility);
      releaseWakeLock();
    };
  }, [isRunning]);

  const connectWithHost = async (hostToUse?: string) => {
    try {
      const res = await fetch('/api/instrument/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'connect', ...(hostToUse ? { host: hostToUse } : {}) }),
      });
      const data = await res.json();
      if (data.status === 'ok') {
        setInstrument((prev) => ({
          ...prev,
          connected: true,
          state: data.state ?? prev.state,
          ip: hostToUse || prev.ip,
          host: data.host ?? prev.host,
        }));
        if (activeSid > 0) {
          await fetch('/api/survey/resync', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sid: activeSid, lastSeq: lastSeqNum }),
          }).catch(() => {});
        }
        showToast(`Enlace activo (${data.host || hostToUse || instrument.ip}).`, 'success');
        await fetchState();
        return true;
      }
      showToast(data.error || 'No se pudo establecer enlace con el controlador.', 'warning');
      return false;
    } catch (e) {
      console.error(e);
      showToast('Error de red al intentar conectar con el controlador.', 'warning');
      return false;
    }
  };

  const toggleConnection = async () => {
    if (!instrument.connected) {
      await connectWithHost();
      return;
    }
    try {
      const res = await fetch('/api/instrument/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'disconnect' }),
      });
      const data = await res.json();
      if (data.status === 'ok') {
        setInstrument((prev) => ({ ...prev, connected: false }));
        setIsRunning(false);
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleStartSurvey = async () => {
    try {
      const res = await fetch('/api/survey/start', { method: 'POST' });
      const data = await res.json();
      if (data.status === 'ok') {
        setIsRunning(true);
        setIsTxArmed(true);
        beeper.playShotBeep();
        showToast('✓ Adquisición iniciada con Tx Armado (420 V / 84 W máx).', 'info');
        fetchState();
      } else if (data.error) {
        showToast(`Aviso: ${data.error}`, 'warning');
      }
    } catch (e) {
      console.error(e);
      showToast('Error de conexión con el controlador ERT/IP.', 'warning');
    }
  };

  const isQcPassed = Boolean(
    contactSummary &&
    (
      Array.isArray(contactSummary.badElectrodes)
        ? contactSummary.badElectrodes.length === 0
        : true
    ) &&
    (
      typeof contactSummary.over5k === 'number'
        ? contactSummary.over5k === 0
        : true
    ) &&
    (
      typeof contactSummary.criticalCount === 'number'
        ? contactSummary.criticalCount === 0
        : true
    )
  );

  const handleEmergencyStop = async () => {
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }
    setCountdownSeconds(null);
    cancelHoldArm();
    setShowArmTxModal(false);

    try {
      await fetch('/api/instrument/emergency-stop', { method: 'POST' });
    } catch (e) {
      console.error(e);
    }

    setIsRunning(false);
    setIsTxArmed(false);
    beeper.playWarningBuzz();
    showToast('🛑 PARADA DE EMERGENCIA: Transmisor desarmado inmediatamente a 0 V.', 'warning');
    fetchState();
  };

  const handleToggleStormAlert = async () => {
    if (!isStormAlertActive) {
      try {
        await fetch('/api/instrument/storm-alert', { method: 'POST' });
      } catch (e) {
        console.error(e);
      }
      setIsRunning(false);
      setIsTxArmed(false);
      setIsStormAlertActive(true);
      beeper.playWarningBuzz();
      showToast('⚡ ALERTA DE TORMENTA: Transmisor desconectado y picas a tierra de seguridad.', 'warning');
    } else {
      setIsStormAlertActive(false);
      showToast('Alerta de tormenta desactivada. Línea reconectada.', 'info');
    }
  };

  const requestStartSurvey = async () => {
    if (isStormAlertActive) {
      showToast('Inyección bloqueada: Alerta de tormenta eléctrica activa.', 'warning');
      return;
    }
    if (instrument.sdOk === false) {
      beeper.playWarningBuzz();
      showToast('E_SD: microSD no disponible; inicio bloqueado por seguridad.', 'warning');
      return;
    }
    if (instrument.estop === true) {
      beeper.playWarningBuzz();
      showToast('E-STOP físico activo: libere el pulsador antes de armar el transmisor.', 'warning');
      return;
    }

    try {
      const res = await fetch('/api/instrument/preflight-check');
      const data: PreFlightCheckData = await res.json();
      setPreFlightData(data);

      if (!data.allPassed) {
        setIsPreFlightOpen(true);
        beeper.playWarningBuzz();
        return;
      }
    } catch (e) {
      console.error(e);
      if (!isQcPassed) {
        showToast(
          'Inyección bloqueada por seguridad: Se requiere verificación de contacto de electrodos (QC Picas < 5.0 kΩ) antes de armar el transmisor.',
          'warning'
        );
        setActiveTab('contact');
        return;
      }
    }

    if (!isTxArmed) {
      setShowArmTxModal(true);
      return;
    }
    handleStartSurvey();
  };

  const startHoldArm = () => {
    if (isTxArmed) {
      disarmTx();
      return;
    }
    setIsHoldingArm(true);
    setHoldArmProgress(0);
    const start = Date.now();
    const duration = 1800; // 1.8 seconds hold to prevent accidental arming

    holdArmIntervalRef.current = setInterval(() => {
      const elapsed = Date.now() - start;
      const progress = Math.min(100, Math.round((elapsed / duration) * 100));
      setHoldArmProgress(progress);

      if (progress >= 100) {
        if (holdArmIntervalRef.current) {
          clearInterval(holdArmIntervalRef.current);
          holdArmIntervalRef.current = null;
        }
        setIsHoldingArm(false);
        setHoldArmProgress(0);
        setShowArmTxModal(false);
        startArmCountdown();
      }
    }, 40);
  };

  const cancelHoldArm = () => {
    if (holdArmIntervalRef.current) {
      clearInterval(holdArmIntervalRef.current);
      holdArmIntervalRef.current = null;
    }
    setIsHoldingArm(false);
    setHoldArmProgress(0);
  };

  const startArmCountdown = () => {
    setCountdownSeconds(3);
    beeper.playShotBeep();

    let count = 3;
    countdownIntervalRef.current = setInterval(() => {
      count -= 1;
      if (count > 0) {
        setCountdownSeconds(count);
        beeper.playShotBeep();
      } else {
        if (countdownIntervalRef.current) {
          clearInterval(countdownIntervalRef.current);
          countdownIntervalRef.current = null;
        }
        setCountdownSeconds(null);
        setIsTxArmed(true);
        beeper.playCompletionChirp();
        handleStartSurvey();
      }
    }, 1000);
  };

  const cancelCountdown = () => {
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }
    setCountdownSeconds(null);
    showToast('Armado de transmisor cancelado por el operador.', 'info');
  };

  const handleArmAndStart = () => {
    setShowArmTxModal(false);
    startArmCountdown();
  };

  const disarmTx = () => {
    setIsTxArmed(false);
    if (isRunning) {
      handlePauseSurvey();
    }
    showToast('Transmisor desarmado y puesto en modo seguro (0 V).', 'info');
  };

  const handlePauseSurvey = async () => {
    try {
      const res = await fetch('/api/survey/pause', { method: 'POST' });
      const data = await res.json();
      if (data.status === 'ok') {
        setIsRunning(false);
        showToast('Adquisición en pausa.', 'info');
      }
    } catch (e) {
      console.error(e);
    }
  };

  const requestStopSurvey = () => {
    if (isRunning || (currentIndex > 0 && currentIndex < totalPoints)) {
      setShowConfirmStopModal(true);
      return;
    }
    executeStopSurvey();
  };

  const executeStopSurvey = async () => {
    setShowConfirmStopModal(false);
    await handleStopSurvey();
    setIsTxArmed(false);
  };

  const handleStopSurvey = async () => {
    try {
      const res = await fetch('/api/survey/stop', { method: 'POST' });
      const data = await res.json();
      if (data.status === 'ok') {
        setIsRunning(false);
        setIsTxArmed(false);
        if (data.filename) setLastSavedFilename(data.filename);
        beeper.playCompletionChirp();
        await fetchState();
        setIsFinalizedModalOpen(true);
        showToast(
          `✓ Línea finalizada. ${data.recordedPoints || points.length} puntos guardados en ${data.filename || config.jobName + '.jsonl'}.`,
          'success'
        );
      }
    } catch (e) {
      console.error(e);
      showToast('Error al comunicar finalización con el instrumento.', 'warning');
    }
  };

  const handleStepSurvey = async () => {
    try {
      const res = await fetch('/api/survey/step', { method: 'POST' });
      const data = await res.json();
      if (data.status === 'ok') {
        beeper.playShotBeep();
        showToast(`Disparo individual completado (+1 lectura V+I).`, 'info');
        fetchState();
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleRemeasure = async (customThreshold?: number) => {
    const thresh = customThreshold ?? remeasureThreshold;
    try {
      showToast(`Ejecutando remedición (restacking) para puntos con error > ${thresh}%...`, 'info');
      const res = await fetch('/api/survey/remeasure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threshold: thresh }),
      });
      const data = await res.json();
      if (data.status === 'ok') {
        beeper.playShotBeep();
        await fetchState();
        if (data.remeasuredCount > 0) {
          showToast(
            `✓ Remedición exitosa: ${data.remeasuredCount} puntos recalculados. Error promedio reducido a ${data.newAvgErr}%.`,
            'success'
          );
        } else {
          showToast(
            `✓ Control QC Óptimo: Todos los puntos tienen error < ${data.threshold}%. Sin anomalías detectadas.`,
            'info'
          );
        }
      }
    } catch (e) {
      console.error(e);
      showToast('Error al comunicar con el equipo para remedir.', 'warning');
    }
  };

  const handleResetSurvey = async () => {
    setShowNewMeasurementConfirmModal(false);
    try {
      const res = await fetch('/api/survey/reset', { method: 'POST' });
      const data = await res.json();
      if (data.status === 'ok') {
        setCurrentIndex(0);
        setTotalPoints(data.totalPoints);
        setIsRunning(false);
        setIsTxArmed(false);
        setLastSavedFilename(null);
        setActiveSid(0);
        setLastSeqNum(0);
        try {
          localStorage.removeItem(SESSION_STORAGE_KEY);
        } catch {
          // ignore
        }
        showToast('Línea reiniciada para nueva medición.', 'info');
        await fetchState();
      }
    } catch (e) {
      console.error(e);
      showToast('Error al reiniciar la secuencia en el equipo.', 'warning');
    }
  };

  const handleDirectExportZ2D = async () => {
    let targetFilename = lastSavedFilename;
    if (!targetFilename) {
      try {
        const res = await fetch('/api/files');
        const data = await res.json();
        if (data.status === 'ok' && Array.isArray(data.files) && data.files.length > 0) {
          targetFilename = data.files[0].name;
        }
      } catch {
        // ignore
      }
    }
    if (!targetFilename) {
      showToast('No hay archivo JSONL finalizado todavía; revise Archivos.', 'warning');
      setActiveTab('files');
      return;
    }
    const x0Param = config.x0OffsetM ? `&x0=${encodeURIComponent(config.x0OffsetM)}` : '';
    const url = `/api/files/${encodeURIComponent(targetFilename)}/export?format=z2d${x0Param}`;
    const link = document.createElement('a');
    link.href = url;
    link.download = `${targetFilename.replace(/\.[^.]+$/, '')}.z2d`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast(`Exportando ${targetFilename.replace(/\.[^.]+$/, '')}.z2d...`, 'success');
  };

  const handleRunContactTest = async () => {
    setIsLoadingContact(true);
    try {
      const res = await fetch('/api/instrument/contact-test', { method: 'POST' });
      const data = await res.json();
      if (data.status === 'ok') {
        setContactSummary(data.summary);
        if (data.summary.over10k > 0) beeper.playWarningBuzz();
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsLoadingContact(false);
    }
  };

  const handleSaveConfig = async (newCfg: SequenceConfig & { jobName: string }) => {
    try {
      const res = await fetch('/api/survey/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newCfg),
      });
      const data = await res.json();
      if (data.status === 'ok') {
        setConfig(data.config);
        fetchState();
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleAddNote = (note: Omit<FieldNote, 'id' | 'timestamp'>) => {
    const newNote: FieldNote = {
      ...note,
      id: `${Date.now()}`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
    setFieldNotes((prev) => [newNote, ...prev]);
  };

  const handleDeleteNote = (id: string) => {
    setFieldNotes((prev) => prev.filter((n) => n.id !== id));
  };

  const handleApplyRollAlong = async (newJobName: string, shiftElectrodes: number, x0OffsetM: number) => {
    const updated = { ...config, jobName: newJobName, x0OffsetM };
    await handleSaveConfig(updated);
    showToast(
      `✓ Roll-Along configurado: ${newJobName} (+${shiftElectrodes} electrodos · x₀=${x0OffsetM} m en .z2d/.dat).`,
      'success'
    );
  };

  const progressPct = totalPoints > 0 ? Math.round((currentIndex / totalPoints) * 100) : 0;
  const avgError =
    points.length > 0
      ? (points.reduce((acc, p) => acc + (p.err || 0), 0) / points.length).toFixed(2)
      : '0.00';

  return (
    <div
      className={`h-[100dvh] w-full max-h-[100dvh] flex flex-col overflow-hidden select-none transition-colors font-sans ${
        isSunlightMode ? 'bg-[#f8fafc] text-black' : 'bg-[#06090f] text-[#dce7f5]'
      }`}
    >
      {/* 1. Slim Glove-Ready Header (>=48px targets, >=14px text, single E-STOP) */}
      <header
        className={`min-h-[56px] px-2 sm:px-4 py-1 flex items-center justify-between border-b shrink-0 z-30 transition-colors shadow-sm relative ${
          isSunlightMode
            ? 'bg-white border-black text-black'
            : 'bg-gradient-to-r from-[#0a101b] via-[#0e1726] to-[#0a101b] border-[#18273e] text-white'
        }`}
      >
        {/* Brand & Link Status Tag */}
        <div className="flex items-center gap-2">
          <div
            className={`px-2.5 py-1.5 rounded-lg flex items-center gap-1.5 font-mono font-black text-sm border tracking-wider ${
              isSunlightMode
                ? 'bg-black text-white border-black'
                : 'bg-sky-900/50 text-sky-200 border-sky-400/50'
            }`}
          >
            <span className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse" />
            <span>ERT/IP</span>
          </div>

          <button
            type="button"
            onClick={toggleConnection}
            className={`min-h-[48px] flex items-center gap-2 px-3 py-1.5 rounded-lg text-sm font-mono font-bold border transition-all cursor-pointer ${
              instrument.state === 'OFFLINE_BUFFERING'
                ? isSunlightMode
                  ? 'bg-amber-200 text-black border-black'
                  : 'bg-amber-950/60 text-amber-200 border-amber-400'
                : instrument.connected
                ? isSunlightMode
                  ? 'bg-emerald-100 text-emerald-950 border-black'
                  : 'bg-[#092219] text-emerald-300 border-emerald-500/60'
                : isSunlightMode
                ? 'bg-rose-100 text-rose-950 border-black'
                : 'bg-[#291017] text-rose-300 border-rose-500/60'
            }`}
            title="Enlace Wi-Fi con consola ERT/IP"
          >
            {instrument.connected ? (
              <>
                <Wifi className={`w-4 h-4 ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`} />
                <span className="hidden sm:inline">{instrument.rssiDbm} dBm</span>
              </>
            ) : (
              <>
                <WifiOff className={`w-4 h-4 ${isSunlightMode ? 'text-rose-800' : 'text-rose-400'}`} />
                <span className="hidden sm:inline">
                  {instrument.state === 'OFFLINE_BUFFERING' ? 'BUFFER' : 'Sin Enlace'}
                </span>
              </>
            )}
          </button>
        </div>

        {/* Compact Telemetry Summary (Desktop/Tablet >= lg) */}
        <div className="hidden lg:flex items-center gap-4 text-sm font-mono font-bold">
          <div className="flex items-center gap-1.5">
            <Activity className={`w-4 h-4 ${isSunlightMode ? 'text-blue-800' : 'text-cyan-400'}`} />
            <span>
              {instrument.state} · {instrument.progress}%
            </span>
          </div>
          <span className="opacity-30">│</span>
          <div className="flex items-center gap-1.5">
            <BatteryMedium className={`w-4 h-4 ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`} />
            <span>{instrument.batteryPct}%</span>
          </div>
          <span className="opacity-30">│</span>
          <div className="flex items-center gap-1.5">
            <Zap className={`w-4 h-4 ${isSunlightMode ? 'text-amber-800' : 'text-amber-400'}`} />
            <span>TX ≤ 84 W · 420 V</span>
          </div>
        </div>

        {/* Right Controls: Single E-STOP + Sunlight/Night + Tools Popover */}
        <div className="flex items-center gap-2 text-sm font-mono shrink-0">
          <button
            type="button"
            onClick={handleEmergencyStop}
            className="min-h-[48px] px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white font-black text-sm flex items-center gap-1.5 border-2 border-red-900 dark:border-red-300 shadow cursor-pointer shrink-0"
            title="PARADA DE EMERGENCIA INMEDIATA: Desarma el transmisor (0 V)"
          >
            <AlertOctagon className="w-4 h-4 fill-current shrink-0" />
            <span>E-STOP</span>
          </button>

          <button
            type="button"
            onClick={() => setIsSunlightMode(!isSunlightMode)}
            className={`min-h-[48px] flex items-center gap-1.5 px-3 py-2 rounded-xl border font-bold text-sm cursor-pointer transition-all shrink-0 ${
              isSunlightMode
                ? 'bg-amber-300 text-black border-black'
                : 'bg-[#101b2c] text-amber-300 border-amber-500/40 hover:bg-[#182942]'
            }`}
            title="Alternar tema Sol / Noche"
          >
            {isSunlightMode ? <Sun className="w-4 h-4 text-black" /> : <Moon className="w-4 h-4 text-amber-400" />}
            <span className="hidden sm:inline">{isSunlightMode ? 'Sol' : 'Noche'}</span>
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setShowUtilitiesPopover((v) => !v)}
              className={`min-h-[48px] flex items-center gap-1.5 px-3 py-2 rounded-xl border font-bold text-sm cursor-pointer transition-colors shrink-0 ${
                showUtilitiesPopover || isStormAlertActive
                  ? isSunlightMode
                    ? 'bg-black text-white border-black'
                    : 'bg-cyan-500 text-black border-cyan-300'
                  : isSunlightMode
                  ? 'bg-slate-100 border-black text-black hover:bg-slate-200'
                  : 'bg-[#101b2c] border-[#22395a] text-white hover:bg-[#182942]'
              }`}
              title="Herramientas de campo"
            >
              <Wrench className="w-4 h-4 shrink-0" />
              <span className="hidden md:inline">Herramientas</span>
              {(isStormAlertActive || fieldNotes.length > 0) && (
                <span className="w-2 h-2 rounded-full bg-amber-500 inline-block" />
              )}
            </button>

            {showUtilitiesPopover && (
              <div
                className={`absolute right-0 top-[calc(100%+6px)] w-72 rounded-2xl border p-3 shadow-2xl z-50 flex flex-col gap-2 font-mono text-sm ${
                  isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0b1322] border-[#294369] text-white'
                }`}
              >
                <div className="flex items-center justify-between pb-1.5 border-b border-slate-500/30">
                  <span className="font-bold">Utilidades de Campo</span>
                  <button
                    type="button"
                    onClick={() => setShowUtilitiesPopover(false)}
                    className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-lg border border-slate-500/40 cursor-pointer"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                <button
                  type="button"
                  onClick={async () => {
                    setShowUtilitiesPopover(false);
                    try {
                      const res = await fetch('/api/instrument/preflight-check');
                      const data = await res.json();
                      setPreFlightData(data);
                    } catch (e) {
                      console.error(e);
                    }
                    setIsPreFlightOpen(true);
                  }}
                  className={`min-h-[48px] px-3 py-2 rounded-xl border font-bold flex items-center justify-between cursor-pointer ${
                    isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#101c2f] border-cyan-500/40 text-cyan-200'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4" />
                    Pre-Vuelo (3 puntos)
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setShowUtilitiesPopover(false);
                    handleToggleStormAlert();
                  }}
                  className={`min-h-[48px] px-3 py-2 rounded-xl border font-bold flex items-center justify-between cursor-pointer ${
                    isStormAlertActive
                      ? 'bg-amber-400 text-black border-black'
                      : isSunlightMode
                      ? 'bg-purple-50 border-black text-purple-950'
                      : 'bg-[#18131d] border-purple-500/40 text-purple-200'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <CloudLightning className="w-4 h-4" />
                    {isStormAlertActive ? 'Tormenta ACTIVA' : 'Alerta Tormenta'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setShowUtilitiesPopover(false);
                    setIsFieldNotesOpen(true);
                  }}
                  className={`min-h-[48px] px-3 py-2 rounded-xl border font-bold flex items-center justify-between cursor-pointer ${
                    isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#101b2c] border-slate-700 text-slate-100'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <BookOpen className="w-4 h-4" />
                    Notas de Terreno ({fieldNotes.length})
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setShowUtilitiesPopover(false);
                    setIsReportOpen(true);
                  }}
                  className={`min-h-[48px] px-3 py-2 rounded-xl border font-bold flex items-center justify-between cursor-pointer ${
                    isSunlightMode ? 'bg-emerald-100 border-black text-emerald-950' : 'bg-[#0a201b] border-emerald-500/50 text-emerald-200'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4" />
                    Reporte QC
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setSoundMuted(!soundMuted);
                  }}
                  className={`min-h-[48px] px-3 py-2 rounded-xl border font-bold flex items-center justify-between cursor-pointer ${
                    isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#101b2c] border-slate-700 text-slate-100'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    {soundMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
                    {soundMuted ? 'Audio Silenciado' : 'Audio Activo'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setShowUtilitiesPopover(false);
                    setShowManualIpModal(true);
                  }}
                  className={`min-h-[48px] px-3 py-2 rounded-xl border font-bold flex items-center justify-between cursor-pointer ${
                    isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#101b2c] border-slate-700 text-slate-100'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <Globe className="w-4 h-4" />
                    IP Manual ({instrument.ip})
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Permanent Simulator Banner when SimDriver is active */}
      {(instrument.simulator || instrument.driver === 'SimDriver') && (
        <div
          className={`px-3 py-1.5 text-sm font-mono font-bold flex items-center justify-between border-b shrink-0 z-30 ${
            isSunlightMode
              ? 'bg-amber-300 text-black border-black'
              : 'bg-amber-950/80 text-amber-200 border-amber-500/50'
          }`}
          role="status"
        >
          <span>SIMULADOR · Driver: {instrument.driver || 'SimDriver'} · Datos sintéticos de prueba</span>
          <span className="px-2 py-0.5 rounded bg-amber-500 text-black text-xs font-black uppercase tracking-wider shrink-0">
            SIMULADOR
          </span>
        </div>
      )}

      {/* Watchdog / OFFLINE_BUFFERING Non-Aborting Link Banner */}
      {(instrument.state === 'OFFLINE_BUFFERING' || watchdogStaleSec !== null) && (
        <div
          className={`px-3 py-1.5 text-sm font-mono font-bold flex items-center justify-between border-b shrink-0 z-30 ${
            isSunlightMode
              ? 'bg-amber-200 text-black border-black'
              : 'bg-amber-950/85 text-amber-200 border-amber-500/60'
          }`}
          role="status"
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            {instrument.state === 'OFFLINE_BUFFERING'
              ? 'E_LINK · OFFLINE_BUFFERING: 3 pongs perdidos — adquisición continúa en búfer local (sin abortar).'
              : `Watchdog: sin lectura desde hace ${watchdogStaleSec} s — en espera sin abortar.`}
          </span>
          <span className="text-xs px-2 py-0.5 rounded bg-amber-500 text-black font-black uppercase">
            {instrument.state === 'OFFLINE_BUFFERING' ? 'OFFLINE_BUFFERING' : 'WATCHDOG'}
          </span>
        </div>
      )}

      {/* Lightning Storm Safety Banner */}
      {isStormAlertActive && (
        <div className="bg-amber-500 text-black px-4 py-2 text-xs font-bold font-mono flex items-center justify-between z-40 border-b border-black animate-pulse">
          <div className="flex items-center gap-2">
            <CloudLightning className="w-4 h-4 text-black shrink-0" />
            <span>
              ⚡ ALERTA DE TORMENTA ELÉCTRICA ACTIVA: Inyección de corriente desconectada por seguridad atmosférica. Picas y líneas aisladas contra transitorios de rayo.
            </span>
          </div>
          <button
            onClick={handleToggleStormAlert}
            className="px-2 py-0.5 rounded bg-black text-white hover:bg-slate-800 text-[10px] font-bold cursor-pointer shrink-0"
          >
            Reanudar Operación
          </button>
        </div>
      )}

      {/* Floating High-Contrast Toast Notification */}
      {toast && (
        <div className="absolute top-11 inset-x-2 z-50 flex justify-center pointer-events-none">
          <div
            className={`pointer-events-auto px-4 py-2.5 rounded-xl border shadow-2xl flex items-center gap-2.5 text-xs font-mono font-bold max-w-lg ${
              toast.type === 'success'
                ? isSunlightMode
                  ? 'bg-emerald-100 text-emerald-950 border-black ring-1 ring-black'
                  : 'bg-[#081f18] text-emerald-200 border-emerald-400 shadow-emerald-950/70 ring-1 ring-emerald-500/30'
                : toast.type === 'warning'
                ? isSunlightMode
                  ? 'bg-amber-100 text-amber-950 border-black ring-1 ring-black'
                  : 'bg-[#291b0c] text-amber-200 border-amber-400 shadow-amber-950/70 ring-1 ring-amber-500/30'
                : isSunlightMode
                ? 'bg-slate-100 text-slate-950 border-black ring-1 ring-black'
                : 'bg-[#0d1c30] text-cyan-200 border-cyan-400 shadow-cyan-950/70 ring-1 ring-cyan-500/30'
            }`}
          >
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
            <span className="flex-1">{toast.message}</span>
            <button onClick={() => setToast(null)} className="p-0.5 hover:opacity-75 shrink-0 cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* 2. Main Executive Stage (Fitted 100% viewport) */}
      <div className="flex-1 min-h-0 flex flex-col p-1 sm:p-2 overflow-hidden">
        {activeTab === 'survey' && (
          <div className="flex-1 min-h-0 flex flex-col gap-1.5 overflow-hidden">
            {/* Top Command Context Bar (>=14px) */}
            <div
              className={`px-3 py-1.5 rounded-xl border flex items-center justify-between text-sm font-mono shrink-0 shadow-sm gap-2 overflow-hidden ${
                isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0a101b] border-[#18273e] text-white'
              }`}
            >
              <div className="flex items-center gap-2 min-w-0">
                <span className={`font-extrabold tracking-tight truncate ${isSunlightMode ? 'text-blue-900' : 'text-cyan-400'}`}>
                  {config.jobName}
                </span>
                <span className="opacity-40">│</span>
                <span className="font-semibold whitespace-nowrap">
                  {config.arrayType.toUpperCase()} · {config.electrodes}p · a={config.spacing}&nbsp;m
                </span>
              </div>

              <div className="flex items-center gap-2.5 shrink-0">
                {isTxArmed || instrument.armed ? (
                  <button
                    type="button"
                    onClick={disarmTx}
                    className={`min-h-[40px] px-2.5 py-1 rounded-lg text-sm font-bold border flex items-center gap-1.5 cursor-pointer shrink-0 ${
                      isSunlightMode
                        ? 'bg-amber-200 text-black border-black'
                        : 'bg-amber-500/20 text-amber-300 border-amber-400/60'
                    }`}
                    title="Transmisor armado (hasta 420 V / 84 W). Clic para desarmar."
                  >
                    <Zap className="w-4 h-4" />
                    <span>TX 420 V</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setShowArmTxModal(true)}
                    className={`min-h-[40px] px-2.5 py-1 rounded-lg text-sm font-bold border flex items-center gap-1.5 cursor-pointer shrink-0 ${
                      isSunlightMode
                        ? 'bg-slate-100 text-slate-900 border-black'
                        : 'bg-[#111c2e] text-slate-200 border-slate-600'
                    }`}
                    title="Transmisor en modo seguro (0 V)"
                  >
                    <Shield className="w-4 h-4" />
                    <span>TX 0 V</span>
                  </button>
                )}

                <span className="opacity-40">│</span>
                <span className="font-bold">
                  {progressPct}% ({currentIndex}/{totalPoints})
                </span>
                <span className="hidden md:inline opacity-40">│</span>
                <span className="hidden md:inline font-bold">
                  RMS Stack: {avgError}%
                </span>
              </div>
            </div>

            {/* Middle Main Pseudosection + Live Telemetry Side Panel */}
            <Pseudosection
              points={points}
              totalElectrodes={config.electrodes}
              spacing={config.spacing}
              activeElectrodes={activeElectrodes}
              selectedPoint={selectedPoint}
              onSelectPoint={setSelectedPoint}
              viewMode={viewMode}
              onToggleViewMode={setViewMode}
              errorThreshold={config.errorThreshold || 2.0}
              isSunlightMode={isSunlightMode}
              lastBatch={lastBatch}
              liveTelemetry={{
                connected: instrument.connected,
                state: instrument.state,
                rssiDbm: instrument.rssiDbm,
                vbatMv: instrument.vbatMv,
                vbusV: instrument.vbusV,
                tap: instrument.tap,
                armed: isTxArmed || Boolean(instrument.armed),
                estop: instrument.estop,
                sdOk: instrument.sdOk,
                spMv: instrument.spMv,
                progress: instrument.progress,
              }}
              iSetMa={config.maxCurrent ?? 200}
              maxStacks={config.maxStacks ?? 6}
              nMax={config.nMax ?? 8}
              currentIndex={currentIndex}
              totalPoints={totalPoints}
              avgShotMs={avgShotMsDisplay}
              spDriftMvMin={spDriftMvMin}
              contactValuesKohm={contactSummary?.values || []}
              vbatMinV={vbatMinV}
              onChangeVbatMinV={setVbatMinV}
            />

            {/* §3.3 State-Driven Bottom Control Strip (Primary >= 64px, no duplicate E-STOP) */}
            <div
              className={`p-2 rounded-xl border flex flex-col gap-2 shrink-0 shadow-lg ${
                isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#09101a] border-[#18273e] text-white'
              }`}
            >
              {/* Single-Line Progress Bar */}
              <div
                className={`w-full h-1.5 rounded-full overflow-hidden border ${
                  isSunlightMode ? 'bg-slate-200 border-black' : 'bg-[#060b13] border-[#142033]'
                }`}
              >
                <div
                  style={{ width: `${progressPct}%` }}
                  className={`h-full transition-all duration-300 ${
                    isSunlightMode ? 'bg-black' : 'bg-gradient-to-r from-blue-600 via-sky-400 to-emerald-400'
                  }`}
                />
              </div>

              {(() => {
                const isOfflineBuffering = instrument.state === 'OFFLINE_BUFFERING';
                const isDisconnected = !instrument.connected && !isOfflineBuffering;
                const isCompleted = !isRunning && currentIndex >= totalPoints && totalPoints > 0;
                const isArmedReady = instrument.connected && isQcPassed && (isTxArmed || Boolean(instrument.armed));

                if (isOfflineBuffering) {
                  return (
                    <div className="flex flex-col sm:flex-row items-stretch gap-2 w-full">
                      <button
                        type="button"
                        onClick={() => connectWithHost(instrument.ip || manualIpInput)}
                        className={`flex-1 min-h-[64px] px-4 py-3 rounded-xl text-base font-black border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-amber-400 hover:bg-amber-500 text-black border-black'
                            : 'bg-amber-600 hover:bg-amber-500 text-black border-amber-300'
                        }`}
                      >
                        <RefreshCw className="w-5 h-5" />
                        <span>Reconectar</span>
                      </button>
                      <div
                        className={`min-h-[64px] px-4 py-3 rounded-xl border text-sm font-mono font-bold flex items-center justify-center text-center ${
                          isSunlightMode
                            ? 'bg-rose-100 border-black text-rose-950'
                            : 'bg-rose-950/60 border-rose-500/60 text-rose-200'
                        }`}
                      >
                        «Parar = pulsador físico»
                      </div>
                    </div>
                  );
                }

                if (isDisconnected) {
                  return (
                    <div className="flex flex-col sm:flex-row items-stretch gap-2 w-full">
                      <button
                        type="button"
                        onClick={() => connectWithHost()}
                        className={`flex-1 min-h-[64px] px-4 py-3 rounded-xl text-base font-black border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-emerald-700 hover:bg-emerald-800 text-white border-black'
                            : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-400'
                        }`}
                      >
                        <Wifi className="w-5 h-5" />
                        <span>Conectar</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowManualIpModal(true)}
                        className={`min-h-[64px] px-4 py-3 rounded-xl text-sm font-mono font-bold border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-slate-100 hover:bg-slate-200 text-black border-black'
                            : 'bg-[#101b2c] hover:bg-[#182840] text-cyan-200 border-[#263f63]'
                        }`}
                      >
                        <Globe className="w-4 h-4" />
                        <span>IP manual 192.168.4.1</span>
                      </button>
                    </div>
                  );
                }

                if (isRunning) {
                  return (
                    <div className="flex flex-col sm:flex-row items-stretch gap-2 w-full">
                      <button
                        type="button"
                        onClick={requestStopSurvey}
                        className={`flex-1 min-h-[64px] px-4 py-3 rounded-xl text-base font-black border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-rose-700 hover:bg-rose-800 text-white border-black'
                            : 'bg-rose-700 hover:bg-rose-600 text-white border-rose-400'
                        }`}
                      >
                        <Square className="w-5 h-5 fill-current" />
                        <span>ABORTAR (sw)</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsFieldNotesOpen(true)}
                        className={`min-h-[64px] px-4 py-3 rounded-xl text-sm font-bold border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-slate-100 hover:bg-slate-200 text-black border-black'
                            : 'bg-[#101b2c] hover:bg-[#182840] text-slate-100 border-[#263f63]'
                        }`}
                      >
                        <BookOpen className="w-4 h-4" />
                        <span>Nota rápida ({fieldNotes.length})</span>
                      </button>
                    </div>
                  );
                }

                if (isCompleted) {
                  return (
                    <div className="flex flex-col sm:flex-row items-stretch gap-2 w-full">
                      <button
                        type="button"
                        onClick={handleDirectExportZ2D}
                        className={`flex-1 min-h-[64px] px-4 py-3 rounded-xl text-base font-black border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-blue-700 hover:bg-blue-800 text-white border-black'
                            : 'bg-blue-600 hover:bg-blue-500 text-white border-blue-400'
                        }`}
                      >
                        <Download className="w-5 h-5" />
                        <span>Exportar .z2d</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsRollAlongOpen(true)}
                        className={`min-h-[64px] px-4 py-3 rounded-xl text-sm font-bold border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-slate-100 hover:bg-slate-200 text-black border-black'
                            : 'bg-[#101b2c] hover:bg-[#182840] text-blue-200 border-[#263f63]'
                        }`}
                      >
                        <RefreshCw className="w-4 h-4" />
                        <span>Roll-Along</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowNewMeasurementConfirmModal(true)}
                        className={`min-h-[64px] px-4 py-3 rounded-xl text-sm font-bold border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-amber-100 hover:bg-amber-200 text-black border-black'
                            : 'bg-[#1f1911] hover:bg-[#2d2418] text-amber-200 border-amber-500/50'
                        }`}
                      >
                        <RotateCcw className="w-4 h-4" />
                        <span>Nueva medición</span>
                      </button>
                    </div>
                  );
                }

                if (isArmedReady) {
                  return (
                    <div className="flex flex-col sm:flex-row items-stretch gap-2 w-full">
                      <button
                        type="button"
                        onClick={handleStartSurvey}
                        className={`flex-1 min-h-[64px] px-4 py-3 rounded-xl text-base font-black border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-emerald-700 hover:bg-emerald-800 text-white border-black'
                            : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-400'
                        }`}
                      >
                        <Play className="w-5 h-5 fill-current" />
                        <span>Iniciar</span>
                      </button>
                      {currentIndex > 0 && (
                        <>
                          <button
                            type="button"
                            onClick={handleStepSurvey}
                            className={`min-h-[64px] px-4 py-3 rounded-xl text-sm font-bold border flex items-center justify-center gap-2 cursor-pointer ${
                              isSunlightMode
                                ? 'bg-slate-100 hover:bg-slate-200 text-black border-black'
                                : 'bg-[#101b2c] hover:bg-[#182840] text-slate-100 border-[#263f63]'
                            }`}
                          >
                            <StepForward className="w-4 h-4" />
                            <span>+1</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setShowRemeasureModal(true)}
                            className={`min-h-[64px] px-4 py-3 rounded-xl text-sm font-bold border flex items-center justify-center gap-2 cursor-pointer ${
                              isSunlightMode
                                ? 'bg-amber-100 hover:bg-amber-200 text-black border-black'
                                : 'bg-[#1e1a14] hover:bg-[#2b241c] text-amber-200 border-amber-500/50'
                            }`}
                          >
                            <RotateCcw className="w-4 h-4" />
                            <span>Remedir</span>
                          </button>
                        </>
                      )}
                    </div>
                  );
                }

                // State CONECTADO (not armed or QC pending)
                return (
                  <div className="flex flex-col sm:flex-row items-stretch gap-2 w-full">
                    {!isQcPassed ? (
                      <button
                        type="button"
                        onClick={() => setActiveTab('contact')}
                        className={`flex-1 min-h-[64px] px-4 py-3 rounded-xl text-base font-black border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-amber-300 hover:bg-amber-400 text-black border-black'
                            : 'bg-amber-600 hover:bg-amber-500 text-black border-amber-300'
                        }`}
                      >
                        <Activity className="w-5 h-5" />
                        <span>Test de contacto</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={requestStartSurvey}
                        onMouseDown={startHoldArm}
                        onMouseUp={cancelHoldArm}
                        onMouseLeave={cancelHoldArm}
                        onTouchStart={startHoldArm}
                        onTouchEnd={cancelHoldArm}
                        className={`flex-1 relative overflow-hidden min-h-[64px] px-4 py-3 rounded-xl text-base font-black border flex items-center justify-center gap-2 cursor-pointer select-none ${
                          isSunlightMode
                            ? 'bg-black hover:bg-slate-800 text-white border-black'
                            : 'bg-amber-600 hover:bg-amber-500 text-black border-amber-300'
                        }`}
                      >
                        {isHoldingArm && (
                          <div
                            style={{ width: `${holdArmProgress}%` }}
                            className="absolute inset-0 bg-emerald-500/40 transition-all pointer-events-none"
                          />
                        )}
                        <Zap className="w-5 h-5" />
                        <span>{isHoldingArm ? `Armando TX · ${holdArmProgress}%` : 'Armar TX / Pre-Vuelo'}</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setActiveTab('config')}
                      className={`min-h-[64px] px-4 py-3 rounded-xl text-sm font-bold border flex items-center justify-center gap-2 cursor-pointer ${
                        isSunlightMode
                          ? 'bg-slate-100 hover:bg-slate-200 text-black border-black'
                          : 'bg-[#101b2c] hover:bg-[#182840] text-slate-100 border-[#263f63]'
                      }`}
                    >
                      <Sliders className="w-4 h-4" />
                      <span>Tendido</span>
                    </button>

                    {currentIndex > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowRemeasureModal(true)}
                        className={`min-h-[64px] px-4 py-3 rounded-xl text-sm font-bold border flex items-center justify-center gap-2 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-amber-100 hover:bg-amber-200 text-black border-black'
                            : 'bg-[#1e1a14] hover:bg-[#2b241c] text-amber-200 border-amber-500/50'
                        }`}
                      >
                        <RotateCcw className="w-4 h-4" />
                        <span>Remedir</span>
                      </button>
                    )}
                  </div>
                );
              })()}
            </div>
          </div>
        )}

        {/* Inner Scrolling for Setup, Contact Test, and Files tabs */}
        {activeTab !== 'survey' && (
          <div className="flex-1 min-h-0 overflow-y-auto pr-1">
            {activeTab === 'contact' && (
              <ContactTestView
                isConnected={instrument.connected}
                contactSummary={contactSummary}
                onRunContactTest={handleRunContactTest}
                onUpdateContactSummary={(newSummary) => {
                  setContactSummary(newSummary);
                  if (newSummary.badElectrodes?.length === 0) {
                    beeper.playCompletionChirp();
                    showToast('Contactos corregidos: 0 electrodos críticos. Inyección desbloqueada.', 'success');
                  }
                }}
                onGoToSurvey={() => setActiveTab('survey')}
                isLoadingContact={isLoadingContact}
                isSunlightMode={isSunlightMode}
              />
            )}
            {activeTab === 'config' && (
              <SurveyConfigView
                config={config}
                onSaveConfig={handleSaveConfig}
                onStartSurveyAfterConfig={() => {
                  setActiveTab('survey');
                  requestStartSurvey();
                }}
                isConnected={instrument.connected}
                isSunlightMode={isSunlightMode}
                contactSummary={contactSummary}
                onGoToContactTest={() => setActiveTab('contact')}
                isRunning={isRunning}
                isArmed={isTxArmed || Boolean(instrument.armed)}
              />
            )}
            {activeTab === 'files' && <FilesView isSunlightMode={isSunlightMode} x0OffsetM={config.x0OffsetM} />}
          </div>
        )}
      </div>

      {/* 3. §3.3 Bottom 4-Tab Nav: Tendido -> QC Picas -> Adquisición -> Archivos (>= 58px height, >= 14px text) */}
      <nav
        className={`min-h-[58px] pb-[env(safe-area-inset-bottom,0px)] px-1 sm:px-2 flex items-center justify-around border-t shrink-0 z-30 shadow-lg ${
          isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#070b13] border-[#152338] text-[#8ca4c3]'
        }`}
      >
        <button
          type="button"
          onClick={() => setActiveTab('config')}
          className={`flex flex-col items-center justify-center flex-1 min-w-0 min-h-[56px] py-1.5 text-sm font-bold transition-all cursor-pointer relative px-1 ${
            activeTab === 'config'
              ? isSunlightMode
                ? 'text-black bg-amber-200 border-t-4 border-black font-black'
                : 'text-purple-300 bg-purple-500/15 border-t-4 border-purple-400 font-extrabold'
              : isSunlightMode
              ? 'text-black hover:bg-slate-100'
              : 'opacity-80 hover:opacity-100'
          }`}
        >
          <Sliders className="w-4 h-4 shrink-0" />
          <span className="truncate w-full text-center">Tendido</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('contact')}
          className={`flex flex-col items-center justify-center flex-1 min-w-0 min-h-[56px] py-1.5 text-sm font-bold transition-all cursor-pointer relative px-1 ${
            activeTab === 'contact'
              ? isSunlightMode
                ? 'text-black bg-amber-200 border-t-4 border-black font-black'
                : 'text-emerald-300 bg-emerald-500/15 border-t-4 border-emerald-400 font-extrabold'
              : isSunlightMode
              ? 'text-black hover:bg-slate-100'
              : 'opacity-80 hover:opacity-100'
          }`}
        >
          <Activity className="w-4 h-4 shrink-0" />
          <span className="truncate w-full text-center">QC Picas</span>
          {contactSummary?.badElectrodes?.length > 0 && (
            <span className="absolute top-1.5 right-2 w-2.5 h-2.5 rounded-full bg-amber-500 animate-ping" />
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('survey')}
          className={`flex flex-col items-center justify-center flex-1 min-w-0 min-h-[56px] py-1.5 text-sm font-bold transition-all cursor-pointer relative px-1 ${
            activeTab === 'survey'
              ? isSunlightMode
                ? 'text-black bg-amber-200 border-t-4 border-black font-black'
                : 'text-sky-300 bg-sky-500/15 border-t-4 border-sky-400 font-extrabold'
              : isSunlightMode
              ? 'text-black hover:bg-slate-100'
              : 'opacity-80 hover:opacity-100'
          }`}
        >
          <Layers className="w-4 h-4 shrink-0" />
          <span className="truncate w-full text-center">Adquisición</span>
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('files')}
          className={`flex flex-col items-center justify-center flex-1 min-w-0 min-h-[56px] py-1.5 text-sm font-bold transition-all cursor-pointer relative px-1 ${
            activeTab === 'files'
              ? isSunlightMode
                ? 'text-black bg-amber-200 border-t-4 border-black font-black'
                : 'text-amber-300 bg-amber-500/15 border-t-4 border-amber-400 font-extrabold'
              : isSunlightMode
              ? 'text-black hover:bg-slate-100'
              : 'opacity-80 hover:opacity-100'
          }`}
        >
          <FolderArchive className="w-4 h-4 shrink-0" />
          <span className="truncate w-full text-center">Archivos</span>
        </button>
      </nav>

      {/* Roll-Along Modal */}
      <RollAlongModal
        isOpen={isRollAlongOpen}
        onClose={() => setIsRollAlongOpen(false)}
        currentElectrodes={config.electrodes}
        spacing={config.spacing}
        currentJobName={config.jobName}
        isSunlightMode={isSunlightMode}
        onApplyRollAlong={handleApplyRollAlong}
      />

      {/* Field Notes Modal */}
      <FieldNotesModal
        isOpen={isFieldNotesOpen}
        onClose={() => setIsFieldNotesOpen(false)}
        notes={fieldNotes}
        onAddNote={handleAddNote}
        onDeleteNote={handleDeleteNote}
        isSunlightMode={isSunlightMode}
      />

      {/* QC & Exploration Campaign Certificate Report Modal */}
      <ReportModal
        isOpen={isReportOpen}
        onClose={() => setIsReportOpen(false)}
        config={config}
        points={points}
        contactSummary={contactSummary}
        instrument={instrument}
        fieldNotes={fieldNotes}
        isSunlightMode={isSunlightMode}
      />

      {/* Survey Finalized Modal */}
      <SurveyFinalizedModal
        isOpen={isFinalizedModalOpen}
        onClose={() => setIsFinalizedModalOpen(false)}
        config={config}
        points={points}
        currentIndex={currentIndex}
        savedFilename={lastSavedFilename}
        isSunlightMode={isSunlightMode}
        onOpenQCReport={() => setIsReportOpen(true)}
        onGoToFiles={() => setActiveTab('files')}
      />

      {/* High-Voltage Transmitter Arming Interlock Modal */}
      {showArmTxModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/85 backdrop-blur-sm">
          <div
            className={`w-full max-w-md rounded-2xl border p-5 shadow-2xl transition-colors font-sans flex flex-col gap-4 ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0c1424] border-amber-500/50 text-white shadow-amber-950/40 ring-1 ring-amber-500/20'
            }`}
          >
            <div className="flex items-center justify-between border-b border-amber-500/30 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-amber-500/20 text-amber-400 border border-amber-500/40 animate-pulse">
                  <Zap className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm sm:text-base font-black text-amber-400 tracking-tight">
                    ENCLAVAMIENTO DE SEGURIDAD
                  </h3>
                  <span className="text-[10px] font-mono text-slate-300">
                    Transmisor ERT/IP · Hasta 420 V / 84 W
                  </span>
                </div>
              </div>
              <button
                onClick={() => setShowArmTxModal(false)}
                className="p-1 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="text-xs space-y-2 leading-relaxed text-slate-200">
              <p className="font-semibold text-amber-300">
                ⚠️ ADVERTENCIA: La inyección de corriente eléctrica en tomografía genera tensiones de hasta 420 V (≤ 84 W / 200 mA) con riesgo de descarga.
              </p>
              <div className="p-3 rounded-lg bg-black/40 border border-amber-500/20 space-y-1.5 font-mono text-[11px]">
                <div className="flex items-center gap-2 text-emerald-400">
                  <span>✓</span>
                  <span>Personal de cuadrilla alejado del tendido de cable</span>
                </div>
                <div className="flex items-center gap-2 text-emerald-400">
                  <span>✓</span>
                  <span>Resistencia de contacto verificada (&lt; 5.0 kΩ)</span>
                </div>
                <div className="flex items-center gap-2 text-emerald-400">
                  <span>✓</span>
                  <span>Sin personas ni ganado en contacto con las picas</span>
                </div>
                {(config.maxCurrent ?? 200) > 50 && (
                  <div className="flex items-center gap-2 text-amber-300">
                    <span>!</span>
                    <span>Corriente configurada ({config.maxCurrent ?? 200} mA &gt; 50 mA): requiere confirmación local en consola</span>
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-700/50">
              <button
                type="button"
                onClick={() => setShowArmTxModal(false)}
                className="px-4 py-2 rounded-xl text-xs font-bold border border-slate-600 hover:bg-slate-800 cursor-pointer"
              >
                Cancelar (Seguro 0V)
              </button>
              <button
                type="button"
                onClick={handleArmAndStart}
                className="px-4 py-2 rounded-xl text-xs font-black bg-gradient-to-r from-amber-600 via-amber-500 to-yellow-600 hover:from-amber-500 hover:to-yellow-500 text-black border border-amber-300 shadow-lg cursor-pointer flex items-center gap-1.5"
              >
                <Zap className="w-4 h-4 fill-current" />
                <span>ARMAR TX Y DISPARAR</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stop Survey Active Confirmation Modal */}
      {showConfirmStopModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/85 backdrop-blur-sm">
          <div
            className={`w-full max-w-md rounded-2xl border p-5 shadow-2xl transition-colors font-sans flex flex-col gap-4 ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#140e16] border-rose-500/50 text-white shadow-rose-950/40 ring-1 ring-rose-500/20'
            }`}
          >
            <div className="flex items-center justify-between border-b border-rose-500/30 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-rose-500/20 text-rose-400 border border-rose-500/40">
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm sm:text-base font-black text-rose-400 tracking-tight">
                    ¿Finalizar Adquisición Incompleta?
                  </h3>
                  <span className="text-[10px] font-mono text-slate-300">
                    Línea {config.jobName} · {currentIndex} de {totalPoints} lecturas ({progressPct}%)
                  </span>
                </div>
              </div>
              <button
                onClick={() => setShowConfirmStopModal(false)}
                className="p-1 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-xs leading-relaxed text-slate-200">
              Se interrumpirá la secuencia de medición. El transmisor se apagará inmediatamente y se cerrará el archivo <strong className="font-mono text-cyan-300">{config.jobName}.jsonl</strong> con los datos adquiridos hasta este momento.
            </p>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-700/50">
              <button
                type="button"
                onClick={() => setShowConfirmStopModal(false)}
                className="px-4 py-2 rounded-xl text-xs font-bold border border-slate-600 hover:bg-slate-800 cursor-pointer"
              >
                Continuar Levantamiento
              </button>
              <button
                type="button"
                onClick={executeStopSurvey}
                className="px-4 py-2 rounded-xl text-xs font-black bg-rose-600 hover:bg-rose-500 text-white border border-rose-400 shadow-lg cursor-pointer flex items-center gap-1.5"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                <span>Confirmar y Finalizar .JSONL</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* QC Remeasure (Restacking) Threshold Selection Modal */}
      {showRemeasureModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/85 backdrop-blur-sm">
          <div
            className={`w-full max-w-md rounded-2xl border p-5 shadow-2xl transition-colors font-sans flex flex-col gap-4 ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#14120e] border-amber-500/50 text-white shadow-amber-950/40 ring-1 ring-amber-500/20'
            }`}
          >
            <div className="flex items-center justify-between border-b border-amber-500/30 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-amber-500/20 text-amber-400 border border-amber-500/40">
                  <RotateCcw className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm sm:text-base font-black text-amber-400 tracking-tight">
                    QC · Remedición de Puntos
                  </h3>
                  <span className="text-[10px] font-mono text-slate-300">
                    Restacking ERT/IP (+4 ciclos)
                  </span>
                </div>
              </div>
              <button
                onClick={() => setShowRemeasureModal(false)}
                className="p-1 rounded-lg hover:bg-slate-800 text-slate-400 hover:text-white cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-xs leading-relaxed text-slate-300">
              La remedición inyecta corriente nuevamente y suma 4 ciclos adicionales de stack a los cuadripolos con dispersión superior al umbral para reducir el error de repetibilidad.
            </p>

            <div className="space-y-2">
              <label className="text-[11px] font-bold text-slate-200 uppercase tracking-wider block">
                Seleccione Umbral de Error Máximo Admisible:
              </label>
              <div className="grid grid-cols-2 gap-2">
                {[
                  { val: 1.0, label: '> 1.0%', desc: 'Alta Precisión' },
                  { val: 1.5, label: '> 1.5%', desc: 'Tolerancia Fina' },
                  { val: 2.0, label: '> 2.0%', desc: 'Estándar Campo' },
                  { val: 3.0, label: '> 3.0%', desc: 'Sólo Críticos' },
                ].map((opt) => {
                  const isSelected = remeasureThreshold === opt.val;
                  const matchingCount = points.slice(0, Math.max(currentIndex, points.length)).filter((p) => p.err > opt.val).length;
                  return (
                    <button
                      key={opt.val}
                      type="button"
                      onClick={() => setRemeasureThreshold(opt.val)}
                      className={`p-2.5 rounded-xl border text-left cursor-pointer transition-all flex flex-col gap-0.5 ${
                        isSelected
                          ? isSunlightMode
                            ? 'bg-amber-100 border-black ring-2 ring-black font-bold'
                            : 'bg-amber-500/20 border-amber-400 ring-1 ring-amber-400 text-amber-200'
                          : isSunlightMode
                          ? 'bg-slate-100 border-slate-300 hover:border-black'
                          : 'bg-[#1a1712] border-slate-700/80 hover:border-slate-500 text-slate-300'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <strong className="text-xs font-mono">{opt.label}</strong>
                        <span className="text-[9px] px-1.5 py-0.2 rounded font-mono font-bold bg-black/40 text-cyan-300">
                          {matchingCount} ptos
                        </span>
                      </div>
                      <span className="text-[10px] opacity-75">{opt.desc}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="p-2.5 rounded-lg bg-black/40 border border-slate-800 text-[11px] font-mono flex items-center justify-between">
              <span className="text-slate-400">Puntos a re-apilar (restack):</span>
              <strong className="text-amber-400 text-xs">
                {points.slice(0, Math.max(currentIndex, points.length)).filter((p) => p.err > remeasureThreshold).length} de {Math.max(currentIndex, points.length)}
              </strong>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-700/50">
              <button
                type="button"
                onClick={() => setShowRemeasureModal(false)}
                className="px-4 py-2 rounded-xl text-xs font-bold border border-slate-600 hover:bg-slate-800 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowRemeasureModal(false);
                  handleRemeasure(remeasureThreshold);
                }}
                className="px-4 py-2 rounded-xl text-xs font-black bg-gradient-to-r from-amber-600 via-amber-500 to-yellow-600 hover:from-amber-500 hover:to-yellow-500 text-black border border-amber-300 shadow-lg cursor-pointer flex items-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Ejecutar Remedición</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 3-Point Pre-Flight Safety Interlock Modal */}
      <PreFlightModal
        isOpen={isPreFlightOpen}
        onClose={() => setIsPreFlightOpen(false)}
        data={preFlightData}
        onArmAndStart={() => {
          setIsPreFlightOpen(false);
          startArmCountdown();
        }}
        onGoToContact={() => {
          setIsPreFlightOpen(false);
          setActiveTab('contact');
        }}
        isSunlightMode={isSunlightMode}
      />

      {/* Fullscreen High-Voltage Siren Countdown Beacon Overlay */}
      {countdownSeconds !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/90 backdrop-blur-md">
          <div className="w-full max-w-sm rounded-3xl border-2 border-amber-400 bg-[#0e1626] p-6 text-center text-white shadow-2xl flex flex-col items-center gap-4">
            <div className="relative">
              <div className="w-24 h-24 rounded-full border-4 border-amber-400 border-t-transparent animate-spin flex items-center justify-center" />
              <div className="absolute inset-0 flex items-center justify-center font-black text-4xl text-amber-300 font-mono">
                {countdownSeconds}
              </div>
            </div>
            <div className="space-y-1">
              <h3 className="text-lg font-black text-amber-400 flex items-center justify-center gap-2">
                <Zap className="w-5 h-5 text-amber-400 animate-pulse" />
                <span>ARMANDO TRANSMISOR</span>
              </h3>
              <p className="text-xs text-slate-300 font-mono">
                Baliza sonora activa. Inyección de alto voltaje (420 V / 84 W) en curso en {countdownSeconds}s. Cuadrilla fuera de línea.
              </p>
            </div>
            <button
              onClick={cancelCountdown}
              className="w-full py-3 rounded-xl bg-red-600 hover:bg-red-700 text-white font-black text-sm tracking-wider cursor-pointer border border-red-400 shadow-lg flex items-center justify-center gap-2"
            >
              <AlertOctagon className="w-4 h-4 fill-current" />
              <span>CANCELAR ARMAR (0V)</span>
            </button>
          </div>
        </div>
      )}

      {/* Manual IP Connection Modal (SoftAP 192.168.4.1 fallback) */}
      {showManualIpModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div
            className={`w-full max-w-md rounded-2xl border p-5 shadow-2xl flex flex-col gap-4 ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0c1424] border-cyan-500/50 text-white'
            }`}
          >
            <div className="flex items-center justify-between border-b border-slate-500/30 pb-3">
              <div className="flex items-center gap-2">
                <Globe className="w-5 h-5 text-cyan-500" />
                <h3 className="text-base font-black">Conectar por IP Manual</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowManualIpModal(false)}
                className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-xl border border-slate-500/40 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-sm leading-relaxed">
              Si mDNS falla en terreno, use la IP directa del SoftAP del controlador (por defecto <strong>192.168.4.1</strong>).
            </p>

            <input
              type="text"
              value={manualIpInput}
              onChange={(e) => setManualIpInput(e.target.value)}
              placeholder="192.168.4.1"
              className={`w-full min-h-[48px] px-3 py-2 rounded-xl border font-mono text-base font-bold ${
                isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#070e17] border-slate-600 text-white'
              }`}
            />

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowManualIpModal(false)}
                className={`min-h-[48px] px-4 py-2 rounded-xl text-sm font-bold border cursor-pointer ${
                  isSunlightMode ? 'border-black text-black hover:bg-slate-100' : 'border-slate-600 text-slate-200 hover:bg-slate-800'
                }`}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={async () => {
                  const ok = await connectWithHost(manualIpInput.trim() || '192.168.4.1');
                  if (ok) setShowManualIpModal(false);
                }}
                className="min-h-[48px] px-5 py-2 rounded-xl text-sm font-black bg-emerald-600 hover:bg-emerald-500 text-white border border-black cursor-pointer"
              >
                Conectar ahora
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 2-Step Confirmation Modal before resetting completed survey (§3.1) */}
      {showNewMeasurementConfirmModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div
            className={`w-full max-w-md rounded-2xl border p-5 shadow-2xl flex flex-col gap-4 ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#140e16] border-amber-500/50 text-white'
            }`}
          >
            <div className="flex items-center justify-between border-b border-slate-500/30 pb-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-amber-500" />
                <h3 className="text-base font-black">¿Iniciar Nueva Medición?</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowNewMeasurementConfirmModal(false)}
                className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-xl border border-slate-500/40 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-sm leading-relaxed">
              Los datos actuales de <strong>{config.jobName}</strong> ya están resguardados en disco. Confirmar limpiará la vista de pseudosección actual para preparar la siguiente línea.
            </p>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowNewMeasurementConfirmModal(false)}
                className={`min-h-[48px] px-4 py-2 rounded-xl text-sm font-bold border cursor-pointer ${
                  isSunlightMode ? 'border-black text-black hover:bg-slate-100' : 'border-slate-600 text-slate-200 hover:bg-slate-800'
                }`}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleResetSurvey}
                className="min-h-[48px] px-5 py-2 rounded-xl text-sm font-black bg-amber-500 hover:bg-amber-600 text-black border border-black cursor-pointer"
              >
                Confirmar Nueva Medición
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
