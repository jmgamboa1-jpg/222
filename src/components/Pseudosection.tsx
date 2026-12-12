import React, { useMemo, useState, useRef, useEffect } from 'react';
import {
  ElectrodeRef,
  QuadripolePoint,
  computeHeuristicModel,
  computeReadingWeight,
  getCalibratedColor,
  getContourTickValues,
  getEdwardsDepthCoefficient,
  isRemoteElectrode,
  ColorScaleConfig,
} from '../utils/ert-math';
import { IPDecayCurveView } from './IPDecayCurveView';
import {
  SlidersHorizontal,
  X,
} from 'lucide-react';

export interface LiveTelemetryData {
  connected: boolean;
  state: string;
  rssiDbm: number;
  vbatMv?: number;
  vbusV?: number;
  tap?: number;
  armed?: boolean;
  estop?: boolean;
  localConfirmed?: boolean;
  sdOk?: boolean;
  sdFreeMb?: number;
  temperatureC?: number;
  spMv?: number;
  progress: number;
}

interface PseudosectionProps {
  points: QuadripolePoint[];
  totalElectrodes: number;
  spacing: number;
  activeElectrodes: { tx: number[]; rx: number[] };
  selectedPoint: QuadripolePoint | null;
  onSelectPoint: (p: QuadripolePoint | null) => void;
  viewMode: 'rho' | 'ip';
  onToggleViewMode: (mode: 'rho' | 'ip') => void;
  errorThreshold: number;
  isSunlightMode: boolean;
  lastBatch?: QuadripolePoint[];
  // §3.2 Live Telemetry Props
  liveTelemetry?: LiveTelemetryData;
  iSetMa?: number;
  maxStacks?: number;
  nMax?: number;
  currentIndex?: number;
  totalPoints?: number;
  avgShotMs?: number;
  spDriftMvMin?: number;
  contactValuesKohm?: number[];
  vbatMinV?: number;
  onChangeVbatMinV?: (val: number) => void;
}

export const Pseudosection: React.FC<PseudosectionProps> = ({
  points,
  totalElectrodes,
  spacing,
  activeElectrodes,
  selectedPoint,
  onSelectPoint,
  viewMode,
  onToggleViewMode,
  errorThreshold,
  isSunlightMode,
  lastBatch = [],
  liveTelemetry,
  iSetMa = 200,
  maxStacks = 6,
  nMax = 8,
  currentIndex = 0,
  totalPoints = 0,
  avgShotMs = 1500,
  spDriftMvMin = 0,
  contactValuesKohm = [],
  vbatMinV = 11.5,
  onChangeVbatMinV,
}) => {
  const [zoom, setZoom] = useState(1);
  const [filterA, setFilterA] = useState<'all' | number>('all');
  const [isScaleLocked, setIsScaleLocked] = useState(false);
  const [lockedBounds, setLockedBounds] = useState<{ minBound: number; maxBound: number } | null>(null);
  const [hoveredPoint, setHoveredPoint] = useState<QuadripolePoint | null>(null);

  // Visualization modes: 'points' | 'mesh' | 'heuristic'
  const [displayMode, setDisplayMode] = useState<'points' | 'mesh' | 'heuristic'>('mesh');
  // Variable: 'rho' | 'ip' | 'sp'
  const [activeVariable, setActiveVariable] = useState<'rho' | 'ip' | 'sp'>(viewMode === 'ip' ? 'ip' : 'rho');

  // Exact Color Calibration State (inside single Settings Popover)
  const [paletteType, setPaletteType] = useState<'geophysical_mining' | 'sulfide_metallic' | 'turbo' | 'viridis'>('geophysical_mining');
  const [contourMode, setContourMode] = useState<'discrete' | 'smooth'>('discrete');
  const [rangePreset, setRangePreset] = useState<'auto' | 'sulfides' | 'veins' | 'medium' | 'custom'>('auto');
  const [customMin, setCustomMin] = useState<number>(1);
  const [customMax, setCustomMax] = useState<number>(5000);
  const [showSettingsPopover, setShowSettingsPopover] = useState(false);
  const [isIPDecayOpen, setIsIPDecayOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<'live' | 'point'>('live');
  const [showMobileLiveDrawer, setShowMobileLiveDrawer] = useState(false);

  const containerRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    scrollLeft: number;
    scrollTop: number;
    moved: boolean;
  }>({ active: false, startX: 0, startY: 0, scrollLeft: 0, scrollTop: 0, moved: false });
  const [dimensions, setDimensions] = useState({ width: 750, height: 280 });

  useEffect(() => {
    setActiveVariable(viewMode === 'ip' ? 'ip' : 'rho');
  }, [viewMode]);

  useEffect(() => {
    if (selectedPoint) {
      setPanelTab('point');
    }
  }, [selectedPoint]);

  useEffect(() => {
    if (zoom <= 1 && containerRef.current) {
      containerRef.current.scrollLeft = 0;
      containerRef.current.scrollTop = 0;
    }
  }, [zoom]);

  useEffect(() => {
    const measure = () => {
      if (containerRef.current) {
        const w = containerRef.current.clientWidth;
        const h = containerRef.current.clientHeight;
        if (w > 0 && h > 0) {
          setDimensions({ width: w, height: h });
        }
      }
    };
    measure();
    const ro = new ResizeObserver(measure);
    if (containerRef.current) ro.observe(containerRef.current);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, []);

  const lineLength = (totalElectrodes - 1) * spacing;

  const getQuadripoleMult = (p?: [ElectrodeRef, ElectrodeRef, ElectrodeRef, ElectrodeRef]) => {
    if (!p || p.length < 4) return 1;
    const pA = isRemoteElectrode(p[0]) ? 0 : (p[0] as number);
    const pB = isRemoteElectrode(p[1]) ? 0 : (p[1] as number);
    const pM = isRemoteElectrode(p[2]) ? 0 : (p[2] as number);
    const pN = isRemoteElectrode(p[3]) ? 0 : (p[3] as number);
    return isRemoteElectrode(p[1]) ? Math.max(1, Math.abs(pN - pM)) : Math.max(1, Math.abs(pB - pA));
  };

  const getQuadripoleN = (p?: [ElectrodeRef, ElectrodeRef, ElectrodeRef, ElectrodeRef]) => {
    if (!p || p.length < 4) return 1;
    const aMult = getQuadripoleMult(p);
    const pA = isRemoteElectrode(p[0]) ? 0 : (p[0] as number);
    const pB = isRemoteElectrode(p[1]) ? 0 : (p[1] as number);
    const pM = isRemoteElectrode(p[2]) ? 0 : (p[2] as number);
    if (isRemoteElectrode(p[1])) {
      return Math.max(1, Math.round(Math.abs(pM - pA) / Math.max(1, aMult)));
    }
    return Math.max(1, Math.round(Math.abs(pM - pB) / Math.max(1, aMult)));
  };

  // Available dipole spacings (a = 1*spacing, 2*spacing, 3*spacing)
  const availableASpacings = useMemo(() => {
    const set = new Set<number>();
    points.forEach((pt) => {
      if (pt.p && pt.p.length >= 4) {
        const aVal = getQuadripoleMult(pt.p) * spacing;
        if (aVal > 0) set.add(aVal);
      }
    });
    const list = Array.from(set).sort((a, b) => a - b);
    return list.length > 0 ? list : [spacing, spacing * 2, spacing * 3];
  }, [points, spacing]);

  // Points displayed on pseudosection (supports filtering by dipole spacing 'a')
  const filteredPoints = useMemo(() => {
    if (filterA === 'all') return points;
    return points.filter((pt) => {
      if (!pt.p || pt.p.length < 4) return true;
      const aVal = getQuadripoleMult(pt.p) * spacing;
      return aVal === filterA;
    });
  }, [points, filterA, spacing]);

  // Heuristic visual model (true inversion runs externally in ZondRes2D / Res2DInv)
  const heuristicResult = useMemo(() => {
    return computeHeuristicModel(points);
  }, [points]);

  const heuristicPoints = heuristicResult.points;

  const maxZ = useMemo(() => {
    if (points.length === 0) return 35;
    const baseZ = Math.max(...points.map((p) => p.z), 25);
    return displayMode === 'heuristic' ? baseZ * 1.15 : baseZ;
  }, [points, displayMode]);

  // Dynamic Z axis ticks covering full pseudodepth range up to maxZ
  const dynamicZTicks = useMemo(() => {
    const limit = Math.max(35, Math.ceil(maxZ / 5) * 5);
    const ticks: number[] = [];
    for (let z = 5; z <= limit; z += 5) {
      ticks.push(z);
    }
    return ticks;
  }, [maxZ]);

  // Dynamic Edwards (1977) median depth reference levels scaled to unit spacing
  const edwardsLevels = useMemo(() => {
    const defs = [
      { mult: 1, n: 1 },
      { mult: 1, n: 4 },
      { mult: 1, n: 8 },
      { mult: 2, n: 8 },
      { mult: 3, n: 8 },
    ];
    return defs.map(({ mult, n }) => {
      const aMeters = mult * spacing;
      const z = Number((getEdwardsDepthCoefficient('dd', n) * aMeters).toFixed(1));
      return { a: aMeters, n, z, label: `a=${aMeters} n=${n}` };
    });
  }, [spacing]);

  // Dynamic vs Preset Min/Max Calculation with Scale Lock capability
  const { minBound, maxBound, isLogScale } = useMemo(() => {
    if (isScaleLocked && lockedBounds && activeVariable === 'rho') {
      return { minBound: lockedBounds.minBound, maxBound: lockedBounds.maxBound, isLogScale: true };
    }

    if (activeVariable === 'sp') {
      return { minBound: -100, maxBound: 20, isLogScale: false };
    }

    if (activeVariable === 'ip') {
      if (rangePreset === 'custom') return { minBound: customMin, maxBound: customMax, isLogScale: false };
      return { minBound: 0, maxBound: 65, isLogScale: false };
    }

    // Resistivity (Rho) - Logarithmic scale
    if (rangePreset === 'sulfides') {
      return { minBound: 0.5, maxBound: 2500, isLogScale: true };
    }
    if (rangePreset === 'veins') {
      return { minBound: 10, maxBound: 15000, isLogScale: true };
    }
    if (rangePreset === 'medium') {
      return { minBound: 5, maxBound: 4500, isLogScale: true };
    }
    if (rangePreset === 'custom') {
      return { minBound: Math.max(0.1, customMin), maxBound: Math.max(customMin * 1.5, customMax), isLogScale: true };
    }

    // AUTO RANGE: Use 2nd and 98th percentile to prevent extreme single outliers from crushing the color palette
    const values = displayMode === 'heuristic'
      ? heuristicPoints.map((p) => p.trueRho).filter((v) => v > 0)
      : filteredPoints.map((p) => p.rho).filter((v) => v > 0);

    if (values.length === 0) {
      return { minBound: 1, maxBound: 5000, isLogScale: true };
    }

    values.sort((a, b) => a - b);
    const p2Idx = Math.floor(values.length * 0.02);
    const p98Idx = Math.floor(values.length * 0.98);
    const p2 = Math.max(0.2, values[p2Idx] ?? values[0]);
    const p98 = Math.max(p2 * 2, values[p98Idx] ?? values[values.length - 1]);

    return { minBound: p2, maxBound: p98, isLogScale: true };
  }, [activeVariable, rangePreset, customMin, customMax, displayMode, heuristicPoints, filteredPoints, isScaleLocked, lockedBounds]);

  const toggleScaleLock = () => {
    if (isScaleLocked) {
      setIsScaleLocked(false);
      setLockedBounds(null);
    } else {
      setIsScaleLocked(true);
      setLockedBounds({ minBound, maxBound });
    }
  };

  const colorConfig: ColorScaleConfig = useMemo(() => ({
    palette: paletteType,
    isLog: isLogScale,
    minVal: minBound,
    maxVal: maxBound,
    discreteSteps: contourMode === 'discrete' ? 10 : 0,
  }), [paletteType, isLogScale, minBound, maxBound, contourMode]);

  const colorTicks = useMemo(() => {
    return getContourTickValues(minBound, maxBound, 8, isLogScale);
  }, [minBound, maxBound, isLogScale]);

  const getColor = (val: number) => {
    return getCalibratedColor(val, colorConfig, isSunlightMode);
  };

  const isNarrow = dimensions.width < 480;
  const isShort = dimensions.height < 220;
  const padLeft = isNarrow ? 38 : 54;
  const padRight = isNarrow ? 34 : 58;
  const padTop = isShort ? 20 : 28;
  const padBottom = isShort ? 22 : 28;

  const plotW = Math.max(60, dimensions.width - padLeft - padRight);
  const plotH = Math.max(40, dimensions.height - padTop - padBottom);

  const scaleX = (x: number) => padLeft + (x / Math.max(10, lineLength)) * plotW;
  const scaleY = (z: number) => padTop + (z / Math.max(5, maxZ)) * plotH;

  const verticalExaggeration = useMemo(() => {
    if (lineLength <= 0 || maxZ <= 0 || plotW <= 0) return '2.7';
    const scaleXRatio = plotW / lineLength;
    const scaleYRatio = plotH / maxZ;
    return (scaleYRatio / Math.max(0.001, scaleXRatio)).toFixed(1);
  }, [plotW, plotH, lineLength, maxZ]);

  // 2D Continuous Contour Mesh Generator
  const contourCells = useMemo(() => {
    if (displayMode === 'points' || filteredPoints.length < 2) return [];
    const cols = dimensions.width < 500 ? 24 : 44;
    const rows = dimensions.height < 240 ? 8 : 14;
    const cellW = plotW / cols;
    const cellH = plotH / rows;
    const cells: { x: number; y: number; w: number; h: number; color: string; val: number }[] = [];

    const activeDataset = displayMode === 'heuristic' ? heuristicPoints : filteredPoints;

    for (let c = 0; c < cols; c++) {
      const realX = ((c + 0.5) / cols) * lineLength;
      for (let r = 0; r < rows; r++) {
        const realZ = ((r + 0.5) / rows) * maxZ;

        let weightSum = 0;
        let valSum = 0;
        for (let i = 0; i < activeDataset.length; i++) {
          const pt = activeDataset[i];
          const ptZ = displayMode === 'heuristic' ? (pt as any).depthZ : pt.z;
          const distSq = Math.pow(pt.x - realX, 2) + Math.pow((ptZ - realZ) * 2.2, 2);
          if (distSq < 1e-4) {
            valSum = displayMode === 'heuristic'
              ? activeVariable === 'rho' ? (pt as any).trueRho : activeVariable === 'ip' ? (pt as any).trueIP : (pt.sp || 0)
              : activeVariable === 'rho' ? pt.rho : activeVariable === 'ip' ? (pt.ip ?? 0) : (pt.sp || 0);
            weightSum = 1;
            break;
          }
          const w = 1 / Math.pow(distSq, 1.25);
          weightSum += w;
          const v = displayMode === 'heuristic'
            ? activeVariable === 'rho' ? (pt as any).trueRho : activeVariable === 'ip' ? (pt as any).trueIP : (pt.sp || 0)
            : activeVariable === 'rho' ? pt.rho : activeVariable === 'ip' ? (pt.ip ?? 0) : (pt.sp || 0);
          valSum += w * v;
        }

        const interpolatedVal = weightSum > 0 ? valSum / weightSum : 100;

        cells.push({
          x: padLeft + c * cellW,
          y: padTop + r * cellH,
          w: cellW + 0.5,
          h: cellH + 0.5,
          color: getColor(interpolatedVal),
          val: interpolatedVal,
        });
      }
    }
    return cells;
  }, [displayMode, filteredPoints, heuristicPoints, dimensions, plotW, plotH, lineLength, maxZ, activeVariable, colorConfig, isSunlightMode]);

  const activeInspection = hoveredPoint || selectedPoint;

  // Quadripole electrode positions on cable for the inspected point
  const inspectedElectrodes = useMemo(() => {
    if (!activeInspection || !activeInspection.p || activeInspection.p.length < 4) return null;
    const [a, b, m, n] = activeInspection.p;
    return {
      aX: !isRemoteElectrode(a) ? scaleX(((a as number) - 1) * spacing) : null,
      bX: !isRemoteElectrode(b) ? scaleX(((b as number) - 1) * spacing) : null,
      mX: !isRemoteElectrode(m) ? scaleX(((m as number) - 1) * spacing) : null,
      nX: !isRemoteElectrode(n) ? scaleX(((n as number) - 1) * spacing) : null,
      a, b, m, n,
    };
  }, [activeInspection, spacing, padLeft, plotW, lineLength]);

  const latestPoint = lastBatch[lastBatch.length - 1] ?? points[points.length - 1] ?? null;
  const activePoint = activeInspection ?? latestPoint;
  const isOffline = !liveTelemetry?.connected || liveTelemetry?.state === 'OFFLINE_BUFFERING';
  const isEstop = Boolean(liveTelemetry?.estop);
  const isArmed = Boolean(liveTelemetry?.armed);
  const sdOk = liveTelemetry?.sdOk !== false;
  const sdFreeMb = liveTelemetry?.sdFreeMb;
  const isSdLow = typeof sdFreeMb === 'number' && sdFreeMb < 50;
  const tempC = liveTelemetry?.temperatureC;
  const isTempHigh = typeof tempC === 'number' && tempC >= 60;
  const vbatV = (liveTelemetry?.vbatMv ?? 12460) / 1000;
  const isVbatLow = vbatV < vbatMinV;
  const vbusV = liveTelemetry?.vbusV ?? 0;
  const tapVal = liveTelemetry?.tap ?? 1;
  const complianceMarginPct = vbusV > 0 ? Math.max(0, Math.round(((420 - vbusV) / 420) * 100)) : 100;
  const isComplianceLow = vbusV > 0 && complianceMarginPct < 20;
  const iMedMa = activePoint?.i ?? 0;
  const iRelErr = iSetMa > 0 && iMedMa > 0 ? Math.abs(iMedMa - iSetMa) / iSetMa : 0;
  const iErrPct = Number((iRelErr * 100).toFixed(1));
  const isCurrAlert = iMedMa > 0 && (iSetMa >= 20 ? iRelErr > 0.01 : iRelErr > 0.05);
  const effectiveVbus = vbusV > 0 ? Math.min(420, vbusV) : 420;
  const rContactLimitKohm = (0.8 * effectiveVbus) / Math.max(1, iSetMa);
  const qP = activePoint?.p ?? [null, null, null, null];
  const rC1 = typeof qP[0] === 'number' && qP[0] > 0 ? contactValuesKohm[qP[0] - 1] : undefined;
  const rC2 = typeof qP[1] === 'number' && qP[1] > 0 ? contactValuesKohm[qP[1] - 1] : undefined;
  const rP1 = typeof qP[2] === 'number' && qP[2] > 0 ? contactValuesKohm[qP[2] - 1] : undefined;
  const rP2 = typeof qP[3] === 'number' && qP[3] > 0 ? contactValuesKohm[qP[3] - 1] : undefined;
  const rLoopC1C2 =
    typeof rC1 === 'number' || typeof rC2 === 'number'
      ? Number(((rC1 ?? 0) + (rC2 ?? 0)).toFixed(2))
      : undefined;
  const isContactHigh =
    (typeof rLoopC1C2 === 'number' && rLoopC1C2 > rContactLimitKohm) ||
    [rC1, rC2, rP1, rP2].some((v) => typeof v === 'number' && v > rContactLimitKohm / 2);
  const deltaVMv = activePoint?.v ?? 0;
  const isDeltaVLow = activePoint !== null && Math.abs(deltaVMv) < 0.1;
  const isDeltaVClip = Math.abs(deltaVMv) > 4750;
  const stackK = activePoint?.cycles ?? 0;
  const errPct = activePoint?.err ?? 0;
  const ptWeight = activePoint
    ? (activePoint.weight ?? computeReadingWeight(errPct, { vMv: deltaVMv, k: activePoint.k, r: activePoint.r }))
    : 1;
  const isErrHigh = errPct >= 10 || ptWeight === 0;
  const rhoVal = activePoint?.rho ?? 0;
  const isRhoNeg = activePoint !== null && (rhoVal < 0 || (activePoint.k * (deltaVMv / Math.max(0.001, iMedMa || 1))) < 0);
  const spMv = liveTelemetry?.spMv ?? activePoint?.sp ?? 0;
  const isSpDrift = Math.abs(spDriftMvMin) >= 5.0;
  const curN = activePoint?.p ? getQuadripoleN(activePoint.p) : 0;
  const remainingShots = Math.max(0, totalPoints - currentIndex);
  const etaMin = ((remainingShots * Math.max(300, avgShotMs)) / 60000).toFixed(1);

  const handlePanMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (zoom <= 1 || !containerRef.current) return;
    panRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      scrollLeft: containerRef.current.scrollLeft,
      scrollTop: containerRef.current.scrollTop,
      moved: false,
    };
  };

  const handlePanMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!panRef.current.active || !containerRef.current) return;
    const dx = e.clientX - panRef.current.startX;
    const dy = e.clientY - panRef.current.startY;
    if (Math.abs(dx) > 4 || Math.abs(dy) > 4) {
      panRef.current.moved = true;
    }
    containerRef.current.scrollLeft = panRef.current.scrollLeft - dx;
    containerRef.current.scrollTop = panRef.current.scrollTop - dy;
  };

  const handlePanMouseUp = () => {
    panRef.current.active = false;
  };

  const xTickStep = lineLength <= 30 ? 5 : lineLength <= 80 ? (isNarrow ? 20 : 10) : isNarrow ? 50 : 25;

  return (
    <div
      className={`flex-1 min-h-[150px] sm:min-h-[170px] flex flex-col rounded-xl border transition-colors shadow-2xl overflow-hidden select-none ${
        isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#070b13] border-[#18273d] text-[#e2ecf8]'
      }`}
    >
      {/* 1. Simplified Precision Toolbar: wraps cleanly so Zoom/Ajustes/Datos never clip off narrow viewports */}
      <div
        className={`px-1.5 sm:px-2.5 py-1 flex flex-wrap items-center justify-between gap-1 sm:gap-1.5 border-b shrink-0 w-full relative z-20 ${
          isSunlightMode ? 'border-black bg-slate-100 text-black' : 'border-[#152338] bg-[#09111c] text-white'
        }`}
      >
        {/* Control 1: Variable (ρ / IP / SP) */}
        <div
          className={`flex rounded-lg p-0.5 border shrink-0 ${
            isSunlightMode ? 'bg-slate-200 border-black' : 'bg-[#0d1624] border-[#1b2b41]'
          }`}
        >
          <button
            type="button"
            onClick={() => {
              setActiveVariable('rho');
              onToggleViewMode('rho');
            }}
            className={`px-2 sm:px-2.5 min-h-[34px] sm:min-h-[40px] rounded-md text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              activeVariable === 'rho'
                ? isSunlightMode
                  ? 'bg-black text-white'
                  : 'bg-cyan-600 text-white shadow-sm'
                : isSunlightMode
                ? 'text-black hover:bg-white'
                : 'text-slate-200 hover:bg-slate-800'
            }`}
          >
            ρ
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveVariable('ip');
              onToggleViewMode('ip');
            }}
            className={`px-2 sm:px-2.5 min-h-[34px] sm:min-h-[40px] rounded-md text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              activeVariable === 'ip'
                ? isSunlightMode
                  ? 'bg-black text-white'
                  : 'bg-purple-600 text-white shadow-sm'
                : isSunlightMode
                ? 'text-black hover:bg-white'
                : 'text-slate-200 hover:bg-slate-800'
            }`}
          >
            IP
          </button>
          <button
            type="button"
            onClick={() => setActiveVariable('sp')}
            className={`px-2 sm:px-2.5 min-h-[34px] sm:min-h-[40px] rounded-md text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              activeVariable === 'sp'
                ? isSunlightMode
                  ? 'bg-black text-white'
                  : 'bg-emerald-600 text-white shadow-sm'
                : isSunlightMode
                ? 'text-black hover:bg-white'
                : 'text-slate-200 hover:bg-slate-800'
            }`}
          >
            SP
          </button>
        </div>

        {/* Control 2: Vista (Ptos / Malla / Heurístico) */}
        <div
          className={`flex rounded-lg p-0.5 border shrink-0 ${
            isSunlightMode ? 'bg-slate-200 border-black' : 'bg-[#0d1624] border-[#1b2b41]'
          }`}
        >
          <button
            type="button"
            onClick={() => setDisplayMode('points')}
            className={`px-2 sm:px-2.5 min-h-[34px] sm:min-h-[40px] rounded-md text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              displayMode === 'points'
                ? isSunlightMode ? 'bg-black text-white' : 'bg-sky-600 text-white'
                : isSunlightMode ? 'text-black hover:bg-white' : 'text-slate-200 hover:bg-slate-800'
            }`}
          >
            Ptos
          </button>
          <button
            type="button"
            onClick={() => setDisplayMode('mesh')}
            className={`px-2 sm:px-2.5 min-h-[34px] sm:min-h-[40px] rounded-md text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              displayMode === 'mesh'
                ? isSunlightMode ? 'bg-black text-white' : 'bg-emerald-600 text-white'
                : isSunlightMode ? 'text-black hover:bg-white' : 'text-slate-200 hover:bg-slate-800'
            }`}
          >
            Malla
          </button>
          <button
            type="button"
            onClick={() => setDisplayMode('heuristic')}
            className={`px-2 sm:px-2.5 min-h-[34px] sm:min-h-[40px] rounded-md text-xs sm:text-sm font-bold transition-all cursor-pointer ${
              displayMode === 'heuristic'
                ? isSunlightMode ? 'bg-black text-white' : 'bg-purple-600 text-white'
                : isSunlightMode ? 'text-black hover:bg-white' : 'text-slate-200 hover:bg-slate-800'
            }`}
          >
            Heurístico
          </button>
        </div>

        {/* Control 3: Zoom (100%..240% pan/scroll) + Ajustes + Mobile Datos */}
        <div className="flex items-center gap-1 sm:gap-1.5 shrink-0">
          <div
            className={`flex items-center gap-0.5 border rounded-lg p-0.5 font-mono ${
              isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0d1624] border-[#1b2b41] text-white'
            }`}
          >
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(1.0, Number((z - 0.2).toFixed(1))))}
              aria-label="Alejar"
              disabled={zoom <= 1}
              className="min-w-[32px] sm:min-w-[36px] min-h-[32px] sm:min-h-[38px] px-1 font-black text-sm sm:text-base rounded hover:bg-slate-200/40 cursor-pointer disabled:opacity-40"
            >
              −
            </button>
            <button
              type="button"
              onClick={() => setZoom(1)}
              title="Restablecer zoom a 100%"
              className="text-xs font-bold min-w-[40px] min-h-[32px] sm:min-h-[38px] text-center rounded hover:bg-slate-200/30 cursor-pointer"
            >
              {Math.round(zoom * 100)}%
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(2.4, Number((z + 0.2).toFixed(1))))}
              aria-label="Acercar"
              disabled={zoom >= 2.4}
              className="min-w-[32px] sm:min-w-[36px] min-h-[32px] sm:min-h-[38px] px-1 font-black text-sm sm:text-base rounded hover:bg-slate-200/40 cursor-pointer disabled:opacity-40"
            >
              +
            </button>
          </div>

          <button
            type="button"
            onClick={() => setShowSettingsPopover(!showSettingsPopover)}
            className={`min-h-[34px] sm:min-h-[40px] px-2 sm:px-3 rounded-lg border text-xs sm:text-sm font-bold flex items-center gap-1 cursor-pointer transition-colors whitespace-nowrap ${
              showSettingsPopover
                ? isSunlightMode ? 'bg-black text-white border-black' : 'bg-cyan-600 text-white border-cyan-400'
                : isSunlightMode ? 'bg-white text-black border-black hover:bg-slate-200' : 'bg-[#0d1624] text-white border-[#1b2b41] hover:bg-slate-800'
            }`}
          >
            <SlidersHorizontal className="w-3.5 h-3.5 sm:w-4 sm:h-4 shrink-0" />
            <span>Ajustes</span>
          </button>

          <button
            type="button"
            onClick={() => setShowMobileLiveDrawer(true)}
            className={`md:hidden min-h-[34px] px-2 rounded-lg border text-xs font-mono font-black whitespace-nowrap cursor-pointer ${
              isOffline || isEstop || !sdOk
                ? 'bg-rose-600 text-white border-black'
                : isSunlightMode
                ? 'bg-amber-300 text-black border-black'
                : 'bg-[#0e1a2b] text-cyan-200 border-cyan-500/60'
            }`}
          >
            {activePoint ? `ρa ${rhoVal.toFixed(0)}` : 'Datos'}
          </button>
        </div>
      </div>

      {/* Single Popover: Filter 'a', Scale Lock, Palette, Intervals, Range, & Heuristic Note */}
      {showSettingsPopover && (
        <div
          className={`px-3 py-2.5 border-b text-xs sm:text-sm font-mono flex flex-col gap-2.5 shrink-0 z-20 max-h-[42dvh] overflow-y-auto ${
            isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-[#0c1424] border-[#1b2e49] text-slate-100'
          }`}
        >
          <div className="flex flex-wrap items-center gap-3">
            {/* Filtro a */}
            <div className="flex items-center gap-1.5">
              <span className="font-bold">Filtro a:</span>
              <button
                type="button"
                onClick={() => setFilterA('all')}
                className={`min-h-[48px] px-3 rounded-lg border font-bold cursor-pointer ${
                  filterA === 'all'
                    ? isSunlightMode ? 'bg-black text-white border-black' : 'bg-cyan-600 text-white border-cyan-400'
                    : isSunlightMode ? 'bg-white text-black border-black' : 'bg-[#080e18] text-slate-200 border-[#22395b]'
                }`}
              >
                Todos
              </button>
              {availableASpacings.map((aVal) => (
                <button
                  type="button"
                  key={aVal}
                  onClick={() => setFilterA(aVal)}
                  className={`min-h-[48px] px-3 rounded-lg border font-bold cursor-pointer ${
                    filterA === aVal
                      ? isSunlightMode ? 'bg-black text-white border-black' : 'bg-cyan-600 text-white border-cyan-400'
                      : isSunlightMode ? 'bg-white text-black border-black' : 'bg-[#080e18] text-slate-200 border-[#22395b]'
                  }`}
                >
                  {aVal} m
                </button>
              ))}
            </div>

            {/* Fijar Escala */}
            <button
              type="button"
              onClick={toggleScaleLock}
              className={`min-h-[48px] px-3 rounded-lg border font-bold cursor-pointer ${
                isScaleLocked
                  ? isSunlightMode ? 'bg-amber-300 text-black border-black' : 'bg-amber-500/20 text-amber-300 border-amber-400'
                  : isSunlightMode ? 'bg-white text-black border-black' : 'bg-[#080e18] text-slate-200 border-[#22395b]'
              }`}
            >
              {isScaleLocked ? 'Escala Fijada' : 'Fijar Escala'}
            </button>

            {/* Paleta */}
            <select
              value={paletteType}
              onChange={(e) => setPaletteType(e.target.value as any)}
              className={`min-h-[48px] rounded-lg px-3 text-sm font-bold border ${
                isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#080e18] border-[#22395b] text-white'
              }`}
            >
              <option value="geophysical_mining">Paleta: Minera Estándar</option>
              <option value="sulfide_metallic">Paleta: Sulfuros Alto Contraste</option>
              <option value="turbo">Paleta: Turbo</option>
              <option value="viridis">Paleta: Viridis</option>
            </select>

            {/* Intervalos */}
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setContourMode('discrete')}
                className={`min-h-[48px] px-3 rounded-lg border font-bold cursor-pointer ${
                  contourMode === 'discrete'
                    ? isSunlightMode ? 'bg-black text-white border-black' : 'bg-cyan-600 text-white border-cyan-400'
                    : isSunlightMode ? 'bg-white text-black border-black' : 'bg-[#080e18] text-slate-200 border-[#22395b]'
                }`}
              >
                10 Contornos
              </button>
              <button
                type="button"
                onClick={() => setContourMode('smooth')}
                className={`min-h-[48px] px-3 rounded-lg border font-bold cursor-pointer ${
                  contourMode === 'smooth'
                    ? isSunlightMode ? 'bg-black text-white border-black' : 'bg-cyan-600 text-white border-cyan-400'
                    : isSunlightMode ? 'bg-white text-black border-black' : 'bg-[#080e18] text-slate-200 border-[#22395b]'
                }`}
              >
                Continuo
              </button>
            </div>

            {/* Rango Escala */}
            <select
              value={rangePreset}
              onChange={(e) => setRangePreset(e.target.value as any)}
              className={`min-h-[48px] rounded-lg px-3 text-sm font-bold border ${
                isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#080e18] border-[#22395b] text-white'
              }`}
            >
              <option value="auto">Rango: Auto (P2–P98)</option>
              <option value="sulfides">Sulfuros (0.5–2,500 Ω·m)</option>
              <option value="veins">Vetas (10–15,000 Ω·m)</option>
              <option value="medium">Rango Medio (5–4,500 Ω·m)</option>
              <option value="custom">Rango Manual</option>
            </select>

            {rangePreset === 'custom' && (
              <div className="flex items-center gap-2">
                <span>Min:</span>
                <input
                  type="number"
                  value={customMin}
                  onChange={(e) => setCustomMin(Number(e.target.value))}
                  className={`w-24 min-h-[48px] px-2 rounded-lg border text-sm font-bold ${
                    isSunlightMode ? 'bg-white border-black text-black' : 'bg-black border-slate-600 text-white'
                  }`}
                />
                <span>Max:</span>
                <input
                  type="number"
                  value={customMax}
                  onChange={(e) => setCustomMax(Number(e.target.value))}
                  className={`w-24 min-h-[48px] px-2 rounded-lg border text-sm font-bold ${
                    isSunlightMode ? 'bg-white border-black text-black' : 'bg-black border-slate-600 text-white'
                  }`}
                />
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-400/40">
            <span className="text-sm font-semibold">
              Nota: El modo «Heurístico» es una vista previa rápida en campo; la inversión 2D real se ejecuta en ZondRes2D o Res2DInv desde .z2d / .dat.
            </span>
            <button
              type="button"
              onClick={() => setShowSettingsPopover(false)}
              className={`min-h-[48px] px-4 rounded-lg border font-bold cursor-pointer ${
                isSunlightMode ? 'bg-black text-white border-black' : 'bg-slate-800 text-white border-slate-600'
              }`}
            >
              Cerrar Ajustes
            </button>
          </div>
        </div>
      )}

      {/* 3. Surface Multi-Conductor Cable & Electrode Status Line */}
      <div
        className={`px-2 sm:px-3 py-0.5 sm:py-1 border-b flex items-center justify-between text-[8.5px] sm:text-[9px] font-mono shrink-0 overflow-hidden whitespace-nowrap ${
          isSunlightMode ? 'bg-slate-200 border-black text-black' : 'bg-[#070b13] border-[#131f31] text-[#93a7c2]'
        }`}
      >
        <div className="flex items-center gap-1.5 sm:gap-3 truncate">
          <div className="flex items-center gap-1 font-bold shrink-0">
            <span className="w-1.5 h-1.5 rounded-full bg-cyan-500 animate-pulse inline-block" />
            <span className="hidden sm:inline">CABLE {totalElectrodes}P (Δa={spacing}m):</span>
            <span className="sm:hidden">{totalElectrodes}P:</span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0 text-[8px] sm:text-[8.5px]">
            <span className="flex items-center gap-0.5 text-red-500 font-bold">
              <span className="w-1.5 h-1.5 rounded-full bg-red-500 inline-block" />
              Tx
            </span>
            <span className="flex items-center gap-0.5 text-cyan-400 font-bold">
              <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 inline-block" />
              Rx
            </span>
            {displayMode === 'heuristic' && (
              <span className="text-purple-300 font-bold truncate" title="Inversión formal en ZondRes2D / Res2DInv desde .z2d / .dat">
                ● Modelo heurístico (ZondRes2D / Res2DInv para inversión real)
              </span>
            )}
            {filterA !== 'all' && (
              <span className="text-cyan-300 font-bold">
                [Nivel a={filterA}m]
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 font-bold shrink-0 text-[8px] sm:text-[9px]">
          <span className="text-slate-400 hidden xs:inline">Longitud:</span>
          <span className="text-amber-400">{lineLength}m</span>
        </div>
      </div>

      {/* 4. Main Tomogram Graph Stage & Docked Inspection Panel */}
      <div className="flex-1 min-h-0 flex flex-row overflow-hidden relative">
        {/* Left: SVG Canvas Stage (absolute inset-0 guarantees exact fit in any flex layout) */}
        <div className="flex-1 min-w-0 min-h-0 relative overflow-hidden bg-carbon-texture">
          {/* Vertical Exaggeration (VE) Badge */}
          <div className="absolute bottom-1.5 left-2 z-10 pointer-events-none px-1.5 py-0.5 rounded text-[8px] font-mono bg-black/75 backdrop-blur-sm border border-slate-700/60 text-slate-300 shadow-md">
            VE: ~{verticalExaggeration}× (Exag. Vert.)
          </div>

          <div
            ref={containerRef}
            onMouseDown={handlePanMouseDown}
            onMouseMove={handlePanMouseMove}
            onMouseUp={handlePanMouseUp}
            onMouseLeave={handlePanMouseUp}
            className={`absolute inset-0 ${zoom > 1 ? 'overflow-auto cursor-grab active:cursor-grabbing' : 'overflow-hidden'}`}
          >
            <div
              style={{
                width: zoom === 1 ? '100%' : `${Math.round(dimensions.width * zoom)}px`,
                height: zoom === 1 ? '100%' : `${Math.round(dimensions.height * zoom)}px`,
              }}
              className={zoom === 1 ? 'w-full h-full' : ''}
            >
              <svg
                viewBox={`0 0 ${dimensions.width} ${dimensions.height}`}
                preserveAspectRatio="xMidYMid meet"
                className="w-full h-full block cursor-crosshair"
                onMouseLeave={() => setHoveredPoint(null)}
              >
              <defs>
                {/* Inverted trapezoid theoretical depth coverage mask */}
                <clipPath id="coverageClip">
                  <polygon
                    points={`
                      ${padLeft},${padTop}
                      ${dimensions.width - padRight},${padTop}
                      ${dimensions.width - padRight - plotW * 0.18},${dimensions.height - padBottom}
                      ${padLeft + plotW * 0.18},${dimensions.height - padBottom}
                    `}
                  />
                </clipPath>
              </defs>

              {/* Base Background */}
              <rect
                x="0"
                y="0"
                width={dimensions.width}
                height={dimensions.height}
                fill={isSunlightMode ? '#ffffff' : '#070b13'}
              />

              {/* Continuous Contour Mesh with theoretical depth clipping */}
              {displayMode !== 'points' && (
                <g clipPath="url(#coverageClip)" opacity="0.94">
                  {contourCells.map((cell, idx) => (
                    <rect key={idx} x={cell.x} y={cell.y} width={cell.w} height={cell.h} fill={cell.color} />
                  ))}
                </g>
              )}

              {/* Inverted Trapezoid Boundary Outline */}
              <polygon
                points={`
                  ${padLeft},${padTop}
                  ${dimensions.width - padRight},${padTop}
                  ${dimensions.width - padRight - plotW * 0.18},${dimensions.height - padBottom}
                  ${padLeft + plotW * 0.18},${dimensions.height - padBottom}
                `}
                fill="none"
                stroke={isSunlightMode ? '#94a3b8' : '#1a283e'}
                strokeDasharray="4 4"
                strokeWidth="1.2"
              />

              {/* Dynamic Depth Lines (Z) spanning full pseudodepth */}
              {dynamicZTicks.map((zVal) => {
                if (zVal > maxZ + 2) return null;
                const y = scaleY(zVal);
                const showLabel = y - padTop >= 11 && y <= dimensions.height - padBottom + 2;
                return (
                  <g key={`z-${zVal}`}>
                    <line
                      x1={padLeft}
                      y1={y}
                      x2={dimensions.width - padRight}
                      y2={y}
                      stroke={isSunlightMode ? '#cbd5e1' : '#142033'}
                      strokeDasharray="3 3"
                      strokeWidth="1"
                    />
                    {showLabel && (
                      <text
                        x={padLeft - 5}
                        y={y + 3}
                        textAnchor="end"
                        fill={isSunlightMode ? '#000000' : '#718ba8'}
                        fontSize="8.5"
                        fontFamily="monospace"
                        fontWeight="600"
                      >
                        -{zVal}m
                      </text>
                    )}
                  </g>
                );
              })}

              {/* Edwards (1977) Median Depth Reference Markers on Right Margin */}
              {edwardsLevels.map((lvl, idx) => {
                if (lvl.z > maxZ) return null;
                const y = scaleY(lvl.z);
                if (y - padTop < 8 || y > dimensions.height - padBottom - 2) return null;
                return (
                  <g key={`edw-${idx}`}>
                    <line
                      x1={dimensions.width - padRight}
                      y1={y}
                      x2={dimensions.width - padRight + 4}
                      y2={y}
                      stroke="#38bdf8"
                      strokeWidth="1"
                    />
                    <text
                      x={dimensions.width - padRight + 5}
                      y={y + 2.5}
                      fill="#718ba8"
                      fontSize="7"
                      fontFamily="monospace"
                      fontWeight="500"
                    >
                      {isNarrow ? `n=${lvl.n}` : lvl.label}
                    </text>
                  </g>
                );
              })}

              {/* Distance Gridlines (X) */}
              {Array.from({ length: Math.floor(lineLength / xTickStep) + 1 }).map((_, i) => {
                const xVal = i * xTickStep;
                const x = scaleX(xVal);
                return (
                  <g key={`x-${xVal}`}>
                    <line
                      x1={x}
                      y1={padTop}
                      x2={x}
                      y2={dimensions.height - padBottom}
                      stroke={isSunlightMode ? '#cbd5e1' : '#142033'}
                      strokeDasharray="3 3"
                      strokeWidth="1"
                    />
                    <text
                      x={x}
                      y={dimensions.height - padBottom + 13}
                      textAnchor="middle"
                      fill={isSunlightMode ? '#000000' : '#718ba8'}
                      fontSize="8.5"
                      fontFamily="monospace"
                      fontWeight="600"
                    >
                      {xVal}m
                    </text>
                  </g>
                );
              })}

              {/* Distance Gridlines (X) */}

              {/* Surface Line with physical Cable rendering */}
              <line
                x1={padLeft}
                y1={padTop}
                x2={dimensions.width - padRight}
                y2={padTop}
                stroke={isSunlightMode ? '#000000' : '#38bdf8'}
                strokeWidth="2.5"
              />
              <text
                x={padLeft - 6}
                y={padTop + 3}
                textAnchor="end"
                fill={isSunlightMode ? '#000000' : '#38bdf8'}
                fontSize="8.5"
                fontWeight="bold"
                fontFamily="monospace"
              >
                0.0m
              </text>

              {/* Electrodes on Cable */}
              {Array.from({ length: totalElectrodes }).map((_, idx) => {
                const elNum = idx + 1;
                const elX = scaleX(idx * spacing);
                const isTx = activeElectrodes.tx.includes(elNum);
                const isRx = activeElectrodes.rx.includes(elNum);
                const isInspected =
                  inspectedElectrodes &&
                  (inspectedElectrodes.a === elNum ||
                    inspectedElectrodes.b === elNum ||
                    inspectedElectrodes.m === elNum ||
                    inspectedElectrodes.n === elNum);

                let fillColor = isSunlightMode ? '#475569' : '#334155';
                let r = 2;
                if (isTx) {
                  fillColor = '#ef4444';
                  r = 4;
                } else if (isRx) {
                  fillColor = '#38bdf8';
                  r = 3.5;
                } else if (isInspected) {
                  fillColor = '#f59e0b';
                  r = 3.5;
                }

                return (
                  <g key={`el-${elNum}`}>
                    <circle
                      cx={elX}
                      cy={padTop}
                      r={r}
                      fill={fillColor}
                      stroke={isSunlightMode ? '#000000' : '#080d16'}
                      strokeWidth="1"
                    />
                    {(elNum === 1 || elNum === totalElectrodes || elNum % 10 === 0) && (
                      <text
                        x={elX}
                        y={padTop - 6}
                        textAnchor="middle"
                        fill={isSunlightMode ? '#000000' : '#718ba8'}
                        fontSize="7.5"
                        fontFamily="monospace"
                        fontWeight="bold"
                      >
                        {elNum}
                      </text>
                    )}
                  </g>
                );
              })}

              {/* Quadripole Geometric Ray Paths to Inspected Point */}
              {inspectedElectrodes && activeInspection && (
                <g opacity="0.85">
                  {inspectedElectrodes.aX !== null && (
                    <line
                      x1={inspectedElectrodes.aX}
                      y1={padTop}
                      x2={scaleX(activeInspection.x)}
                      y2={scaleY(displayMode === 'heuristic' ? (activeInspection as any).depthZ ?? activeInspection.z : activeInspection.z)}
                      stroke="#ef4444"
                      strokeWidth="1.2"
                      strokeDasharray="3 3"
                    />
                  )}
                  {inspectedElectrodes.bX !== null && (
                    <line
                      x1={inspectedElectrodes.bX}
                      y1={padTop}
                      x2={scaleX(activeInspection.x)}
                      y2={scaleY(displayMode === 'heuristic' ? (activeInspection as any).depthZ ?? activeInspection.z : activeInspection.z)}
                      stroke="#ef4444"
                      strokeWidth="1.2"
                      strokeDasharray="3 3"
                    />
                  )}
                  {inspectedElectrodes.mX !== null && (
                    <line
                      x1={inspectedElectrodes.mX}
                      y1={padTop}
                      x2={scaleX(activeInspection.x)}
                      y2={scaleY(displayMode === 'heuristic' ? (activeInspection as any).depthZ ?? activeInspection.z : activeInspection.z)}
                      stroke="#38bdf8"
                      strokeWidth="1.2"
                      strokeDasharray="3 3"
                    />
                  )}
                  {inspectedElectrodes.nX !== null && (
                    <line
                      x1={inspectedElectrodes.nX}
                      y1={padTop}
                      x2={scaleX(activeInspection.x)}
                      y2={scaleY(displayMode === 'heuristic' ? (activeInspection as any).depthZ ?? activeInspection.z : activeInspection.z)}
                      stroke="#38bdf8"
                      strokeWidth="1.2"
                      strokeDasharray="3 3"
                    />
                  )}
                </g>
              )}

              {/* Measured Quadripole Data Points with QC Error Halos */}
              {displayMode !== 'mesh' &&
                (displayMode === 'heuristic' ? heuristicPoints : filteredPoints).map((pt) => {
                  const cx = scaleX(pt.x);
                  const cy = scaleY(displayMode === 'heuristic' ? (pt as any).depthZ ?? pt.z : pt.z);
                  const isSelected = selectedPoint?.id === pt.id;
                  const isHighErr = pt.err > errorThreshold;
                  const isRepeated = pt.remeasured || pt.status === 'repeated';

                  const valToColor =
                    activeVariable === 'rho'
                      ? displayMode === 'heuristic' ? (pt as any).trueRho ?? pt.rho : pt.rho
                      : activeVariable === 'ip'
                      ? displayMode === 'heuristic' ? (pt as any).trueIP ?? pt.ip : (pt.ip ?? 0)
                      : (pt.sp || 0);

                  const color = getColor(valToColor);

                  return (
                    <g
                      key={pt.id}
                      onClick={() => {
                        if (panRef.current.moved) return;
                        onSelectPoint(isSelected ? null : pt);
                      }}
                      onMouseEnter={() => setHoveredPoint(pt)}
                      className="cursor-pointer"
                    >
                      {/* Selection Reticle Ring */}
                      {isSelected && (
                        <circle
                          cx={cx}
                          cy={cy}
                          r={dimensions.width < 500 ? 7.5 : 9.5}
                          fill="none"
                          stroke={isSunlightMode ? '#000000' : '#38bdf8'}
                          strokeWidth="2.5"
                        />
                      )}

                      {/* QC Error Halo Ring (Red dashed if error > threshold; amber if repeated) */}
                      {isHighErr && (
                        <circle
                          cx={cx}
                          cy={cy}
                          r={dimensions.width < 500 ? 6.5 : 8}
                          fill="none"
                          stroke="#ef4444"
                          strokeWidth="1.4"
                          strokeDasharray="2.5 2.5"
                          className="animate-pulse"
                        />
                      )}
                      {isRepeated && !isHighErr && (
                        <circle
                          cx={cx}
                          cy={cy}
                          r={dimensions.width < 500 ? 5.5 : 7}
                          fill="none"
                          stroke="#f59e0b"
                          strokeWidth="1.2"
                        />
                      )}

                      {/* Main Point Marker */}
                      <circle
                        cx={cx}
                        cy={cy}
                        r={isSelected ? (dimensions.width < 500 ? 4.5 : 6) : dimensions.width < 500 ? 3.2 : 4.4}
                        fill={color}
                        stroke={isHighErr ? '#ef4444' : isSunlightMode ? '#000000' : '#070b13'}
                        strokeWidth={isHighErr || isSunlightMode ? 1.5 : 0.8}
                      />

                      {!isSunlightMode && (
                        <circle
                          cx={cx - 1}
                          cy={cy - 1}
                          r={dimensions.width < 500 ? 1 : 1.5}
                          fill="#ffffff"
                          opacity="0.6"
                        />
                      )}
                    </g>
                  );
                })}
              </svg>
            </div>
          </div>
        </div>

        {/* Right: Persistent §3.2 Live Telemetry Panel + Point Inspection */}
        {(() => {

          const livePanelContent = (
            <div className="space-y-2 text-sm font-mono">
              {/* Primary Live Readouts (>= 24px values) */}
              <div className="grid grid-cols-2 gap-2">
                <div className={`p-2 rounded-lg border ${isRhoNeg ? 'bg-rose-100 border-rose-700 text-rose-950' : isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0c1524] border-[#1f3554]'}`}>
                  <span className="text-xs font-bold block">ρa (K·V/I)</span>
                  <span className="text-2xl font-black leading-tight block">
                    {activePoint ? `${rhoVal.toFixed(1)}` : '--'}
                  </span>
                  <span className="text-xs font-bold">Ω·m {isRhoNeg ? '· K·R < 0 (W=0)' : ''}</span>
                </div>

                <div className={`p-2 rounded-lg border ${(isDeltaVLow || isDeltaVClip) ? 'bg-rose-100 border-rose-700 text-rose-950' : isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0c1524] border-[#1f3554]'}`}>
                  <span className="text-xs font-bold block">ΔV (mV)</span>
                  <span className="text-2xl font-black leading-tight block">
                    {activePoint ? `${deltaVMv.toFixed(2)}` : '--'}
                  </span>
                  <span className="text-xs font-bold">
                    mV {isDeltaVClip ? '· CLIP >4.75V' : isDeltaVLow ? '· <0.1 mV' : ''}
                  </span>
                </div>
              </div>

              {/* All §3.2 Telemetry Rows */}
              <div className={`p-2 rounded-lg border space-y-1.5 text-sm ${isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0a1220] border-[#1b2e49] text-slate-100'}`}>
                <div className={`flex justify-between items-center ${isOffline ? 'text-rose-700 font-black' : ''}`}>
                  <span>Enlace</span>
                  <strong>{isOffline ? (liveTelemetry?.state === 'OFFLINE_BUFFERING' ? 'OFFLINE_BUF' : 'OFFLINE') : `OK (${liveTelemetry?.rssiDbm ?? -58} dBm)`}</strong>
                </div>

                <div className={`flex justify-between items-center ${isEstop ? 'text-rose-700 font-black' : ''}`}>
                  <span>Armado / E-Stop</span>
                  <strong>{isEstop ? 'E-STOP ACTIVO' : isArmed ? 'ARMADO HW' : 'DESARMADO 0V'}</strong>
                </div>

                <div className={`flex justify-between items-center gap-2 ${isVbatLow ? 'text-rose-700 font-black' : ''}`}>
                  <span>V_bat (&lt;{vbatMinV.toFixed(1)}V)</span>
                  <div className="flex items-center gap-1">
                    <strong>{vbatV.toFixed(2)} V</strong>
                    {onChangeVbatMinV && (
                      <input
                        type="number"
                        step="0.1"
                        min="10.0"
                        max="14.0"
                        value={vbatMinV}
                        onChange={(e) => onChangeVbatMinV(Number(e.target.value) || 11.5)}
                        title="Umbral configurable V_bat (plomo-ácido)"
                        className={`w-14 px-1 py-0.5 rounded border text-xs font-bold ${isSunlightMode ? 'bg-slate-100 border-black text-black' : 'bg-black border-slate-600 text-white'}`}
                      />
                    )}
                  </div>
                </div>

                <div className={`flex justify-between items-center ${isComplianceLow ? 'text-amber-700 font-black' : ''}`}>
                  <span>V_bus / tap</span>
                  <strong>{vbusV} V · Tap {tapVal}/5 ({complianceMarginPct}%)</strong>
                </div>

                <div className={`flex justify-between items-center ${isCurrAlert ? 'text-rose-700 font-black' : ''}`}>
                  <span>I_set / I_med</span>
                  <strong>
                    {iSetMa} / {activePoint ? iMedMa.toFixed(1) : '--'} mA{activePoint && iMedMa > 0 ? ` (${iErrPct}%)` : ''}
                  </strong>
                </div>

                <div className={`${isContactHigh ? 'text-rose-700 font-black' : ''}`}>
                  <div className="flex justify-between items-center">
                    <span>R_lazo C1–C2</span>
                    <span className="text-xs font-bold">
                      {rLoopC1C2 !== undefined ? `${rLoopC1C2} kΩ` : '--'} / ≤ {rContactLimitKohm.toFixed(2)} kΩ
                    </span>
                  </div>
                  <div className="text-xs font-bold mt-0.5">
                    C1:{rC1 !== undefined ? rC1.toFixed(2) : '--'} · C2:{isRemoteElectrode(qP[1]) ? '∞' : rC2 !== undefined ? rC2.toFixed(2) : '--'} · P1:{rP1 !== undefined ? rP1.toFixed(2) : '--'} · P2:{rP2 !== undefined ? rP2.toFixed(2) : '--'} kΩ
                  </div>
                </div>

                <div className={`flex justify-between items-center ${isErrHigh ? 'text-rose-700 font-black' : ''}`}>
                  <span>Stack k/N · err</span>
                  <strong>{stackK}/{maxStacks} · {errPct.toFixed(2)}% (W={ptWeight.toFixed(2)})</strong>
                </div>

                <div className={`flex justify-between items-center ${isSpDrift ? 'text-amber-700 font-black' : ''}`}>
                  <span>SP (deriva)</span>
                  <strong>{spMv.toFixed(1)} mV ({spDriftMvMin >= 0 ? '+' : ''}{spDriftMvMin.toFixed(1)} mV/min)</strong>
                </div>

                <div className="flex justify-between items-center">
                  <span>Progreso n · ETA</span>
                  <strong>{currentIndex}/{totalPoints} · n={curN}/{nMax} · {etaMin} min</strong>
                </div>

                <div className={`flex justify-between items-center ${isTempHigh ? 'text-rose-700 font-black' : ''}`}>
                  <span>Temp. Equipo</span>
                  <strong>{typeof tempC === 'number' ? `${tempC.toFixed(1)} °C` : '--'}</strong>
                </div>

                <div className={`flex justify-between items-center ${(!sdOk || isSdLow) ? 'text-rose-700 font-black' : ''}`}>
                  <span>microSD Equipo</span>
                  <strong>
                    {!sdOk
                      ? 'E_SD · BLOQUEO'
                      : typeof sdFreeMb === 'number'
                      ? `OK (${sdFreeMb.toFixed(1)} MB)`
                      : 'OK (JSONL)'}
                  </strong>
                </div>
              </div>
            </div>
          );

          const pointInspectContent = activeInspection ? (
            <div className="space-y-2.5 text-sm font-mono">
              <div className="flex items-center justify-between pb-1.5 border-b border-slate-500/40">
                <span className="font-black">Punto #{activeInspection.id}</span>
                <span
                  className={`px-2 py-0.5 rounded text-xs font-bold border ${
                    activeInspection.err > errorThreshold || (activeInspection.weight ?? 1) === 0
                      ? 'bg-rose-100 text-rose-900 border-rose-700'
                      : 'bg-emerald-100 text-emerald-900 border-emerald-700'
                  }`}
                >
                  {activeInspection.err > errorThreshold || (activeInspection.weight ?? 1) === 0 ? 'RECHAZADO' : 'MEDIDO'}
                </span>
              </div>

              <div className={`p-2.5 rounded-lg border flex items-center justify-between ${isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#0c1524] border-[#1f3554]'}`}>
                <span className="font-bold">
                  {activeVariable === 'rho' ? 'ρa:' : activeVariable === 'ip' ? 'IP:' : 'SP:'}
                </span>
                <span className="text-2xl font-black">
                  {activeVariable === 'rho'
                    ? `${activeInspection.rho} Ω·m`
                    : activeVariable === 'ip'
                    ? `${activeInspection.ip ?? 0} mV/V`
                    : `${activeInspection.sp ?? 0} mV`}
                </span>
              </div>

              {activeInspection.p && activeInspection.p.length >= 4 && (
                <div className={`p-2 rounded-lg border space-y-1 text-xs ${isSunlightMode ? 'bg-white border-black' : 'bg-black/30 border-slate-800'}`}>
                  <div>C1-C2 (Tx): <strong>#{activeInspection.p[0]} - {isRemoteElectrode(activeInspection.p[1]) ? '*C2 (∞)' : `#${activeInspection.p[1]}`}</strong></div>
                  <div>P1-P2 (Rx): <strong>#{activeInspection.p[2]} - #{activeInspection.p[3]}</strong></div>
                  <div>a={getQuadripoleMult(activeInspection.p) * spacing} m · n={getQuadripoleN(activeInspection.p)} · K={activeInspection.k.toFixed(1)} m</div>
                </div>
              )}

              <div className={`p-2 rounded-lg border grid grid-cols-2 gap-1.5 text-xs ${isSunlightMode ? 'bg-white border-black' : 'bg-black/30 border-slate-800'}`}>
                <div>ΔV: <strong>{activeInspection.v} mV</strong></div>
                <div>I: <strong>{activeInspection.i} mA</strong></div>
                <div>Error: <strong>{activeInspection.err}%</strong></div>
                <div>Weight: <strong>{(activeInspection.weight ?? computeReadingWeight(activeInspection.err)).toFixed(2)}</strong></div>
              </div>

              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setIsIPDecayOpen(true)}
                  className={`min-h-[48px] flex-1 px-3 rounded-lg border text-xs font-bold cursor-pointer ${
                    isSunlightMode ? 'bg-purple-100 text-black border-black' : 'bg-purple-600/30 text-purple-200 border-purple-500/50'
                  }`}
                >
                  Curva IP
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onSelectPoint(null);
                    setHoveredPoint(null);
                    setPanelTab('live');
                  }}
                  className={`min-h-[48px] px-3 rounded-lg border text-xs font-bold cursor-pointer ${
                    isSunlightMode ? 'bg-white text-black border-black' : 'bg-slate-800 text-white border-slate-600'
                  }`}
                >
                  Datos Vivos
                </button>
              </div>
            </div>
          ) : null;

          return (
            <>
              {/* Desktop / Tablet Persistent Right Panel (>= 768px) */}
              <aside
                className={`hidden md:flex w-[270px] lg:w-[320px] shrink-0 border-l p-2.5 lg:p-3 flex-col justify-between overflow-y-auto no-scrollbar z-20 ${
                  isSunlightMode ? 'bg-slate-50 border-black text-black' : 'bg-[#080e18] border-[#18273d] text-slate-100'
                }`}
              >
                <div>
                  <div className="flex items-center gap-1.5 mb-2.5">
                    <button
                      type="button"
                      onClick={() => setPanelTab('live')}
                      className={`flex-1 min-h-[44px] rounded-lg border text-sm font-bold cursor-pointer ${
                        panelTab === 'live' || !activeInspection
                          ? isSunlightMode ? 'bg-black text-white border-black' : 'bg-cyan-600 text-white border-cyan-400'
                          : isSunlightMode ? 'bg-white text-black border-black' : 'bg-[#0c1524] text-slate-300 border-slate-700'
                      }`}
                    >
                      Datos Vivos
                    </button>
                    {activeInspection && (
                      <button
                        type="button"
                        onClick={() => setPanelTab('point')}
                        className={`flex-1 min-h-[44px] rounded-lg border text-sm font-bold cursor-pointer ${
                          panelTab === 'point'
                            ? isSunlightMode ? 'bg-black text-white border-black' : 'bg-cyan-600 text-white border-cyan-400'
                            : isSunlightMode ? 'bg-white text-black border-black' : 'bg-[#0c1524] text-slate-300 border-slate-700'
                        }`}
                      >
                        Punto #{activeInspection.id}
                      </button>
                    )}
                  </div>

                  {panelTab === 'point' && activeInspection ? pointInspectContent : livePanelContent}
                </div>
              </aside>

              {/* Mobile Drawer (< 768px) for Live Telemetry or Point Inspection */}
              {(showMobileLiveDrawer || activeInspection) && (
                <div
                  className={`md:hidden fixed inset-x-2 bottom-16 z-50 p-3 rounded-2xl border shadow-2xl max-h-[65vh] overflow-y-auto ${
                    isSunlightMode ? 'bg-white border-black text-black' : 'bg-[#09111c] border-cyan-500 text-white'
                  }`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-sm font-black uppercase">
                      {activeInspection ? `Punto #${activeInspection.id}` : 'Datos Vivos de Campo'}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setShowMobileLiveDrawer(false);
                        onSelectPoint(null);
                        setHoveredPoint(null);
                      }}
                      className="min-w-[48px] min-h-[48px] flex items-center justify-center rounded-lg border border-current cursor-pointer"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>
                  {activeInspection ? pointInspectContent : livePanelContent}
                </div>
              )}
            </>
          );
        })()}
      </div>

      {/* 5. Precision Geophysical Colorbar & Calibration Strip */}
      <div
        className={`px-2 py-1 sm:px-3 sm:py-1 border-t flex flex-wrap items-center justify-between text-[8px] sm:text-[9px] font-mono shrink-0 gap-1.5 ${
          isSunlightMode ? 'bg-slate-200 border-black text-black' : 'bg-[#070b13] border-[#131f31] text-[#93a7c2]'
        }`}
      >
        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <span className={`font-bold tracking-tight whitespace-nowrap normal-case ${isSunlightMode ? 'text-black' : 'text-slate-300'}`}>
            {activeVariable === 'rho'
              ? displayMode === 'heuristic' ? 'ρ heurístico (Ω·m):' : 'ρa (Ω·m):'
              : activeVariable === 'ip'
              ? displayMode === 'heuristic' ? 'IP heurístico (mV/V):' : 'IP app (mV/V):'
              : 'SP (mV):'}
          </span>

          {/* Stepped Exact Contours Bar with Log10 indication */}
          <div className="flex items-center gap-0.5 sm:gap-1 shrink-0">
            <span className="text-sky-400 font-bold">{colorTicks[0]}</span>
            <div className="flex h-2.5 sm:h-3 rounded border border-slate-700 overflow-hidden shadow-inner">
              {colorTicks.slice(0, -1).map((tick, i) => {
                const nextTick = colorTicks[i + 1];
                const midVal = (tick + nextTick) / 2;
                return (
                  <div
                    key={i}
                    style={{ backgroundColor: getColor(midVal) }}
                    className="w-2.5 xs:w-3.5 sm:w-5 h-full flex items-center justify-center border-r border-black/30 last:border-r-0"
                    title={`Intervalo: ${tick} a ${nextTick}`}
                  />
                );
              })}
            </div>
            <span className="text-purple-400 font-bold">{colorTicks[colorTicks.length - 1]}</span>
          </div>

          {activeVariable === 'rho' && (
            <span className="px-1 py-0.2 rounded text-[7.5px] font-bold bg-cyan-950/60 border border-cyan-800/50 text-cyan-300 hidden xs:inline" title="Escala logarítmica para resistividades">
              Log₁₀
            </span>
          )}

          {isScaleLocked && (
            <span className="px-1 py-0.2 rounded text-[7.5px] font-bold bg-amber-950/60 border border-amber-800/50 text-amber-300">
              Escala Bloqueada
            </span>
          )}
        </div>

        <span className="hidden sm:inline text-[8px] opacity-70 truncate">
          Vista previa en campo · Inversión 2D real en ZondRes2D / Res2DInv (.z2d / .dat)
        </span>
      </div>

      {/* IP Decay Curve Modal */}
      {isIPDecayOpen && (
        <IPDecayCurveView
          batch={activeInspection ? [activeInspection] : lastBatch.length > 0 ? lastBatch : points.slice(-8)}
          isSunlightMode={isSunlightMode}
          onClose={() => setIsIPDecayOpen(false)}
        />
      )}
    </div>
  );
};

