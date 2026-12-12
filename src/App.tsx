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
  KeyRound,
  Gauge,
  Clock,
  Check,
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
import { QuadripolePoint, SequenceConfig, computeDynamicContactThresholds } from './utils/ert-math';
import { beeper } from './utils/audio-beeper';
import { apiFetch, bootstrapAuthSession, loginWithToken, logoutSession } from './utils/api-client';
import type { CalibrationResult, DriverCapabilities } from './hw/driver';

const SESSION_STORAGE_KEY = 'ert_active_session_v1';

interface InstrumentStatus {
  connected: boolean;
  connecting: boolean;
  simulator?: boolean;
  experimental?: boolean;
  driverEnvConfigured?: boolean;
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
  localConfirmed?: boolean;
  sdOk?: boolean;
  sdFreeMb?: number;
  spMv?: number;
  host?: string;
  lastCalibration?: CalibrationResult | null;
  stormAlert?: boolean;
}

export default function App() {
  const [activeTab, setActiveTab] = useState<'survey' | 'contact' | 'config' | 'files'>('survey');
  const [isSunlightMode, setIsSunlightMode] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(SESSION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { isSunlightMode?: boolean };
        if (typeof parsed.isSunlightMode === 'boolean') return parsed.isSunlightMode;
      }
    } catch {
      // ignore
    }
    return true;
  });

  // Safety interlocks (Authorizing start only; physical armed/estop/localConfirmed come strictly from hardware status)
  const [showAuthorizeModal, setShowAuthorizeModal] = useState(false);
  const [showConfirmStopModal, setShowConfirmStopModal] = useState(false);
  const [showNewMeasurementConfirmModal, setShowNewMeasurementConfirmModal] = useState(false);
  const [showRemeasureModal, setShowRemeasureModal] = useState(false);
  const [remeasureThreshold, setRemeasureThreshold] = useState(2.0);
  const [showUtilitiesPopover, setShowUtilitiesPopover] = useState(false);
  const [showManualIpModal, setShowManualIpModal] = useState(false);
  const [manualIpInput, setManualIpInput] = useState('192.168.4.1');
  const [vbatMinV, setVbatMinV] = useState<number>(() => {
    try {
      const raw = localStorage.getItem(SESSION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { vbatMinV?: number };
        if (typeof parsed.vbatMinV === 'number') return parsed.vbatMinV;
      }
    } catch {
      // ignore
    }
    return 11.5;
  });
  const [spDriftMvMin, setSpDriftMvMin] = useState(0);
  const [avgShotMsDisplay, setAvgShotMsDisplay] = useState(1500);
  const [activeSid, setActiveSid] = useState(0);
  const [lastSeqNum, setLastSeqNum] = useState(0);
  const [driverCapabilities, setDriverCapabilities] = useState<DriverCapabilities | null>(null);

  // Auth & Simulator Z2D Confirmation Modals
  const [isAuthReady, setIsAuthReady] = useState(false);
  const [isSubmittingAuth, setIsSubmittingAuth] = useState(false);
  const [showAuthTokenModal, setShowAuthTokenModal] = useState(false);
  const [authTokenInput, setAuthTokenInput] = useState('');
  const [authErrorMsg, setAuthErrorMsg] = useState<string | null>(null);
  const [pendingZ2DFilename, setPendingZ2DFilename] = useState<string | null>(null);

  // Spec rev 1.2 Utility Controls
  const [pgaGain, setPgaGain] = useState<number>(1);
  const [isCalibrating, setIsCalibrating] = useState(false);
  const [isSyncingTime, setIsSyncingTime] = useState(false);
  const [isTogglingSimSwitch, setIsTogglingSimSwitch] = useState(false);

  // Advanced Hardware Control & Pre-Flight Gate States
  const [isPreFlightOpen, setIsPreFlightOpen] = useState(false);
  const [preFlightData, setPreFlightData] = useState<PreFlightCheckData | null>(null);
  const [isStormAlertActive, setIsStormAlertActive] = useState(false);
  const [crewClearedConfirmed, setCrewClearedConfirmed] = useState(false);
  const [estopState, setEstopState] = useState<'idle' | 'sending' | 'confirmed' | 'unconfirmed'>('idle');
  const [lastTelemetryAt, setLastTelemetryAt] = useState<number | null>(null);
  const [telemetryAgeSec, setTelemetryAgeSec] = useState<number | null>(null);
  const [pendingConfigOverwrite, setPendingConfigOverwrite] = useState<(SequenceConfig & { jobName: string }) | null>(null);
  const [holdAuthProgress, setHoldAuthProgress] = useState(0);
  const [isHoldingAuth, setIsHoldingAuth] = useState(false);
  const holdAuthIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const holdCompletedRef = useRef<boolean>(false);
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
  const audioWakeLockRef = useRef<{ ctx: AudioContext; osc: OscillatorNode } | null>(null);
  const seenSeqsRef = useRef<Set<string>>(new Set());

  const showToast = (message: string, type: 'success' | 'warning' | 'info' = 'info') => {
    setToast({ message, type });
    setTimeout(() => {
      setToast((cur) => (cur?.message === message ? null : cur));
    }, 4500);
  };

  const [fieldNotes, setFieldNotes] = useState<FieldNote[]>([]);

  const [soundMuted, setSoundMuted] = useState<boolean>(() => {
    try {
      const raw = localStorage.getItem(SESSION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { soundMuted?: boolean };
        if (typeof parsed.soundMuted === 'boolean') return parsed.soundMuted;
      }
    } catch {
      // ignore
    }
    return false;
  });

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

  // Telemetry state (unhydrated until gateway responds)
  const [instrument, setInstrument] = useState<InstrumentStatus>({
    connected: false,
    connecting: true,
    simulator: false,
    experimental: false,
    driver: '—',
    state: 'IDLE',
    progress: 0,
    batteryPct: 0,
    rssiDbm: 0,
    ssid: 'ERT-Controller',
    ip: '—',
    firmware: '—',
    transmitterPowerW: 84,
    maxVoltageVp: 420,
    channels: 1,
    temperatureC: 0,
    armed: false,
    estop: false,
    localConfirmed: false,
    sdOk: true,
    stormAlert: false,
  });

  // Authoritative hardware interlock states (read-only from instrument telemetry)
  const isHardwareArmed = Boolean(instrument.armed);
  const isEstopActive = Boolean(instrument.estop);
  const isLocalConfirmed = Boolean(instrument.localConfirmed);
  const isSimMode = Boolean(instrument.simulator || instrument.driver === 'SimDriver');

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

  // Persist UI preferences + sid ONLY (never lastSeq — gateway journal is single source of truth)
  const persistPreferencesAndSid = (sid: number, jobName: string) => {
    try {
      localStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({
          sid: sid > 0 ? sid : 0,
          jobName,
          isSunlightMode,
          soundMuted,
          vbatMinV,
          ts: Date.now(),
        })
      );
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  };

  useEffect(() => {
    persistPreferencesAndSid(activeSid, config.jobName);
  }, [isSunlightMode, soundMuted, vbatMinV, activeSid, config.jobName]);

  const checkAuthStatus = (res: Response) => {
    if (res.status === 401) {
      setIsAuthReady(false);
      setShowAuthTokenModal(true);
      setAuthErrorMsg('Sesión requerida. Ingrese el token configurado en ERT_API_TOKEN.');
      return false;
    }
    return true;
  };

  const fetchState = async () => {
    try {
      const [instRes, surveyRes] = await Promise.all([
        apiFetch('/api/instrument/status'),
        apiFetch('/api/survey/state'),
      ]);
      const instData = await instRes.json();

      if (instData.status === 'ok') {
        setLastTelemetryAt(Date.now());
        setInstrument(instData.instrument);
        if (typeof instData.instrument?.stormAlert === 'boolean') {
          setIsStormAlertActive(instData.instrument.stormAlert);
        }
        if (instData.driverCapabilities) {
          setDriverCapabilities(instData.driverCapabilities);
        }
        setContactSummary(instData.contactSummary ?? null);
      }

      if (surveyRes.status === 401) {
        checkAuthStatus(surveyRes);
        return;
      }

      const surveyData = await surveyRes.json();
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
        if (sidNum !== activeSid) {
          seenSeqsRef.current.clear();
        }
        setActiveSid(sidNum);
        setLastSeqNum(seqNum);
      }
    } catch (e) {
      console.error(e);
    }
  };

  useEffect(() => {
    const ageTimer = setInterval(() => {
      setTelemetryAgeSec(lastTelemetryAt ? Math.max(0, Math.floor((Date.now() - lastTelemetryAt) / 1000)) : null);
    }, 1000);
    return () => clearInterval(ageTimer);
  }, [lastTelemetryAt]);

  useEffect(() => {
    bootstrapAuthSession()
      .then(({ authenticated, tokenRequired }) => {
        if (authenticated) {
          setIsAuthReady(true);
        } else if (tokenRequired) {
          setShowAuthTokenModal(true);
        }
      })
      .catch(() => {
        setShowAuthTokenModal(true);
      });

    const interval = setInterval(() => {
      apiFetch('/api/instrument/status')
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (d?.status === 'ok') {
            setLastTelemetryAt(Date.now());
            setInstrument(d.instrument);
            if (typeof d.instrument?.stormAlert === 'boolean') {
              setIsStormAlertActive(d.instrument.stormAlert);
            }
            if (d.driverCapabilities) setDriverCapabilities(d.driverCapabilities);
          }
        })
        .catch(() => {
          // Telemetry age tracker will flag OBSOLETO after 10 s without response
        });
    }, 5000);

    return () => {
      clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    if (!isAuthReady) return;

    fetchState();

    // EventSource authenticates via HttpOnly; SameSite=Strict cookie issued by POST /api/login (no ?token= in URL)
    const es = new EventSource('/api/survey/events', { withCredentials: true });
    eventSourceRef.current = es;

    es.addEventListener('connected', () => {
      // Gateway journal on disk is the single source of truth; hydrate snapshot on connect/reconnect
      fetchState();
    });

    es.addEventListener('shot_update', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        const sidNum = Number(data.sid || 0);
        const seqNum = Number(data.seq ?? data.lastSeq ?? data.currentIndex ?? 0);
        if (sidNum > 0 && seqNum > 0) {
          const dedupeKey = `${sidNum}:${seqNum}`;
          if (seenSeqsRef.current.has(dedupeKey)) {
            return;
          }
          seenSeqsRef.current.add(dedupeKey);
        }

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
        if (sidNum > 0) {
          setActiveSid(sidNum);
          setLastSeqNum(Number(data.lastSeq ?? seqNum));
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
          seenSeqsRef.current.clear();
          setActiveSid(data.sid);
          setLastSeqNum(Number(data.lastSeq ?? 0));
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
        setLastTelemetryAt(Date.now());
        setInstrument((prev) => ({ ...prev, ...data }));
        if (typeof data.stormAlert === 'boolean') {
          setIsStormAlertActive(data.stormAlert);
        }
        if (typeof data.spMv === 'number') {
          const nowTs = Date.now();
          if (prevSpSampleRef.current) {
            const dtMin = Math.max(0.05, (nowTs - prevSpSampleRef.current.ts) / 60000);
            const drift = (data.spMv - prevSpSampleRef.current.spMv) / dtMin;
            setSpDriftMvMin(Number(drift.toFixed(2)));
          }
          prevSpSampleRef.current = { spMv: data.spMv, ts: nowTs };
        }
      } catch (err) {
        console.error(err);
      }
    });

    es.addEventListener('emergency_stop', (e: MessageEvent) => {
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current);
        countdownIntervalRef.current = null;
      }
      setCountdownSeconds(null);
      cancelHoldAuthorize();
      setShowAuthorizeModal(false);
      setIsRunning(false);
      setInstrument((prev) => ({ ...prev, armed: false, vbusV: 0, state: 'IDLE' }));
      setEstopState('confirmed');
      beeper.playWarningBuzz();
      try {
        const data = JSON.parse(e.data);
        if (data?.message) showToast(`🛑 ${data.message}`, 'warning');
      } catch {
        showToast('🛑 ABORTAR (sw) recibido desde controlador.', 'warning');
      }
    });

    es.addEventListener('storm_alert', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        const active = data?.active !== false;
        if (active) {
          if (countdownIntervalRef.current) {
            clearInterval(countdownIntervalRef.current);
            countdownIntervalRef.current = null;
          }
          setCountdownSeconds(null);
          cancelHoldAuthorize();
          setShowAuthorizeModal(false);
          setIsRunning(false);
          setIsStormAlertActive(true);
          setInstrument((prev) => ({ ...prev, armed: false, vbusV: 0, state: 'IDLE', stormAlert: true }));
          beeper.playWarningBuzz();
          showToast(data?.message || '⚡ ALERTA DE TORMENTA ELÉCTRICA ACTIVA.', 'warning');
        } else {
          setIsStormAlertActive(false);
          setInstrument((prev) => ({ ...prev, stormAlert: false }));
          showToast('Alerta de tormenta desactivada.', 'info');
        }
      } catch {
        setIsRunning(false);
        setIsStormAlertActive(true);
      }
    });

    es.addEventListener('sequence_updated', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        if (data?.qcInvalidated) {
          setContactSummary(null);
        }
      } catch {
        // ignore
      }
      fetchState();
    });

    es.addEventListener('driver_error', (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data);
        const code = data.code as string | undefined;
        switch (code) {
          case 'E_NOT_ARMED':
            beeper.playWarningBuzz();
            setIsRunning(false);
            setInstrument((prev) => ({ ...prev, armed: false, vbusV: 0 }));
            showToast('E_NOT_ARMED: Transmisor sin armado físico (ENABLE TX en OFF).', 'warning');
            break;
          case 'E_ESTOP':
            beeper.playWarningBuzz();
            setIsRunning(false);
            setInstrument((prev) => ({ ...prev, estop: true, armed: false, localConfirmed: false, vbusV: 0, state: 'IDLE' }));
            showToast('E_ESTOP: Pulsador físico E-STOP activado; gate-drivers cortados a 0 V.', 'warning');
            break;
          case 'E_LOCAL_CONFIRM':
            beeper.playWarningBuzz();
            setIsRunning(false);
            setInstrument((prev) => ({ ...prev, localConfirmed: false, state: 'IDLE' }));
            showToast('E_LOCAL_CONFIRM: Corriente > 50 mA requiere confirmación física local en el equipo (M-05).', 'warning');
            break;
          case 'E_SAT_CURRENT':
            beeper.playSaturationTone();
            showToast('E_SAT_CURRENT: Saturación de corriente tras 3 retaps; fila marcada con Weight = 0.', 'warning');
            break;
          case 'E_ADC_CLIP':
            beeper.playSaturationTone();
            showToast('E_ADC_CLIP: Saturación > 4.75 V (95 % FSR). Reduzca I máx o ganancia PGA.', 'warning');
            break;
          case 'E_ADC_DRDY':
            beeper.playWarningBuzz();
            setIsRunning(false);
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
        if ((summary?.badLoops?.length ?? 0) > 0 || (summary?.criticalCount ?? 0) > 0) {
          beeper.playWarningBuzz();
        }
      } catch (err) {
        console.error(err);
      }
    });

    return () => {
      es.close();
      if (eventSourceRef.current === es) {
        eventSourceRef.current = null;
      }
    };
  }, [isAuthReady]);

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

  // Wake Lock API (§3.4) + silent 1 Hz WebAudio fallback on non-HTTPS LAN
  useEffect(() => {
    let active = true;
    const startAudioFallback = () => {
      if (audioWakeLockRef.current) return;
      try {
        const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.frequency.value = 1;
        gain.gain.value = 0.0001;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        audioWakeLockRef.current = { ctx, osc };
      } catch {
        // Ignore if autoplay prevented
      }
    };

    const stopAudioFallback = () => {
      if (audioWakeLockRef.current) {
        try {
          audioWakeLockRef.current.osc.stop();
          audioWakeLockRef.current.ctx.close().catch(() => {});
        } catch {
          // ignore
        }
        audioWakeLockRef.current = null;
      }
    };

    const acquireWakeLock = async () => {
      if (!isRunning || !active) return;
      const nav = navigator as Navigator & {
        wakeLock?: { request: (type: 'screen') => Promise<{ release: () => Promise<void> }> };
      };
      if (nav.wakeLock && window.isSecureContext) {
        try {
          wakeLockRef.current = await nav.wakeLock.request('screen');
          return;
        } catch {
          // Fall back to silent keepalive
        }
      }
      startAudioFallback();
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
      stopAudioFallback();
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
      const res = await apiFetch('/api/instrument/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'connect', ...(hostToUse ? { host: hostToUse } : {}) }),
      });
      if (!checkAuthStatus(res)) return false;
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
          await apiFetch('/api/survey/resync', {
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
    if (isRunning) {
      showToast('Adquisición en curso: finalice o ejecute ABORTAR (sw) antes de desconectar el enlace.', 'warning');
      return;
    }
    try {
      const res = await apiFetch('/api/instrument/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'disconnect' }),
      });
      if (!checkAuthStatus(res)) return;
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
      const res = await apiFetch('/api/survey/start', { method: 'POST' });
      if (!checkAuthStatus(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        setIsRunning(true);
        setEstopState('idle');
        beeper.playShotBeep();
        showToast('✓ Adquisición iniciada con armado físico verificado.', 'info');
        fetchState();
      } else if (data.error_code === 'E_NOT_ARMED' || data.error_code === 'E_ESTOP' || data.error_code === 'E_LOCAL_CONFIRM') {
        beeper.playWarningBuzz();
        showToast(data.error, 'warning');
        fetchState();
      } else if (data.error) {
        showToast(`Aviso: ${data.error}`, 'warning');
      }
    } catch (e) {
      console.error(e);
      showToast('Error de conexión con el controlador ERT/IP.', 'warning');
    }
  };

  const dynThresholds = computeDynamicContactThresholds(
    instrument.vbusV && instrument.vbusV > 0 ? instrument.vbusV : 420,
    config.maxCurrent ?? 200
  );
  const acceptableLoopKohm = contactSummary?.acceptableKohm ?? dynThresholds.acceptableKohm;

  const qcMatchesElectrodes = Boolean(
    contactSummary && contactSummary.totalElectrodes === config.electrodes
  );
  const qcNotExpired = Boolean(
    contactSummary &&
    (!contactSummary.timestamp || Date.now() - Number(contactSummary.timestamp) <= 60 * 60 * 1000)
  );
  const isQcPassed = Boolean(
    contactSummary &&
    qcMatchesElectrodes &&
    qcNotExpired &&
    (Array.isArray(contactSummary.badLoops) ? contactSummary.badLoops.length === 0 : true) &&
    (Array.isArray(contactSummary.badElectrodes) ? contactSummary.badElectrodes.length === 0 : true) &&
    (typeof contactSummary.criticalCount === 'number' ? contactSummary.criticalCount === 0 : true)
  );

  const handleEmergencyStop = async () => {
    if (countdownIntervalRef.current) {
      clearInterval(countdownIntervalRef.current);
      countdownIntervalRef.current = null;
    }
    setCountdownSeconds(null);
    cancelHoldAuthorize();
    setShowAuthorizeModal(false);
    setEstopState('sending');
    beeper.playWarningBuzz();

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);
    try {
      const res = await apiFetch('/api/instrument/emergency-stop', {
        method: 'POST',
        signal: controller.signal,
      });
      clearTimeout(timeoutId);
      if (!checkAuthStatus(res)) {
        setEstopState('unconfirmed');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.status === 'ok') {
        setIsRunning(false);
        setInstrument((prev) => ({ ...prev, armed: false, vbusV: 0, state: 'IDLE' }));
        setEstopState('confirmed');
        showToast('🛑 ABORTADO (sw) CONFIRMADO a 0 V. Corte definitivo recae en el pulsador físico E-STOP.', 'warning');
        fetchState();
        return;
      }
      setEstopState('unconfirmed');
      showToast('⚠️ E-STOP SW SIN CONFIRMAR: El servidor rechazó la parada. Use el pulsador físico E-STOP.', 'warning');
    } catch (e) {
      clearTimeout(timeoutId);
      console.error(e);
      setEstopState('unconfirmed');
      showToast('⚠️ E-STOP SW SIN CONFIRMAR (timeout/enlace). Accione el pulsador físico E-STOP del equipo.', 'warning');
    }
  };

  const handleToggleStormAlert = async () => {
    if (!isStormAlertActive) {
      if (countdownIntervalRef.current) {
        clearInterval(countdownIntervalRef.current);
        countdownIntervalRef.current = null;
      }
      setCountdownSeconds(null);
      cancelHoldAuthorize();
      setShowAuthorizeModal(false);
      try {
        const res = await apiFetch('/api/instrument/storm-alert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ active: true }),
        });
        if (!checkAuthStatus(res)) return;
        if (res.ok) {
          setIsRunning(false);
          setIsStormAlertActive(true);
          beeper.playWarningBuzz();
          showToast('⚡ ALERTA DE TORMENTA: Transmisor desconectado y picas a tierra de seguridad.', 'warning');
          return;
        }
      } catch (e) {
        console.error(e);
      }
      showToast('Error enviando alerta de tormenta al controlador; desconecte físicamente el tendido.', 'warning');
    } else {
      try {
        const res = await apiFetch('/api/instrument/storm-alert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ active: false }),
        });
        if (!checkAuthStatus(res)) return;
        if (res.ok) {
          setIsStormAlertActive(false);
          showToast('Alerta de tormenta desactivada. Verifique Pre-Vuelo antes de reanudar.', 'info');
          fetchState();
        }
      } catch (e) {
        console.error(e);
        showToast('No se pudo confirmar desactivación en el controlador.', 'warning');
      }
    }
  };

  const handleToggleSimPhysical = async (patch: { armed?: boolean; estop?: boolean; localConfirmed?: boolean }) => {
    if (!isSimMode || isTogglingSimSwitch) return;
    setIsTogglingSimSwitch(true);
    try {
      const res = await apiFetch('/api/instrument/sim-physical', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (!checkAuthStatus(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        setInstrument((prev) => ({
          ...prev,
          armed: data.armed,
          estop: data.estop,
          localConfirmed: data.localConfirmed,
          vbusV: data.vbusV,
        }));
      } else if (data.error) {
        showToast(data.error, 'warning');
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsTogglingSimSwitch(false);
    }
  };

  const handleChangeGain = async (nextGain: number) => {
    setPgaGain(nextGain);
    try {
      const res = await apiFetch('/api/instrument/gain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ gain: nextGain }),
      });
      if (!checkAuthStatus(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        showToast(`✓ Ganancia RX PGA ajustada a ×${nextGain}.`, 'success');
      } else if (data.error) {
        showToast(data.error, 'warning');
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleCalibrateResistor = async () => {
    setIsCalibrating(true);
    try {
      const res = await apiFetch('/api/instrument/calibrate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resistorOhm: 100 }),
      });
      if (!checkAuthStatus(res)) return;
      const data = await res.json();
      if (data.status === 'ok' && data.calibration) {
        const cal = data.calibration as CalibrationResult;
        setInstrument((prev) => ({ ...prev, lastCalibration: cal }));
        showToast(
          `${cal.passed ? '✓ PASS' : '✗ FAIL'} Calibración 100 Ω E96: medido ${cal.measuredOhm} Ω (err ${cal.errorPct}%).`,
          cal.passed ? 'success' : 'warning'
        );
      } else if (data.error) {
        showToast(data.error, 'warning');
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsCalibrating(false);
    }
  };

  const handleSyncUtcTime = async () => {
    setIsSyncingTime(true);
    try {
      const utcMs = Date.now();
      const res = await apiFetch('/api/instrument/time', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ utcMs }),
      });
      if (!checkAuthStatus(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        showToast('✓ Reloj UTC sincronizado con el equipo (SET_TIME).', 'success');
      } else if (data.error) {
        showToast(data.error, 'warning');
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsSyncingTime(false);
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
    if (isEstopActive) {
      beeper.playWarningBuzz();
      showToast('E_ESTOP: Pulsador físico E-STOP activo; libere el pulsador antes de continuar.', 'warning');
      return;
    }

    try {
      const res = await apiFetch(`/api/instrument/preflight-check?vbatMinV=${encodeURIComponent(vbatMinV)}`);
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
          `Inyección bloqueada: Requiere verificación de lazo C1–C2 (≤ ${acceptableLoopKohm} kΩ).`,
          'warning'
        );
        setActiveTab('contact');
        return;
      }
    }

    if (!isHardwareArmed) {
      beeper.playWarningBuzz();
      showToast('E_NOT_ARMED: Active el interruptor físico ENABLE TX en el equipo antes de autorizar inicio.', 'warning');
      return;
    }
    if ((config.maxCurrent ?? 200) > 50 && !isLocalConfirmed) {
      beeper.playWarningBuzz();
      showToast(`E_LOCAL_CONFIRM: I_set = ${config.maxCurrent ?? 200} mA (> 50 mA) requiere confirmación local en equipo.`, 'warning');
      return;
    }

    setCrewClearedConfirmed(false);
    setShowAuthorizeModal(true);
  };

  const startHoldAuthorize = () => {
    if (!isHardwareArmed || isEstopActive || countdownIntervalRef.current) {
      return;
    }
    if (holdAuthIntervalRef.current) {
      clearInterval(holdAuthIntervalRef.current);
      holdAuthIntervalRef.current = null;
    }
    holdCompletedRef.current = false;
    setIsHoldingAuth(true);
    setHoldAuthProgress(0);
    const start = Date.now();
    const duration = 1800; // 1.8 s hold to prevent accidental start authorization

    holdAuthIntervalRef.current = setInterval(() => {
      const elapsed = Date.now() - start;
      const progress = Math.min(100, Math.round((elapsed / duration) * 100));
      setHoldAuthProgress(progress);

      if (progress >= 100) {
        if (holdAuthIntervalRef.current) {
          clearInterval(holdAuthIntervalRef.current);
          holdAuthIntervalRef.current = null;
        }
        holdCompletedRef.current = true;
        setIsHoldingAuth(false);
        setHoldAuthProgress(0);
        // Route through the same pre-flight & unchecked crew-clearance gate
        requestStartSurvey();
      }
    }, 40);
  };

  const cancelHoldAuthorize = () => {
    if (holdAuthIntervalRef.current) {
      clearInterval(holdAuthIntervalRef.current);
      holdAuthIntervalRef.current = null;
    }
    setIsHoldingAuth(false);
    setHoldAuthProgress(0);
  };

  const startAuthorizationCountdown = () => {
    if (countdownIntervalRef.current) {
      return;
    }
    if (!isHardwareArmed || isEstopActive) {
      beeper.playWarningBuzz();
      showToast('E_NOT_ARMED: Hardware desarmado; no es posible autorizar el inicio.', 'warning');
      return;
    }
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
    showToast('Autorización de inicio cancelada por el operador.', 'info');
  };

  const handleAuthorizeAndStart = () => {
    if (!crewClearedConfirmed) {
      beeper.playWarningBuzz();
      showToast('Confirme manualmente que la cuadrilla está alejada del tendido.', 'warning');
      return;
    }
    setShowAuthorizeModal(false);
    setCrewClearedConfirmed(false);
    startAuthorizationCountdown();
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
  };

  const handleStopSurvey = async () => {
    try {
      const res = await apiFetch('/api/survey/stop', { method: 'POST' });
      if (!checkAuthStatus(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        setIsRunning(false);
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
      const res = await apiFetch('/api/survey/step', { method: 'POST' });
      if (!checkAuthStatus(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        beeper.playShotBeep();
        showToast('Disparo individual completado (+1 lectura V+I).', 'info');
        fetchState();
      } else if (data.error) {
        showToast(data.error, 'warning');
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleRemeasure = async (customThreshold?: number) => {
    const thresh = customThreshold ?? remeasureThreshold;
    try {
      showToast(`Ejecutando remedición (restacking) para puntos con error > ${thresh}%...`, 'info');
      const res = await apiFetch('/api/survey/remeasure', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ threshold: thresh }),
      });
      if (!checkAuthStatus(res)) return;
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
      } else if (data.error) {
        showToast(data.error, 'warning');
      }
    } catch (e) {
      console.error(e);
      showToast('Error al comunicar con el equipo para remedir.', 'warning');
    }
  };

  const handleResetSurvey = async () => {
    setShowNewMeasurementConfirmModal(false);
    try {
      const res = await apiFetch('/api/survey/reset', { method: 'POST' });
      if (!checkAuthStatus(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        setCurrentIndex(0);
        setTotalPoints(data.totalPoints);
        setIsRunning(false);
        setLastSavedFilename(null);
        seenSeqsRef.current.clear();
        setActiveSid(0);
        setLastSeqNum(0);
        showToast('Línea reiniciada para nueva medición.', 'info');
        await fetchState();
      }
    } catch (e) {
      console.error(e);
      showToast('Error al reiniciar la secuencia en el equipo.', 'warning');
    }
  };

  const executeZ2DDownload = (targetFilename: string) => {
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

  const handleDirectExportZ2D = async () => {
    let targetFilename = lastSavedFilename;
    if (!targetFilename) {
      try {
        const res = await apiFetch('/api/files');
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
    if (isSimMode || targetFilename.startsWith('SIM-')) {
      setPendingZ2DFilename(targetFilename);
      return;
    }
    executeZ2DDownload(targetFilename);
  };

  const handleRunContactTest = async () => {
    setIsLoadingContact(true);
    try {
      const res = await apiFetch('/api/instrument/contact-test', { method: 'POST' });
      if (!checkAuthStatus(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        if (data.summary) setContactSummary(data.summary);
        if ((data.summary?.badLoops?.length ?? 0) > 0 || (data.summary?.criticalCount ?? 0) > 0) {
          beeper.playWarningBuzz();
        }
      } else if (data.error) {
        showToast(data.error, 'warning');
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsLoadingContact(false);
    }
  };

  const executeSaveConfig = async (newCfg: SequenceConfig & { jobName: string }) => {
    try {
      const res = await apiFetch('/api/survey/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newCfg),
      });
      if (!checkAuthStatus(res)) return;
      const data = await res.json();
      if (data.status === 'ok') {
        setConfig(data.config);
        if (data.qcInvalidated) {
          setContactSummary(null);
          showToast('Tendido actualizado: QC de picas invalidado; re-ejecute ELECTRODE_TEST.', 'warning');
        }
        if (data.driverCapabilities) setDriverCapabilities(data.driverCapabilities);
        fetchState();
      } else if (data.error) {
        showToast(data.error, 'warning');
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleSaveConfig = async (newCfg: SequenceConfig & { jobName: string }) => {
    if (isRunning) {
      showToast('No se puede cambiar el tendido durante una adquisición activa.', 'warning');
      return;
    }
    if (currentIndex > 0 && currentIndex < totalPoints) {
      setPendingConfigOverwrite(newCfg);
      return;
    }
    await executeSaveConfig(newCfg);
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
    await executeSaveConfig(updated);
    showToast(
      `✓ Roll-Along configurado: ${newJobName} (+${shiftElectrodes} electrodos · x₀=${x0OffsetM} m en .z2d/.dat). Re-ejecute QC Picas.`,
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
      className={`h-full w-full max-h-[100dvh] flex flex-col overflow-hidden select-none transition-colors font-sans ${
        isSunlightMode ? 'bg-[#f8fafc] text-black' : 'bg-[#06090f] text-[#dce7f5]'
      }`}
    >
      {/* 1. Slim Glove-Ready Header (safe-area aware, zero horizontal overflow down to 320px) */}
      <header
        className={`min-h-[44px] sm:min-h-[50px] pt-[max(0.2rem,env(safe-area-inset-top,0px))] pb-1 px-1.5 sm:px-3 flex items-center justify-between gap-1 sm:gap-1.5 border-b shrink-0 z-30 transition-colors shadow-sm relative min-w-0 ${
          isSunlightMode
            ? 'bg-white border-black text-black'
            : 'bg-gradient-to-r from-[#0a101b] via-[#0e1726] to-[#0a101b] border-[#18273e] text-white'
        }`}
      >
        {/* Brand & Link Status Tag */}
        <div className="flex items-center gap-1 sm:gap-2 min-w-0">
          <div
            className={`px-1.5 sm:px-2 py-1 rounded-lg flex items-center gap-1 font-mono font-black text-xs sm:text-sm border tracking-wider shrink-0 ${
              isSunlightMode
                ? 'bg-black text-white border-black'
                : 'bg-sky-900/50 text-sky-200 border-sky-400/50'
            }`}
          >
            <span className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse shrink-0" />
            <span>ERT/IP</span>
          </div>

          <button
            type="button"
            onClick={toggleConnection}
            className={`min-h-[38px] sm:min-h-[42px] flex items-center gap-1.5 px-2 sm:px-3 py-1 rounded-lg text-xs sm:text-sm font-mono font-bold border transition-all cursor-pointer shrink-0 ${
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
                <Wifi className={`w-4 h-4 shrink-0 ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`} />
                <span className="hidden sm:inline">{instrument.rssiDbm} dBm</span>
              </>
            ) : (
              <>
                <WifiOff className={`w-4 h-4 shrink-0 ${isSunlightMode ? 'text-rose-800' : 'text-rose-400'}`} />
                <span className="hidden sm:inline">
                  {instrument.state === 'OFFLINE_BUFFERING' ? 'BUFFER' : 'Sin Enlace'}
                </span>
              </>
            )}
          </button>
        </div>

        {/* Compact Telemetry Summary (Desktop/Tablet >= lg) */}
        <div className="hidden lg:flex items-center gap-3 text-sm font-mono font-bold min-w-0">
          <div className="flex items-center gap-1.5 whitespace-nowrap">
            <Activity className={`w-4 h-4 ${isSunlightMode ? 'text-blue-800' : 'text-cyan-400'}`} />
            <span>
              {instrument.state} · {instrument.progress}%
            </span>
          </div>
          <span className="opacity-30">│</span>
          <div className="flex items-center gap-1.5 whitespace-nowrap">
            <BatteryMedium className={`w-4 h-4 ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`} />
            <span>{instrument.batteryPct}%</span>
          </div>
          <span className="opacity-30">│</span>
          <div className="flex items-center gap-1.5 whitespace-nowrap">
            <Zap className={`w-4 h-4 ${isSunlightMode ? 'text-amber-800' : 'text-amber-400'}`} />
            <span>TX ≤ 84 W · 420 V</span>
          </div>
        </div>

        {/* Right Controls: ABORTAR (sw) + Sunlight/Night + Tools Popover */}
        <div className="flex items-center gap-1 sm:gap-1.5 text-xs sm:text-sm font-mono shrink-0">
          <button
            type="button"
            onClick={handleEmergencyStop}
            disabled={estopState === 'sending'}
            className={`min-h-[38px] sm:min-h-[42px] px-2 sm:px-3 py-1 rounded-xl font-black text-xs sm:text-sm flex items-center gap-1 border-2 shadow cursor-pointer shrink-0 ${
              estopState === 'unconfirmed'
                ? 'bg-amber-600 hover:bg-amber-700 text-black border-black animate-pulse'
                : 'bg-red-600 hover:bg-red-700 text-white border-red-900 dark:border-red-300'
            }`}
            title="ABORTAR (sw): Envía parada inmediata a 0 V (depende del enlace; corte físico definitivo en pulsador E-STOP)."
          >
            <AlertOctagon className="w-3.5 h-3.5 sm:w-4 sm:h-4 fill-current shrink-0" />
            <span className="whitespace-nowrap">
              {estopState === 'sending' ? (
                'ENVIANDO...'
              ) : estopState === 'unconfirmed' ? (
                'SIN CONF.'
              ) : (
                <>
                  ABORTAR<span className="hidden min-[390px]:inline"> (sw)</span>
                </>
              )}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setIsSunlightMode(!isSunlightMode)}
            className={`min-h-[38px] sm:min-h-[42px] flex items-center gap-1.5 px-2 sm:px-3 py-1 rounded-xl border font-bold text-xs sm:text-sm cursor-pointer transition-all shrink-0 ${
              isSunlightMode
                ? 'bg-amber-300 text-black border-black'
                : 'bg-[#101b2c] text-amber-300 border-amber-500/40 hover:bg-[#182942]'
            }`}
            title="Alternar tema Sol / Noche"
          >
            {isSunlightMode ? <Sun className="w-4 h-4 text-black shrink-0" /> : <Moon className="w-4 h-4 text-amber-400 shrink-0" />}
            <span className="hidden sm:inline">{isSunlightMode ? 'Sol' : 'Noche'}</span>
          </button>

          <div className="relative">
            <button
              type="button"
              onClick={() => setShowUtilitiesPopover((v) => !v)}
              className={`min-h-[38px] sm:min-h-[42px] flex items-center gap-1.5 px-2 sm:px-3 py-1 rounded-xl border font-bold text-xs sm:text-sm cursor-pointer transition-colors shrink-0 ${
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
                <span className="w-2 h-2 rounded-full bg-amber-500 inline-block shrink-0" />
              )}
            </button>

            {showUtilitiesPopover && (
              <div
                className={`absolute right-0 top-[calc(100%+6px)] w-[min(20rem,calc(100vw-1rem))] max-h-[75dvh] overflow-y-auto rounded-2xl border p-3 shadow-2xl z-50 flex flex-col gap-2 font-mono text-sm ${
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
                      const res = await apiFetch(`/api/instrument/preflight-check?vbatMinV=${encodeURIComponent(vbatMinV)}`);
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
                    Pre-Vuelo (7 puntos)
                  </span>
                </button>

                {driverCapabilities?.setGain && (
                  <div className={`p-2.5 rounded-xl border flex flex-col gap-1.5 ${isSunlightMode ? 'bg-slate-50 border-black' : 'bg-[#0e192b] border-[#243958]'}`}>
                    <div className="flex items-center justify-between text-xs font-bold">
                      <span className="flex items-center gap-1.5">
                        <Gauge className="w-3.5 h-3.5" />
                        Ganancia PGA RX (SET_GAIN)
                      </span>
                      <span>×{pgaGain}</span>
                    </div>
                    <div className="grid grid-cols-5 gap-1">
                      {[1, 2, 4, 8, 16].map((g) => (
                        <button
                          key={g}
                          type="button"
                          onClick={() => handleChangeGain(g)}
                          className={`min-h-[38px] rounded-lg border text-xs font-black cursor-pointer ${
                            pgaGain === g
                              ? 'bg-emerald-600 text-white border-black'
                              : isSunlightMode
                              ? 'bg-white border-black text-black hover:bg-slate-200'
                              : 'bg-[#08101c] border-slate-700 text-slate-300 hover:border-slate-500'
                          }`}
                        >
                          ×{g}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {driverCapabilities?.calibrate && (
                  <button
                    type="button"
                    onClick={handleCalibrateResistor}
                    disabled={isCalibrating}
                    className={`min-h-[48px] px-3 py-2 rounded-xl border font-bold flex items-center justify-between cursor-pointer disabled:opacity-60 ${
                      isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#101c2f] border-emerald-500/40 text-emerald-200'
                    }`}
                  >
                    <span className="flex items-center gap-2 text-xs">
                      <Check className="w-4 h-4" />
                      {isCalibrating ? 'Calibrando 100 Ω...' : 'Calibrar Patrón 100 Ω E96'}
                    </span>
                    {instrument.lastCalibration && (
                      <span className={`text-[10px] px-1.5 py-0.5 rounded font-black ${instrument.lastCalibration.passed ? 'bg-emerald-500 text-black' : 'bg-rose-500 text-white'}`}>
                        {instrument.lastCalibration.measuredOhm} Ω
                      </span>
                    )}
                  </button>
                )}

                {driverCapabilities?.setTime && (
                  <button
                    type="button"
                    onClick={handleSyncUtcTime}
                    disabled={isSyncingTime}
                    className={`min-h-[48px] px-3 py-2 rounded-xl border font-bold flex items-center justify-between cursor-pointer disabled:opacity-60 ${
                      isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#101b2c] border-slate-700 text-slate-100'
                    }`}
                  >
                    <span className="flex items-center gap-2 text-xs">
                      <Clock className="w-4 h-4" />
                      {isSyncingTime ? 'Sincronizando UTC...' : 'Sincronizar Reloj UTC (SET_TIME)'}
                    </span>
                  </button>
                )}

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
                    Reporte de Campo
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

                <button
                  type="button"
                  onClick={() => {
                    setShowUtilitiesPopover(false);
                    setShowAuthTokenModal(true);
                  }}
                  className={`min-h-[48px] px-3 py-2 rounded-xl border font-bold flex items-center justify-between cursor-pointer ${
                    isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#101b2c] border-slate-700 text-slate-100'
                  }`}
                >
                  <span className="flex items-center gap-2">
                    <KeyRound className="w-4 h-4" />
                    Token Bearer API
                  </span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      {/* Permanent Simulator Banner + Simulated Hardware Switches when SimDriver is active */}
      {isSimMode && (
        <div
          className={`px-2 sm:px-3 py-0.5 text-[11px] sm:text-xs font-mono font-bold flex flex-wrap items-center justify-between gap-1 border-b shrink-0 z-30 ${
            isSunlightMode
              ? 'bg-amber-300 text-black border-black'
              : 'bg-amber-950/90 text-amber-200 border-amber-500/60'
          }`}
          role="status"
        >
          <div className="flex items-center gap-1.5 shrink-0">
            <span className="px-1.5 py-0.5 rounded bg-black text-amber-300 text-[10px] sm:text-[11px] font-black uppercase tracking-wider shrink-0">
              <span className="sm:hidden">SIM</span>
              <span className="hidden sm:inline">SIMULADOR</span>
            </span>
            <span className="hidden md:inline">
              Driver: {instrument.driver || 'SimDriver'} · Datos sintéticos de prueba
              {instrument.driverEnvConfigured === false ? ' (ERT_DRIVER no configurado → fallback sim)' : ''}
            </span>
          </div>

          {driverCapabilities?.simPhysicalPanel && (
            <div className="flex flex-wrap items-center gap-1 shrink-0">
              <button
                type="button"
                disabled={isTogglingSimSwitch}
                onClick={() => handleToggleSimPhysical({ armed: !isHardwareArmed })}
                className={`min-h-[28px] sm:min-h-[30px] px-1.5 sm:px-2 py-0.5 rounded-md border text-[11px] sm:text-xs font-black cursor-pointer transition-colors shrink-0 ${
                  isHardwareArmed
                    ? 'bg-emerald-600 text-white border-black'
                    : 'bg-white/90 text-black border-black hover:bg-white'
                }`}
                title="Simular interruptor físico ENABLE TX (ADuM4223)"
              >
                <span className="sm:hidden">TX:{isHardwareArmed ? 'ON' : 'OFF'}</span>
                <span className="hidden sm:inline">ENABLE TX: {isHardwareArmed ? 'ARMADO' : 'OFF'}</span>
              </button>
              <button
                type="button"
                disabled={isTogglingSimSwitch}
                onClick={() => handleToggleSimPhysical({ estop: !isEstopActive })}
                className={`min-h-[28px] sm:min-h-[30px] px-1.5 sm:px-2 py-0.5 rounded-md border text-[11px] sm:text-xs font-black cursor-pointer transition-colors shrink-0 ${
                  isEstopActive
                    ? 'bg-red-600 text-white border-black animate-pulse'
                    : 'bg-white/90 text-black border-black hover:bg-white'
                }`}
                title="Simular pulsador físico E-STOP GPIO"
              >
                <span className="sm:hidden">ESTOP:{isEstopActive ? 'ACT' : 'OK'}</span>
                <span className="hidden sm:inline">E-STOP: {isEstopActive ? 'ACTIVO' : 'LIBRE'}</span>
              </button>
              <button
                type="button"
                disabled={isTogglingSimSwitch}
                onClick={() => handleToggleSimPhysical({ localConfirmed: !isLocalConfirmed })}
                className={`min-h-[28px] sm:min-h-[30px] px-1.5 sm:px-2 py-0.5 rounded-md border text-[11px] sm:text-xs font-black cursor-pointer transition-colors shrink-0 ${
                  isLocalConfirmed
                    ? 'bg-cyan-700 text-white border-black'
                    : 'bg-white/90 text-black border-black hover:bg-white'
                }`}
                title="Simular botón físico de confirmación local para I > 50 mA (M-05)"
              >
                <span className="sm:hidden">&gt;50mA:{isLocalConfirmed ? 'OK' : 'NO'}</span>
                <span className="hidden sm:inline">Conf. &gt;50mA: {isLocalConfirmed ? 'OK' : 'NO'}</span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* Experimental PiSpiDriver Banner */}
      {(instrument.experimental || instrument.driver === 'PiSpiDriver') && (
        <div
          className={`px-3 py-1 text-xs font-mono font-bold flex items-center justify-between border-b shrink-0 z-30 ${
            isSunlightMode ? 'bg-purple-200 text-black border-black' : 'bg-purple-950/80 text-purple-200 border-purple-500/50'
          }`}
          role="status"
        >
          <span>DRIVER EXPERIMENTAL · {instrument.driver || 'PiSpiDriver'} (fail-closed)</span>
          <span className="px-2 py-0.5 rounded bg-purple-700 text-white text-[10px] font-black uppercase">EXPERIMENTAL</span>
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
            {toast.type === 'warning' ? (
              <AlertTriangle className={`w-4 h-4 shrink-0 ${isSunlightMode ? 'text-amber-800' : 'text-amber-400'}`} />
            ) : (
              <CheckCircle2 className={`w-4 h-4 shrink-0 ${isSunlightMode ? 'text-emerald-800' : 'text-emerald-400'}`} />
            )}
            <span className="flex-1">{toast.message}</span>
            <button onClick={() => setToast(null)} className="p-0.5 hover:opacity-75 shrink-0 cursor-pointer">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* 2. Main Executive Stage (Fitted 100% viewport; scrolls visibly only on ultra-short viewports) */}
      <div className="flex-1 min-h-0 flex flex-col p-1 sm:p-1.5 overflow-hidden">
        {activeTab === 'survey' && (
          <div className="flex-1 min-h-0 flex flex-col gap-1 sm:gap-1.5 overflow-y-auto overflow-x-hidden">
            {/* Top Command Context Bar */}
            <div
              className={`px-2 py-0.5 sm:py-1 rounded-xl border flex flex-wrap items-center justify-between text-xs sm:text-sm font-mono shrink-0 shadow-sm gap-x-2 gap-y-0.5 ${
                isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0a101b] border-[#18273e] text-white'
              }`}
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className={`font-extrabold tracking-tight truncate ${isSunlightMode ? 'text-blue-900' : 'text-cyan-400'}`}>
                  {config.jobName}
                </span>
                <span className="opacity-40">│</span>
                <span className="font-semibold whitespace-nowrap">
                  {config.arrayType.toUpperCase()} · {config.electrodes}p · a={config.spacing}&nbsp;m
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {telemetryAgeSec !== null && telemetryAgeSec >= 10 && (
                  <span
                    className="px-1.5 py-0.5 rounded-md bg-amber-500 text-black border border-black text-[11px] font-black shrink-0"
                    title={`Última telemetría recibida hace ${telemetryAgeSec} s`}
                  >
                    OBSOLETO ({telemetryAgeSec}s)
                  </span>
                )}
                {isEstopActive ? (
                  <span
                    className="min-h-[28px] sm:min-h-[32px] px-2 py-0.5 rounded-lg text-xs font-black border border-black bg-red-600 text-white flex items-center gap-1 shrink-0"
                    title="E-STOP físico activado en hardware (gate-drivers cortados a 0 V)"
                  >
                    <AlertOctagon className="w-3.5 h-3.5 shrink-0" />
                    <span>E-STOP FÍSICO</span>
                  </span>
                ) : isHardwareArmed ? (
                  <span
                    className={`min-h-[28px] sm:min-h-[32px] px-2 py-0.5 rounded-lg text-xs font-bold border flex items-center gap-1 shrink-0 ${
                      isSunlightMode
                        ? 'bg-amber-200 text-black border-black'
                        : 'bg-amber-500/20 text-amber-300 border-amber-400/60'
                    }`}
                    title="Armado físico reportado por el equipo (status.armed === true)"
                  >
                    <Zap className="w-3.5 h-3.5 shrink-0" />
                    <span>ARMADO HW ({instrument.vbusV ? `${instrument.vbusV} V` : '420 V'})</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => showToast('El armado del transmisor es físico (ENABLE TX en equipo).', 'info')}
                    className={`min-h-[28px] sm:min-h-[32px] px-2 py-0.5 rounded-lg text-xs font-bold border flex items-center gap-1 cursor-pointer shrink-0 ${
                      isSunlightMode
                        ? 'bg-slate-100 text-slate-900 border-black'
                        : 'bg-[#111c2e] text-slate-200 border-slate-600'
                    }`}
                    title="Estado de solo lectura: desarmado físicamente (0 V)"
                  >
                    <Shield className="w-3.5 h-3.5 shrink-0" />
                    <span>DESARMADO HW (0 V)</span>
                  </button>
                )}

                <span className="opacity-40">│</span>
                <span className="font-bold whitespace-nowrap">
                  {progressPct}% ({currentIndex}/{totalPoints})
                </span>
                <span className="hidden md:inline opacity-40">│</span>
                <span className="hidden md:inline font-bold whitespace-nowrap">
                  Repetibilidad: {avgError}%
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
                armed: isHardwareArmed,
                estop: isEstopActive,
                localConfirmed: isLocalConfirmed,
                sdOk: instrument.sdOk,
                sdFreeMb: instrument.sdFreeMb,
                temperatureC: instrument.temperatureC,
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

            {/* §3.3 State-Driven Bottom Control Strip */}
            <div
              className={`p-1 sm:p-1.5 rounded-xl border flex flex-col gap-1 shrink-0 shadow-lg ${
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
                const localConfirmSatisfied = (config.maxCurrent ?? 200) <= 50 || isLocalConfirmed;
                const isArmedReady =
                  instrument.connected &&
                  isQcPassed &&
                  isHardwareArmed &&
                  !isEstopActive &&
                  localConfirmSatisfied;

                if (isOfflineBuffering) {
                  return (
                    <div className="flex flex-wrap sm:flex-nowrap items-stretch gap-1.5 w-full">
                      <button
                        type="button"
                        onClick={() => connectWithHost(instrument.ip || manualIpInput)}
                        className={`flex-1 min-w-[140px] min-h-[44px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black border flex items-center justify-center gap-1.5 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-amber-400 hover:bg-amber-500 text-black border-black'
                            : 'bg-amber-600 hover:bg-amber-500 text-black border-amber-300'
                        }`}
                      >
                        <RefreshCw className="w-4 h-4 shrink-0" />
                        <span>Reconectar</span>
                      </button>
                      <div
                        className={`min-h-[40px] sm:min-h-[48px] px-3 py-1.5 rounded-xl border text-xs font-mono font-bold flex items-center justify-center text-center ${
                          isSunlightMode
                            ? 'bg-rose-100 border-black text-rose-950'
                            : 'bg-rose-950/60 border-rose-500/60 text-rose-200'
                        }`}
                      >
                        «Parar = pulsador físico E-STOP»
                      </div>
                    </div>
                  );
                }

                if (isDisconnected) {
                  return (
                    <div className="flex flex-wrap sm:flex-nowrap items-stretch gap-1.5 w-full">
                      <button
                        type="button"
                        onClick={() => connectWithHost()}
                        className={`flex-1 min-w-[130px] min-h-[44px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black border flex items-center justify-center gap-1.5 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-emerald-700 hover:bg-emerald-800 text-white border-black'
                            : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-400'
                        }`}
                      >
                        <Wifi className="w-4 h-4 shrink-0" />
                        <span>Conectar</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowManualIpModal(true)}
                        className={`min-h-[42px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs font-mono font-bold border flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                          isSunlightMode
                            ? 'bg-slate-100 hover:bg-slate-200 text-black border-black'
                            : 'bg-[#101b2c] hover:bg-[#182840] text-cyan-200 border-[#263f63]'
                        }`}
                      >
                        <Globe className="w-4 h-4 shrink-0" />
                        <span>IP manual 192.168.4.1</span>
                      </button>
                    </div>
                  );
                }

                if (isRunning) {
                  return (
                    <div className="flex flex-wrap sm:flex-nowrap items-stretch gap-1.5 w-full">
                      <button
                        type="button"
                        onClick={requestStopSurvey}
                        className={`flex-1 min-w-[140px] min-h-[44px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black border flex items-center justify-center gap-1.5 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-rose-700 hover:bg-rose-800 text-white border-black'
                            : 'bg-rose-700 hover:bg-rose-600 text-white border-rose-400'
                        }`}
                      >
                        <Square className="w-4 h-4 fill-current shrink-0" />
                        <span>ABORTAR (sw)</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsFieldNotesOpen(true)}
                        className={`min-h-[42px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold border flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                          isSunlightMode
                            ? 'bg-slate-100 hover:bg-slate-200 text-black border-black'
                            : 'bg-[#101b2c] hover:bg-[#182840] text-slate-100 border-[#263f63]'
                        }`}
                      >
                        <BookOpen className="w-4 h-4 shrink-0" />
                        <span>Nota rápida ({fieldNotes.length})</span>
                      </button>
                    </div>
                  );
                }

                if (isCompleted) {
                  return (
                    <div className="flex flex-wrap sm:flex-nowrap items-stretch gap-1.5 w-full">
                      <button
                        type="button"
                        onClick={handleDirectExportZ2D}
                        className={`flex-1 min-w-[140px] min-h-[44px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black border flex items-center justify-center gap-1.5 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-blue-700 hover:bg-blue-800 text-white border-black'
                            : 'bg-blue-600 hover:bg-blue-500 text-white border-blue-400'
                        }`}
                      >
                        <Download className="w-4 h-4 shrink-0" />
                        <span>Exportar .z2d</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setIsRollAlongOpen(true)}
                        className={`min-h-[42px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold border flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                          isSunlightMode
                            ? 'bg-slate-100 hover:bg-slate-200 text-black border-black'
                            : 'bg-[#101b2c] hover:bg-[#182840] text-blue-200 border-[#263f63]'
                        }`}
                      >
                        <RefreshCw className="w-4 h-4 shrink-0" />
                        <span>Roll-Along</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowNewMeasurementConfirmModal(true)}
                        className={`min-h-[42px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold border flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                          isSunlightMode
                            ? 'bg-amber-100 hover:bg-amber-200 text-black border-black'
                            : 'bg-[#1f1911] hover:bg-[#2d2418] text-amber-200 border-amber-500/50'
                        }`}
                      >
                        <RotateCcw className="w-4 h-4 shrink-0" />
                        <span>Nueva medición</span>
                      </button>
                    </div>
                  );
                }

                if (isArmedReady) {
                  return (
                    <div className="flex flex-wrap sm:flex-nowrap items-stretch gap-1.5 w-full">
                      <button
                        type="button"
                        onClick={() => {
                          if (holdCompletedRef.current) {
                            holdCompletedRef.current = false;
                            return;
                          }
                          requestStartSurvey();
                        }}
                        onMouseDown={startHoldAuthorize}
                        onMouseUp={cancelHoldAuthorize}
                        onMouseLeave={cancelHoldAuthorize}
                        onTouchStart={startHoldAuthorize}
                        onTouchEnd={cancelHoldAuthorize}
                        className={`flex-1 min-w-[150px] relative overflow-hidden min-h-[44px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black border flex items-center justify-center gap-1.5 cursor-pointer select-none ${
                          isSunlightMode
                            ? 'bg-emerald-700 hover:bg-emerald-800 text-white border-black'
                            : 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-400'
                        }`}
                      >
                        {isHoldingAuth && (
                          <div
                            style={{ width: `${holdAuthProgress}%` }}
                            className="absolute inset-0 bg-amber-300/35 transition-all pointer-events-none"
                          />
                        )}
                        <Play className="w-4 h-4 fill-current shrink-0" />
                        <span>{isHoldingAuth ? `Autorizando inicio · ${holdAuthProgress}%` : 'Autorizar inicio'}</span>
                      </button>
                      {currentIndex > 0 && (
                        <>
                          {driverCapabilities?.step && (
                            <button
                              type="button"
                              onClick={handleStepSurvey}
                              className={`min-h-[42px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold border flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                                isSunlightMode
                                  ? 'bg-slate-100 hover:bg-slate-200 text-black border-black'
                                  : 'bg-[#101b2c] hover:bg-[#182840] text-slate-100 border-[#263f63]'
                              }`}
                            >
                              <StepForward className="w-4 h-4 shrink-0" />
                              <span>+1</span>
                            </button>
                          )}
                          {driverCapabilities?.remeasure && (
                            <button
                              type="button"
                              onClick={() => setShowRemeasureModal(true)}
                              className={`min-h-[42px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold border flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                                isSunlightMode
                                  ? 'bg-amber-100 hover:bg-amber-200 text-black border-black'
                                  : 'bg-[#1e1a14] hover:bg-[#2b241c] text-amber-200 border-amber-500/50'
                              }`}
                            >
                              <RotateCcw className="w-4 h-4 shrink-0" />
                              <span>Remedir</span>
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  );
                }

                // State CONECTADO (QC pending or waiting for physical ENABLE TX / E-STOP release / local confirm)
                return (
                  <div className="flex flex-wrap sm:flex-nowrap items-stretch gap-1.5 w-full">
                    {!isQcPassed ? (
                      <button
                        type="button"
                        onClick={() => setActiveTab('contact')}
                        className={`flex-1 min-w-[140px] min-h-[44px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black border flex items-center justify-center gap-1.5 cursor-pointer ${
                          isSunlightMode
                            ? 'bg-amber-300 hover:bg-amber-400 text-black border-black'
                            : 'bg-amber-600 hover:bg-amber-500 text-black border-amber-300'
                        }`}
                      >
                        <Activity className="w-4 h-4 shrink-0" />
                        <span>Test de contacto</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={requestStartSurvey}
                        className={`flex-1 min-w-[150px] min-h-[44px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-black border flex items-center justify-center gap-1.5 cursor-pointer select-none ${
                          isSunlightMode
                            ? 'bg-black hover:bg-slate-800 text-white border-black'
                            : 'bg-amber-600 hover:bg-amber-500 text-black border-amber-300'
                        }`}
                      >
                        <ShieldCheck className="w-4 h-4 shrink-0" />
                        <span>Verificar Pre-Vuelo (7 puntos)</span>
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setActiveTab('config')}
                      className={`min-h-[42px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold border flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                        isSunlightMode
                          ? 'bg-slate-100 hover:bg-slate-200 text-black border-black'
                          : 'bg-[#101b2c] hover:bg-[#182840] text-slate-100 border-[#263f63]'
                      }`}
                    >
                      <Sliders className="w-4 h-4 shrink-0" />
                      <span>Tendido</span>
                    </button>

                    {currentIndex > 0 && driverCapabilities?.remeasure && (
                      <button
                        type="button"
                        onClick={() => setShowRemeasureModal(true)}
                        className={`min-h-[42px] sm:min-h-[48px] px-3 py-1.5 rounded-xl text-xs sm:text-sm font-bold border flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap ${
                          isSunlightMode
                            ? 'bg-amber-100 hover:bg-amber-200 text-black border-black'
                            : 'bg-[#1e1a14] hover:bg-[#2b241c] text-amber-200 border-amber-500/50'
                        }`}
                      >
                        <RotateCcw className="w-4 h-4 shrink-0" />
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
                  if ((newSummary.badLoops?.length ?? 0) === 0 && (newSummary.badElectrodes?.length ?? 0) === 0) {
                    beeper.playCompletionChirp();
                    showToast('Contactos verificados dentro del límite dinámico 0.8·R_max. Inyección habilitada.', 'success');
                  }
                }}
                onGoToSurvey={() => setActiveTab('survey')}
                isLoadingContact={isLoadingContact}
                isSunlightMode={isSunlightMode}
                driverCapabilities={driverCapabilities ?? undefined}
                iSetMa={config.maxCurrent ?? 200}
                vbusV={instrument.vbusV}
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
                isArmed={isHardwareArmed}
                driverCapabilities={driverCapabilities}
                vbusV={instrument.vbusV}
              />
            )}
            {activeTab === 'files' && <FilesView isSunlightMode={isSunlightMode} x0OffsetM={config.x0OffsetM} />}
          </div>
        )}
      </div>

      {/* 3. §3.3 Bottom 4-Tab Nav: Tendido -> QC Picas -> Adquisición -> Archivos */}
      <nav
        className={`min-h-[46px] sm:min-h-[52px] pb-[env(safe-area-inset-bottom,0px)] px-1 sm:px-2 flex items-center justify-around border-t shrink-0 z-30 shadow-lg ${
          isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#070b13] border-[#152338] text-[#8ca4c3]'
        }`}
      >
        <button
          type="button"
          onClick={() => setActiveTab('config')}
          className={`flex flex-col items-center justify-center flex-1 min-w-0 min-h-[42px] sm:min-h-[48px] py-0.5 text-xs sm:text-sm font-bold transition-all cursor-pointer relative px-1 ${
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
          className={`flex flex-col items-center justify-center flex-1 min-w-0 min-h-[42px] sm:min-h-[48px] py-0.5 text-xs sm:text-sm font-bold transition-all cursor-pointer relative px-1 ${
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
            <span className="absolute top-1 right-2 w-2.5 h-2.5 rounded-full bg-amber-500 animate-ping" />
          )}
        </button>

        <button
          type="button"
          onClick={() => setActiveTab('survey')}
          className={`flex flex-col items-center justify-center flex-1 min-w-0 min-h-[42px] sm:min-h-[48px] py-0.5 text-xs sm:text-sm font-bold transition-all cursor-pointer relative px-1 ${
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
          className={`flex flex-col items-center justify-center flex-1 min-w-0 min-h-[42px] sm:min-h-[48px] py-0.5 text-xs sm:text-sm font-bold transition-all cursor-pointer relative px-1 ${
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

      {/* Reporte de Campo Modal */}
      <ReportModal
        isOpen={isReportOpen}
        onClose={() => setIsReportOpen(false)}
        config={config}
        points={points}
        contactSummary={contactSummary}
        instrument={instrument}
        fieldNotes={fieldNotes}
        isSunlightMode={isSunlightMode}
        sid={activeSid}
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
        isSimulator={isSimMode}
      />

      {/* Start Authorization Safety Interlock Modal */}
      {showAuthorizeModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/85 backdrop-blur-sm">
          <div
            className={`w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-2xl border p-5 shadow-2xl transition-colors font-sans flex flex-col gap-4 ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0c1424] border-amber-500/50 text-white shadow-amber-950/40 ring-1 ring-amber-500/20'
            }`}
          >
            <div className="flex items-center justify-between border-b border-amber-500/30 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-xl bg-amber-500/20 text-amber-400 border border-amber-500/40 animate-pulse">
                  <Zap className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-sm sm:text-base font-black text-amber-500 tracking-tight">
                    AUTORIZACIÓN DE INICIO
                  </h3>
                  <span className="text-[10px] font-mono opacity-80">
                    Transmisor ERT/IP · Hasta 420 V / 84 W (Armado físico OK)
                  </span>
                </div>
              </div>
              <button
                onClick={() => setShowAuthorizeModal(false)}
                className="p-1 rounded-lg hover:bg-slate-800/20 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="text-xs space-y-2 leading-relaxed">
              <p className="font-semibold text-amber-600 dark:text-amber-300">
                ⚠️ ADVERTENCIA: La inyección de corriente eléctrica en tomografía genera tensiones de hasta 420 V (≤ 84 W / 200 mA) con riesgo de descarga.
              </p>
              <div className={`p-3 rounded-lg border space-y-2 font-mono text-[11px] ${isSunlightMode ? 'bg-slate-50 border-black' : 'bg-black/40 border-amber-500/20'}`}>
                <label className={`flex items-start gap-2.5 p-2 rounded-lg border cursor-pointer font-bold ${
                  crewClearedConfirmed
                    ? isSunlightMode
                      ? 'bg-emerald-100 border-black text-emerald-950'
                      : 'bg-emerald-950/50 border-emerald-500 text-emerald-200'
                    : isSunlightMode
                    ? 'bg-amber-100 border-black text-black'
                    : 'bg-amber-950/40 border-amber-500/60 text-amber-200'
                }`}>
                  <input
                    type="checkbox"
                    checked={crewClearedConfirmed}
                    onChange={(e) => setCrewClearedConfirmed(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-emerald-600 shrink-0"
                  />
                  <span>Confirmo en terreno que la cuadrilla está alejada del tendido de cable y picas</span>
                </label>
                <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
                  <span>✓</span>
                  <span>Lazo C1–C2 verificado (≤ {acceptableLoopKohm} kΩ @ {config.maxCurrent ?? 200} mA)</span>
                </div>
                <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
                  <span>✓</span>
                  <span>Armado físico ENABLE TX = ON · E-STOP = LIBRE</span>
                </div>
                {(config.maxCurrent ?? 200) > 50 && (
                  <div className="flex items-center gap-2 text-emerald-700 dark:text-emerald-400">
                    <span>✓</span>
                    <span>Confirmación local en equipo (&gt; 50 mA) verificada</span>
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-700/30">
              <button
                type="button"
                onClick={() => setShowAuthorizeModal(false)}
                className="min-h-[48px] px-4 py-2 rounded-xl text-xs font-bold border border-slate-500 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={!crewClearedConfirmed}
                onClick={handleAuthorizeAndStart}
                className="min-h-[48px] px-4 py-2 rounded-xl text-xs font-black bg-gradient-to-r from-amber-600 via-amber-500 to-yellow-600 hover:from-amber-500 hover:to-yellow-500 disabled:opacity-40 disabled:cursor-not-allowed text-black border border-black shadow-lg cursor-pointer flex items-center gap-1.5"
              >
                <Zap className="w-4 h-4 fill-current" />
                <span>AUTORIZAR INICIO</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stop Survey Active Confirmation Modal */}
      {showConfirmStopModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-black/85 backdrop-blur-sm">
          <div
            className={`w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-2xl border p-5 shadow-2xl transition-colors font-sans flex flex-col gap-4 ${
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
            className={`w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-2xl border p-5 shadow-2xl transition-colors font-sans flex flex-col gap-4 ${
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

      {/* 7-Point Pre-Flight Safety Interlock Modal */}
      <PreFlightModal
        isOpen={isPreFlightOpen}
        onClose={() => setIsPreFlightOpen(false)}
        data={preFlightData}
        onAuthorizeStart={() => {
          setIsPreFlightOpen(false);
          startAuthorizationCountdown();
        }}
        onGoToContact={() => {
          setIsPreFlightOpen(false);
          setActiveTab('contact');
        }}
        isSunlightMode={isSunlightMode}
      />

      {/* Fullscreen Start Authorization Countdown Overlay */}
      {countdownSeconds !== null && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/90 backdrop-blur-md">
          <div className="w-full max-w-sm max-h-[92dvh] overflow-y-auto rounded-3xl border-2 border-amber-400 bg-[#0e1626] p-6 text-center text-white shadow-2xl flex flex-col items-center gap-4">
            <div className="relative">
              <div className="w-24 h-24 rounded-full border-4 border-amber-400 border-t-transparent animate-spin flex items-center justify-center" />
              <div className="absolute inset-0 flex items-center justify-center font-black text-4xl text-amber-300 font-mono">
                {countdownSeconds}
              </div>
            </div>
            <div className="space-y-1">
              <h3 className="text-lg font-black text-amber-400 flex items-center justify-center gap-2">
                <Zap className="w-5 h-5 text-amber-400 animate-pulse" />
                <span>AUTORIZANDO INICIO</span>
              </h3>
              <p className="text-xs text-slate-300 font-mono">
                Baliza sonora activa. Inyección de alto voltaje (420 V / 84 W) iniciará en {countdownSeconds} s. Cuadrilla fuera de línea.
              </p>
            </div>
            <button
              onClick={cancelCountdown}
              className="w-full py-3 rounded-xl bg-red-600 hover:bg-red-700 text-white font-black text-sm tracking-wider cursor-pointer border border-red-400 shadow-lg flex items-center justify-center gap-2"
            >
              <AlertOctagon className="w-4 h-4 fill-current" />
              <span>CANCELAR INICIO</span>
            </button>
          </div>
        </div>
      )}

      {/* Manual IP Connection Modal (SoftAP 192.168.4.1 fallback) */}
      {showManualIpModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div
            className={`w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-2xl border p-5 shadow-2xl flex flex-col gap-4 ${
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
              Si mDNS falla en terreno, use la IP privada o SoftAP del controlador (por defecto <strong>192.168.4.1</strong>, puerto 81).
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

      {/* Gateway Authentication Modal (POST /api/login -> HttpOnly SameSite=Strict cookie + in-memory token) */}
      {showAuthTokenModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setIsSubmittingAuth(true);
              setAuthErrorMsg(null);
              try {
                const res = await loginWithToken(authTokenInput);
                if (!res.ok) {
                  setAuthErrorMsg(res.error || 'Token inválido.');
                  return;
                }
                setAuthTokenInput('');
                setIsAuthReady(true);
                setShowAuthTokenModal(false);
                showToast('✓ Sesión autenticada (cookie HttpOnly + memoria JS).', 'success');
              } catch {
                setAuthErrorMsg('Error de red al autenticar con el gateway.');
              } finally {
                setIsSubmittingAuth(false);
              }
            }}
            className={`w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-2xl border p-5 shadow-2xl flex flex-col gap-4 ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0c1424] border-amber-500/50 text-white'
            }`}
          >
            <div className="flex items-center justify-between border-b border-slate-500/30 pb-3">
              <div className="flex items-center gap-2">
                <KeyRound className="w-5 h-5 text-amber-500" />
                <h3 className="text-base font-black">Autenticación del Gateway</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowAuthTokenModal(false)}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl border border-slate-500/40 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-xs leading-relaxed">
              Ingrese el token configurado en <code>ERT_API_TOKEN</code>. Se verifica en servidor en tiempo constante y emite una cookie <code>HttpOnly</code> para el flujo SSE y comandos del equipo.
            </p>

            {authErrorMsg && (
              <div className="p-2 rounded-lg bg-amber-500/20 border border-amber-500/50 text-xs font-mono font-bold">
                {authErrorMsg}
              </div>
            )}

            <input
              type="password"
              value={authTokenInput}
              onChange={(e) => setAuthTokenInput(e.target.value)}
              placeholder="Token de acceso (ERT_API_TOKEN)..."
              autoComplete="current-password"
              className={`w-full min-h-[48px] px-3 py-2 rounded-xl border font-mono text-sm font-bold ${
                isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#070e17] border-slate-600 text-white'
              }`}
            />

            <div className="flex items-center justify-between gap-2">
              {isAuthReady ? (
                <button
                  type="button"
                  onClick={async () => {
                    await logoutSession();
                    setIsAuthReady(false);
                    setAuthTokenInput('');
                    setAuthErrorMsg('Sesión cerrada.');
                  }}
                  className="min-h-[44px] px-3 py-2 rounded-xl text-xs font-bold border border-rose-500/60 text-rose-500 cursor-pointer"
                >
                  Cerrar sesión
                </button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowAuthTokenModal(false)}
                  className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-bold border border-slate-500 cursor-pointer"
                >
                  Cerrar
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingAuth || !authTokenInput.trim()}
                  className="min-h-[44px] px-5 py-2 rounded-xl text-sm font-black bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white border border-black cursor-pointer"
                >
                  {isSubmittingAuth ? 'Verificando...' : 'Iniciar sesión'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Simulator .z2d Export Confirmation Modal */}
      {pendingZ2DFilename && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div
            className={`w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-2xl border p-5 shadow-2xl flex flex-col gap-4 ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#140e16] border-amber-500/50 text-white'
            }`}
          >
            <div className="flex items-center justify-between border-b border-amber-500/30 pb-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-amber-500" />
                <h3 className="text-base font-black">Confirmar Exportación .z2d de Simulador</h3>
              </div>
              <button
                type="button"
                onClick={() => setPendingZ2DFilename(null)}
                className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl border border-slate-500/40 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <p className="text-xs leading-relaxed">
              El archivo <strong className="font-mono">{pendingZ2DFilename}</strong> contiene datos sintéticos generados en modo <strong>SIMULADOR</strong>. Confirme si desea exportarlo a ZondRes2D (.z2d).
            </p>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingZ2DFilename(null)}
                className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-bold border border-slate-500 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => {
                  const target = pendingZ2DFilename;
                  setPendingZ2DFilename(null);
                  if (target) executeZ2DDownload(target);
                }}
                className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-black bg-amber-500 hover:bg-amber-600 text-black border border-black cursor-pointer"
              >
                Confirmar Exportación .z2d
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 2-Step Confirmation Modal before resetting completed survey (§3.1) */}
      {showNewMeasurementConfirmModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div
            className={`w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-2xl border p-5 shadow-2xl flex flex-col gap-4 ${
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

      {/* Confirmation Modal before overwriting an incomplete in-progress survey via config */}
      {pendingConfigOverwrite && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/80 backdrop-blur-sm">
          <div
            className={`w-full max-w-md max-h-[92dvh] overflow-y-auto rounded-2xl border p-5 shadow-2xl flex flex-col gap-4 ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#140e16] border-amber-500/50 text-white'
            }`}
          >
            <div className="flex items-center justify-between border-b border-slate-500/30 pb-3">
              <div className="flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-amber-500" />
                <h3 className="text-base font-black">¿Reemplazar Secuencia con {currentIndex} Puntos Medidos?</h3>
              </div>
              <button
                type="button"
                onClick={() => setPendingConfigOverwrite(null)}
                className="min-h-[48px] min-w-[48px] flex items-center justify-center rounded-xl border border-slate-500/40 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <p className="text-sm leading-relaxed">
              Existen <strong>{currentIndex}</strong> de <strong>{totalPoints}</strong> puntos medidos en la sesión activa ({config.jobName}). Aplicar la nueva configuración reiniciará la secuencia actual en pantalla e invalidará la prueba de contacto si cambió la geometría.
            </p>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingConfigOverwrite(null)}
                className={`min-h-[48px] px-4 py-2 rounded-xl text-sm font-bold border cursor-pointer ${
                  isSunlightMode ? 'border-black text-black hover:bg-slate-100' : 'border-slate-600 text-slate-200 hover:bg-slate-800'
                }`}
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={async () => {
                  const cfgToSave = pendingConfigOverwrite;
                  setPendingConfigOverwrite(null);
                  if (cfgToSave) await executeSaveConfig(cfgToSave);
                }}
                className="min-h-[48px] px-5 py-2 rounded-xl text-sm font-black bg-amber-500 hover:bg-amber-600 text-black border border-black cursor-pointer"
              >
                Aplicar Tendido
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
